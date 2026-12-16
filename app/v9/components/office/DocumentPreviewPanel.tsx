import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';

import { V9Icon } from '../../assets/icons';
import type {
  V9OfficePagePreviewSearch,
  V9OfficePagePreviewView,
  V9OfficePreviewView,
  V9OfficeSource,
} from '../../backend/types';
import { useV9 } from '../../V9Provider';
import type { V9DocumentPreviewRequest } from '../../desktop/document-preview-bus';
import { V9_GLASS, V9_RADII } from '../../theme';
import { V9GlassSurface } from '../primitives/GlassSurface';
import { V9DocPanelIcon } from '../primitives/DocPanelIcon';

/**
 * 桌面文档预览面板（阶段 6B+2 前端）。
 *
 * 结构：右侧停靠面板 + 分页阅读器。数据来自服务端分页预览接口：
 *   POST page-preview（准备/重试）→ GET page-preview（轮询并续租）
 *   → GET page-preview/pages/:page（按页 PNG）→ GET page-preview/search（文本搜索）
 *
 * 降级策略（接口缺失时不能让用户看到空白）：
 *   - 老服务没有分页接口 / 能力关闭 / 引擎缺失 → 切到「摘要」并说明原因；
 *   - 页图单页失败只影响该页，可单独重试；
 *   - 预览不修改原件，下载按钮始终指向完整原件。
 */

const PANEL_DEFAULT_WIDTH = 620;
const PAGE_GUTTER = 40;
const PAGE_GAP = 18;
/** 准备阶段的兜底超时：服务端排版预算 60s，客户端留出轮询与网络余量。 */
const PREPARE_TIMEOUT_MS = 120_000;
const SEARCH_DEBOUNCE_MS = 260;

const FORMAT_LABEL: Record<string, string> = {
  docx: 'Word',
  md: 'Markdown',
  csv: 'CSV',
  txt: 'TXT',
};

const REASON_TEXT: Record<string, string> = {
  office_preview_disabled: '服务端未启用分页预览',
  office_preview_unsupported: '该格式暂不支持分页预览',
  office_preview_engine_missing: '排版引擎未安装，暂时无法生成页面',
  office_preview_fonts_missing: '排版字体缺失，暂时无法生成页面',
  office_preview_engine_unhealthy: '排版引擎正忙或未正常退出，请稍后重试',
  office_preview_timeout: '排版超时，请重试',
  office_preview_cancelled: '预览准备已取消',
  office_preview_cache_corrupted: '预览缓存损坏，请重试',
  office_preview_not_prepared: '预览尚未准备好，请重试',
};

type Phase = 'loading' | 'preparing' | 'ready' | 'failed' | 'unsupported';

interface PreviewPageProps {
  officeSource: V9OfficeSource;
  taskId: string;
  fileId: string;
  version: string | null;
  page: number;
  renderWidth: number;
  renderHeight: number;
  imageWidth: number;
}

