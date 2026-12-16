/**
 * 阶段 6C3：内置 XLSX 只读网格阅读器（聊天交付卡与任务中心共用的唯一实现）。
 *
 * 由 V9Provider 统一挂载；组件不直接 fetch：数据与缓存管理在
 * workbook-reader-controller.ts / V9OfficeSource。首版只读，不执行任何公式。
 */
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import { V9Icon } from '../../assets/icons';
import type {
  V9OfficeReaderRequest,
  V9OfficeWorkbookCell,
  V9OfficeWorkbookTotal,
} from '../../backend/types';
import { V9_RADII, type V9Colors, type V9ThemeMode } from '../../theme';
import { detectLowMemoryDevice } from './reader-controller';
import {
  OfficeWorkbookReaderController,
  columnLetter,
  type WorkbookCellLookup,
  type WorkbookTotalLookup,
} from './workbook-reader-controller';

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
export const WORKBOOK_ROW_HEIGHT = 34;
export const WORKBOOK_HEADER_HEIGHT = 44;
export const WORKBOOK_COL_WIDTH = 116;
export const WORKBOOK_ROW_NUM_WIDTH = 54;
export const WORKBOOK_TOTALS_HEIGHT = 42;
const OVERSCAN_ROWS = 2;
const OVERSCAN_COLS = 1;
const SCROLL_THROTTLE_MS = 16;

type ScrollPosition = { x: number; y: number };
type Selection =
  | { kind: 'cell'; row: number; col: number }
  | { kind: 'total'; col: number };

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function rawValueText(cell: V9OfficeWorkbookCell | null): string {
  if (!cell) return 'null';
  if (typeof cell.value === 'string') return JSON.stringify(cell.value);
  return String(cell.value);
}

function typeLabel(type: string): string {
  switch (type) {
    case 'text':
      return '文本 (text)';
    case 'number':
      return '数字 (number)';
    case 'money':
      return '金额 (money)';
    case 'percent':
      return '百分比 (percent)';
    case 'date':
      return '日期 (date)';
    case 'boolean':
      return '布尔 (boolean)';
    case 'error':
      return '错误 (error)';
    case 'blank':
      return '空白 (blank)';
    default:
      return type || 'unknown';
  }
}

