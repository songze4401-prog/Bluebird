import React, { useEffect, useState } from 'react';
import { Image, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { V9_GLASS } from '../../theme';
import type { V9ContextUsageView, V9Sticker } from '../../backend/types';
import type { V9Model } from '../../data/settings-mock';
import { useV9 } from '../../V9Provider';
import {
  ContextPanel,
  ContextRing,
  ModelPanel,
  PermissionPanel,
  deriveContextMetrics,
  modelBrandIcon,
  permissionOption,
  type DesktopPermissionMode,
} from './ChatComposerPanels';

// 桌面端只保留「文件」入口：拍照/相册依赖系统选择器，在桌面场景不适用；
// 图片可以直接拖进窗口添加。
const QUICK_ACTIONS = [
  { id: 'file', label: '文件', icon: 'file', meta: '上传文档或视频' },
] as const;

/** 加号弹层里的二级面板：模型 / 权限 / 上下文。 */
type AttachPanel = 'model' | 'permission' | 'context';

const PANEL_TITLES: Record<AttachPanel, string> = {
  model: '模型',
  permission: '权限',
  context: '上下文用量',
};

/**
 * 桌面端加号弹层（独立前端）：与模型菜单同宽同圆角，
 * 贴着输入卡左侧向上展开；文件、表情、模型、权限、上下文都在这张卡里，
 * 后三者点进去是二级面板，返回按钮回到主列表。
 */
export function ChatAttachPopover({
  onClose,
  onAttach,
  stickers = [],
  showStickers = false,
  onSticker,
  onStickerBack,
  onStickerSelect,
  bottomOffset,
  models = [],
  selectedModel,
  onSelectModel,
  onConfigureModels,
  permissionMode,
  onChangePermissionMode,
  contextUsage,
  contextModelWindow,
  onRefreshContext,
  onSetContextLimit,
  showOffice = false,
  onOffice,
}: {
  onClose: () => void;
  onAttach: (value: '拍照' | '相册' | '文件') => void;
  /** 阶段 5C：制作文件入口。显隐由服务端能力开关决定，默认隐藏。 */
  showOffice?: boolean;
  onOffice?: () => void;
  stickers?: V9Sticker[];
  showStickers?: boolean;
  onSticker?: () => void;
  onStickerBack?: () => void;
  onStickerSelect?: (sticker: V9Sticker) => void;
  /** 输入卡距画布底部的偏移，弹层贴在它上方。 */
  bottomOffset: number;
  /** 可选模型列表；为空时不显示模型入口。 */
  models?: V9Model[];
  /** 当前选中的请求级模型（providerId + modelId）。 */
  selectedModel?: { providerId?: string; modelId: string } | null;
  onSelectModel?: (model: V9Model) => void;
  /** 模型面板底部的「配置模型」入口，跳到设置页。 */
  onConfigureModels?: () => void;
  /** 权限档位（纯 UI）；状态由 ChatScreen 持有，关掉弹层不丢。 */
  permissionMode: DesktopPermissionMode;
  onChangePermissionMode: (mode: DesktopPermissionMode) => void;
  /** 会话真实上下文用量；undefined 表示数据源不支持，不显示上下文入口。 */
  contextUsage?: V9ContextUsageView | null;
  /** 当前模型声明的窗口：快照还没拿到时作分母兜底。 */
  contextModelWindow?: number | null;
  /** 打开上下文面板时刷新一次真实用量。 */
  onRefreshContext?: () => void;
  /** 保存会话级上下文上限（packed tokens）。 */
  onSetContextLimit?: (tokens: number | null) => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const [panel, setPanel] = useState<AttachPanel | null>(null);

  // 模型必须能匹配到一条当前项才显示入口（列表为空时退化成文件/表情）。
  const activeModel =
    models.find(
      (model) =>
        model.id === selectedModel?.modelId &&
        (model.providerId ?? '') === (selectedModel?.providerId ?? '')
    ) ??
    models[0] ??
    null;
  const permission = permissionOption(permissionMode);
  const contextSupported = contextUsage !== undefined;
  const contextMetrics = deriveContextMetrics(contextUsage, contextModelWindow);
  const contextMeta =
    contextUsage && contextMetrics.windowTokens
      ? `已使用 ${contextMetrics.percentLabel}`
      : '查看用量明细';

  // 面板里的滚动条在玻璃卡上是一条白杠，隐藏掉（仍可滚轮/拖动）。
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const style = document.createElement('style');
    style.textContent = [
      '[data-testid="chat:attachment-sheet"] ::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}',
      '[data-testid="chat:attachment-sheet"] *{scrollbar-width:none!important;-ms-overflow-style:none!important}',
    ].join('');
    document.head.appendChild(style);
    return () => style.remove();
  }, []);

  return (
    <>
      <Pressable
        testID="chat:attachment-scrim"
        accessibilityRole="button"
        accessibilityLabel="关闭更多面板"
        onPress={onClose}
        style={styles.scrim}
      />
      {/* 52 = 输入卡底部内边距 + 参数行高度 + 6，弹层贴着参数行上方展开。 */}
      <View style={[styles.wrap, { bottom: bottomOffset + 52 }]} pointerEvents="box-none">
        <View style={styles.column} pointerEvents="box-none">
          <View
            testID="chat:attachment-sheet"
            accessibilityRole="alert"
            accessibilityLabel="添加内容"
            style={[styles.card, { backgroundColor: glass.card, borderColor: glass.hairline }]}
          >
            {showStickers ? (
              <>
                <Pressable
                  testID="chat:sticker-back"
                  accessibilityRole="button"
                  onPress={onStickerBack}
                  style={({ pressed }) => [
                    styles.row,
                    pressed && { backgroundColor: glass.washStrong },
                  ]}
                >
                  <View style={{ transform: [{ rotate: '180deg' }] }}>
                    <V9Icon name="chevron" size={15} color={colors.sec} />
                  </View>
                  <View style={styles.rowMain}>
                    <Text numberOfLines={1} style={[styles.rowName, { color: colors.ink }]}>
                      表情
                    </Text>
                    <Text numberOfLines={1} style={[styles.rowMeta, { color: colors.mut }]}>
                      返回添加内容
                    </Text>
                  </View>
                </Pressable>
                <View style={[styles.divider, { backgroundColor: glass.hairline }]} />
                {stickers.length === 0 ? (
                  <Text style={[styles.empty, { color: colors.sec }]}>表情仓库还是空的</Text>
                ) : (
                  <ScrollView style={styles.stickerScroll} contentContainerStyle={styles.stickerBody}>
                    <View style={styles.stickerGrid}>
                      {stickers.map((sticker) => (
                        <Pressable
                          key={sticker.id}
                          testID={`chat:sticker:${sticker.id}`}
                          accessibilityRole="button"
                          accessibilityLabel={sticker.name}
                          onPress={() => onStickerSelect?.(sticker)}
                          style={[styles.stickerCell, { backgroundColor: glass.wash }]}
                        >
                          <Image source={{ uri: sticker.imageUrl }} style={styles.stickerImage} resizeMode="contain" />
                        </Pressable>
                      ))}
                    </View>
                  </ScrollView>
                )}
              </>
            ) : panel ? (
              <>
                <Pressable
                  testID="chat:panel-back"
                  accessibilityRole="button"
                  accessibilityLabel={`返回添加内容，${PANEL_TITLES[panel]}`}
                  onPress={() => setPanel(null)}
                  style={({ pressed }) => [
                    styles.row,
                    pressed && { backgroundColor: glass.washStrong },
                  ]}
                >
                  <View style={{ transform: [{ rotate: '180deg' }] }}>
                    <V9Icon name="chevron" size={15} color={colors.sec} />
                  </View>
                  <View style={styles.rowMain}>
                    <Text numberOfLines={1} style={[styles.rowName, { color: colors.ink }]}>
                      {PANEL_TITLES[panel]}
                    </Text>
                    <Text numberOfLines={1} style={[styles.rowMeta, { color: colors.mut }]}>
                      返回添加内容
                    </Text>
                  </View>
                </Pressable>
                <View style={[styles.divider, { backgroundColor: glass.hairline }]} />
                {panel === 'model' && (
                  <ModelPanel
                    models={models}
                    selectedModel={selectedModel}
                    onSelect={(model) => {
                      onSelectModel?.(model);
                      onClose();
                    }}
                    onConfigure={
                      onConfigureModels
                        ? () => {
                            onClose();
                            onConfigureModels();
                          }
                        : undefined
                    }
                  />
                )}
                {panel === 'permission' && (
                  <PermissionPanel
                    value={permissionMode}
                    onChange={(mode) => {
                      onChangePermissionMode(mode);
                      onClose();
                    }}
                  />
                )}
                {panel === 'context' && contextSupported && (
                  <ContextPanel
                    usage={contextUsage ?? null}
                    modelWindow={contextModelWindow}
                    onSetLimit={onSetContextLimit}
                  />
                )}
              </>
            ) : (
              <View style={styles.content}>
                {QUICK_ACTIONS.map((action) => (
                  <Pressable
                    key={action.id}
                    testID={`chat:attach-action:${action.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={action.label}
                    onPress={() => onAttach(action.label)}
                    style={({ pressed }) => [
                      styles.row,
                      pressed && { backgroundColor: glass.washStrong },
                    ]}
                  >
                    <V9Icon name={action.icon} size={16} color={colors.sec} />
                    <View style={styles.rowMain}>
                      <Text numberOfLines={1} style={[styles.rowName, { color: colors.ink }]}>
                        {action.label}
                      </Text>
                      <Text numberOfLines={1} style={[styles.rowMeta, { color: colors.mut }]}>
                        {action.meta}
                      </Text>
                    </View>
                  </Pressable>
                ))}
                <Pressable
                  testID="chat:sticker-entry"
                  accessibilityRole="button"
                  accessibilityLabel="表情"
                  onPress={onSticker}
                  style={({ pressed }) => [
                    styles.row,
                    pressed && { backgroundColor: glass.washStrong },
                  ]}
                >
                  <V9Icon name="sticker" size={16} color={colors.sec} />
                  <View style={styles.rowMain}>
                    <Text numberOfLines={1} style={[styles.rowName, { color: colors.ink }]}>
                      表情
                    </Text>
                    <Text numberOfLines={1} style={[styles.rowMeta, { color: colors.mut }]}>
                      已收藏的表情包
                    </Text>
                  </View>
                </Pressable>
                {/* 阶段 5C：与手机端附件面板同口径的制作文件入口；服务端能力关闭时隐藏。 */}
                {showOffice && onOffice ? (
                  <Pressable
                    testID="chat:attach-action:office"
                    accessibilityRole="button"
                    accessibilityLabel="制作文件"
                    onPress={onOffice}
                    style={({ pressed }) => [
                      styles.row,
                      pressed && { backgroundColor: glass.washStrong },
                    ]}
                  >
                    <V9Icon name="file" size={16} color={colors.sec} />
                    <View style={styles.rowMain}>
                      <Text numberOfLines={1} style={[styles.rowName, { color: colors.ink }]}>
                        制作文件
                      </Text>
                      <Text numberOfLines={1} style={[styles.rowMeta, { color: colors.mut }]}>
                        Word / Excel / Markdown / CSV / TXT
                      </Text>
                    </View>
                  </Pressable>
                ) : null}
                <View style={[styles.divider, { backgroundColor: glass.hairline, marginVertical: 4 }]} />
                {activeModel && (
                  <Pressable
                    testID="chat:attach-panel:model"
                    accessibilityRole="button"
                    accessibilityLabel={`模型，当前 ${activeModel.name}`}
                    onPress={() => setPanel('model')}
                    style={({ pressed }) => [
                      styles.row,
                      pressed && { backgroundColor: glass.washStrong },
                    ]}
                  >
                    <V9Icon name={modelBrandIcon(activeModel)} size={16} color={colors.sec} />
                    <View style={styles.rowMain}>
                      <Text numberOfLines={1} style={[styles.rowName, { color: colors.ink }]}>
                        模型
                      </Text>
                      <Text numberOfLines={1} style={[styles.rowMeta, { color: colors.mut }]}>
                        {activeModel.name}
                      </Text>
                    </View>
                    <V9Icon name="chevron" size={13} color={colors.mut} />
                  </Pressable>
                )}
                <Pressable
                  testID="chat:attach-panel:permission"
                  accessibilityRole="button"
                  accessibilityLabel={`权限，当前 ${permission.label}`}
                  onPress={() => setPanel('permission')}
                  style={({ pressed }) => [
                    styles.row,
                    pressed && { backgroundColor: glass.washStrong },
                  ]}
                >
                  <V9Icon
                    name={permission.icon}
                    size={16}
                    color={permission.warning ? colors.warn : colors.sec}
                  />
                  <View style={styles.rowMain}>
                    <Text numberOfLines={1} style={[styles.rowName, { color: colors.ink }]}>
                      权限
                    </Text>
                    <Text numberOfLines={1} style={[styles.rowMeta, { color: colors.mut }]}>
                      {permission.label}
                    </Text>
                  </View>
                  <V9Icon name="chevron" size={13} color={colors.mut} />
                </Pressable>
                {contextSupported && (
                  <Pressable
                    testID="chat:attach-panel:context"
                    accessibilityRole="button"
                    accessibilityLabel={`上下文用量，${contextMeta}`}
                    onPress={() => {
                      setPanel('context');
                      onRefreshContext?.();
                    }}
                    style={({ pressed }) => [
                      styles.row,
                      pressed && { backgroundColor: glass.washStrong },
                    ]}
                  >
                    <ContextRing ratio={contextMetrics.ratio} size={16} />
                    <View style={styles.rowMain}>
                      <Text numberOfLines={1} style={[styles.rowName, { color: colors.ink }]}>
                        上下文
                      </Text>
                      <Text numberOfLines={1} style={[styles.rowMeta, { color: colors.mut }]}>
                        {contextMeta}
                      </Text>
                    </View>
                    <V9Icon name="chevron" size={13} color={colors.mut} />
                  </Pressable>
                )}
              </View>
            )}
          </View>
        </View>
      </View>
    </>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  scrim: {
    ...FILL,
    zIndex: 18,
  },
  wrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 24,
    zIndex: 19,
  },
  column: {
    width: '100%',
    // 跟输入卡同宽，弹层边界和卡片边界对齐。
    maxWidth: 772,
    alignItems: 'flex-start',
    // 加号是参数行第一个按钮，距卡片左缘 10（输入卡 paddingHorizontal）；
    // 弹层左缘跟着它走，而不是贴卡片外缘。
    paddingLeft: 10,
  },
  card: {
    width: '100%',
    maxWidth: 340,
    borderWidth: 1,
    borderRadius: 14,
    overflow: 'hidden',
    shadowColor: '#151715',
    shadowOpacity: 0.12,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 16,
  },
  content: {
    padding: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    height: 48,
    paddingHorizontal: 8,
    borderRadius: 9,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
  },
  rowName: {
    fontSize: 13,
    fontWeight: '500',
  },
  rowMeta: {
    marginTop: 1,
    fontSize: 11,
  },
  divider: {
    height: 1,
  },
  empty: {
    fontSize: 12.5,
    paddingVertical: 20,
    textAlign: 'center',
  },
  stickerScroll: {
    maxHeight: 348,
  },
  stickerBody: {
    padding: 6,
  },
  // 固定 72 的贴纸格：不做流式拉伸，避免最后一格被放得过大。
  stickerGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  stickerCell: {
    width: 72,
    height: 72,
    borderRadius: 12,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stickerImage: {
    width: '82%',
    height: '82%',
  },
});
