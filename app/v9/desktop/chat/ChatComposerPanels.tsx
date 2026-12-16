import React, { useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SvgXml } from 'react-native-svg';

import { V9Icon, type V9IconName } from '../../assets/icons';
import type { V9ContextUsageView } from '../../backend/types';
import type { V9Model } from '../../data/settings-mock';
import { V9_GLASS } from '../../theme';
import { useV9 } from '../../V9Provider';

/** 桌面端权限档位（纯 UI，暂不接后端审批逻辑）。 */
export type DesktopPermissionMode = 'manual' | 'auto' | 'full';

/** 权限面板的三档选择：图标、标题、说明与橙色警示标记。 */
export const PERMISSION_OPTIONS: readonly {
  id: DesktopPermissionMode;
  label: string;
  description: string;
  icon: V9IconName;
  warning?: boolean;
}[] = [
  { id: 'manual', label: '手动审批', description: '重要操作由你确认', icon: 'persona' },
  { id: 'auto', label: '自动审批', description: '由 AI 审核，必要时再询问你', icon: 'check' },
  { id: 'full', label: '完全访问', description: '不经审批，直接在本机运行', icon: 'alert', warning: true },
];

/** 按档位取当前权限项；未知值退回「完全访问」。 */
export function permissionOption(mode: DesktopPermissionMode) {
  return PERMISSION_OPTIONS.find((option) => option.id === mode) ?? PERMISSION_OPTIONS[2];
}

/** 上下文用量的五个展示类目（与服务端 context-usage.js 的汇总口径一致）。 */
const CONTEXT_CATEGORY_META = [
  { id: 'system', label: '系统提示词', color: '#5b8def' },
  { id: 'tools', label: '工具及子智能体', color: '#2fa97c' },
  { id: 'conversation', label: '对话消息', color: '#e0913a' },
  { id: 'connectors', label: '连接器及MCP', color: '#8a6fd1' },
  { id: 'skills', label: '技能', color: '#d75f93' },
] as const;

/** 上下文上限的三档：模型声明窗口的 1/4、1/2、全量。 */
const CONTEXT_LIMIT_STOPS = [0.25, 0.5, 1] as const;
const CONTEXT_LIMIT_TIERS = ['标准', '长', '超长'] as const;

/** token 数展示：≥1M 用 M，≥1000 用 K，均保留一位小数并去掉无意义的 .0。 */
function formatTokenAmount(tokens: number): string {
  const value = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (value >= 1000) {
    return `${(value / 1000).toFixed(1)}K`;
  }
  return String(Math.round(value));
}

/** 百分比：整数不带小数点，其余保留一位小数。 */
function formatPercent(tokens: number, total: number): string {
  if (!Number.isFinite(total) || total <= 0) return '0%';
  const percent = (tokens / total) * 100;
  if (percent <= 0) return '0%';
  return `${percent.toFixed(1).replace(/\.0$/, '')}%`;
}

/** 环形用量图：底环 + 按比例的进度弧，原始 SVG 由 react-native-svg 渲染。 */
function buildContextRingXml(ratio: number, trackColor: string, progressColor: string): string {
  const radius = 7;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.min(1, Math.max(0, Number.isFinite(ratio) ? ratio : 0));
  const offset = circumference * (1 - clamped);
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18" fill="none">',
    `<circle cx="9" cy="9" r="${radius}" stroke="${trackColor}" stroke-width="2.2"/>`,
    clamped > 0
      ? `<circle cx="9" cy="9" r="${radius}" stroke="${progressColor}" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 9 9)"/>`
      : '',
    '</svg>',
  ].join('');
}

/** 上下文环形入口图标：颜色跟随主题。 */
export function ContextRing({ ratio, size = 18 }: { ratio: number; size?: number }) {
  const { colors } = useV9();
  return (
    <SvgXml
      xml={buildContextRingXml(ratio, colors.line, colors.ink)}
      width={size}
      height={size}
    />
  );
}