export function OfficeWorkbookReader({
  request,
  colors,
  resolvedTheme,
  onClose,
  onToast,
  embedded = false,
}: {
  request: V9OfficeReaderRequest;
  colors: V9Colors;
  resolvedTheme: V9ThemeMode;
  onClose: () => void;
  onToast?: (message: string) => void;
  /** 嵌入桌面右侧面板：不再占满窗口、不出返回按钮，由宿主头部负责关闭。 */
  embedded?: boolean;
}) {
  const controller = useMemo(
    () =>
      new OfficeWorkbookReaderController({
        source: request.source,
        taskId: request.taskId,
        fileId: request.fileId,
        capability: request.workbookCapability ?? null,
        lowMemory: request.lowMemory ?? detectLowMemoryDevice(),
      }),
    [request]
  );
  const snap = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );

  useEffect(() => {
    controller.start();
    return () => controller.dispose();
  }, [controller]);

  const insets = useContext(SafeAreaInsetsContext) ?? ZERO_INSETS;
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const narrow = windowWidth < 560;

  const [menuOpen, setMenuOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);

  // 网格可用区域：onLayout 之前也给出保守的初始尺寸，保证首屏视口请求能发出。
  const fallbackHeight = Math.max(220, Math.min(520, (windowHeight || 720) - 250));
  const [gridSize, setGridSize] = useState({
    width: Math.max(240, windowWidth || 390),
    height: fallbackHeight,
  });

  const scrollXRef = useRef(0);
  const scrollYRef = useRef(0);
  const [scrollState, setScrollState] = useState<ScrollPosition>({ x: 0, y: 0 });
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const restoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sheetScrollRef = useRef<Record<number, ScrollPosition>>({});
  const horizontalRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const verticalRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const previousSheetRef = useRef<number | null>(null);

  const clearLocalTimers = useCallback(() => {
    if (scrollTimerRef.current) {
      clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = null;
    }
    if (restoreTimerRef.current) {
      clearTimeout(restoreTimerRef.current);
      restoreTimerRef.current = null;
    }
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearLocalTimers, [clearLocalTimers]);

  // 原生系统返回：先关详情/菜单，再退出阅读器。
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (selection) {
        setSelection(null);
        return true;
      }
      if (menuOpen) {
        setMenuOpen(false);
        return true;
      }
      onClose();
      return true;
    });
    return () => subscription.remove();
  }, [menuOpen, onClose, selection]);

  const handleDownload = useCallback(async () => {
    setMenuOpen(false);
    if (downloading) return;
    setDownloading(true);
    try {
      if (request.onDownload) {
        await request.onDownload();
      } else {
        await request.source.download(
          request.taskId,
          request.fileId,
          request.file.name,
          request.file.mime
        );
        onToast?.(`已下载 ${request.file.name}`);
      }
    } catch {
      onToast?.('下载失败，请重试');
    } finally {
      setDownloading(false);
    }
  }, [downloading, onToast, request]);

  const handleSave = useCallback(() => {
    setMenuOpen(false);
    if (!request.onRequestSave) return;
    request.onRequestSave();
    // 嵌入面板时另存不关闭宿主：用户还要在面板里的输入条继续改名。
    if (!embedded) onClose();
  }, [embedded, onClose, request]);

  const handleCopy = useCallback(
    async (text: string) => {
      try {
        const clipboard = (
          globalThis as { navigator?: { clipboard?: { writeText?: (value: string) => Promise<void> } } }
        ).navigator?.clipboard;
        if (clipboard && typeof clipboard.writeText === 'function') {
          await clipboard.writeText(text);
          setCopyNotice('已复制');
          if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
          copyTimerRef.current = setTimeout(() => {
            copyTimerRef.current = null;
            setCopyNotice(null);
          }, 1800);
          return;
        }
      } catch {
        /* 继续使用长按选择提示 */
      }
      onToast?.('当前环境不支持直接复制，请长按文本选择复制。');
    },
    [onToast]
  );

  // ---- 布局与可视区域计算 ----

  const ready = snap.phase === 'ready';
  const rowCount = ready ? snap.rowCount : 0;
  const columnCount = ready ? snap.columnCount : 0;
  const freezeHeader = ready ? snap.freezeHeader : true;
  const hasTotals = ready ? snap.hasTotals : false;
  const headerOffset = freezeHeader ? 0 : WORKBOOK_HEADER_HEIGHT;
  const totalWidth = WORKBOOK_ROW_NUM_WIDTH + columnCount * WORKBOOK_COL_WIDTH;
  const bodyContentHeight =
    headerOffset + rowCount * WORKBOOK_ROW_HEIGHT + (hasTotals ? WORKBOOK_TOTALS_HEIGHT : 0);
  const gridHeight = Math.max(1, gridSize.height);
  const gridWidth = Math.max(1, gridSize.width);
  const verticalViewportHeight = Math.max(1, gridHeight - (freezeHeader ? WORKBOOK_HEADER_HEIGHT : 0));

  const scrollX = scrollState.x;
  const scrollY = scrollState.y;

  const visibleRowStart = Math.max(
    0,
    Math.floor(Math.max(0, scrollY - headerOffset) / WORKBOOK_ROW_HEIGHT) - OVERSCAN_ROWS
  );
  const visibleRowEnd = Math.min(
    rowCount,
    Math.ceil((Math.max(0, scrollY - headerOffset) + verticalViewportHeight) / WORKBOOK_ROW_HEIGHT) +
      OVERSCAN_ROWS
  );
  const visibleColStart = Math.max(
    0,
    Math.floor(Math.max(0, scrollX - WORKBOOK_ROW_NUM_WIDTH) / WORKBOOK_COL_WIDTH) - OVERSCAN_COLS
  );
  const visibleColEnd = Math.min(
    columnCount,
    Math.ceil(
      (Math.max(0, scrollX - WORKBOOK_ROW_NUM_WIDTH) + Math.max(1, gridWidth - WORKBOOK_ROW_NUM_WIDTH)) /
        WORKBOOK_COL_WIDTH
    ) + OVERSCAN_COLS
  );

  // 视口数据范围（不含 overscan），驱动控制器按需读取窗口。
  useEffect(() => {
    if (!ready) return;
    const rowStart = clamp(
      Math.floor(Math.max(0, scrollY - headerOffset) / WORKBOOK_ROW_HEIGHT),
      0,
      rowCount
    );
    const rowEnd = clamp(
      Math.ceil(
        (Math.max(0, scrollY - headerOffset) + verticalViewportHeight) / WORKBOOK_ROW_HEIGHT
      ),
      rowStart,
      rowCount
    );
    const colStart = clamp(
      Math.floor(Math.max(0, scrollX - WORKBOOK_ROW_NUM_WIDTH) / WORKBOOK_COL_WIDTH),
      0,
      columnCount
    );
    const colEnd = clamp(
      Math.ceil(
        (Math.max(0, scrollX - WORKBOOK_ROW_NUM_WIDTH) +
          Math.max(1, gridWidth - WORKBOOK_ROW_NUM_WIDTH)) /
          WORKBOOK_COL_WIDTH
      ),
      colStart,
      columnCount
    );
    const totalsTop = headerOffset + rowCount * WORKBOOK_ROW_HEIGHT;
    const includeTotals =
      hasTotals && scrollY + verticalViewportHeight > totalsTop && rowStart >= 0;
    controller.setViewport({ rowStart, rowEnd, colStart, colEnd, includeTotals });
  }, [
    ready,
    controller,
    scrollX,
    scrollY,
    headerOffset,
    rowCount,
    columnCount,
    verticalViewportHeight,
    gridWidth,
    hasTotals,
    snap.sheetIndex,
    snap.freezeHeader,
  ]);

  const onGridLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) setGridSize({ width, height });
  }, []);

  const scheduleScrollState = useCallback(() => {
    if (scrollTimerRef.current) return;
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null;
      setScrollState({ x: scrollXRef.current, y: scrollYRef.current });
    }, SCROLL_THROTTLE_MS);
  }, []);

  const handleHorizontalScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollXRef.current = event.nativeEvent.contentOffset?.x ?? 0;
      scheduleScrollState();
    },
    [scheduleScrollState]
  );

  const handleVerticalScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollYRef.current = event.nativeEvent.contentOffset?.y ?? 0;
      scheduleScrollState();
    },
    [scheduleScrollState]
  );

  const applyScrollPosition = useCallback((x: number, y: number) => {
    const nextX = Math.max(0, x);
    const nextY = Math.max(0, y);
    scrollXRef.current = nextX;
    scrollYRef.current = nextY;
    setScrollState({ x: nextX, y: nextY });
    const targetH = horizontalRef.current as unknown as { scrollTo?: (opts: Record<string, unknown>) => void } | null;
    const targetV = verticalRef.current as unknown as { scrollTo?: (opts: Record<string, unknown>) => void } | null;
    try {
      targetH?.scrollTo?.({ x: nextX, y: 0, animated: false });
      targetV?.scrollTo?.({ x: 0, y: nextY, animated: false });
    } catch {
      /* 测试环境或平台没有 scrollTo */
    }
  }, []);

  // 切换工作表：恢复该表上次滚动位置（像素），只加载当前表。
  useEffect(() => {
    if (!ready) return;
    const previous = previousSheetRef.current;
    if (previous === null) {
      previousSheetRef.current = snap.sheetIndex;
      return;
    }
    previousSheetRef.current = snap.sheetIndex;
    const saved = sheetScrollRef.current[snap.sheetIndex] ?? { x: 0, y: 0 };
    if (restoreTimerRef.current) clearTimeout(restoreTimerRef.current);
    applyScrollPosition(saved.x, saved.y);
    restoreTimerRef.current = setTimeout(() => {
      restoreTimerRef.current = null;
      applyScrollPosition(saved.x, saved.y);
    }, 0);
  }, [ready, snap.sheetIndex, applyScrollPosition]);

  const selectSheet = useCallback(
    (index: number) => {
      if (!ready || index === snap.sheetIndex) return;
      sheetScrollRef.current[snap.sheetIndex] = { x: scrollXRef.current, y: scrollYRef.current };
      const saved = sheetScrollRef.current[index] ?? { x: 0, y: 0 };
      setSelection(null);
      setMenuOpen(false);
      setCopyNotice(null);
      const changed = controller.setSheet(index);
      if (changed) applyScrollPosition(saved.x, saved.y);
    },
    [applyScrollPosition, controller, ready, snap.sheetIndex]
  );

  // ---- 选中单元格 / 键盘导航 ----

  const ensureSelectionVisible = useCallback(
    (row: number, col: number, kind: Selection['kind']) => {
      const headerH = freezeHeader ? WORKBOOK_HEADER_HEIGHT : 0;
      const bodyH = Math.max(WORKBOOK_ROW_HEIGHT, verticalViewportHeight);
      const dataTop = headerH + row * WORKBOOK_ROW_HEIGHT + (kind === 'total' ? 0 : 0);
      let nextY = scrollYRef.current;
      if (kind === 'total') {
        const totalTop = headerH + rowCount * WORKBOOK_ROW_HEIGHT;
        if (totalTop < nextY + headerH) nextY = Math.max(0, totalTop - headerH);
        else if (totalTop + WORKBOOK_TOTALS_HEIGHT > nextY + bodyH + headerH) {
          nextY = totalTop + WORKBOOK_TOTALS_HEIGHT - bodyH - headerH;
        }
      } else if (dataTop < nextY) {
        nextY = Math.max(0, dataTop);
      } else if (dataTop + WORKBOOK_ROW_HEIGHT > nextY + bodyH) {
        nextY = dataTop + WORKBOOK_ROW_HEIGHT - bodyH;
      }
      const colLeft = WORKBOOK_ROW_NUM_WIDTH + col * WORKBOOK_COL_WIDTH;
      const viewportW = Math.max(WORKBOOK_COL_WIDTH, gridWidth);
      let nextX = scrollXRef.current;
      if (colLeft < nextX + WORKBOOK_ROW_NUM_WIDTH) {
        nextX = Math.max(0, colLeft - WORKBOOK_ROW_NUM_WIDTH);
      } else if (colLeft + WORKBOOK_COL_WIDTH > nextX + viewportW) {
        nextX = colLeft + WORKBOOK_COL_WIDTH - viewportW;
      }
      if (nextX !== scrollXRef.current || nextY !== scrollYRef.current) {
        applyScrollPosition(nextX, nextY);
      }
    },
    [applyScrollPosition, freezeHeader, gridWidth, rowCount, verticalViewportHeight]
  );

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as (HTMLElement & { isContentEditable?: boolean }) | null;
      const tag = target?.tagName ? target.tagName.toLowerCase() : '';
      const editing =
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        target?.isContentEditable === true;
      if (event.key === 'Escape') {
        if (editing) return;
        if (selection) {
          event.preventDefault();
          setSelection(null);
          return;
        }
        if (menuOpen) {
          event.preventDefault();
          setMenuOpen(false);
          return;
        }
        event.preventDefault();
        onClose();
        return;
      }
      if (editing) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (!ready || rowCount < 1 || columnCount < 1) return;
      const key = event.key;
      const navigationKeys = [
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
        'PageUp',
        'PageDown',
        'Home',
        'End',
      ];
      if (!navigationKeys.includes(key)) return;
      event.preventDefault();
      const pageRows = Math.max(
        1,
        Math.floor(Math.max(WORKBOOK_ROW_HEIGHT, verticalViewportHeight) / WORKBOOK_ROW_HEIGHT) - 1
      );
      if (!selection || selection.kind === 'total') {
        if (key === 'End') {
          const next: Selection = { kind: 'cell', row: rowCount - 1, col: columnCount - 1 };
          setSelection(next);
          ensureSelectionVisible(next.row, next.col, 'cell');
        } else {
          const next: Selection = { kind: 'cell', row: 0, col: 0 };
          setSelection(next);
          ensureSelectionVisible(0, 0, 'cell');
        }
        return;
      }
      let row = selection.row;
      let col = selection.col;
      if (key === 'ArrowUp') row = Math.max(0, row - 1);
      else if (key === 'ArrowDown') row = Math.min(rowCount - 1, row + 1);
      else if (key === 'ArrowLeft') col = Math.max(0, col - 1);
      else if (key === 'ArrowRight') col = Math.min(columnCount - 1, col + 1);
      else if (key === 'PageUp') row = Math.max(0, row - pageRows);
      else if (key === 'PageDown') row = Math.min(rowCount - 1, row + pageRows);
      else if (key === 'Home') col = 0;
      else if (key === 'End') col = columnCount - 1;
      const next: Selection = { kind: 'cell', row, col };
      setSelection(next);
      ensureSelectionVisible(row, col, 'cell');
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    columnCount,
    ensureSelectionVisible,
    menuOpen,
    onClose,
    ready,
    rowCount,
    selection,
    verticalViewportHeight,
  ]);

  // ---- 选中详情数据 ----

  let detailAddress = '';
  let detailType = '';
  let detailText = '';
  let detailValue = '';
  let detailTruncated = false;
  let detailTitleTruncated = false;
  let detailOp: string | null = null;
  let detailBlank = false;
  let detailNote: string | null = null;
  let detailCopyText = '';
  let detailLookupOk = false;
  let detailRetryKey: string | null = null;

  if (selection && ready && selection.col >= 0 && selection.col < columnCount) {
    const column = snap.columns[selection.col];
    if (column?.titleTruncated) detailTitleTruncated = true;
    if (selection.kind === 'cell' && selection.row >= 0 && selection.row < rowCount) {
      detailAddress = `${columnLetter(selection.col)}${selection.row + 2}`;
      const lookup: WorkbookCellLookup = controller.getCell(selection.row, selection.col);
      if (lookup.status === 'ok') {
        detailLookupOk = true;
        if (lookup.cell === null) {
          detailType = 'blank';
          detailText = '';
          detailValue = 'null';
          detailBlank = true;
          detailNote = '空白单元格（null），与 0、false、空字符串不同。';
        } else {
          detailType = lookup.cell.type;
          detailText = lookup.cell.text;
          detailValue = rawValueText(lookup.cell);
          detailTruncated = lookup.cell.truncated === true;
          detailCopyText = lookup.cell.text;
          if (detailTruncated) {
            detailNote = '内容已截断，仅显示服务端允许的前部分文本；下载原件查看完整内容。';
          } else if (lookup.cell.type === 'text' && lookup.cell.text === '') {
            detailNote = '空文本（""），与空白单元格不同。';
          } else if (lookup.cell.type === 'error') {
            detailNote = '服务端返回的公式缓存错误值；阅读器只读展示，不执行公式。';
          } else if (lookup.cell.type === 'text' && /^[=+\-@]/.test(lookup.cell.text)) {
            detailNote = '以公式样字符开头的文本，按文本原样展示，不执行。';
          }
        }
      } else if (lookup.status === 'loading') {
        detailType = '加载中';
        detailNote = '该单元格正在加载。';
      } else {
        detailType = '加载失败';
        detailNote = lookup.message;
        detailRetryKey = lookup.retryKey;
      }
    } else if (selection.kind === 'total') {
      detailAddress = `${columnLetter(selection.col)}${rowCount + 2}`;
      detailOp = 'TOTAL';
      const lookup: WorkbookTotalLookup = controller.getTotal(selection.col);
      if (lookup.status === 'ok') {
        detailLookupOk = true;
        detailOp = lookup.total?.op ?? '—';
        if (lookup.total === null) {
          detailType = 'blank';
          detailText = '';
          detailValue = 'null';
          detailBlank = true;
          detailNote = '合计行：该列没有合计。';
        } else {
          const total: V9OfficeWorkbookTotal = lookup.total;
          detailType = total.type;
          detailText = total.text;
          detailValue = typeof total.value === 'string' ? JSON.stringify(total.value) : String(total.value);
          detailNote = `合计（${total.op}）使用服务端已校验缓存，不在客户端执行公式。`;
          detailCopyText = total.text;
        }
      } else if (lookup.status === 'loading') {
        detailType = '加载中';
        detailNote = '合计正在加载。';
      } else {
        detailType = '加载失败';
        detailNote = lookup.message;
        detailRetryKey = lookup.retryKey;
      }
    }
  }

  // ---- 渲染 ----

  const renderStateBox = () => {
    const phase = snap.phase;
    const isFatal = phase === 'fatal';
    const isUnsupported = phase === 'unsupported';
    const isError = phase === 'error';
    return (
      <View
        testID={
          isFatal
            ? 'office:workbook-reader:fatal'
            : isUnsupported
              ? 'office:workbook-reader:unsupported'
              : isError
                ? 'office:workbook-reader:error'
                : 'office:workbook-reader:loading'
        }
        style={styles.centerBox}
      >
        {phase === 'loading' ? <ActivityIndicator color={colors.sec} /> : null}
        <Text
          testID="office:workbook-reader:message"
          accessibilityLiveRegion="polite"
          style={[styles.stateTitle, { color: colors.ink }]}
        >
          {snap.message ??
            (phase === 'loading'
              ? snap.refreshing
                ? '工作簿已更新，正在刷新…'
                : '正在读取工作簿…'
              : '当前无法表格阅读')}
        </Text>
        {isUnsupported ? (
          <Text style={[styles.stateText, { color: colors.mut }]}>
            已关闭内置表格阅读或旧服务未声明能力；可直接下载原件。
          </Text>
        ) : null}
        <View style={styles.stateActions}>
          {snap.canRetry && !snap.fatal ? (
            <Pressable
              testID="office:workbook-reader:retry"
              accessibilityRole="button"
              accessibilityLabel="重试读取工作簿"
              onPress={() => controller.retry()}
              style={[styles.primaryButton, { backgroundColor: colors.ink }]}
            >
              <Text style={[styles.buttonText, { color: colors.on }]}>重试</Text>
            </Pressable>
          ) : null}
          {snap.canRefresh && !snap.fatal ? (
            <Pressable
              testID="office:workbook-reader:refresh"
              accessibilityRole="button"
              accessibilityLabel="刷新工作簿"
              onPress={() => controller.refresh()}
              style={[styles.primaryButton, { backgroundColor: colors.ink }]}
            >
              <Text style={[styles.buttonText, { color: colors.on }]}>刷新</Text>
            </Pressable>
          ) : null}
          {!isFatal && request.onDownload ? (
            <Pressable
              testID="office:workbook-reader:state-download"
              accessibilityRole="button"
              accessibilityLabel="下载原件"
              onPress={() => void handleDownload()}
              style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
            >
              <Text style={[styles.buttonText, { color: colors.ink }]}>下载原件</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="office:workbook-reader:state-back"
            accessibilityRole="button"
            accessibilityLabel="返回"
            onPress={onClose}
            style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
          >
            <Text style={[styles.buttonText, { color: colors.ink }]}>返回</Text>
          </Pressable>
        </View>
      </View>
    );
  };

  const renderHeaderRow = () => {
    const cells: React.ReactNode[] = [];
    cells.push(
      <View
        key="corner"
        testID="office:workbook-corner"
        style={[
          styles.headerCell,
          styles.cornerCell,
          { backgroundColor: colors.soft, borderRightColor: colors.line, borderBottomColor: colors.line },
        ]}
      >
        <Text style={[styles.headerLetter, { color: colors.mut }]}>#</Text>
      </View>
    );
    for (let col = visibleColStart; col < visibleColEnd; col += 1) {
      const column = snap.columns[col];
      const title = column?.title ?? '';
      const letter = columnLetter(col);
      cells.push(
        <View
          key={`h-${col}`}
          testID={`office:workbook-header:${col}`}
          accessibilityLabel={`列 ${letter} ${title}${column?.titleTruncated ? '，标题已截断' : ''}`}
          style={[
            styles.headerCell,
            {
              left: WORKBOOK_ROW_NUM_WIDTH + col * WORKBOOK_COL_WIDTH,
              width: WORKBOOK_COL_WIDTH,
              backgroundColor: colors.soft,
              borderRightColor: colors.line,
              borderBottomColor: colors.line,
            },
          ]}
        >
          <Text style={[styles.headerLetter, { color: colors.mut }]}>
            {letter}
            {column?.titleTruncated ? ' · 标题已截断' : ''}
          </Text>
          <Text testID={`office:workbook-header-title:${col}`} style={[styles.headerTitle, { color: colors.ink }]} numberOfLines={1}>
            {title}
          </Text>
        </View>
      );
    }
    return (
      <View
        testID="office:workbook-header-row"
        style={[
          styles.headerRow,
          {
            width: Math.max(totalWidth, gridWidth),
            height: WORKBOOK_HEADER_HEIGHT,
            backgroundColor: colors.soft,
          },
        ]}
      >
        {cells}
      </View>
    );
  };

  const renderCell = (row: number, col: number) => {
    const lookup = controller.getCell(row, col);
    const selected = selection?.kind === 'cell' && selection.row === row && selection.col === col;
    const address = `${columnLetter(col)}${row + 2}`;
    const baseStyle = [
      styles.cell,
      {
        left: WORKBOOK_ROW_NUM_WIDTH + col * WORKBOOK_COL_WIDTH,
        width: WORKBOOK_COL_WIDTH,
        borderRightColor: colors.line,
        backgroundColor: selected ? colors.soft : 'transparent',
      },
      selected && { borderColor: colors.ink, borderWidth: 1.5 },
    ];
    if (lookup.status !== 'ok') {
      if (lookup.status === 'error') {
        return (
          <Pressable
            key={`c-${row}-${col}`}
            testID={`office:workbook-cell:${row}:${col}`}
            accessibilityRole="button"
            accessibilityLabel={`单元格 ${address} 加载失败，${lookup.message}`}
            onPress={() => {
              setSelection({ kind: 'cell', row, col });
              controller.retryError(lookup.retryKey);
            }}
            style={baseStyle}
          >
            <Text
              testID={`office:workbook-cell-retry:${row}:${col}`}
              style={[styles.cellText, { color: colors.down }]}
              numberOfLines={1}
            >
              重试
            </Text>
          </Pressable>
        );
      }
      return (
        <Pressable
          key={`c-${row}-${col}`}
          testID={`office:workbook-cell:${row}:${col}`}
          accessibilityRole="button"
          accessibilityLabel={`单元格 ${address} 正在加载`}
          onPress={() => setSelection({ kind: 'cell', row, col })}
          style={baseStyle}
        >
          <Text
            testID={`office:workbook-cell-loading:${row}:${col}`}
            style={[styles.cellText, { color: colors.mut }]}
            numberOfLines={1}
          >
            …
          </Text>
        </Pressable>
      );
    }
    const cell = lookup.cell;
    const type = cell?.type ?? 'blank';
    const align =
      type === 'money' || type === 'number' || type === 'percent' || type === 'date'
        ? 'right'
        : type === 'boolean'
          ? 'center'
          : 'left';
    const display = cell ? cell.text : '';
    return (
      <Pressable
        key={`c-${row}-${col}`}
        testID={`office:workbook-cell:${row}:${col}`}
        accessibilityRole="button"
        accessibilityLabel={`单元格 ${address}${cell ? `：${display}${cell.truncated ? '（已截断）' : ''}` : ' 空白'}`}
        onPress={() => setSelection({ kind: 'cell', row, col })}
        style={baseStyle}
      >
        {cell ? (
          <Text
            testID={`office:workbook-cell-text:${row}:${col}`}
            style={[
              styles.cellText,
              { color: type === 'error' ? colors.down : colors.ink, textAlign: align },
            ]}
            numberOfLines={1}
          >
            {`${display}${cell.truncated ? '…' : ''}`}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  const renderRow = (row: number) => {
    const cells: React.ReactNode[] = [];
    for (let col = visibleColStart; col < visibleColEnd; col += 1) {
      cells.push(renderCell(row, col));
    }
    return (
      <View
        key={`r-${row}`}
        testID={`office:workbook-row:${row}`}
        style={[
          styles.dataRow,
          {
            top: headerOffset + row * WORKBOOK_ROW_HEIGHT,
            width: totalWidth,
            height: WORKBOOK_ROW_HEIGHT,
            borderBottomColor: colors.line,
          },
        ]}
      >
        <View
          testID={`office:workbook-rownum:${row}`}
          style={[
            styles.rowNumCell,
            {
              width: WORKBOOK_ROW_NUM_WIDTH,
              borderRightColor: colors.line,
              backgroundColor: colors.soft,
            },
          ]}
        >
          <Text style={[styles.rowNumText, { color: colors.mut }]}>{row + 2}</Text>
        </View>
        {cells}
      </View>
    );
  };

  const renderTotalsRow = () => {
    const cells: React.ReactNode[] = [];
    for (const col of Array.from(
      { length: Math.max(0, visibleColEnd - visibleColStart) },
      (_, offset) => visibleColStart + offset
    )) {
      const lookup = controller.getTotal(col);
      const selected = selection?.kind === 'total' && selection.col === col;
      const address = `${columnLetter(col)}${rowCount + 2}`;
      const base = [
        styles.cell,
        styles.totalCell,
        {
          left: WORKBOOK_ROW_NUM_WIDTH + col * WORKBOOK_COL_WIDTH,
          width: WORKBOOK_COL_WIDTH,
          borderRightColor: colors.line,
          backgroundColor: selected ? colors.soft : 'transparent',
        },
        selected && { borderColor: colors.ink, borderWidth: 1.5 },
      ];
      if (lookup.status === 'ok' && lookup.total) {
        const total = lookup.total;
        cells.push(
          <Pressable
            key={`t-${col}`}
            testID={`office:workbook-total:${col}`}
            accessibilityRole="button"
            accessibilityLabel={`合计 ${columnLetter(col)}${rowCount + 2} ${total.op} ${total.text}`}
            onPress={() => setSelection({ kind: 'total', col })}
            style={base}
          >
            <Text style={[styles.totalOp, { color: colors.mut }]} numberOfLines={1}>
              {total.op}
            </Text>
            <Text
              testID={`office:workbook-total-text:${col}`}
              style={[
                styles.cellText,
                {
                  color: total.type === 'error' ? colors.down : colors.ink,
                  fontWeight: '700',
                  textAlign:
                    total.type === 'money' || total.type === 'number' || total.type === 'percent' || total.type === 'date'
                      ? 'right'
                      : 'left',
                },
              ]}
              numberOfLines={1}
            >
              {total.text}
            </Text>
          </Pressable>
        );
      } else if (lookup.status === 'error') {
        cells.push(
          <Pressable
            key={`t-${col}`}
            testID={`office:workbook-total:${col}`}
            accessibilityRole="button"
            accessibilityLabel={`合计 ${address} 加载失败，点击重试`}
            onPress={() => {
              setSelection({ kind: 'total', col });
              controller.retryError(lookup.retryKey);
            }}
            style={base}
          >
            <Text
              testID={`office:workbook-total-retry:${col}`}
              style={[styles.cellText, { color: colors.down }]}
              numberOfLines={1}
            >
              重试
            </Text>
          </Pressable>
        );
      } else if (lookup.status === 'loading') {
        cells.push(
          <Pressable
            key={`t-${col}`}
            testID={`office:workbook-total:${col}`}
            accessibilityRole="button"
            accessibilityLabel={`合计 ${address} 正在加载`}
            onPress={() => setSelection({ kind: 'total', col })}
            style={base}
          >
            <Text
              testID={`office:workbook-total-loading:${col}`}
              style={[styles.cellText, { color: colors.mut }]}
              numberOfLines={1}
            >
              …
            </Text>
          </Pressable>
        );
      } else {
        cells.push(
          <Pressable
            key={`t-${col}`}
            testID={`office:workbook-total:${col}`}
            accessibilityRole="button"
            accessibilityLabel={`合计 ${address} 空白`}
            onPress={() => setSelection({ kind: 'total', col })}
            style={base}
          />
        );
      }
    }
    return (
      <View
        testID="office:workbook-totals-row"
        style={[
          styles.totalsRow,
          {
            top: headerOffset + rowCount * WORKBOOK_ROW_HEIGHT,
            width: totalWidth,
            height: WORKBOOK_TOTALS_HEIGHT,
            borderTopColor: colors.line,
            backgroundColor: colors.soft,
          },
        ]}
      >
        <View
          style={[
            styles.rowNumCell,
            styles.totalRowNum,
            {
              width: WORKBOOK_ROW_NUM_WIDTH,
              borderRightColor: colors.line,
            },
          ]}
        >
          <Text style={[styles.rowNumText, { color: colors.sec, fontWeight: '700' }]}>
            {rowCount + 2}
          </Text>
        </View>
        {cells}
      </View>
    );
  };

  const renderGrid = () => {
    const rows: React.ReactNode[] = [];
    for (let row = visibleRowStart; row < visibleRowEnd; row += 1) rows.push(renderRow(row));
    const anyTitleTruncated = snap.columns.some((column) => column.titleTruncated === true);
    const errorKeys = Object.keys(snap.chunkErrors);
    const sheet = snap.sheets[snap.sheetIndex];
    const contentWidth = Math.max(totalWidth, gridWidth);
    const contentHeight = Math.max(bodyContentHeight, verticalViewportHeight);
    return (
      <View style={styles.readyBody}>
        <View
          style={[
            styles.sheetInfoBar,
            { borderBottomColor: colors.line, backgroundColor: colors.surface },
          ]}
        >
          <Text
            testID="office:workbook-reader:sheet-name"
            style={[styles.sheetInfoName, { color: colors.ink }]}
            numberOfLines={1}
          >
            {sheet?.name ?? ''}
          </Text>
          <Text style={[styles.sheetInfoMeta, { color: colors.mut }]}>
            {`${rowCount} 行 × ${columnCount} 列`}
          </Text>
          {snap.autoFilter ? (
            <Text
              testID="office:workbook-reader:autofilter-note"
              style={[styles.sheetInfoMeta, { color: colors.mut }]}
            >
              原件含自动筛选（只读，不提供筛选操作）
            </Text>
          ) : null}
          {anyTitleTruncated ? (
            <Text
              testID="office:workbook-reader:title-truncated"
              style={[styles.sheetInfoMeta, { color: colors.warn }]}
            >
              部分列标题已截断，下载原件查看完整标题
            </Text>
          ) : null}
          {errorKeys.length > 0 ? (
            <View style={styles.errorBanner}>
              <Text
                testID="office:workbook-reader:partial-error"
                style={[styles.sheetInfoMeta, { color: colors.warn }]}
              >
                {`部分区域加载失败（${errorKeys.length}），已保留其余内容。`}
              </Text>
              <Pressable
                testID="office:workbook-reader:retry-errors"
                accessibilityRole="button"
                accessibilityLabel="重试全部失败区域"
                onPress={() => controller.retryVisibleErrors()}
                style={[styles.smallChip, { backgroundColor: colors.soft }]}
              >
                <Text style={[styles.smallChipText, { color: colors.ink }]}>全部重试</Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        <View style={styles.gridWrap} onLayout={onGridLayout}>
          <ScrollView
            ref={horizontalRef as never}
            testID="office:workbook-grid-horizontal"
            horizontal
            style={styles.horizontalScroll}
            onScroll={handleHorizontalScroll}
            scrollEventThrottle={16}
            showsHorizontalScrollIndicator
            accessibilityLabel="工作表横向滚动区域"
          >
            <View style={{ width: contentWidth, height: gridHeight }}>
              {freezeHeader ? renderHeaderRow() : null}
              <ScrollView
                ref={verticalRef as never}
                testID="office:workbook-grid-vertical"
                style={{ height: verticalViewportHeight, width: contentWidth }}
                contentContainerStyle={{ width: contentWidth, height: contentHeight }}
                onScroll={handleVerticalScroll}
                scrollEventThrottle={16}
                showsVerticalScrollIndicator
                nestedScrollEnabled
                accessibilityLabel="工作表数据区域"
              >
                <View style={{ width: contentWidth, height: contentHeight }}>
                  {!freezeHeader ? renderHeaderRow() : null}
                  {rows}
                  {hasTotals ? renderTotalsRow() : null}
                  {rowCount === 0 ? (
                    <Text
                      testID="office:workbook-reader:empty"
                      style={[
                        styles.emptyText,
                        { color: colors.mut, left: WORKBOOK_ROW_NUM_WIDTH + 16, top: headerOffset + 18 },
                      ]}
                    >
                      该工作表暂无数据行
                    </Text>
                  ) : null}
                </View>
              </ScrollView>
            </View>
          </ScrollView>
        </View>

        {snap.sheets.length > 1 ? (
          <ScrollView
            testID="office:workbook-reader:sheet-tabs"
            horizontal
            showsHorizontalScrollIndicator={false}
            style={[styles.sheetTabs, { borderTopColor: colors.line, backgroundColor: colors.surface }]}
            contentContainerStyle={[
              styles.sheetTabsContent,
              { paddingBottom: Math.max(6, insets.bottom + 4) },
            ]}
            accessibilityLabel="工作表列表"
          >
            {snap.sheets.map((item) => {
              const active = item.sheetIndex === snap.sheetIndex;
              return (
                <Pressable
                  key={item.sheetIndex}
                  testID={`office:workbook-reader:sheet-tab:${item.sheetIndex}`}
                  accessibilityRole="button"
                  accessibilityLabel={`工作表 ${item.name}`}
                  accessibilityState={{ selected: active }}
                  // eslint-disable-next-line react-hooks/refs
                  onPress={() => selectSheet(item.sheetIndex)}
                  style={[
                    styles.sheetTab,
                    active
                      ? { backgroundColor: colors.ink }
                      : { backgroundColor: colors.soft },
                  ]}
                >
                  <Text
                    style={[styles.sheetTabText, { color: active ? colors.on : colors.sec }]}
                    numberOfLines={1}
                  >
                    {item.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>
    );
  };

  const renderDetail = () => {
    if (!selection || !ready) return null;
    const note = detailNote;
    return (
      <View
        testID="office:workbook-reader:detail"
        style={[
          styles.detail,
          {
            borderTopColor: colors.line,
            backgroundColor: colors.surface,
            maxHeight: narrow ? 160 : 190,
            paddingBottom: Math.max(10, insets.bottom + 8),
          },
        ]}
      >
        <View style={styles.detailHead}>
          <Text testID="office:workbook-reader:detail-address" style={[styles.detailAddress, { color: colors.ink }]}>
            {detailAddress}
          </Text>
          <Text testID="office:workbook-reader:detail-type" style={[styles.detailType, { color: colors.sec }]}>
            {typeLabel(detailType)}
          </Text>
          {detailOp && selection.kind === 'total' ? (
            <Text testID="office:workbook-reader:detail-op" style={[styles.detailOp, { color: colors.mut }]}>
              {`汇总 ${detailOp}`}
            </Text>
          ) : null}
          {detailLookupOk && !detailBlank ? (
            <Pressable
              testID="office:workbook-reader:copy"
              accessibilityRole="button"
              accessibilityLabel="复制单元格文本"
              // eslint-disable-next-line react-hooks/refs
              onPress={() => void handleCopy(detailCopyText)}
              style={[styles.smallChip, { backgroundColor: colors.soft }]}
            >
              <Text style={[styles.smallChipText, { color: colors.ink }]}>复制</Text>
            </Pressable>
          ) : null}
          {copyNotice ? (
            <Text testID="office:workbook-reader:copy-notice" style={[styles.detailNote, { color: colors.up }]}>
              {copyNotice}
            </Text>
          ) : null}
          <Pressable
            testID="office:workbook-reader:detail-close"
            accessibilityRole="button"
            accessibilityLabel="关闭单元格详情"
            onPress={() => setSelection(null)}
            style={[styles.detailClose, { backgroundColor: colors.soft }]}
          >
            <V9Icon name="close" size={12} color={colors.ink} />
          </Pressable>
        </View>
        <ScrollView style={styles.detailScroll} nestedScrollEnabled>
          <Text
            testID="office:workbook-reader:detail-text"
            selectable
            style={[styles.detailText, { color: colors.ink }]}
          >
            {detailText}
          </Text>
          <Text
            testID="office:workbook-reader:detail-value"
            style={[styles.detailValue, { color: colors.mut }]}
          >
            {`原值：${detailValue}`}
          </Text>
          {detailTitleTruncated ? (
            <Text
              testID="office:workbook-reader:detail-title-truncated"
              style={[styles.detailNote, { color: colors.warn }]}
            >
              该列标题已截断，下载原件查看完整标题。
            </Text>
          ) : null}
          {detailTruncated ? (
            <Text
              testID="office:workbook-reader:detail-truncated"
              style={[styles.detailNote, { color: colors.warn }]}
            >
              {note}
            </Text>
          ) : null}
          {!detailTruncated && note ? (
            <Text style={[styles.detailNote, { color: colors.mut }]}>{note}</Text>
          ) : null}
          {detailRetryKey ? (
            <Pressable
              testID="office:workbook-reader:detail-retry"
              accessibilityRole="button"
              accessibilityLabel="重试加载该区域"
              onPress={() => controller.retryError(detailRetryKey as string)}
              style={[styles.smallChip, { backgroundColor: colors.soft, alignSelf: 'flex-start' }]}
            >
              <Text style={[styles.smallChipText, { color: colors.ink }]}>重试加载</Text>
            </Pressable>
          ) : null}
          {detailTruncated || detailTitleTruncated ? (
            <Pressable
              testID="office:workbook-reader:detail-download"
              accessibilityRole="button"
              accessibilityLabel="下载原件查看完整内容"
              onPress={() => void handleDownload()}
              style={[styles.smallChip, { backgroundColor: colors.soft, alignSelf: 'flex-start' }]}
            >
              <Text style={[styles.smallChipText, { color: colors.ink }]}>下载原件</Text>
            </Pressable>
          ) : null}
        </ScrollView>
      </View>
    );
  };

  const canUseMenu =
    snap.phase !== 'fatal' &&
    (Boolean(request.onDownload) || Boolean(request.onRequestSave) || ready);

  const showStateBox = snap.phase !== 'ready';

  return (
    <View
      testID="office:workbook-reader"
      accessibilityViewIsModal={!embedded}
      style={[embedded ? styles.embedded : styles.overlay, { backgroundColor: colors.bg }]}
    >
      <View
        style={[
          styles.topBar,
          {
            paddingTop: embedded ? 0 : Math.max(8, insets.top + 6),
            backgroundColor: colors.surface,
            borderBottomColor: colors.line,
          },
        ]}
      >
        {embedded ? null : (
          <Pressable
            testID="office:workbook-reader:back"
            accessibilityRole="button"
            accessibilityLabel="返回"
            onPress={onClose}
            style={[styles.iconButton, { backgroundColor: colors.soft }]}
          >
            <View style={styles.backIcon}>
              <V9Icon name="chevron" size={18} color={colors.ink} />
            </View>
          </Pressable>
        )}
        {embedded ? (
          <View style={styles.titleSpacer} />
        ) : (
          <Text
            testID="office:workbook-reader:title"
            style={[styles.title, { color: colors.ink }]}
            numberOfLines={1}
          >
            {request.file.name}
          </Text>
        )}
        <View style={[styles.readonlyBadge, { backgroundColor: colors.soft }]}>
          <Text testID="office:workbook-reader:readonly" style={[styles.readonlyText, { color: colors.sec }]}>
            只读
          </Text>
        </View>
        {canUseMenu ? (
          <Pressable
            testID="office:workbook-reader:more"
            accessibilityRole="button"
            accessibilityLabel="更多操作"
            accessibilityState={{ expanded: menuOpen }}
            onPress={() => setMenuOpen(!menuOpen)}
            style={[styles.iconButton, { backgroundColor: colors.soft }]}
          >
            <V9Icon name="more" size={16} color={colors.ink} />
          </Pressable>
        ) : null}
      </View>

      <View style={styles.body}>
        {showStateBox ? renderStateBox() : renderGrid()}
      </View>

      {!showStateBox ? renderDetail() : null}

      {menuOpen && canUseMenu ? (
        <>
          <Pressable
            testID="office:workbook-reader:menu-scrim"
            accessibilityRole="button"
            accessibilityLabel="关闭更多操作"
            onPress={() => setMenuOpen(false)}
            style={styles.menuScrim}
          />
          <View
            testID="office:workbook-reader:menu"
            style={[
              styles.menu,
              {
                top: embedded ? 46 : Math.max(52, insets.top + 50),
                backgroundColor: colors.surface,
                borderColor: colors.line,
              },
            ]}
          >
            <Pressable
              testID="office:workbook-reader:menu-download"
              accessibilityRole="button"
              accessibilityLabel="下载原件"
              onPress={() => void handleDownload()}
              style={styles.menuItem}
            >
              <Text style={[styles.menuText, { color: colors.ink }]}>下载原件</Text>
            </Pressable>
            {ready && request.onRequestSave ? (
              <Pressable
                testID="office:workbook-reader:menu-save"
                accessibilityRole="button"
                accessibilityLabel="另存到工作区"
                onPress={handleSave}
                style={styles.menuItem}
              >
                <Text style={[styles.menuText, { color: colors.ink }]}>另存到工作区</Text>
              </Pressable>
            ) : null}
            {ready ? (
              <Pressable
                testID="office:workbook-reader:menu-low-memory"
                accessibilityRole="button"
                accessibilityLabel="低内存模式"
                accessibilityState={{ checked: snap.lowMemory }}
                onPress={() => controller.setLowMemory(!snap.lowMemory)}
                style={styles.menuItem}
              >
                <Text style={[styles.menuText, { color: colors.ink }]}>
                  {`低内存模式：${snap.lowMemory ? '开' : '关'}`}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </>
      ) : null}
    </View>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  overlay: {
    ...FILL,
    zIndex: 60,
  },
  embedded: {
    flex: 1,
    minHeight: 0,
  },
  titleSpacer: {
    flex: 1,
    minWidth: 0,
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 10,
    borderBottomWidth: 1,
  },
  iconButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backIcon: {
    transform: [{ rotate: '180deg' }],
  },
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: 15,
    fontWeight: '600',
  },
  readonlyBadge: {
    minHeight: 24,
    paddingHorizontal: 8,
    borderRadius: V9_RADII.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  readonlyText: {
    fontSize: 10.5,
    fontWeight: '600',
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    gap: 10,
  },
  stateTitle: {
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
  },
  stateText: {
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
  stateActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 8,
    marginTop: 8,
  },
  primaryButton: {
    minHeight: 36,
    paddingHorizontal: 16,
    borderRadius: V9_RADII.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButton: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: V9_RADII.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: {
    fontSize: 12,
    fontWeight: '600',
  },
  readyBody: {
    flex: 1,
    minHeight: 0,
  },
  sheetInfoBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  sheetInfoName: {
    fontSize: 12,
    fontWeight: '700',
  },
  sheetInfoMeta: {
    fontSize: 10.5,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  smallChip: {
    minHeight: 26,
    paddingHorizontal: 9,
    borderRadius: V9_RADII.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  smallChipText: {
    fontSize: 10.5,
    fontWeight: '600',
  },
  gridWrap: {
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
  },
  horizontalScroll: {
    flex: 1,
  },
  headerRow: {
    position: 'relative',
  },
  headerCell: {
    position: 'absolute',
    top: 0,
    height: WORKBOOK_HEADER_HEIGHT,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    paddingHorizontal: 8,
    justifyContent: 'center',
  },
  cornerCell: {
    left: 0,
    width: WORKBOOK_ROW_NUM_WIDTH,
    alignItems: 'center',
  },
  headerLetter: {
    fontSize: 9.5,
    fontWeight: '600',
  },
  headerTitle: {
    fontSize: 11.5,
    fontWeight: '700',
    marginTop: 1,
  },
  dataRow: {
    position: 'absolute',
    left: 0,
    borderBottomWidth: 1,
  },
  rowNumCell: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRightWidth: 1,
  },
  rowNumText: {
    fontSize: 10.5,
  },
  cell: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    borderRightWidth: 1,
    paddingHorizontal: 8,
    justifyContent: 'center',
  },
  cellText: {
    fontSize: 12,
    lineHeight: 16,
  },
  totalsRow: {
    position: 'absolute',
    left: 0,
    borderTopWidth: 1,
  },
  totalRowNum: {
    backgroundColor: 'transparent',
  },
  totalCell: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 4,
  },
  totalOp: {
    fontSize: 9,
    fontWeight: '700',
  },
  emptyText: {
    position: 'absolute',
    fontSize: 12,
  },
  sheetTabs: {
    borderTopWidth: 1,
    maxHeight: 46,
  },
  sheetTabsContent: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 6,
    alignItems: 'center',
  },
  sheetTab: {
    minHeight: 30,
    paddingHorizontal: 12,
    borderRadius: V9_RADII.pill,
    alignItems: 'center',
    justifyContent: 'center',
    maxWidth: 180,
  },
  sheetTabText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  detail: {
    borderTopWidth: 1,
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 10,
    maxHeight: 190,
  },
  detailHead: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  detailAddress: {
    fontSize: 12,
    fontWeight: '700',
  },
  detailType: {
    fontSize: 11,
    fontWeight: '600',
  },
  detailOp: {
    fontSize: 10.5,
  },
  detailClose: {
    marginLeft: 'auto',
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailScroll: {
    maxHeight: 130,
    marginTop: 4,
  },
  detailText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  detailValue: {
    fontSize: 10.5,
    marginTop: 2,
  },
  detailNote: {
    fontSize: 10.5,
    lineHeight: 15,
    marginTop: 4,
  },
  menuScrim: {
    ...FILL,
    zIndex: 70,
    backgroundColor: 'rgba(21,23,21,.28)',
  },
  menu: {
    position: 'absolute',
    right: 12,
    zIndex: 71,
    minWidth: 178,
    borderRadius: 14,
    borderWidth: 1,
    paddingVertical: 6,
    elevation: 8,
  },
  menuItem: {
    minHeight: 38,
    paddingHorizontal: 14,
    justifyContent: 'center',
  },
  menuText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
});