/** 单页页图：懒加载 + 单页失败重试，骨架按页面比例先把位置占住。 */
function PreviewPage({
  officeSource,
  taskId,
  fileId,
  version,
  page,
  renderWidth,
  renderHeight,
  imageWidth,
}: PreviewPageProps) {
  const { colors } = useV9();
  const [uri, setUri] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [nonce, setNonce] = useState(0);
  const supported = Boolean(officeSource.pagePreviewImage);

  useEffect(() => {
    if (!supported) return;
    let cancelled = false;
    officeSource
      .pagePreviewImage!(taskId, fileId, { page, width: imageWidth, version })
      .then((next) => {
        if (!cancelled) setUri(next);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [supported, officeSource, taskId, fileId, page, imageWidth, version, nonce]);

  const showError = failed || !supported;

  return (
    <View
      testID={`office:doc-preview-page-${page}`}
      style={[styles.pageCard, { width: renderWidth, height: renderHeight }]}
    >
      {uri ? (
        <Image
          source={{ uri }}
          resizeMode="contain"
          style={{ width: renderWidth, height: renderHeight }}
        />
      ) : (
        <View style={[styles.pageSkeleton, { borderColor: colors.line }]}>
          {showError ? (
            <>
              <V9Icon name="alert" size={18} color={colors.mut} />
              <Text style={[styles.pageFailText, { color: colors.mut }]}>第 {page} 页加载失败</Text>
              {supported ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`重试第 ${page} 页`}
                  onPress={() => {
                    setFailed(false);
                    setNonce((value) => value + 1);
                  }}
                  style={[styles.pageRetry, { borderColor: colors.line }]}
                >
                  <Text style={[styles.pageRetryText, { color: colors.ink }]}>重试</Text>
                </Pressable>
              ) : null}
            </>
          ) : (
            <Text style={[styles.pageLoadingText, { color: colors.mut }]}>
              第 {page} 页加载中…
            </Text>
          )}
        </View>
      )}
      <View style={[styles.pageBadge, { backgroundColor: 'rgba(0,0,0,.55)' }]}>
        <Text style={styles.pageBadgeText}>{page}</Text>
      </View>
    </View>
  );
}

export function DocumentPreviewPanel({
  request,
  officeSource,
  onClose,
  width,
}: {
  request: V9DocumentPreviewRequest;
  officeSource: V9OfficeSource;
  onClose: () => void;
  /** 面板宽度由桌面壳按窗口宽度算好：保证聊天列不被挤到输入框溢出。 */
  width?: number;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];

  const [tab, setTab] = useState<'pages' | 'summary'>('pages');
  const [phase, setPhase] = useState<Phase>('loading');
  const [view, setView] = useState<V9OfficePagePreviewView | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [retryable, setRetryable] = useState(false);
  const [summary, setSummary] = useState<V9OfficePreviewView | null>(null);
  const [summaryError, setSummaryError] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  // 阅读器状态
  const [bodyWidth, setBodyWidth] = useState(0);
  const [zoomPct, setZoomPct] = useState(100);
  const [visibleCount, setVisibleCount] = useState(3);
  const [currentPage, setCurrentPage] = useState(1);
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView> | null>(null);

  // 搜索状态
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [search, setSearch] = useState<V9OfficePagePreviewSearch | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);

  const { taskId, fileId, name, format, sizeLabel, mime } = request;

  const loadSummary = useCallback(async () => {
    setSummaryError(false);
    try {
      const next = await officeSource.preview(taskId, fileId);
      setSummary(next);
    } catch {
      setSummaryError(true);
    }
  }, [officeSource, taskId, fileId]);

  // 准备 + 轮询：preparing 期间每次 status 同时续租，离开面板后服务端取消未完成排版。
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const startedAt = Date.now();

    const settleFallback = (next: V9OfficePagePreviewView | null, fallbackReason: string) => {
      setPhase(next && next.status === 'unsupported' ? 'unsupported' : 'failed');
      setReason(fallbackReason);
      setRetryable(next ? next.retryable === true : false);
      // 分页不可用时直接切到摘要：用户不能停在空面板上。
      setTab('summary');
      void loadSummary();
    };

    async function run() {
      setPhase('loading');
      setReason(null);
      setView(null);
      if (!officeSource.pagePreview || !officeSource.pagePreviewStatus) {
        setPhase('unsupported');
        setReason('当前服务端不支持分页预览');
        setTab('summary');
        void loadSummary();
        return;
      }
      try {
        const first = await officeSource.pagePreview(taskId, fileId);
        if (cancelled) return;
        setView(first);
        if (first.status === 'ready') {
          setPhase('ready');
          return;
        }
        if (first.status !== 'preparing') {
          settleFallback(
            first,
            REASON_TEXT[first.reason ?? first.code ?? ''] ?? first.message ?? '预览不可用'
          );
          return;
        }
        setPhase('preparing');

        const poll = async () => {
          if (cancelled) return;
          if (Date.now() - startedAt > PREPARE_TIMEOUT_MS) {
            setPhase('failed');
            setReason('排版等待超时，请重试');
            setRetryable(true);
            return;
          }
          try {
            const status = await officeSource.pagePreviewStatus!(taskId, fileId);
            if (cancelled) return;
            setView(status);
            if (status.status === 'ready') {
              setPhase('ready');
              return;
            }
            if (status.status === 'preparing') {
              timer = setTimeout(poll, Math.max(600, status.retryAfterMs ?? 800));
              return;
            }
            settleFallback(
              status,
              REASON_TEXT[status.reason ?? status.code ?? ''] ?? status.message ?? '预览不可用'
            );
          } catch {
            if (cancelled) return;
            setPhase('failed');
            setReason('预览状态读取失败，请重试');
            setRetryable(true);
          }
        };
        timer = setTimeout(poll, Math.max(400, first.retryAfterMs ?? 800));
      } catch {
        if (cancelled) return;
        // 老服务没有该接口（404）或能力关闭：摘要兜底，不显示技术错误。
        settleFallback(null, '分页预览暂不可用');
      }
    }

    void run();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [officeSource, taskId, fileId, reloadNonce, loadSummary]);

  // Web 上 Esc 关闭面板。
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const pageCount = view?.pageCount ?? 0;
  const fitWidth = Math.max(240, bodyWidth - PAGE_GUTTER * 2);
  const pageWidth = Math.max(160, Math.round((fitWidth * zoomPct) / 100));
  const contentWidth = Math.max(bodyWidth, pageWidth + PAGE_GUTTER * 2);

  const pageHeights = useMemo(() => {
    const ratios = view?.pageRatios ?? [];
    return Array.from({ length: view?.pageCount ?? 0 }, (_, index) => {
      const ratio = ratios[index] && ratios[index] > 0 ? ratios[index] : 0.7071;
      return Math.round(pageWidth / ratio);
    });
  }, [view, pageWidth]);

  const pageOffsets = useMemo(() => {
    const offsets: number[] = [];
    let cursor = 0;
    for (const height of pageHeights) {
      offsets.push(cursor);
      cursor += height + PAGE_GAP;
    }
    return offsets;
  }, [pageHeights]);

  const imageWidthFor = useCallback(
    (renderWidth: number) => {
      const widths = view?.widths?.length ? view.widths : [960];
      const sorted = [...widths].sort((a, b) => a - b);
      const target = renderWidth * 1.3;
      return sorted.find((item) => item >= target) ?? sorted[sorted.length - 1];
    },
    [view]
  );

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, layoutMeasurement } = event.nativeEvent;
      const top = contentOffset.y;
      const bottom = top + layoutMeasurement.height + 600;
      let nextVisible = 0;
      for (let index = 0; index < pageOffsets.length; index += 1) {
        if (pageOffsets[index] <= bottom) nextVisible = index + 1;
        else break;
      }
      setVisibleCount((current) => Math.max(current, Math.min(pageCount, Math.max(3, nextVisible))));

      let nextPage = 1;
      for (let index = 0; index < pageOffsets.length; index += 1) {
        if (pageOffsets[index] <= top + 40) nextPage = index + 1;
        else break;
      }
      setCurrentPage(nextPage);
    },
    [pageOffsets, pageCount]
  );

  const scrollToPage = useCallback(
    (page: number) => {
      const index = Math.min(pageCount, Math.max(1, page)) - 1;
      const offset = pageOffsets[index] ?? 0;
      scrollRef.current?.scrollTo({ y: Math.max(0, offset - 12), animated: true });
      setCurrentPage(index + 1);
      setVisibleCount((current) => Math.max(current, index + 1));
    },
    [pageCount, pageOffsets]
  );

  // 缩放后页高变化：保持当前页在视口顶部，避免「缩放跳到第一页」。
  // 只响应缩放，不响应正常滚动带来的 currentPage 变化。
  const lastZoomRef = useRef(zoomPct);
  useEffect(() => {
    if (lastZoomRef.current === zoomPct) return;
    lastZoomRef.current = zoomPct;
    if (phase !== 'ready' || !pageOffsets.length) return;
    const offset = pageOffsets[currentPage - 1] ?? 0;
    const timer = setTimeout(() => {
      scrollRef.current?.scrollTo({ y: Math.max(0, offset - 12), animated: false });
    }, 0);
    return () => clearTimeout(timer);
  }, [zoomPct, phase, pageOffsets, currentPage]);

  // 搜索：输入防抖后请求；只有 ready 且 searchable 时可用。
  useEffect(() => {
    if (!searchOpen || phase !== 'ready' || !view?.searchable) return;
    const text = query.trim();
    if (!text) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (!officeSource.searchPagePreview) return;
      setSearching(true);
      setSearchError(null);
      try {
        const result = await officeSource.searchPagePreview(taskId, fileId, text, {
          version: view.version,
        });
        if (!cancelled) setSearch(result);
      } catch {
        if (!cancelled) setSearchError('搜索失败，请重试');
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, searchOpen, phase, view, officeSource, taskId, fileId]);

  const loadMoreSearch = useCallback(async () => {
    if (!search?.nextCursor || !officeSource.searchPagePreview || !view) return;
    setSearching(true);
    try {
      const next = await officeSource.searchPagePreview(taskId, fileId, query.trim(), {
        cursor: search.nextCursor,
        version: view.version,
      });
      setSearch((current) =>
        current
          ? {
              ...next,
              results: [...current.results, ...next.results],
            }
          : next
      );
    } catch {
      setSearchError('加载更多结果失败');
    } finally {
      setSearching(false);
    }
  }, [search, officeSource, taskId, fileId, view, query]);

  const zoom = (delta: number) => {
    setZoomPct((current) => Math.min(200, Math.max(75, current + delta)));
  };

  const download = useCallback(() => {
    void officeSource.download(taskId, fileId, name, mime).catch(() => {
      /* 下载失败由卡片层的 toast 机制处理会重复，这里保持静默 */
    });
  }, [officeSource, taskId, fileId, name, mime]);

  const navTo = (delta: number) => scrollToPage(currentPage + delta);

  return (
    <View
      testID="office:doc-preview"
      style={[
        styles.panel,
        {
          width: width ?? PANEL_DEFAULT_WIDTH,
          borderLeftColor: colors.line,
          backgroundColor: colors.bg,
        },
      ]}
    >
      <V9GlassSurface mode={resolvedTheme} radius={0} style={StyleSheet.absoluteFill} />

      <View style={[styles.header, { borderBottomColor: colors.line }]}>
        <View style={styles.titleBox}>
          <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>
            {name}
          </Text>
          <Text style={[styles.meta, { color: colors.mut }]}>
            {FORMAT_LABEL[format] ?? format} · {sizeLabel}
            {view?.engine ? ` · ${view.engine.name}` : ''}
          </Text>
        </View>
        <View style={styles.headerActions}>
          {phase === 'ready' ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="缩小"
                onPress={() => zoom(-25)}
                style={[styles.iconButton, { backgroundColor: glass.wash }]}
              >
                <Text style={[styles.zoomGlyph, { color: colors.ink }]}>−</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="恢复适合宽度"
                onPress={() => setZoomPct(100)}
                style={[styles.zoomLabel, { backgroundColor: glass.wash }]}
              >
                <Text style={[styles.zoomText, { color: colors.ink }]}>{zoomPct}%</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="放大"
                onPress={() => zoom(25)}
                style={[styles.iconButton, { backgroundColor: glass.wash }]}
              >
                <Text style={[styles.zoomGlyph, { color: colors.ink }]}>＋</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="搜索文档内容"
                onPress={() => setSearchOpen((open) => !open)}
                style={[styles.iconButton, { backgroundColor: glass.wash }]}
              >
                <V9Icon name="search" size={14} color={colors.ink} />
              </Pressable>
            </>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="下载完整原件"
            onPress={download}
            style={[styles.textButton, { backgroundColor: glass.wash }]}
          >
            <Text style={[styles.textButtonLabel, { color: colors.ink }]}>下载</Text>
          </Pressable>
          {/* 原来的关闭叉换成预览面板开关：同一个图标、同一个语义，收起后从标题栏常驻开关再展开。 */}
          <Pressable
            testID="office:doc-preview-toggle"
            accessibilityRole="button"
            accessibilityLabel="隐藏预览面板"
            onPress={onClose}
            style={[styles.iconButton, { backgroundColor: glass.wash }]}
          >
            <V9DocPanelIcon size={14} color={colors.ink} />
          </Pressable>
        </View>
      </View>

      <View style={[styles.tabs, { borderBottomColor: colors.line }]}>
        <Pressable
          accessibilityRole="tab"
          accessibilityLabel="版面预览"
          onPress={() => setTab('pages')}
          style={[styles.tab, tab === 'pages' && styles.tabActive]}
        >
          <Text
            style={[
              styles.tabLabel,
              { color: tab === 'pages' ? colors.ink : colors.mut },
              tab === 'pages' && styles.tabLabelActive,
            ]}
          >
            版面
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="tab"
          accessibilityLabel="内容摘要"
          onPress={() => setTab('summary')}
          style={[styles.tab, tab === 'summary' && styles.tabActive]}
        >
          <Text
            style={[
              styles.tabLabel,
              { color: tab === 'summary' ? colors.ink : colors.mut },
              tab === 'summary' && styles.tabLabelActive,
            ]}
          >
            摘要
          </Text>
        </Pressable>
        <View style={styles.tabsSpacer} />
        {phase === 'ready' ? (
          <View style={styles.pager}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="上一页"
              onPress={() => navTo(-1)}
              style={[styles.pagerButton, { borderColor: colors.line }]}
            >
              <Text style={[styles.pagerGlyph, { color: colors.ink }]}>‹</Text>
            </Pressable>
            <Text style={[styles.pagerText, { color: colors.mut }]}>
              {currentPage} / {pageCount}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="下一页"
              onPress={() => navTo(1)}
              style={[styles.pagerButton, { borderColor: colors.line }]}
            >
              <Text style={[styles.pagerGlyph, { color: colors.ink }]}>›</Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {searchOpen && tab === 'pages' && phase === 'ready' ? (
        <View style={[styles.searchBox, { borderBottomColor: colors.line }]}>
          <View
            style={[
              styles.searchInput,
              { borderColor: searchFocused ? colors.mut : colors.line, backgroundColor: glass.wash },
            ]}
          >
            <V9Icon name="search" size={13} color={colors.mut} />
            <TextInput
              testID="office:doc-preview-search-input"
              value={query}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => setSearchFocused(false)}
              onChangeText={(next) => {
                setQuery(next);
                if (!next.trim()) {
                  setSearch(null);
                  setSearchError(null);
                }
              }}
              placeholder={view?.searchable ? '搜索文档内容' : '该文档暂无文本层，不支持搜索'}
              placeholderTextColor={colors.mut}
              editable={view?.searchable === true}
              autoFocus
              style={[styles.searchText, { color: colors.ink }]}
            />
          </View>
          {searchError ? (
            <Text style={[styles.searchHint, { color: colors.warn }]}>{searchError}</Text>
          ) : null}
          {searching ? (
            <Text style={[styles.searchHint, { color: colors.mut }]}>搜索中…</Text>
          ) : null}
          {search?.results?.length ? (
            <ScrollView style={styles.searchResults} nestedScrollEnabled>
              {search.results.map((hit) => (
                <Pressable
                  key={`hit-${hit.page}`}
                  testID={`office:doc-preview-search-hit-${hit.page}`}
                  accessibilityRole="button"
                  onPress={() => {
                    scrollToPage(hit.page);
                    setSearchOpen(false);
                  }}
                  style={[styles.searchHit, { borderColor: colors.line }]}
                >
                  <Text style={[styles.searchHitPage, { color: colors.ink }]}>第 {hit.page} 页</Text>
                  <Text style={[styles.searchHitText, { color: colors.mut }]} numberOfLines={2}>
                    {hit.snippets.map((snippet) => snippet.text).join(' … ')}
                  </Text>
                </Pressable>
              ))}
              {search.nextCursor ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void loadMoreSearch()}
                  style={styles.searchMore}
                >
                  <Text style={[styles.searchMoreText, { color: colors.ink }]}>加载更多结果</Text>
                </Pressable>
              ) : null}
            </ScrollView>
          ) : query.trim() && !searching && !searchError ? (
            <Text style={[styles.searchHint, { color: colors.mut }]}>没有找到匹配内容</Text>
          ) : null}
        </View>
      ) : null}

      <View
        style={styles.body}
        onLayout={(event: LayoutChangeEvent) => {
          setBodyWidth(event.nativeEvent.layout.width);
        }}
      >
        {tab === 'summary' ? (
          <ScrollView style={styles.summaryScroll} contentContainerStyle={styles.summaryContent}>
            {summary ? (
              <>
                {summary.note ? (
                  <Text style={[styles.summaryNote, { color: colors.mut }]}>{summary.note}</Text>
                ) : null}
                {summary.kind === 'table' ? (
                  <Text style={[styles.summaryText, { color: colors.ink }]}>
                    {summary.rows.map((row) => row.join('  |  ')).join('\n')}
                  </Text>
                ) : (
                  <Text style={[styles.summaryText, { color: colors.ink }]}>
                    {summary.text || '（没有可显示的摘要）'}
                  </Text>
                )}
                {summary.truncated ? (
                  <Text style={[styles.summaryNote, { color: colors.mut }]}>
                    摘要已截断，下载可获取完整原件。
                  </Text>
                ) : null}
              </>
            ) : summaryError ? (
              <View style={styles.centerBox}>
                <Text style={[styles.stateText, { color: colors.mut }]}>摘要读取失败</Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void loadSummary()}
                  style={[styles.stateButton, { borderColor: colors.line }]}
                >
                  <Text style={[styles.stateButtonText, { color: colors.ink }]}>重试</Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.centerBox}>
                <Text style={[styles.stateText, { color: colors.mut }]}>摘要读取中…</Text>
              </View>
            )}
          </ScrollView>
        ) : phase === 'ready' ? (
          <ScrollView
            horizontal
            style={styles.panLayer}
            contentContainerStyle={styles.panContent}
            showsHorizontalScrollIndicator={false}
          >
            <View style={{ width: contentWidth, flex: 1 }}>
              <ScrollView
                ref={scrollRef}
                testID="office:doc-preview-pages"
                style={styles.pageScroll}
                contentContainerStyle={styles.pageScrollContent}
                onScroll={handleScroll}
                scrollEventThrottle={16}
              >
                {pageHeights.slice(0, visibleCount).map((height, index) => (
                  <PreviewPage
                    key={`page-${index + 1}-${view?.version ?? ''}`}
                    officeSource={officeSource}
                    taskId={taskId}
                    fileId={fileId}
                    version={view?.version ?? null}
                    page={index + 1}
                    renderWidth={pageWidth}
                    renderHeight={height}
                    imageWidth={imageWidthFor(pageWidth)}
                  />
                ))}
                {visibleCount < pageCount ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setVisibleCount((count) => Math.min(pageCount, count + 3))}
                    style={[styles.loadMore, { borderColor: colors.line }]}
                  >
                    <Text style={[styles.loadMoreText, { color: colors.mut }]}>
                      继续加载（{visibleCount} / {pageCount}）
                    </Text>
                  </Pressable>
                ) : null}
              </ScrollView>
            </View>
          </ScrollView>
        ) : phase === 'preparing' || phase === 'loading' ? (
          <PreparingState pageCount={pageCount} />
        ) : (
          <View style={styles.centerBox}>
            <V9Icon name="alert" size={22} color={colors.mut} />
            <Text style={[styles.stateText, { color: colors.mut }]}>
              {reason ?? '预览暂不可用'}
            </Text>
            <View style={styles.stateActions}>
              {retryable ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setReloadNonce((value) => value + 1)}
                  style={[styles.stateButton, { borderColor: colors.line }]}
                >
                  <Text style={[styles.stateButtonText, { color: colors.ink }]}>重试</Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  setTab('summary');
                  if (!summary) void loadSummary();
                }}
                style={[styles.stateButton, { borderColor: colors.line }]}
              >
                <Text style={[styles.stateButtonText, { color: colors.ink }]}>查看摘要</Text>
              </Pressable>
            </View>
          </View>
        )}
      </View>
    </View>
  );
}