/** 模型前的品牌图标：有对应品牌图标就用，其余统一用系统图标兜底。 */
export function modelBrandIcon(model: V9Model): V9IconName {
  const key = `${model.providerId ?? ''} ${model.providerName ?? ''} ${model.id}`.toLowerCase();
  if (key.includes('deepseek')) return 'deepseek';
  if (key.includes('qwen')) return 'qwen';
  return 'system';
}

export type ContextMetrics = {
  /** false 表示数据源不支持（如 mock），入口不渲染。 */
  supported: boolean;
  declaredWindow: number | null;
  selectedLimit: number | null;
  windowTokens: number | null;
  usedTokens: number;
  ratio: number;
  percentLabel: string;
  limitStops: number[];
  selectedStopIndex: number;
  sliderRatio: number;
};

/**
 * 上下文用量的派生值。draftLimit 是滑块拖动中的草稿值：
 * 面板内没提交时先用它算标题，服务端快照回来后由调用方按时间戳失效。
 */
export function deriveContextMetrics(
  usage: V9ContextUsageView | null | undefined,
  modelWindow: number | null | undefined,
  draftLimit: number | null = null
): ContextMetrics {
  // 模型声明与用户上限取小；没有声明窗口时退回快照窗口。
  const declaredWindow = usage?.declaredWindowTokens ?? modelWindow ?? null;
  const selectedLimit = draftLimit ?? usage?.limitTokens ?? declaredWindow;
  const windowTokens = declaredWindow
    ? Math.min(declaredWindow, selectedLimit || declaredWindow)
    : usage?.windowTokens ?? null;
  const usedTokens = usage?.usedTokens ?? 0;
  const ratio = windowTokens && windowTokens > 0 ? Math.min(1, usedTokens / windowTokens) : 0;
  const percentLabel = windowTokens ? formatPercent(usedTokens, windowTokens) : '—';
  // 三档上限按模型声明窗口计算；窗口未声明时不给选择（不能给模型编造能力）。
  const limitStops = declaredWindow
    ? CONTEXT_LIMIT_STOPS.map((share) =>
        Math.max(1024, Math.round((declaredWindow * share) / 1024) * 1024)
      ).filter((value, index, list) => list.indexOf(value) === index)
    : [];
  const selectedStopIndex = limitStops.reduce(
    (best, stop, index) => {
      const distance = Math.abs(stop - (selectedLimit || 0));
      return distance < best.distance ? { index, distance } : best;
    },
    { index: limitStops.length - 1, distance: Number.POSITIVE_INFINITY }
  ).index;
  const sliderRatio =
    limitStops.length > 1 ? Math.max(0, selectedStopIndex) / (limitStops.length - 1) : 1;
  return {
    supported: usage !== undefined,
    declaredWindow,
    selectedLimit,
    windowTokens,
    usedTokens,
    ratio,
    percentLabel,
    limitStops,
    selectedStopIndex,
    sliderRatio,
  };
}

