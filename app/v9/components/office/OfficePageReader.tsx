/**
 * 阶段 6B+3：内置 DOCX 分页阅读器（聊天交付卡与任务中心共用的唯一实现）。
 *
 * 由 V9Provider 统一挂载（每张卡片只负责把文件身份与下载/另存动作交给 openOfficeReader），
 * 不直接 fetch：数据与资源管理都在 reader-controller.ts / V9OfficeSource。
 */
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  Image,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ViewStyle,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import { V9Icon } from '../../assets/icons';
import type {
  V9OfficeReaderRequest,
  V9OfficePagePreviewBox,
} from '../../backend/types';
import { V9_RADII, type V9Colors, type V9ThemeMode } from '../../theme';
import {
  OfficePageReaderController,
  detectLowMemoryDevice,
} from './reader-controller';

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const PAGE_GAP = 16;
const PAGE_PADDING_TOP = 16;
const PAGE_PADDING_X = 16;
const PAGE_MAX_WIDTH = 880;

function pct(value: number): `${number}%` {
  return `${Math.max(0, Math.min(100, value))}%`;
}

function createPinchResponder(controller: OfficePageReaderController) {
  let pinch: { distance: number; zoom: number } | null = null;
  return PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (event) =>
      (event.nativeEvent.touches?.length ?? 0) === 2,
    onPanResponderGrant: (event) => {
      const touches = event.nativeEvent.touches;
      if (touches && touches.length === 2) {
        pinch = {
          distance: touchDistance(touches as unknown as { pageX?: number; pageY?: number }[]),
          zoom: controller.getSnapshot().zoom,
        };
      }
    },
    onPanResponderMove: (event) => {
      const touches = event.nativeEvent.touches;
      const start = pinch;
      if (!touches || touches.length !== 2 || !start || start.distance <= 0) return;
      const distance = touchDistance(
        touches as unknown as { pageX?: number; pageY?: number }[]
      );
      if (distance > 0) controller.setZoom(start.zoom * (distance / start.distance));
    },
    onPanResponderRelease: () => {
      pinch = null;
    },
    onPanResponderTerminate: () => {
      pinch = null;
    },
  });
}

function touchDistance(touches: readonly { pageX?: number; pageY?: number }[]): number {
  if (!touches || touches.length < 2) return 0;
  const dx = (touches[0].pageX ?? 0) - (touches[1].pageX ?? 0);
  const dy = (touches[0].pageY ?? 0) - (touches[1].pageY ?? 0);
  return Math.sqrt(dx * dx + dy * dy);
}

function truncationText(truncated: boolean): string {
  return truncated ? '摘要已截断，仅显示部分正文；下载原件可查看完整内容。' : '';
}