/** 准备阶段：按已知页数画骨架，未知页数显示一行进度文案。 */
function PreparingState({ pageCount }: { pageCount: number }) {
  const { colors } = useV9();
  const skeletons = pageCount > 0 ? Math.min(3, pageCount) : 1;
  return (
    <View style={styles.centerBox}>
      {Array.from({ length: skeletons }, (_, index) => (
        <View
          key={`skeleton-${index}`}
          style={[styles.prepareCard, { backgroundColor: colors.surface, borderColor: colors.line }]}
        >
          <View style={[styles.prepareLine, { backgroundColor: colors.line, width: '42%' }]} />
          <View style={[styles.prepareLine, { backgroundColor: colors.line, width: '86%' }]} />
          <View style={[styles.prepareLine, { backgroundColor: colors.line, width: '74%' }]} />
          <View style={[styles.prepareLine, { backgroundColor: colors.line, width: '90%' }]} />
        </View>
      ))}
      <Text style={[styles.stateText, { color: colors.mut }]}>
        正在排版文档…首次打开约需几秒
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    width: PANEL_DEFAULT_WIDTH,
    height: '100%',
    borderLeftWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 18,
    paddingRight: 10,
    paddingTop: 12,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  titleBox: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 14,
    fontWeight: '600',
  },
  meta: {
    marginTop: 2,
    fontSize: 11,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  iconButton: {
    width: 26,
    height: 26,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  zoomGlyph: {
    fontSize: 16,
    lineHeight: 18,
  },
  zoomLabel: {
    height: 26,
    paddingHorizontal: 6,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 44,
  },
  zoomText: {
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
  textButton: {
    height: 26,
    paddingHorizontal: 9,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textButtonLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  tabs: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    height: 36,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 4,
  },
  tab: {
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 8,
    justifyContent: 'center',
  },
  tabActive: {
    backgroundColor: 'rgba(127,127,127,.14)',
  },
  tabLabel: {
    fontSize: 12,
  },
  tabLabelActive: {
    fontWeight: '600',
  },
  tabsSpacer: {
    flex: 1,
  },
  pager: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pagerButton: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pagerGlyph: {
    fontSize: 14,
    lineHeight: 16,
    marginTop: -1,
  },
  pagerText: {
    fontSize: 11,
    fontVariant: ['tabular-nums'],
    minWidth: 44,
    textAlign: 'center',
  },
  searchBox: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  searchInput: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 30,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
  },
  searchText: {
    flex: 1,
    fontSize: 12,
    paddingVertical: 0,
    // Chromium 的 outline:auto 会无视 outlineWidth 直接画焦点环（暗色面板里是黄框），
    // 改由外层容器的边框表示焦点。
    ...(Platform.OS === 'web' ? { outlineStyle: 'solid' as const, outlineWidth: 0 } : null),
  },
  searchHint: {
    fontSize: 11,
  },
  searchResults: {
    maxHeight: 168,
  },
  searchHit: {
    paddingVertical: 7,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  searchHitPage: {
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 2,
  },
  searchHitText: {
    fontSize: 11,
    lineHeight: 15,
  },
  searchMore: {
    paddingVertical: 8,
    alignItems: 'center',
  },
  searchMoreText: {
    fontSize: 11,
    fontWeight: '600',
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
  panLayer: {
    flex: 1,
  },
  panContent: {
    flexGrow: 1,
  },
  pageScroll: {
    flex: 1,
  },
  pageScrollContent: {
    alignItems: 'center',
    paddingVertical: 18,
    gap: PAGE_GAP,
  },
  pageCard: {
    borderRadius: V9_RADII.card,
    overflow: 'hidden',
    backgroundColor: '#fff',
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
  },
  pageSkeleton: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: V9_RADII.card,
  },
  pageLoadingText: {
    fontSize: 11,
  },
  pageFailText: {
    fontSize: 11,
  },
  pageRetry: {
    marginTop: 2,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pageRetryText: {
    fontSize: 11,
  },
  pageBadge: {
    position: 'absolute',
    right: 10,
    bottom: 10,
    minWidth: 20,
    height: 20,
    paddingHorizontal: 5,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pageBadgeText: {
    color: '#fff',
    fontSize: 10,
    fontVariant: ['tabular-nums'],
  },
  loadMore: {
    marginTop: 4,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  loadMoreText: {
    fontSize: 11,
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 24,
  },
  stateText: {
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 18,
  },
  stateActions: {
    flexDirection: 'row',
    gap: 8,
  },
  stateButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  stateButtonText: {
    fontSize: 11,
    fontWeight: '600',
  },
  prepareCard: {
    width: '72%',
    maxWidth: 420,
    aspectRatio: 0.7071,
    borderRadius: V9_RADII.card,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 10,
    opacity: 0.6,
  },
  prepareLine: {
    height: 8,
    borderRadius: 4,
  },
  summaryScroll: {
    flex: 1,
  },
  summaryContent: {
    padding: 18,
    gap: 10,
  },
  summaryText: {
    fontSize: 12,
    lineHeight: 19,
  },
  summaryNote: {
    fontSize: 11,
    lineHeight: 16,
  },
});