/** 模型列表：点一行切换请求级模型，底部保留「配置模型」入口。 */
export function ModelPanel({
  models,
  selectedModel,
  onSelect,
  onConfigure,
}: {
  models: V9Model[];
  selectedModel?: { providerId?: string; modelId: string } | null;
  onSelect?: (model: V9Model) => void;
  onConfigure?: () => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  // 当前模型：按 providerId + modelId 匹配；选中项不在列表里时退到第一条。
  const activeModel =
    models.find(
      (model) =>
        model.id === selectedModel?.modelId &&
        (model.providerId ?? '') === (selectedModel?.providerId ?? '')
    ) ??
    models[0] ??
    null;

  return (
    <View testID="chat:model-menu">
      <ScrollView style={styles.modelScroll} contentContainerStyle={styles.modelContent}>
        {models.map((model) => {
          const active =
            !!activeModel &&
            model.id === activeModel.id &&
            (model.providerId ?? '') === (activeModel.providerId ?? '');
          return (
            <Pressable
              key={`${model.providerId ?? 'local'}/${model.id}`}
              testID={`chat:model:${model.id}`}
              accessibilityRole="button"
              accessibilityLabel={model.name}
              accessibilityState={{ selected: active }}
              onPress={() => onSelect?.(model)}
              style={({ pressed }) => [
                styles.modelRow,
                (pressed || active) && { backgroundColor: glass.washStrong },
              ]}
            >
              <V9Icon
                name={modelBrandIcon(model)}
                size={16}
                color={active ? colors.ink : colors.sec}
              />
              <View style={styles.modelRowMain}>
                <Text numberOfLines={1} style={[styles.modelRowName, { color: colors.ink }]}>
                  {model.name}
                </Text>
                <Text numberOfLines={1} style={[styles.modelRowMeta, { color: colors.mut }]}>
                  {model.providerName
                    ? `${model.providerName} · ${model.description}`
                    : model.description}
                </Text>
              </View>
              {active && <V9Icon name="check" size={15} color={colors.up} />}
            </Pressable>
          );
        })}
      </ScrollView>
      {onConfigure && (
        <>
          <View style={[styles.divider, { backgroundColor: glass.hairline }]} />
          <Pressable
            testID="chat:model-configure"
            accessibilityRole="button"
            accessibilityLabel="配置模型"
            onPress={onConfigure}
            style={({ pressed }) => [
              styles.configure,
              pressed && { backgroundColor: glass.washStrong },
            ]}
          >
            <V9Icon name="settings" size={15} color={colors.sec} />
            <Text style={[styles.configureText, { color: colors.sec }]}>配置模型</Text>
          </Pressable>
        </>
      )}
    </View>
  );
}

/** 权限面板：三档审批策略，选中即生效（档位状态由父级持有）。 */
export function PermissionPanel({
  value,
  onChange,
}: {
  value: DesktopPermissionMode;
  onChange: (mode: DesktopPermissionMode) => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];

  return (
    <View testID="chat:permission-menu">
      <View style={styles.permissionHeader}>
        <Text style={[styles.permissionTitle, { color: colors.sec }]}>
          如何批准 Agent 的操作?
        </Text>
        <Pressable
          testID="chat:permission-more"
          accessibilityRole="button"
          accessibilityLabel="了解更多"
          style={({ pressed }) => [{ opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={[styles.permissionMore, { color: colors.mut }]}>了解更多</Text>
        </Pressable>
      </View>
      <View style={styles.permissionBody}>
        {PERMISSION_OPTIONS.map((option) => {
          const active = option.id === value;
          const titleColor = option.warning ? colors.warn : colors.ink;
          const descColor = option.warning ? colors.warn : active ? colors.sec : colors.mut;
          return (
            <Pressable
              key={option.id}
              testID={`chat:permission:${option.id}`}
              accessibilityRole="button"
              accessibilityLabel={option.label}
              accessibilityState={{ selected: active }}
              onPress={() => onChange(option.id)}
              style={({ pressed }) => [
                styles.permissionRow,
                (pressed || active) && { backgroundColor: glass.wash },
              ]}
            >
              <View style={styles.permissionRowIcon}>
                <V9Icon
                  name={option.icon}
                  size={17}
                  color={option.warning ? colors.warn : active ? colors.ink : colors.sec}
                />
              </View>
              <View style={styles.modelRowMain}>
                <Text style={[styles.permissionRowTitle, { color: titleColor }]}>
                  {option.label}
                </Text>
                <Text
                  style={[
                    styles.permissionRowDesc,
                    { color: descColor, opacity: option.warning ? 0.85 : 1 },
                  ]}
                >
                  {option.description}
                </Text>
              </View>
              {active && (
                <V9Icon name="check" size={15} color={option.warning ? colors.warn : colors.up} />
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

/** 上下文面板：分类明细、总占比与三档窗口上限滑块。 */
export function ContextPanel({
  usage,
  modelWindow,
  onSetLimit,
}: {
  usage: V9ContextUsageView | null;
  modelWindow?: number | null;
  onSetLimit?: (tokens: number | null) => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  // 滑块草稿带上快照时间戳：服务端一返回新快照，旧草稿自动失效，无需 effect 同步。
  const [draft, setDraft] = useState<{ usageStamp: string | null; tokens: number } | null>(null);
  const [sliderWidth, setSliderWidth] = useState(0);
  const limitRef = useRef<number | null>(null);

  const usageStamp = usage?.updatedAt ?? null;
  const draftLimit = draft && draft.usageStamp === usageStamp ? draft.tokens : null;
  const metrics = deriveContextMetrics(usage, modelWindow, draftLimit);
  const categoryTokens = (id: (typeof CONTEXT_CATEGORY_META)[number]['id']) =>
    usage?.categories.find((category) => category.id === id)?.tokens ?? 0;

  const thumbSize = 20;
  const sliderUsable = Math.max(0, sliderWidth - thumbSize);
  const thumbLeft = metrics.sliderRatio * sliderUsable;
  const fillWidth = thumbLeft + thumbSize / 2;

  const handleSliderPoint = (locationX: number, width: number, commit: boolean) => {
    if (!metrics.limitStops.length || width <= 0) return;
    const usable = Math.max(1, width - thumbSize);
    const ratio = Math.max(0, Math.min(1, (locationX - thumbSize / 2) / usable));
    const index = Math.round(ratio * (metrics.limitStops.length - 1));
    const tokens = metrics.limitStops[index];
    limitRef.current = tokens;
    setDraft({ usageStamp, tokens });
    if (commit) onSetLimit?.(tokens);
  };

  return (
    <View testID="chat:context-menu">
      <View style={styles.contextStats}>
        <Text style={[styles.contextPercent, { color: colors.ink }]}>
          {metrics.percentLabel}
        </Text>
        <Text numberOfLines={1} style={[styles.contextUsed, { color: colors.mut }]}>
          已使用 {formatTokenAmount(metrics.usedTokens)} /{' '}
          {metrics.windowTokens ? formatTokenAmount(metrics.windowTokens) : '未知窗口'}
        </Text>
      </View>
      <View style={[styles.contextBar, { backgroundColor: glass.hairline }]}>
        {CONTEXT_CATEGORY_META.map((meta) => {
          const tokens = categoryTokens(meta.id);
          if (!tokens || !metrics.windowTokens) return null;
          return (
            <View
              key={meta.id}
              style={{
                width: `${Math.min(100, (tokens / metrics.windowTokens) * 100)}%`,
                height: '100%',
                backgroundColor: meta.color,
              }}
            />
          );
        })}
      </View>
      <View style={styles.contextLegend}>
        {CONTEXT_CATEGORY_META.map((meta) => (
          <View key={meta.id} style={styles.contextLegendRow}>
            <View style={[styles.contextDot, { backgroundColor: meta.color }]} />
            <Text style={[styles.contextLegendLabel, { color: colors.sec }]}>{meta.label}</Text>
            <Text style={[styles.contextLegendValue, { color: colors.mut }]}>
              {formatPercent(categoryTokens(meta.id), metrics.windowTokens ?? 0)}
            </Text>
          </View>
        ))}
      </View>
      <View style={[styles.divider, { backgroundColor: glass.hairline, marginTop: 8 }]} />
      {metrics.limitStops.length > 0 ? (
        <View style={styles.contextLimitBlock}>
          <Text style={[styles.contextLimitTitle, { color: colors.ink }]}>
            {`${formatTokenAmount(metrics.windowTokens ?? 0)} 上下文 · ${
              CONTEXT_LIMIT_TIERS[metrics.selectedStopIndex] ?? CONTEXT_LIMIT_TIERS[0]
            }`}
          </Text>
          <View
            testID="chat:context-slider"
            accessibilityRole="adjustable"
            accessibilityLabel={`上下文上限，当前 ${formatTokenAmount(metrics.windowTokens ?? 0)}`}
            onLayout={(event) => setSliderWidth(event.nativeEvent.layout.width)}
            onStartShouldSetResponder={() => true}
            onMoveShouldSetResponder={() => true}
            onResponderGrant={(event) =>
              handleSliderPoint(event.nativeEvent.locationX, sliderWidth, false)
            }
            onResponderMove={(event) =>
              handleSliderPoint(event.nativeEvent.locationX, sliderWidth, false)
            }
            onResponderRelease={() => {
              const pending = limitRef.current;
              if (pending != null) {
                limitRef.current = null;
                onSetLimit?.(pending);
              }
            }}
            style={styles.contextSlider}
          >
            <View style={[styles.contextSliderTrack, { backgroundColor: glass.hairline }]} />
            <View
              style={[styles.contextSliderFill, { width: fillWidth, backgroundColor: colors.up }]}
            />
            <View
              style={[
                styles.contextSliderThumb,
                {
                  left: Math.max(0, Math.min(sliderUsable, thumbLeft)),
                  backgroundColor: resolvedTheme === 'dark' ? '#f1f1ec' : '#ffffff',
                  borderColor: glass.hairline,
                },
              ]}
            />
          </View>
        </View>
      ) : (
        <Text style={[styles.contextUnknownNote, { color: colors.mut }]}>
          当前模型未声明上下文窗口，面板按服务端守护值估算。
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  divider: {
    height: 1,
  },
  modelScroll: {
    // 6 行 × 48 + 上下各 6 的内边距：整行显示，同时保证二级面板
    // 叠在弹层标题行上后整张卡不会顶出窗口（空态输入卡抬到画面中部）。
    maxHeight: 300,
  },
  modelContent: {
    padding: 6,
  },
  modelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    // 固定行高：滚动区按整行取高度，底部不会切出半行。
    height: 48,
    paddingHorizontal: 8,
    borderRadius: 9,
  },
  modelRowMain: {
    flex: 1,
    minWidth: 0,
  },
  modelRowName: {
    fontSize: 13,
    fontWeight: '500',
  },
  modelRowMeta: {
    marginTop: 1,
    fontSize: 11,
  },
  configure: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  configureText: {
    fontSize: 12.5,
  },
  permissionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 6,
  },
  permissionTitle: {
    flexShrink: 1,
    fontSize: 12.5,
    fontWeight: '500',
  },
  permissionMore: {
    fontSize: 11.5,
    textDecorationLine: 'underline',
  },
  permissionBody: {
    paddingHorizontal: 6,
    paddingBottom: 6,
  },
  permissionRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 9,
    paddingHorizontal: 8,
    paddingVertical: 8,
    borderRadius: 9,
  },
  permissionRowIcon: {
    // 图标与标题首行对齐，而不是跟两行文字垂直居中。
    height: 18,
    justifyContent: 'center',
  },
  permissionRowTitle: {
    fontSize: 13,
    fontWeight: '500',
  },
  permissionRowDesc: {
    marginTop: 2,
    fontSize: 11,
    lineHeight: 15,
  },
  contextStats: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 10,
  },
  contextPercent: {
    fontSize: 26,
    fontWeight: '600',
    letterSpacing: -0.6,
  },
  contextUsed: {
    flexShrink: 1,
    fontSize: 11.5,
  },
  contextBar: {
    flexDirection: 'row',
    height: 8,
    marginHorizontal: 12,
    marginTop: 8,
    borderRadius: 4,
    overflow: 'hidden',
  },
  contextLegend: {
    paddingHorizontal: 12,
    paddingTop: 6,
  },
  contextLegendRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 24,
  },
  contextDot: {
    width: 8,
    height: 8,
    marginRight: 8,
    borderRadius: 4,
  },
  contextLegendLabel: {
    flex: 1,
    fontSize: 12.5,
  },
  contextLegendValue: {
    fontSize: 12.5,
  },
  contextLimitBlock: {
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 14,
  },
  contextLimitTitle: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  contextSlider: {
    position: 'relative',
    height: 22,
    marginTop: 10,
    justifyContent: 'center',
  },
  contextSliderTrack: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 7,
    height: 8,
    borderRadius: 4,
  },
  contextSliderFill: {
    position: 'absolute',
    left: 0,
    top: 7,
    height: 8,
    borderRadius: 4,
  },
  contextSliderThumb: {
    position: 'absolute',
    top: 1,
    width: 20,
    height: 20,
    borderWidth: 1,
    borderRadius: 10,
    shadowColor: '#151715',
    shadowOpacity: 0.18,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 3,
  },
  contextUnknownNote: {
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 14,
    fontSize: 11.5,
    lineHeight: 16,
  },
});