export function OfficePageReader({
  request,
  colors,
  resolvedTheme,
  onClose,
  onToast,
  embedded = false,
  containerWidth,
}: {
  request: V9OfficeReaderRequest;
  colors: V9Colors;
  resolvedTheme: V9ThemeMode;
  onClose: () => void;
  onToast?: (message: string) => void;
  /** 嵌入桌面右侧面板：不再占满窗口、不出返回按钮，由宿主头部负责关闭。 */
  embedded?: boolean;
  /**
   * 宿主给定的可用宽度（桌面面板实际只有几百像素，比窗口窄很多）。
   * onLayout 首帧不一定送达，窄容器下会退回窗口宽度，页面按 880 渲染后只能看到左侧一角；
   * 有值时以宿主宽度为准。
   */
  containerWidth?: number;
}) {
  const controller = useMemo(
    () =>
      new OfficePageReaderController({
        source: request.source,
        taskId: request.taskId,
        fileId: request.fileId,
        summary: request.summary,
        capability: request.capability,
        // 6D2B：按文件格式（docx / pdf）判定分页能力可用性。
        format: request.file?.format,
        lowMemory: request.lowMemory ?? detectLowMemoryDevice(),
      }),
    [request]
  );
  const snap = React.useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    controller.start();
    return () => controller.dispose();
  }, [controller]);

  // 后台暂停：停止轮询与本地请求；回前台先 GET 对账。
  useEffect(() => {
    if (Platform.OS === 'web') {
      if (typeof document === 'undefined') return;
      const onVisibility = () => {
        if (document.hidden) controller.handleBackground();
        else void controller.handleForeground();
      };
      document.addEventListener('visibilitychange', onVisibility);
      return () => document.removeEventListener('visibilitychange', onVisibility);
    }
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background' || state === 'inactive') controller.handleBackground();
      else if (state === 'active') void controller.handleForeground();
    });
    return () => subscription.remove();
  }, [controller]);

  // 原生系统返回：按层级先关搜索/菜单/摘要，再退出阅读器。
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      const current = controller.getSnapshot();
      if (current.searchOpen) {
        controller.closeSearch();
        return true;
      }
      if (current.menuOpen) {
        controller.setMenuOpen(false);
        return true;
      }
      if (current.summaryMode) {
        controller.setSummaryMode(false);
        return true;
      }
      onClose();
      return true;
    });
    return () => subscription.remove();
  }, [controller, onClose]);

  // Web 键盘：Esc 分层关闭；翻页键不抢输入框。
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as (HTMLElement & { isContentEditable?: boolean }) | null;
      const tag = target?.tagName ? target.tagName.toLowerCase() : '';
      const editing =
        tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable === true;
      const current = controller.getSnapshot();
      if (event.key === 'Escape') {
        if (editing) {
          event.preventDefault();
          controller.closeSearch();
          return;
        }
        if (current.searchOpen) {
          event.preventDefault();
          controller.closeSearch();
          return;
        }
        if (current.menuOpen) {
          event.preventDefault();
          controller.setMenuOpen(false);
          return;
        }
        if (current.summaryMode) {
          event.preventDefault();
          controller.setSummaryMode(false);
          return;
        }
        event.preventDefault();
        onClose();
        return;
      }
      if (editing) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (current.phase !== 'ready' || current.summaryMode) return;
      if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        event.preventDefault();
        controller.nextPage();
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault();
        controller.prevPage();
      } else if (event.key === 'Home') {
        event.preventDefault();
        controller.jumpToPage(1);
      } else if (event.key === 'End') {
        event.preventDefault();
        controller.jumpToPage(current.pageCount);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [controller, onClose]);

  const insets = useContext(SafeAreaInsetsContext) ?? ZERO_INSETS;
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const [bodySize, setBodySize] = useState<{
    width: number; height: number; windowWidth: number; windowHeight: number;
  } | null>(null);
  const measured = bodySize?.windowWidth === windowWidth && bodySize.windowHeight === windowHeight
    ? bodySize : null;
  const viewportWidth = containerWidth && containerWidth > 0
    ? containerWidth
    : measured?.width || windowWidth || 390;
  const viewportHeight = measured?.height || windowHeight || 640;
  const narrow = viewportWidth < 560;
  const dark = resolvedTheme === 'dark';
  const neutralBg = dark ? '#121416' : '#e9ecef';
  const barBg = dark ? '#1c1f22' : '#f6f7f8';
  const basePageWidth = Math.max(120, Math.min(viewportWidth - PAGE_PADDING_X * 2, PAGE_MAX_WIDTH));
  const pageWidth = Math.max(120, basePageWidth * snap.zoom);
  const contentWidth = Math.max(viewportWidth, pageWidth + PAGE_PADDING_X * 2);
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);
  const searchInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const [jumpText, setJumpText] = useState('');

  const pageCount = snap.pageCount;
  const ratios = useMemo(() => {
    if (pageCount < 1) return [] as number[];
    return Array.from({ length: pageCount }, (_, index) => {
      const meta = snap.pages[index];
      const ratio = meta?.aspectRatio ?? snap.pageRatios[index];
      return ratio && Number.isFinite(ratio) && ratio > 0 ? ratio : 0.7071;
    });
  }, [pageCount, snap.pages, snap.pageRatios]);

  const metrics = useMemo(() => {
    const heights = ratios.map((ratio) => pageWidth / ratio);
    const offsets: number[] = [];
    let total = 0;
    for (let index = 0; index < heights.length; index += 1) {
      offsets.push(total);
      total += heights[index] + PAGE_GAP;
    }
    return { heights, offsets, totalHeight: total };
  }, [ratios, pageWidth]);

  const scrollToPage = useCallback(
    (page: number) => {
      const index = Math.min(Math.max(0, page - 1), Math.max(0, metrics.offsets.length - 1));
      const y = PAGE_PADDING_TOP + (metrics.offsets[index] ?? 0);
      try {
        const target = scrollRef.current as unknown as {
          scrollTo?: (options: { y: number; animated?: boolean }) => void;
        } | null;
        target?.scrollTo?.({ y, animated: false });
      } catch {
        /* 测试环境或未挂载 */
      }
    },
    [metrics]
  );

  // 翻页/跳转/搜索结果定位：滚动到目标页。
  useEffect(() => {
    if (snap.phase !== 'ready' || snap.summaryMode) return;
    if (snap.scrollTargetPage) scrollToPage(snap.scrollTargetPage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap.navToken]);

  // 旋转/宽度变化：保持当前页阅读位置。
  const previousViewportWidth = useRef(viewportWidth);
  useEffect(() => {
    if (previousViewportWidth.current === viewportWidth) return;
    previousViewportWidth.current = viewportWidth;
    if (controller.getSnapshot().phase === 'ready' && !controller.getSnapshot().summaryMode) {
      scrollToPage(controller.getSnapshot().currentPage);
    }
  }, [viewportWidth, scrollToPage, controller]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (controller.getSnapshot().phase !== 'ready' || controller.getSnapshot().summaryMode) return;
      if (controller.getSnapshot().pageCount < 1) return;
      const y = event.nativeEvent.contentOffset?.y ?? 0;
      const yRel = Math.max(0, y - PAGE_PADDING_TOP);
      const anchorHeight = Math.min(viewportHeight * 0.35, (metrics.heights[0] ?? 600) * 0.5);
      const anchor = yRel + Math.max(24, anchorHeight);
      let page = 1;
      for (let index = 0; index < metrics.offsets.length; index += 1) {
        if (metrics.offsets[index] <= anchor) page = index + 1;
        else break;
      }
      if (page !== controller.getSnapshot().currentPage) {
        controller.setCurrentPageFromScroll(page);
      }
    },
    [controller, metrics, viewportHeight]
  );

  const panResponder = useMemo(() => createPinchResponder(controller), [controller]);

  // 搜索面板打开时聚焦输入框。
  useEffect(() => {
    if (snap.searchOpen) {
      const timer = setTimeout(() => {
        try {
          searchInputRef.current?.focus();
        } catch {
          /* ignore */
        }
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [snap.searchOpen]);

  const handleDownload = useCallback(async () => {
    controller.setMenuOpen(false);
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
    }
  }, [controller, onToast, request]);

  const handleSave = useCallback(() => {
    controller.setMenuOpen(false);
    if (!request.onRequestSave) return;
    request.onRequestSave();
    // 嵌入面板时另存不关闭宿主：用户还要在面板里的输入条继续改名。
    if (!embedded) onClose();
  }, [controller, embedded, onClose, request]);

  const handleJump = useCallback(() => {
    const value = parseInt(jumpText.trim(), 10);
    if (Number.isFinite(value)) controller.jumpToPage(value);
    setJumpText('');
  }, [controller, jumpText]);

  const onBodyLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) setBodySize({ width, height, windowWidth, windowHeight });
  }, [windowWidth, windowHeight]);

  const phase = snap.phase;
  const ready = phase === 'ready';
  const searchCapable = request.capability?.search === true;
  const searchEnabled = ready && snap.canSearch;
  const summary = request.summary;
  const summaryUsable = request.capability?.usable === true && phase !== 'unsupported';
  const paperShadow: ViewStyle = Platform.select({
    web: { boxShadow: '0 1px 3px rgba(0,0,0,0.12), 0 6px 18px rgba(0,0,0,0.08)' } as unknown as ViewStyle,
    default: {
      shadowColor: '#000000',
      shadowOpacity: 0.14,
      shadowRadius: 8,
      shadowOffset: { width: 0, height: 2 },
      elevation: 2,
    },
  }) as ViewStyle;

  const currentIndex = Math.min(Math.max(0, snap.currentPage - 1), Math.max(0, pageCount - 1));
  const windowStart = Math.max(0, currentIndex - 2);
  const windowEnd = Math.min(Math.max(0, pageCount - 1), currentIndex + 2);
  const topSpacer = windowStart > 0 ? metrics.offsets[windowStart] ?? 0 : 0;
  const bottomSpacer =
    pageCount > 0 && windowEnd < pageCount - 1
      ? Math.max(
          0,
          metrics.totalHeight - ((metrics.offsets[windowEnd] ?? 0) + (metrics.heights[windowEnd] ?? 0) + PAGE_GAP)
        )
      : 0;

  const visiblePages: number[] = [];
  if (ready && pageCount > 0) {
    for (let page = windowStart + 1; page <= windowEnd + 1; page += 1) visiblePages.push(page);
  }

  const renderPage = (page: number) => {
    const index = page - 1;
    const height = metrics.heights[index] ?? pageWidth / 0.7071;
    const image = snap.images[page];
    const error = snap.pageErrors[page];
    const loading = snap.pageLoading[page] === true;
    const meta = snap.pages[index];
    const highlight = snap.highlight && snap.highlight.page === page ? snap.highlight.boxes : [];
    return (
      <View
        key={`page-${page}`}
        style={[styles.pageSlot, { width: pageWidth, height, marginBottom: PAGE_GAP }]}
      >
        <View
          testID={`office:reader:page:${page}`}
          style={[styles.paper, paperShadow, { width: pageWidth, height }]}
        >
          {image ? (
            <>
              <Image
                testID={`office:reader:page-image:${page}`}
                source={{ uri: image.uri }}
                style={styles.pageImage}
                resizeMode="contain"
                accessibilityLabel={`第 ${page} 页`}
              />
              {highlight.length > 0 && meta
                ? highlight.map((box: V9OfficePagePreviewBox, boxIndex: number) => {
                    const left = (box.x / meta.widthPt) * 100;
                    const width = (box.width / meta.widthPt) * 100;
                    const top = ((meta.heightPt - (box.y + box.height)) / meta.heightPt) * 100;
                    const boxHeight = (box.height / meta.heightPt) * 100;
                    return (
                      <View
                        key={`hit-${boxIndex}`}
                        testID={`office:reader:hit-box:${page}:${boxIndex}`}
                        pointerEvents="none"
                        style={[
                          styles.hitBox,
                          {
                            left: pct(left),
                            top: pct(top),
                            width: pct(width),
                            height: pct(boxHeight),
                          },
                        ]}
                      />
                    );
                  })
                : null}
            </>
          ) : error ? (
            <View testID={`office:reader:page-error:${page}`} style={styles.pagePlaceholder}>
              <Text style={[styles.placeholderText, { color: '#7a7f85' }]}>{error}</Text>
              <Pressable
                testID={`office:reader:page-retry:${page}`}
                accessibilityRole="button"
                accessibilityLabel={`重试加载第 ${page} 页`}
                onPress={() => controller.retryPage(page)}
                style={styles.pageRetryButton}
              >
                <Text style={styles.pageRetryText}>重试</Text>
              </Pressable>
            </View>
          ) : (
            <View testID={`office:reader:page-placeholder:${page}`} style={styles.pagePlaceholder}>
              {loading ? (
                <ActivityIndicator size="small" color="#8a8f96" />
              ) : null}
              <Text style={[styles.placeholderText, { color: '#9aa0a6' }]}>
                {loading ? `正在加载第 ${page} 页…` : `第 ${page} 页`}
              </Text>
            </View>
          )}
        </View>
      </View>
    );
  };

  const renderPreparing = () => (
    <View testID="office:reader:preparing" style={styles.centerBox}>
      <ActivityIndicator color={colors.sec} />
      <Text
        testID="office:reader:status"
        accessibilityLiveRegion="polite"
        style={[styles.stateTitle, { color: colors.ink }]}
      >
        正在准备分页预览…
      </Text>
      <Text style={[styles.stateText, { color: colors.mut }]}>
        首次排版可能需要数秒，请稍候。
      </Text>
      {snap.preparingLong ? (
        <Text testID="office:reader:preparing-long" style={[styles.stateText, { color: colors.warn }]}>
          首次排版较慢，可继续等待，或返回查看内容摘要。
        </Text>
      ) : null}
      <View style={styles.stateActions}>
        {summary ? (
          <Pressable
            testID="office:reader:preparing-summary"
            accessibilityRole="button"
            accessibilityLabel="返回内容摘要"
            onPress={() => controller.setSummaryMode(true)}
            style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
          >
            <Text style={[styles.buttonText, { color: colors.ink }]}>查看摘要</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="office:reader:preparing-back"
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

  const renderDegraded = () => (
    <View testID="office:reader:degraded" style={styles.centerBox}>
      <Text
        testID="office:reader:status"
        accessibilityLiveRegion="polite"
        style={[styles.stateTitle, { color: colors.ink }]}
      >
        {snap.message ?? '当前无法分页阅读'}
      </Text>
      {snap.reason && snap.reason !== 'capability_unavailable' ? (
        <Text style={[styles.stateText, { color: colors.mut }]}>
          {`原因：${snap.reason}`}
        </Text>
      ) : null}
      <View style={styles.stateActions}>
        {snap.canRetry && !snap.fatal ? (
          <Pressable
            testID="office:reader:retry"
            accessibilityRole="button"
            accessibilityLabel="重试准备分页预览"
            onPress={() => controller.retry()}
            style={[styles.primaryButton, { backgroundColor: colors.ink }]}
          >
            <Text style={[styles.buttonText, { color: colors.on }]}>重试</Text>
          </Pressable>
        ) : null}
        {summary ? (
          <Pressable
            testID="office:reader:back-summary"
            accessibilityRole="button"
            accessibilityLabel="返回内容摘要"
            onPress={() => controller.setSummaryMode(true)}
            style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
          >
            <Text style={[styles.buttonText, { color: colors.ink }]}>查看摘要</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="office:reader:degraded-download"
          accessibilityRole="button"
          accessibilityLabel="下载原件"
          onPress={() => void handleDownload()}
          style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
        >
          <Text style={[styles.buttonText, { color: colors.ink }]}>下载原件</Text>
        </Pressable>
        {snap.fatal ? (
          <Pressable
            testID="office:reader:degraded-back"
            accessibilityRole="button"
            accessibilityLabel="返回"
            onPress={onClose}
            style={[styles.secondaryButton, { backgroundColor: colors.soft }]}
          >
            <Text style={[styles.buttonText, { color: colors.ink }]}>返回</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );

  const renderSummary = () => (
    <ScrollView
      testID="office:reader:summary"
      style={styles.flex}
      contentContainerStyle={styles.summaryContent}
    >
      <Text style={[styles.summaryHeading, { color: colors.ink }]}>内容摘要</Text>
      <Text style={[styles.summaryNote, { color: colors.mut }]}>
        {summary?.note || '内容摘要，排版以下载文件为准'}
      </Text>
      <Text
        testID="office:reader:summary-disclaimer"
        style={[styles.summaryNote, { color: colors.mut }]}
      >
        内容摘要并非逐页全文；后端不提供完整逐页文本，分页阅读或下载原件可查看完整排版。
      </Text>
      {summary?.truncated ? (
        <Text
          testID="office:reader:summary-truncated"
          style={[styles.summaryTruncated, { color: colors.warn }]}
        >
          {truncationText(true)}
        </Text>
      ) : null}
      <Text
        testID="office:reader:summary-text"
        selectable
        style={[styles.summaryText, { color: colors.ink }]}
      >
        {summary?.text ?? '摘要暂不可用，可下载原件查看。'}
      </Text>
      <View style={styles.summaryActions}>
        {summaryUsable ? (
          <Pressable
            testID="office:reader:summary-pages"
            accessibilityRole="button"
            accessibilityLabel="分页阅读"
            onPress={() => controller.setSummaryMode(false)}
            style={[styles.primaryButton, { backgroundColor: colors.ink }]}
          >
            <Text style={[styles.buttonText, { color: colors.on }]}>分页阅读</Text>
          </Pressable>
        ) : (
          <Text testID="office:reader:summary-unavailable" style={[styles.summaryNote, { color: colors.mut }]}>
            当前无法分页阅读，可下载原件查看。
          </Text>
        )}
      </View>
    </ScrollView>
  );

  const renderSearchPanel = () => (
    <View
      testID="office:reader:search-panel"
      style={[styles.searchPanel, { backgroundColor: barBg, borderBottomColor: colors.line }]}
    >
      <View style={styles.searchRow}>
        <TextInput
          ref={searchInputRef}
          testID="office:reader:search-input"
          accessibilityLabel="搜索词（1 到 64 个字符）"
          value={snap.searchQuery}
          onChangeText={(value) => controller.setSearchQuery(value)}
          placeholder="搜索文档内容（1–64 个字符）"
          placeholderTextColor={colors.mut}
          returnKeyType="search"
          style={[
            styles.searchInput,
            { color: colors.ink, borderColor: colors.line, backgroundColor: colors.surface },
          ]}
        />
        <Pressable
          testID="office:reader:search-close"
          accessibilityRole="button"
          accessibilityLabel="关闭搜索"
          onPress={() => controller.closeSearch()}
          style={[styles.iconButton, { backgroundColor: colors.soft }]}
        >
          <V9Icon name="close" size={14} color={colors.ink} />
        </Pressable>
      </View>
      {snap.searchError ? (
        <Text
          testID="office:reader:search-error"
          accessibilityLiveRegion="polite"
          style={[styles.searchMessage, { color: colors.warn }]}
        >
          {snap.searchError}
        </Text>
      ) : null}
      {snap.searchLoading ? (
        <Text
          testID="office:reader:search-loading"
          accessibilityLiveRegion="polite"
          style={[styles.searchMessage, { color: colors.mut }]}
        >
          正在搜索…
        </Text>
      ) : null}
      {!snap.searchLoading &&
      snap.searchCommittedQuery &&
      snap.searchResults.length === 0 &&
      !snap.searchError &&
      !snap.searchUnavailable ? (
        <Text testID="office:reader:search-empty" style={[styles.searchMessage, { color: colors.mut }]}>
          未找到匹配内容
        </Text>
      ) : null}
      {snap.searchResults.length > 0 ? (
        <ScrollView style={styles.searchResults} keyboardShouldPersistTaps="handled">
          {snap.searchResults.map((result) =>
            result.snippets.map((snippet, snippetIndex) => (
              <Pressable
                key={`${result.page}-${snippetIndex}`}
                testID={`office:reader:search-result:${result.page}:${snippetIndex}`}
                accessibilityRole="button"
                accessibilityLabel={`第 ${result.page} 页：${snippet.text}`}
                onPress={() => controller.selectSearchResult(result, snippet.boxes)}
                style={[styles.searchResultRow, { borderBottomColor: colors.line }]}
              >
                <Text style={[styles.searchResultPage, { color: colors.sec }]}>
                  {`第 ${result.page} 页`}
                </Text>
                <Text style={[styles.searchResultText, { color: colors.ink }]} numberOfLines={2}>
                  {snippet.text}
                </Text>
              </Pressable>
            ))
          )}
          {snap.searchNextCursor ? (
            <Pressable
              testID="office:reader:search-more"
              accessibilityRole="button"
              accessibilityLabel="加载更多搜索结果"
              disabled={snap.searchLoadingMore}
              onPress={() => controller.loadMoreSearch()}
              style={styles.searchMore}
            >
              <Text style={[styles.buttonText, { color: colors.sec }]}>
                {snap.searchLoadingMore ? '正在加载…' : '加载更多'}
              </Text>
            </Pressable>
          ) : null}
          {snap.searchTruncated && !snap.searchNextCursor ? (
            <Text style={[styles.searchMessage, { color: colors.mut }]}>
              结果较多，已显示全部可返回片段。
            </Text>
          ) : null}
        </ScrollView>
      ) : null}
    </View>
  );

  const renderPages = () => (
    <View style={styles.pagesWrap} onLayout={onBodyLayout} {...panResponder.panHandlers}>
      <ScrollView
        horizontal
        scrollEnabled={pageWidth + PAGE_PADDING_X * 2 > viewportWidth + 1}
        showsHorizontalScrollIndicator={false}
        style={styles.flex}
        contentContainerStyle={{ width: contentWidth, flexGrow: 1 }}
      >
        <ScrollView
          ref={scrollRef}
          style={[styles.flex, { width: contentWidth }]}
          contentContainerStyle={styles.pagesContent}
          onScroll={handleScroll}
          scrollEventThrottle={16}
          showsVerticalScrollIndicator
        >
          {topSpacer > 0 ? <View style={{ height: topSpacer }} /> : null}
          {visiblePages.map((page) => renderPage(page))}
          {bottomSpacer > 0 ? <View style={{ height: bottomSpacer }} /> : null}
        </ScrollView>
      </ScrollView>
    </View>
  );

  const renderBottomBar = () => {
    if (!ready || snap.summaryMode) return null;
    const canPrev = snap.currentPage > 1;
    const canNext = snap.currentPage < pageCount;
    return (
      <View
        testID="office:reader:bottom-bar"
        style={[
          styles.bottomBar,
          {
            paddingBottom: Math.max(8, insets.bottom + 6),
            backgroundColor: barBg,
            borderTopColor: colors.line,
          },
        ]}
      >
        <Pressable
          testID="office:reader:prev"
          accessibilityRole="button"
          accessibilityLabel="上一页"
          accessibilityState={{ disabled: !canPrev }}
          disabled={!canPrev}
          onPress={() => controller.prevPage()}
          style={[
            styles.navButton,
            { backgroundColor: colors.soft, opacity: canPrev ? 1 : 0.4 },
          ]}
        >
          <Text style={[styles.navButtonText, { color: colors.ink }]}>上一页</Text>
        </Pressable>
        <View style={styles.pageInfo}>
          <Text testID="office:reader:page-indicator" style={[styles.pageIndicator, { color: colors.ink }]}>
            {`${snap.currentPage} / ${pageCount}`}
          </Text>
          <TextInput
            testID="office:reader:jump-input"
            accessibilityLabel="跳转到页码"
            value={jumpText}
            onChangeText={setJumpText}
            onSubmitEditing={handleJump}
            keyboardType="number-pad"
            returnKeyType="go"
            placeholder="页"
            placeholderTextColor={colors.mut}
            style={[
              styles.jumpInput,
              { color: colors.ink, borderColor: colors.line, backgroundColor: colors.surface },
            ]}
          />
        </View>
        <Pressable
          testID="office:reader:next"
          accessibilityRole="button"
          accessibilityLabel="下一页"
          accessibilityState={{ disabled: !canNext }}
          disabled={!canNext}
          onPress={() => controller.nextPage()}
          style={[
            styles.navButton,
            { backgroundColor: colors.soft, opacity: canNext ? 1 : 0.4 },
          ]}
        >
          <Text style={[styles.navButtonText, { color: colors.ink }]}>下一页</Text>
        </Pressable>
        {!narrow || embedded ? (
          <View testID="office:reader:zoom-controls" style={styles.zoomGroup}>
            <Pressable
              testID="office:reader:fit"
              accessibilityRole="button"
              accessibilityLabel="适宽显示"
              accessibilityState={{ selected: snap.fitWidth }}
              onPress={() => controller.setFitWidth()}
              style={[
                styles.zoomButton,
                { backgroundColor: snap.fitWidth ? colors.ink : colors.soft },
              ]}
            >
              <Text style={[styles.zoomButtonText, { color: snap.fitWidth ? colors.on : colors.ink }]}>
                适宽
              </Text>
            </Pressable>
            <Pressable
              testID="office:reader:zoom-out"
              accessibilityRole="button"
              accessibilityLabel="缩小"
              onPress={() => controller.zoomOut()}
              style={[styles.zoomSquare, { backgroundColor: colors.soft }]}
            >
              <Text style={[styles.zoomSquareText, { color: colors.ink }]}>−</Text>
            </Pressable>
            <Text testID="office:reader:zoom-label" style={[styles.zoomLabel, { color: colors.sec }]}>
              {`${Math.round(snap.zoom * 100)}%`}
            </Text>
            <Pressable
              testID="office:reader:zoom-in"
              accessibilityRole="button"
              accessibilityLabel="放大"
              onPress={() => controller.zoomIn()}
              style={[styles.zoomSquare, { backgroundColor: colors.soft }]}
            >
              <Text style={[styles.zoomSquareText, { color: colors.ink }]}>+</Text>
            </Pressable>
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <View
      testID="office:reader"
      accessibilityViewIsModal={!embedded}
      style={[embedded ? styles.embedded : styles.overlay, { backgroundColor: neutralBg }]}
    >
      <View
        style={[
          styles.topBar,
          {
            paddingTop: embedded ? 0 : Math.max(8, insets.top + 6),
            backgroundColor: barBg,
            borderBottomColor: colors.line,
          },
        ]}
      >
        {embedded ? null : (
          <Pressable
            testID="office:reader:back"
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
            testID="office:reader:title"
            style={[styles.title, { color: colors.ink }]}
            numberOfLines={1}
          >
            {request.file.name}
          </Text>
        )}
        {searchCapable ? (
          <Pressable
            testID="office:reader:search-toggle"
            accessibilityRole="button"
            accessibilityLabel={
              searchEnabled ? '搜索文档' : '搜索不可用：文档暂无文本层'
            }
            accessibilityState={{ disabled: !searchEnabled, expanded: snap.searchOpen }}
            disabled={!searchEnabled}
            onPress={() => {
              if (snap.searchOpen) controller.closeSearch();
              else controller.openSearch();
            }}
            style={[
              styles.iconButton,
              { backgroundColor: colors.soft, opacity: searchEnabled ? 1 : 0.4 },
            ]}
          >
            <V9Icon name="search" size={16} color={colors.ink} />
          </Pressable>
        ) : null}
        <Pressable
          testID="office:reader:more"
          accessibilityRole="button"
          accessibilityLabel="更多操作"
          accessibilityState={{ expanded: snap.menuOpen }}
          onPress={() => controller.setMenuOpen(!snap.menuOpen)}
          style={[styles.iconButton, { backgroundColor: colors.soft }]}
        >
          <V9Icon name="more" size={16} color={colors.ink} />
        </Pressable>
      </View>

      {snap.searchOpen && searchCapable ? renderSearchPanel() : null}

      <View style={styles.body}>
        {snap.summaryMode
          ? renderSummary()
          : phase === 'preparing'
            ? renderPreparing()
            : ready
              ? renderPages()
              : renderDegraded()}
      </View>

      {renderBottomBar()}

      {snap.menuOpen ? (
        <>
          <Pressable
            testID="office:reader:menu-scrim"
            accessibilityRole="button"
            accessibilityLabel="关闭更多操作"
            onPress={() => controller.setMenuOpen(false)}
            style={styles.menuScrim}
          />
          <View
            testID="office:reader:menu"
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
              testID="office:reader:menu-summary"
              accessibilityRole="button"
              accessibilityLabel="查看内容摘要"
              onPress={() => controller.setSummaryMode(true)}
              style={styles.menuItem}
            >
              <Text style={[styles.menuText, { color: colors.ink }]}>内容摘要</Text>
            </Pressable>
            <Pressable
              testID="office:reader:menu-download"
              accessibilityRole="button"
              accessibilityLabel="下载原件"
              onPress={() => void handleDownload()}
              style={styles.menuItem}
            >
              <Text style={[styles.menuText, { color: colors.ink }]}>下载原件</Text>
            </Pressable>
            {request.onRequestSave ? (
              <Pressable
                testID="office:reader:menu-save"
                accessibilityRole="button"
                accessibilityLabel="另存到工作区"
                onPress={handleSave}
                style={styles.menuItem}
              >
                <Text style={[styles.menuText, { color: colors.ink }]}>另存到工作区</Text>
              </Pressable>
            ) : null}
            <Pressable
              testID="office:reader:menu-low-memory"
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
  flex: {
    flex: 1,
    minHeight: 0,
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
  summaryContent: {
    paddingHorizontal: 18,
    paddingVertical: 18,
    gap: 8,
  },
  summaryHeading: {
    fontSize: 16,
    fontWeight: '700',
  },
  summaryNote: {
    fontSize: 11,
    lineHeight: 16,
  },
  summaryTruncated: {
    fontSize: 11,
    lineHeight: 16,
    fontWeight: '600',
  },
  summaryText: {
    fontSize: 13,
    lineHeight: 21,
    marginTop: 4,
  },
  summaryActions: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pagesWrap: {
    flex: 1,
    minHeight: 0,
  },
  pagesContent: {
    alignItems: 'center',
    paddingTop: PAGE_PADDING_TOP,
    paddingHorizontal: PAGE_PADDING_X,
    paddingBottom: 24,
  },
  pageSlot: {
    alignItems: 'center',
  },
  paper: {
    backgroundColor: '#ffffff',
    borderRadius: 2,
    overflow: 'hidden',
  },
  pageImage: {
    width: '100%',
    height: '100%',
  },
  pagePlaceholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  placeholderText: {
    fontSize: 12,
  },
  pageRetryButton: {
    minHeight: 30,
    paddingHorizontal: 12,
    borderRadius: 9,
    backgroundColor: 'rgba(16,40,68,0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pageRetryText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#151715',
  },
  hitBox: {
    position: 'absolute',
    borderWidth: 2,
    borderColor: '#d97706',
    backgroundColor: 'rgba(245, 158, 11, 0.22)',
  },
  bottomBar: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 10,
    paddingTop: 8,
    borderTopWidth: 1,
  },
  navButton: {
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navButtonText: {
    fontSize: 11,
    fontWeight: '600',
  },
  pageInfo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pageIndicator: {
    fontSize: 12,
    fontWeight: '600',
    minWidth: 48,
    textAlign: 'center',
  },
  jumpInput: {
    width: 42,
    height: 30,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 4,
    paddingVertical: 0,
    fontSize: 12,
    textAlign: 'center',
  },
  zoomGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginLeft: 'auto',
  },
  zoomButton: {
    minHeight: 30,
    paddingHorizontal: 9,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  zoomButtonText: {
    fontSize: 11,
    fontWeight: '600',
  },
  zoomSquare: {
    width: 28,
    height: 30,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  zoomSquareText: {
    fontSize: 15,
    fontWeight: '600',
    lineHeight: 18,
  },
  zoomLabel: {
    fontSize: 11,
    minWidth: 36,
    textAlign: 'center',
  },
  searchPanel: {
    borderBottomWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 6,
    maxHeight: 240,
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  searchInput: {
    flex: 1,
    minHeight: 34,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    fontSize: 12,
  },
  searchMessage: {
    fontSize: 11,
    lineHeight: 16,
  },
  searchResults: {
    maxHeight: 150,
  },
  searchResultRow: {
    paddingVertical: 6,
    borderBottomWidth: 1,
    gap: 2,
  },
  searchResultPage: {
    fontSize: 10,
    fontWeight: '600',
  },
  searchResultText: {
    fontSize: 12,
    lineHeight: 17,
  },
  searchMore: {
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuScrim: {
    ...FILL,
    zIndex: 65,
  },
  menu: {
    position: 'absolute',
    right: 12,
    width: 204,
    zIndex: 66,
    borderRadius: 14,
    borderWidth: 1,
    paddingVertical: 4,
    shadowColor: '#000000',
    shadowOpacity: 0.16,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  menuItem: {
    minHeight: 38,
    paddingHorizontal: 14,
    alignItems: 'flex-start',
    justifyContent: 'center',
  },
  menuText: {
    fontSize: 12,
    fontWeight: '500',
  },
});
