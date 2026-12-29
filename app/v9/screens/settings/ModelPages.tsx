import React, { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { SettingsCard, SettingsPage, SettingsSegment, SettingsSheet, SettingsToggle } from '../../components/settings/SettingsPrimitives';
import { isV9DesktopLayout } from '../../desktop/detect';
import { V9_MODELS, type V9Model } from '../../data/settings-mock';
import { useV9 } from '../../V9Provider';
import type { V9ModelSource, V9SearchMcpConfig, V9SearchMcpService, V9SearchMcpTestResult } from '../../backend/types';

const BUILTIN_PROVIDER_ID = 'deepseek';

// 与服务端 MODEL_ID_RE 对齐（api-configs.js）：聚合供应商的官方命名带 `/`。
const MODEL_ID_OK_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

type ModelViewState = 'demo' | 'loading' | 'ready' | 'error';

/**
 * 默认模型的唯一标识：供应商 + 模型。
 * 只比较 model.id 会把两家供应商的同名模型同时标成「默认」。
 */
function modelKey(model: { providerId?: string; id: string }): string {
  return `${model.providerId ?? 'local'}/${model.id}`;
}


/** 环形选中态：外圈 + 内点。 */
function SelectRing({ selected, colors }: { selected: boolean; colors: { ink: string; line: string } }) {
  return (
    <View style={[styles.ringOuter, { borderColor: selected ? colors.ink : colors.line }]}>
      {selected && <View style={[styles.ringInner, { backgroundColor: colors.ink }]} />}
    </View>
  );
}

export function ModelPage({ onBack, onCustom, modelSource }: { onBack: () => void; onCustom: () => void; modelSource?: V9ModelSource }) {
  const { colors, showToast } = useV9();
  // 分组标签的弱化色只在桌面生效，手机端保持原来的默认字色。
  const desktop = isV9DesktopLayout();
  // 注入真实数据源时从空数组开始：空列表是真实状态，不能拿示例模型冒充。
  const [models, setModels] = useState<V9Model[]>(modelSource ? [] : V9_MODELS);
  const [modelState, setModelState] = useState<ModelViewState>(modelSource ? 'loading' : 'demo');
  const [selectedKey, setSelectedKey] = useState(() => (modelSource ? '' : modelKey(V9_MODELS[0])));
  const [reloadToken, setReloadToken] = useState(0);
  // 联网搜索使用内置 DeepSeek Tools API：打包版没有 .env，需要在设置里单独录入。
  const [searchKey, setSearchKey] = useState('');
  const [savingSearchKey, setSavingSearchKey] = useState(false);
  const [sheetModel, setSheetModel] = useState<V9Model | null>(null);
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null);
  const [syncingProvider, setSyncingProvider] = useState<string | null>(null);
  // 连续切换时只认最后一次点击，避免旧响应把默认标识改回去。
  const selectSeq = useRef(0);

  // 供应商分组：同一家服务商的所有模型折成一张卡片。
  // key 用 providerId ?? 'local'（历史重复供应商各自成卡）。
  const groups = models.reduce<Array<{ key: string; providerId: string | undefined; name: string; models: V9Model[] }>>(
    (accumulator, model) => {
      const key = model.providerId ?? 'local';
      const existing = accumulator.find((group) => group.key === key);
      if (existing) {
        existing.models.push(model);
        return accumulator;
      }
      accumulator.push({
        key,
        providerId: model.providerId,
        name: model.providerName ?? '自定义供应商',
        models: [model],
      });
      return accumulator;
    },
    []
  );

  // 注入真实数据源时异步加载；失败进入 error，未注入时保持冻结示例。
  function applyLoaded(live: V9Model[], def: { providerId: string; modelId: string } | null) {
    setModels(live);
    if (def) {
      setSelectedKey(`${def.providerId}/${def.modelId}`);
      return;
    }
    const current = live.find((model) => model.isDefault);
    setSelectedKey(current ? modelKey(current) : '');
  }

  async function reload() {
    if (!modelSource) return;
    const [live, def] = await Promise.all([modelSource.list(), modelSource.getDefault()]);
    applyLoaded(live, def);
    setModelState('ready');
  }

  useEffect(() => {
    if (!modelSource) return;
    let cancelled = false;
    Promise.all([modelSource.list(), modelSource.getDefault()]).then(([live, def]) => {
      if (cancelled) return;
      applyLoaded(live, def);
      setModelState('ready');
    }).catch(() => {
      if (!cancelled) setModelState('error');
    });
    return () => { cancelled = true; };
  }, [modelSource, reloadToken]);

  function retryLoad() {
    if (!modelSource) return;
    setModelState('loading');
    setReloadToken((value) => value + 1);
  }

  async function selectModel(model: V9Model) {
    const nextKey = modelKey(model);
    if (!modelSource || !model.providerId) {
      setSelectedKey(nextKey);
      return;
    }
    const seq = ++selectSeq.current;
    const previousKey = selectedKey;
    setSelectedKey(nextKey);
    try {
      await modelSource.setDefault(model.providerId, model.id);
    } catch (error) {
      if (seq !== selectSeq.current) return;
      // 失败恢复原默认，并回读服务端真实值，避免界面残留两个默认标识。
      setSelectedKey(previousKey);
      showToast(error instanceof Error ? error.message : '设置默认失败');
      void reload().catch(() => undefined);
      return;
    }
    if (seq !== selectSeq.current) return;
    // 连续点击时响应可能乱序：最终以服务端回读的唯一默认值为准。
    try {
      const def = await modelSource.getDefault();
      if (seq === selectSeq.current) {
        setSelectedKey(def ? `${def.providerId}/${def.modelId}` : nextKey);
      }
    } catch {
      // 回读失败保留成功回执对应的选择。
    }
    showToast('已设为默认模型');
  }

  async function deleteModel(model: V9Model) {
    setSheetModel(null);
    // 没有真实数据源时是冻结演示模式：只做本地移除，供 UI 验收使用。
    if (!modelSource) {
      const remaining = models.filter((item) => item.id !== model.id);
      setModels(remaining);
      if (selectedKey === modelKey(model)) setSelectedKey(remaining[0] ? modelKey(remaining[0]) : '');
      showToast('模型已删除');
      return;
    }
    if (!model.providerId || model.providerId === BUILTIN_PROVIDER_ID) return;
    try {
      await modelSource.removeModel(model.providerId, model.id);
      await reload();
      showToast('模型已删除');
    } catch (error) {
      // 服务端保护（默认模型等）会给出中文原因，原样透出。
      showToast(error instanceof Error ? error.message : '删除失败');
    }
  }

  async function deleteProvider(model: V9Model) {
    setSheetModel(null);
    if (!modelSource?.remove || !model.providerId) return;
    try {
      await modelSource.remove(model.providerId);
      await reload();
      showToast('供应商已删除');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '删除供应商失败');
    }
  }

  /** 读取接口模型：探测上游 /models，合并本地缺失的模型后刷新列表。 */
  async function syncProviderModels(group: { key: string; providerId: string | undefined }) {
    if (!modelSource?.syncModels || !group.providerId || syncingProvider) return;
    setSyncingProvider(group.key);
    try {
      const { added } = await modelSource.syncModels(group.providerId);
      await reload();
      showToast(added > 0 ? `已读取接口模型，新增 ${added} 个` : '接口模型已是最全，无新增');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '读取接口模型失败');
    } finally {
      setSyncingProvider(null);
    }
  }

  /** 切换单个模型的工具能力：写回该供应商的完整模型清单，避免丢其它模型的能力。 */
  async function toggleModelTools(model: V9Model) {
    if (!modelSource?.update || !model.providerId) return;
    const nextTools = model.capabilities?.tools !== true;
    const siblings = models.filter(
      (item) => (item.providerId ?? 'local') === (model.providerId ?? 'local')
    );
    try {
      await modelSource.update(model.providerId, {
        models: siblings.map((item) => ({
          id: item.id,
          name: item.name,
          capabilities: {
            vision: item.capabilities?.vision === true,
            tools: item.id === model.id ? nextTools : item.capabilities?.tools === true,
            reasoning: item.capabilities?.reasoning === true,
          },
          ...(item.visionCapabilitySource ? { visionCapabilitySource: item.visionCapabilitySource } : {}),
          toolsCapabilitySource: item.id === model.id ? 'manual' : item.toolsCapabilitySource,
          reasoningCapabilitySource: item.reasoningCapabilitySource,
        })),
      });
      await reload();
      setSheetModel((previous) =>
        previous && previous.id === model.id
          ? {
              ...previous,
              capabilities: { ...(previous.capabilities ?? {}), tools: nextTools },
              toolsCapabilitySource: 'manual',
            }
          : previous
      );
      showToast(nextTools ? '已开启工具调用' : '已关闭工具调用');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存模型能力失败');
    }
  }

  /** 手动开关视觉输入；该来源会阻止后续上游同步覆盖用户选择。 */
  async function toggleModelVision(model: V9Model) {
    if (!modelSource?.update || !model.providerId) return;
    const nextVision = model.capabilities?.vision !== true;
    const siblings = models.filter(
      (item) => (item.providerId ?? 'local') === (model.providerId ?? 'local')
    );
    try {
      await modelSource.update(model.providerId, {
        models: siblings.map((item) => ({
          id: item.id,
          name: item.name,
          capabilities: {
            vision: item.id === model.id ? nextVision : item.capabilities?.vision === true,
            tools: item.capabilities?.tools === true,
            reasoning: item.capabilities?.reasoning === true,
          },
          visionCapabilitySource: item.id === model.id ? 'manual' : item.visionCapabilitySource,
          toolsCapabilitySource: item.toolsCapabilitySource,
          reasoningCapabilitySource: item.reasoningCapabilitySource,
        })),
      });
      await reload();
      setSheetModel((previous) =>
        previous && previous.id === model.id
          ? {
              ...previous,
              capabilities: { ...(previous.capabilities ?? {}), vision: nextVision },
              visionCapabilitySource: 'manual',
            }
          : previous
      );
      showToast(nextVision ? '已开启视觉输入' : '已关闭视觉输入');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存模型能力失败');
    }
  }

  /** 保存联网搜索的内置 DeepSeek Key：成功后服务端会即时注册 web_search/web_fetch。 */
  async function saveSearchKey() {
    if (!modelSource?.setBuiltinKey || savingSearchKey) return;
    const key = searchKey.trim();
    if (!key) {
      showToast('请输入 DeepSeek API Key');
      return;
    }
    setSavingSearchKey(true);
    try {
      const result = await modelSource.setBuiltinKey(key);
      setSearchKey('');
      showToast(result.webToolsReady ? '已保存，联网搜索已启用' : '已保存，联网搜索暂不可用');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存联网搜索 Key 失败');
    } finally {
      setSavingSearchKey(false);
    }
  }

  function canDelete(model: V9Model) {
    // 真实数据源下内置模型不可删；演示模式保留本地删除入口。
    return Boolean(!modelSource || (model.providerId && model.providerId !== BUILTIN_PROVIDER_ID));
  }

  const sheetIsDefault = !!sheetModel && selectedKey === modelKey(sheetModel);
  const sheetCanDelete = !!sheetModel && canDelete(sheetModel);
  const sheetCanDeleteProvider = !!sheetModel
    && !!modelSource?.remove
    && !!sheetModel.providerId
    && sheetModel.providerId !== BUILTIN_PROVIDER_ID;
  const sheetCanEditTools = !!sheetModel
    && !!modelSource?.update
    && !!sheetModel.providerId
    && sheetModel.providerId !== BUILTIN_PROVIDER_ID;
  const sheetCanEditVision = sheetCanEditTools;

  return (
    <SettingsPage
      testID="settings:model:screen"
      title="模型"
      subtitle="默认模型与自定义供应商"
      onBack={onBack}
      overlay={
        <SettingsSheet visible={!!sheetModel} title="管理模型" onClose={() => setSheetModel(null)}>
          {sheetModel && (
            <View>
              <View style={[styles.sheetModelBox, { backgroundColor: colors.soft }]}>
                <Text numberOfLines={1} style={[styles.sheetModelName, { color: colors.ink }]}>{sheetModel.name}</Text>
                <Text numberOfLines={1} style={[styles.sheetModelDesc, { color: colors.mut }]}>{sheetModel.description}</Text>
              </View>
              {sheetCanEditTools && (
                <View testID={`settings:model-tools-row:${sheetModel.id}`} style={[styles.sheetToolsRow, { backgroundColor: colors.soft }]}>
                  <View style={styles.sheetToolsCopy}>
                    <Text style={[styles.sheetToolsTitle, { color: colors.ink }]}>工具调用</Text>
                    <Text style={[styles.sheetToolsHint, { color: colors.mut }]}>
                      办公文件生成与 Agent 工具需要模型支持 Tool Calling
                    </Text>
                  </View>
                  <SettingsToggle
                    testID={`settings:model-tools:${sheetModel.id}`}
                    label={`${sheetModel.name} 工具调用`}
                    value={sheetModel.capabilities?.tools === true}
                    onChange={() => void toggleModelTools(sheetModel)}
                  />
                </View>
              )}
              {sheetCanEditVision && (
                <View testID={`settings:model-vision-row:${sheetModel.id}`} style={[styles.sheetToolsRow, { backgroundColor: colors.soft }]}>
                  <View style={styles.sheetToolsCopy}>
                    <Text style={[styles.sheetToolsTitle, { color: colors.ink }]}>视觉输入</Text>
                    <Text style={[styles.sheetToolsHint, { color: colors.mut }]}>允许该模型处理随消息上传的图片</Text>
                  </View>
                  <SettingsToggle
                    testID={`settings:model-vision:${sheetModel.id}`}
                    label={`${sheetModel.name} 视觉输入`}
                    value={sheetModel.capabilities?.vision === true}
                    onChange={() => void toggleModelVision(sheetModel)}
                  />
                </View>
              )}
              {sheetIsDefault && (
                <View testID={`settings:model-default-hint:${sheetModel.id}`} style={[styles.sheetHint, { backgroundColor: colors.soft }]}>
                  <Text style={[styles.sheetHintText, { color: colors.warn }]}>该模型是当前默认模型，删除前请先切换到其他模型。</Text>
                </View>
              )}
              {sheetCanDelete ? (
                <Pressable
                  testID={`settings:model-delete:${sheetModel.id}`}
                  accessibilityRole="button"
                  onPress={() => deleteModel(sheetModel)}
                  style={[styles.sheetAction, { backgroundColor: colors.soft }]}
                >
                  <Text style={[styles.sheetActionText, { color: colors.down }]}>删除模型</Text>
                </Pressable>
              ) : (
                <View style={[styles.sheetAction, { backgroundColor: colors.soft }]}>
                  <Text style={[styles.sheetActionText, { color: colors.mut }]}>内置模型不可删除</Text>
                </View>
              )}
              {sheetCanDeleteProvider && (
                <Pressable
                  testID={`settings:model-provider-delete:${sheetModel.id}`}
                  accessibilityRole="button"
                  onPress={() => deleteProvider(sheetModel)}
                  style={[styles.sheetAction, { backgroundColor: colors.soft }]}
                >
                  <Text style={[styles.sheetActionText, { color: colors.down }]}>删除供应商（含全部模型）</Text>
                </Pressable>
              )}
            </View>
          )}
        </SettingsSheet>
      }
    >
      <Text style={[styles.sectionLabel, desktop && { color: colors.mut }]}>自定义模型</Text>
      <SettingsCard testID="settings:model:custom-card" style={styles.customCard}>
        <Pressable
          testID="settings:custom-model-card"
          accessibilityRole="button"
          onPress={onCustom}
          style={({ pressed }) => [styles.customRow, pressed && { opacity: 0.6 }]}
        >
          <View style={[styles.plusBox, { backgroundColor: colors.soft }]}>
            <V9Icon name="plus" size={20} color={colors.ink} />
          </View>
          <View style={styles.customMain}>
            <Text style={[styles.customTitle, { color: colors.ink }]}>自定义模型</Text>
            <Text style={[styles.customSub, { color: colors.mut }]}>OpenAI 兼容接口</Text>
          </View>
          <V9Icon name="chevron" size={18} color={colors.ink} />
        </Pressable>
      </SettingsCard>

      <Text style={[styles.sectionLabel, desktop && { color: colors.mut }]}>我的模型</Text>
      <SettingsCard testID="settings:my-models-group">
        {groups.map((group, groupIndex) => {
          const expanded = expandedProvider === group.key;
          const defaultModel = group.models.find((model) => modelKey(model) === selectedKey);
          return (
            <View
              key={group.key}
              style={[styles.providerBlock, groupIndex > 0 && styles.bordered, { borderTopColor: colors.line }]}
            >
              <Pressable
                testID={`settings:provider-card:${group.providerId ?? group.key}`}
                accessibilityRole="button"
                accessibilityState={{ expanded }}
                onPress={() => setExpandedProvider(expanded ? null : group.key)}
                style={styles.providerRow}
              >
                <View style={[styles.letterBox, { backgroundColor: colors.soft }]}>
                  <Text style={[styles.letterText, { color: colors.ink }]}>
                    {(group.name[0] ?? '?').toUpperCase()}
                  </Text>
                </View>
                <View style={styles.modelMain}>
                  <Text numberOfLines={1} style={[styles.modelTitle, { color: colors.ink }]}>{group.name}</Text>
                  <Text numberOfLines={2} style={[styles.modelSub, { color: colors.mut }]}>
                    {`已连接 · ${group.models.length} 个模型${defaultModel ? ` · 默认 ${defaultModel.name} 在用` : ''}`}
                  </Text>
                </View>
                <V9Icon name="chevron" size={16} color={colors.mut} />
              </Pressable>
              {expanded && (
                <View style={styles.providerExpand}>
                  {group.models.map((model) => (
                    <View key={`${model.providerId ?? 'local'}/${model.id}`} style={styles.modelWrap}>
                      <Pressable
                        testID={`settings:model-card:${model.id}`}
                        accessibilityRole="button"
                        accessibilityState={{ selected: selectedKey === modelKey(model) }}
                        onPress={() => selectModel(model)}
                        style={[styles.modelRow, selectedKey === modelKey(model) && { backgroundColor: colors.soft }]}
                      >
                        <View style={styles.modelMain}>
                          <Text numberOfLines={1} style={[styles.modelTitle, { color: colors.ink }]}>{model.name}</Text>
                          <View style={styles.chipRow}>
                            {model.description.split(' · ').map((chip) => (
                              <View key={chip} style={[styles.capChip, { backgroundColor: colors.soft }]}>
                                <Text style={[styles.capChipText, { color: colors.mut }]}>
                                  {chip.endsWith('窗口声明') ? chip.replace(' 窗口声明', '') : chip}
                                </Text>
                              </View>
                            ))}
                          </View>
                        </View>
                        <SelectRing selected={selectedKey === modelKey(model)} colors={colors} />
                      </Pressable>
                      {canDelete(model) && (
                        <Pressable
                          testID={`settings:model-menu-button:${model.id}`}
                          accessibilityRole="button"
                          accessibilityLabel="模型更多操作"
                          onPress={() => setSheetModel(model)}
                          style={styles.more}
                          hitSlop={6}
                        >
                          <V9Icon name="menu-lines" size={20} color={colors.mut} />
                        </Pressable>
                      )}
                    </View>
                  ))}
                  {!!modelSource?.syncModels && !!group.providerId && (
                    <Pressable
                      testID={`settings:provider-sync:${group.providerId}`}
                      accessibilityRole="button"
                      disabled={syncingProvider === group.key}
                      onPress={() => syncProviderModels(group)}
                      style={[styles.syncButton, { backgroundColor: colors.soft }, syncingProvider === group.key && { opacity: 0.5 }]}
                    >
                      <Text style={[styles.syncButtonText, { color: colors.ink }]}>
                        {syncingProvider === group.key ? '读取中…' : '读取接口模型'}
                      </Text>
                    </Pressable>
                  )}
                </View>
              )}
            </View>
          );
        })}
        {modelState === 'loading' && (
          <View testID="settings:model-loading" style={styles.empty}>
            <Text style={[styles.emptyHint, { color: colors.mut }]}>正在加载模型…</Text>
          </View>
        )}
        {modelState === 'error' && (
          <View testID="settings:model-load-error" style={styles.empty}>
            <Text style={[styles.emptyText, { color: colors.mut }]}>模型加载失败</Text>
            <Text style={[styles.emptyHint, { color: colors.mut }]}>没能读取服务端模型列表，这里不会显示示例供应商。</Text>
            <Pressable
              testID="settings:model-load-retry"
              accessibilityRole="button"
              onPress={retryLoad}
              style={[styles.syncButton, { backgroundColor: colors.soft, marginHorizontal: 0 }]}
            >
              <Text style={[styles.syncButtonText, { color: colors.ink }]}>重试</Text>
            </Pressable>
          </View>
        )}
        {(modelState === 'ready' || modelState === 'demo') && models.length === 0 && (
          <View testID="settings:model-empty" style={styles.empty}>
            <View style={[styles.emptyIcon, { backgroundColor: colors.soft }]}>
              <V9Icon name="plus" size={22} color={colors.mut} />
            </View>
            <Text style={[styles.emptyText, { color: colors.mut }]}>还没有模型</Text>
            <Text style={[styles.emptyHint, { color: colors.mut }]}>点上方「自定义模型」添加供应商</Text>
          </View>
        )}
      </SettingsCard>

      {!!modelSource?.setBuiltinKey && (
        <>
          <Text style={[styles.sectionLabel, desktop && { color: colors.mut }]}>内置搜索 Key（备用）</Text>
          <SettingsCard testID="settings:model-search-key">
            <View style={styles.fieldRow}>
              <Text style={[styles.fieldRowLabel, { color: colors.ink }]}>Key</Text>
              <TextInput
                testID="settings:model-search-key-input"
                accessibilityLabel="联网搜索 DeepSeek API Key"
                value={searchKey}
                onChangeText={setSearchKey}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="输入 DeepSeek API Key"
                placeholderTextColor={colors.mut}
                style={[
                  styles.rowInput,
                  {
                    color: colors.ink,
                    ...(Platform.OS === 'web'
                      ? { outlineStyle: 'solid' as const, outlineWidth: 0 }
                      : null),
                  },
                ]}
              />
            </View>
            <Text style={[styles.fieldHint, { color: colors.mut }]}>
              联网搜索使用 DeepSeek Tools API，与内置模型共用 Key；留空不影响聊天与办公文件。
            </Text>
            <Pressable
              testID="settings:model-search-key-save"
              accessibilityRole="button"
              disabled={savingSearchKey}
              onPress={() => void saveSearchKey()}
              style={[styles.searchSave, { backgroundColor: colors.soft }, savingSearchKey && { opacity: 0.5 }]}
            >
              <Text style={[styles.searchSaveText, { color: colors.ink }]}>
                {savingSearchKey ? '保存中…' : '保存并启用联网搜索'}
              </Text>
            </Pressable>
          </SettingsCard>
        </>
      )}
    </SettingsPage>
  );
}

export function CustomModelPage({ onBack, modelSource }: { onBack: () => void; modelSource?: V9ModelSource }) {
  const { colors, showToast } = useV9();
  const desktop = isV9DesktopLayout();
  // 产品收敛：自定义模型只保留 OpenAI 兼容接口一种，供应商选择收进弹层。
  const [supplierOpen, setSupplierOpen] = useState(false);
  const [customModelId, setCustomModelId] = useState('');
  // 自定义模型默认按支持工具处理：OpenAI 兼容模型多数支持 Tool Calling；
  // 不支持的模型可以在这里关掉，避免 Agent 请求被上游拒绝。
  const [toolsEnabled, setToolsEnabled] = useState(true);
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'failed'>('idle');
  const [testError, setTestError] = useState('');
  const [createdProviderId, setCreatedProviderId] = useState<string | null>(null);
  const [addedSig, setAddedSig] = useState<string | null>(null);
  const [focusedField, setFocusedField] = useState<string | null>(null);

  function currentModelId() {
    return customModelId.trim();
  }

  function baseUrlForSave() {
    return baseUrl.trim();
  }

  function configSignature() {
    return `${currentModelId()}|${baseUrlForSave()}|${apiKey.trim()}|tools=${toolsEnabled}`;
  }

  function chooseCustomSupplier() {
    setSupplierOpen(false);
    setTestStatus('idle');
    setTestError('');
  }

  /** 连接测试：内联校验 → 建/改供应商 → 真实连通性测试。返回可用的 providerId。 */
  async function runConnectionTest(): Promise<string | null> {
    if (testStatus === 'testing') return null;
    const selectedModel = currentModelId();
    const url = baseUrlForSave();
    if (!apiKey.trim() || !selectedModel || !url) {
      showToast('请先完整填写模型配置');
      return null;
    }
    // 内联校验：给具体原因，不打一整轮服务端校验往返。
    if (!MODEL_ID_OK_RE.test(selectedModel)) {
      showToast('模型 ID 只能包含字母数字 . _ : - /');
      return null;
    }
    if (!url.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(url)) {
      showToast('接口地址需要以 https:// 开头（本机地址可用 http）');
      return null;
    }
    setTestStatus('testing');
    setTestError('');
    try {
      // 真机：先创建/更新服务商（服务端会做 SSRF 校验），再走真实连通性测试。
      // 没有数据源时（冻结验收）保持原 mock 行为。
      if (!modelSource) {
        // 冻结验收：保持原来的定时器行为，不引入 await（fake timer 会挂起）。
        setTimeout(() => setTestStatus('success'), 800);
        return null;
      }
      // 防重复：同一份配置只建一次供应商；配置变更走 PATCH 更新，绝不堆积。
      const sig = configSignature();
      let providerId = createdProviderId;
      if (providerId && sig !== addedSig) {
        if (modelSource.update) {
          await modelSource.update(providerId, {
            name: '自定义供应商',
            baseUrl: url,
            apiKey: apiKey.trim(),
            models: [
              {
                id: selectedModel,
                name: selectedModel,
                capabilities: { tools: toolsEnabled },
              },
            ],
          });
          setAddedSig(sig);
        } else {
          const { providerId: newId } = await modelSource.add({
            name: '自定义供应商',
            baseUrl: url,
            apiKey: apiKey.trim(),
            modelId: selectedModel,
            capabilities: { tools: toolsEnabled },
          });
          providerId = newId;
          setCreatedProviderId(newId);
          setAddedSig(sig);
        }
      } else if (!providerId) {
        const { providerId: newId } = await modelSource.add({
          name: '自定义供应商',
          baseUrl: url,
          apiKey: apiKey.trim(),
          modelId: selectedModel,
          capabilities: { tools: toolsEnabled },
        });
        providerId = newId;
        setCreatedProviderId(newId);
        setAddedSig(sig);
      }
      const ok = await modelSource.test(providerId);
      setTestStatus(ok ? 'success' : 'failed');
      if (!ok) setTestError('连接失败，请检查 API Key 与模型 ID');
      showToast(ok ? '连接成功' : '连接失败，请检查配置');
      return ok ? providerId : null;
    } catch (error) {
      setTestStatus('failed');
      const message = error instanceof Error ? error.message : '连接失败';
      setTestError(message);
      showToast(message);
      return null;
    }
  }

  const statusDotColor = testStatus === 'success' ? colors.up : testStatus === 'failed' ? colors.down : testStatus === 'testing' ? colors.warn : colors.line;
  const canSave = !!apiKey.trim() && !!currentModelId() && !!baseUrlForSave();

  function focusBorder(field: string) {
    return focusedField === field ? colors.ink : colors.line;
  }

  return (
    <SettingsPage
      testID="settings:custom-model:screen"
      title="自定义模型"
      subtitle="接入 OpenAI 兼容接口"
      onBack={onBack}
      overlay={
        <SettingsSheet visible={supplierOpen} title="选择接口" onClose={() => setSupplierOpen(false)}>
          <View testID="settings:supplier-options">
            <Pressable
              testID="settings:supplier-option:custom"
              accessibilityRole="button"
              accessibilityState={{ selected: true }}
              onPress={chooseCustomSupplier}
              style={[styles.supplierOption, { backgroundColor: colors.soft }]}
            >
              <View style={[styles.supplierIcon, { backgroundColor: colors.surface }]}>
                <V9Icon name="plus" size={18} color={colors.ink} />
              </View>
              <Text style={[styles.supplierOptionText, { color: colors.ink }]}>OpenAI 兼容</Text>
              <SelectRing selected colors={colors} />
            </Pressable>
          </View>
        </SettingsSheet>
      }
    >
      <Text style={[styles.fieldLabel, desktop && { color: colors.mut }]}>接口</Text>
      <SettingsCard testID="settings:supplier-card" style={styles.fieldCard}>
        <View style={styles.fieldRow}>
          <Text style={[styles.fieldRowLabel, { color: colors.ink }]}>接口</Text>
          <View style={styles.chipsWrap}>
            <Pressable
              testID="settings:supplier-trigger"
              accessibilityRole="button"
              accessibilityState={{ selected: true }}
              onPress={() => setSupplierOpen(true)}
              style={[styles.chip, { backgroundColor: colors.ink }]}
            >
              <Text style={[styles.chipText, { color: colors.surface }]}>OpenAI 兼容</Text>
            </Pressable>
          </View>
        </View>
      </SettingsCard>

      <Text style={[styles.fieldLabel, desktop && { color: colors.mut }]}>接口地址</Text>
      <SettingsCard testID="settings:base-url-card" style={styles.fieldCard}>
        <View style={styles.fieldRow}>
          <Text style={[styles.fieldRowLabel, { color: colors.ink }]}>地址</Text>
          <TextInput
            testID="settings:base-url"
            accessibilityLabel="接口地址"
            value={baseUrl}
            onChangeText={setBaseUrl}
            onFocus={() => setFocusedField('baseUrl')}
            onBlur={() => setFocusedField(null)}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            placeholder="输入地址"
            placeholderTextColor={colors.mut}
            // RN Web 的 TextInput 聚焦时走浏览器默认的金色焦点环，和这套卡不搭；
            // 显式改成 solid + 0 宽（auto 会忽略宽度），只保留 keyBox 的焦点描边。
            style={[
              styles.rowInput,
              {
                color: colors.ink,
                ...(Platform.OS === 'web'
                  ? { outlineStyle: 'solid' as const, outlineWidth: 0 }
                  : null),
              },
            ]}
          />
        </View>
      </SettingsCard>

      <Text style={[styles.fieldLabel, desktop && { color: colors.mut }]}>模型选择</Text>
      <SettingsCard testID="settings:model-selection" style={styles.fieldCard}>
        <View style={[styles.keyBox, { backgroundColor: colors.soft, borderColor: focusBorder('customModelId') }]}>
          <TextInput
            testID="settings:custom-model-id"
            accessibilityLabel="自定义模型 ID"
            value={customModelId}
            onChangeText={setCustomModelId}
            onFocus={() => setFocusedField('customModelId')}
            onBlur={() => setFocusedField(null)}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="输入模型"
            placeholderTextColor={colors.mut}
            // 同接口地址：关掉浏览器默认焦点环（solid + 0 宽）。
            style={[
              styles.modelInputTall,
              {
                color: colors.ink,
                ...(Platform.OS === 'web'
                  ? { outlineStyle: 'solid' as const, outlineWidth: 0 }
                  : null),
              },
            ]}
          />
        </View>
        <Text style={[styles.fieldHint, { color: colors.mut }]}>支持字母数字与 . _ : - /（聚合供应商命名）</Text>
      </SettingsCard>

      <Text style={[styles.fieldLabel, desktop && { color: colors.mut }]}>模型能力</Text>
      <SettingsCard testID="settings:model-tools-card" style={styles.fieldCard}>
        <View style={styles.toolsRow}>
          <View style={styles.toolsCopy}>
            <Text style={[styles.fieldRowLabel, { color: colors.ink }]}>工具调用</Text>
            <Text style={[styles.fieldHint, { color: colors.mut }]}>
              办公文件生成、检索等 Agent 工具需要模型支持 Tool Calling；不支持时请关闭。
            </Text>
          </View>
          <SettingsToggle
            testID="settings:model-tools"
            label="工具调用"
            value={toolsEnabled}
            onChange={() => setToolsEnabled((value) => !value)}
          />
        </View>
      </SettingsCard>

      <Text style={[styles.fieldLabel, desktop && { color: colors.mut }]}>API Key</Text>
      <SettingsCard testID="settings:api-key-card" style={styles.fieldCard}>
        <View style={styles.keyHead}>
          <Text style={[styles.fieldRowLabel, { color: colors.ink }]}>API Key</Text>
          <Pressable
            testID="settings:api-key-toggle"
            accessibilityRole="button"
            onPress={() => setShowKey((value) => !value)}
            hitSlop={8}
          >
            <Text style={[styles.keyToggleText, { color: colors.ink }]}>{showKey ? '隐藏' : '显示'}</Text>
          </Pressable>
        </View>
        <View style={[styles.keyBox, { backgroundColor: colors.soft, borderColor: focusBorder('apiKey') }]}>
          <TextInput
            testID="settings:api-key"
            accessibilityLabel="API Key"
            value={apiKey}
            onChangeText={setApiKey}
            onFocus={() => setFocusedField('apiKey')}
            onBlur={() => setFocusedField(null)}
            secureTextEntry={!showKey}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="输入API key"
            placeholderTextColor={colors.mut}
            // 同接口地址：关掉浏览器默认焦点环（solid + 0 宽）。
            style={[
              styles.modelInputTall,
              {
                color: colors.ink,
                ...(Platform.OS === 'web'
                  ? { outlineStyle: 'solid' as const, outlineWidth: 0 }
                  : null),
              },
            ]}
          />
        </View>
      </SettingsCard>

      <Text style={[styles.fieldLabel, desktop && { color: colors.mut }]}>连接测试</Text>
      <SettingsCard testID="settings:test-card" style={styles.fieldCard}>
        <View style={styles.modelTestRow}>
          <View style={[styles.statusDot, { backgroundColor: statusDotColor }]} />
          <View style={styles.modelTestCopy}>
            <Text style={[styles.testTitle, { color: colors.ink }]}>测试连接</Text>
            <Text testID="settings:test-status" style={[styles.testStatus, { color: colors.mut }]}>
              {testStatus === 'idle' ? '尚未测试' : testStatus === 'testing' ? '测试中…' : testStatus === 'success' ? '连接成功' : '连接失败'}
            </Text>
            {testError ? <Text style={[styles.testError, { color: colors.down }]}>{testError}</Text> : null}
          </View>
          <Pressable
            testID="settings:test-button"
            accessibilityRole="button"
            onPress={runConnectionTest}
            style={({ pressed }) => [styles.testButton, { backgroundColor: colors.card }, pressed && { opacity: 0.7 }]}
          >
            <Text style={[styles.testButtonText, { color: colors.on }]}>
              {testStatus === 'testing' ? '测试中…' : testStatus === 'success' ? '重新测试' : '测试'}
            </Text>
          </Pressable>
        </View>
      </SettingsCard>

      <Pressable
        testID="settings:save-custom-model"
        accessibilityRole="button"
        onPress={async () => {
          if (!modelSource) {
            showToast('自定义模型已保存');
            onBack();
            return;
          }
          if (!canSave) {
            showToast('请先完整填写模型配置');
            return;
          }
          let providerId = createdProviderId;
          if (!providerId || testStatus !== 'success') {
            providerId = await runConnectionTest();
            if (!providerId) return;
          }
          try {
            await modelSource.setDefault(providerId, currentModelId());
            showToast('已保存并设为默认模型');
            onBack();
          } catch (error) {
            showToast(error instanceof Error ? error.message : '保存失败');
          }
        }}
        style={({ pressed }) => [styles.save, { backgroundColor: colors.card, opacity: canSave ? 1 : 0.45 }, pressed && { opacity: canSave ? 0.7 : 0.45 }]}
      >
        <Text style={[styles.saveText, { color: colors.on }]}>保存自定义模型</Text>
      </Pressable>
    </SettingsPage>
  );
}

/** 测试失败时的可执行提示：后端错误码 → 一句话原因。 */
const SEARCH_MCP_ERROR_HINT: Record<string, string> = {
  invalid_url: '地址格式不对，请粘贴完整的 MCP 服务地址。',
  insecure_url: '仅支持 HTTPS 地址。',
  blocked_url: '该地址指向本机或内网，已被拦截。',
  unreachable: '连不上服务，请检查地址与网络。',
  timeout: '连接超时，请稍后重试。',
  auth_failed: '认证失败，请检查 Bearer Token。',
  rate_limited: '服务限流，请稍后再试。',
  missing_tool: '该服务没有提供搜索工具（需要带 query 参数的工具）。',
  bad_response: '服务响应异常，请确认这是 Streamable HTTP MCP 地址。',
  response_too_large: '服务响应过大，已中断。',
  redirect_blocked: '服务重定向到了其它来源，已拒绝以免凭据外泄。',
  tool_error: '搜索工具返回了错误。',
};

/**
 * 自定义联网搜索（远程 MCP）配置页。
 * 草稿测试不覆盖已保存配置；只有测试通过的地址与凭据组合才能启用。
 */
export function SearchMcpPage({ onBack, modelSource }: { onBack: () => void; modelSource?: V9ModelSource }) {
  const { colors, showToast } = useV9();
  const desktop = isV9DesktopLayout();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [config, setConfig] = useState<V9SearchMcpConfig | null>(null);
  // null = 只看列表；'new' = 新增；其它 = 正在编辑的服务 id。
  const [editingId, setEditingId] = useState<string | 'new' | null>(null);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [authMode, setAuthMode] = useState<'none' | 'bearer'>('none');
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<V9SearchMcpTestResult | null>(null);
  const [testError, setTestError] = useState('');
  const [sheetService, setSheetService] = useState<V9SearchMcpService | null>(null);
  const [removing, setRemoving] = useState(false);

  useEffect(() => {
    if (!modelSource?.getSearchMcp) {
      // 没有数据源（冻结验收）时也要结束 loading；同步 setState 会触发
      // react-hooks/set-state-in-effect，放到微任务里等本轮渲染结束。
      queueMicrotask(() => setLoading(false));
      return;
    }
    let cancelled = false;
    modelSource.getSearchMcp()
      .then((next) => {
        if (cancelled) return;
        setConfig(next);
        // 一条服务都没有时直接展示新增表单，省掉一次点击。
        if (!next.services.length) setEditingId('new');
      })
      .catch((error) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : '读取配置失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [modelSource]);

  const services = config?.services ?? [];
  const editingService = editingId && editingId !== 'new'
    ? services.find((service) => service.id === editingId) ?? null
    : null;

  /** 编辑任一字段都让上一次测试结论失效，避免拿旧结论启用新配置。 */
  function invalidateTest() {
    setTestResult(null);
    setTestError('');
  }

  function focusBorder(field: string) {
    return focusedField === field ? colors.ink : colors.line;
  }

  function tokenRequired(): boolean {
    return authMode === 'bearer' && !token.trim() && !(editingService && editingService.hasToken);
  }

  /** 服务行状态：使用中 / 已验证未使用 / 未验证。 */
  function serviceStatus(service: V9SearchMcpService): string {
    if (service.enabled && service.ready) return '使用中：web_search / web_fetch 走这个服务';
    if (service.enabled) return '使用中，但配置需要重新测试';
    if (service.verified) return '已验证，未使用';
    return '未验证：测试通过后才能使用';
  }

  function startCreate() {
    if (!modelSource?.saveSearchMcp) return;
    const max = config?.maxServices ?? 100;
    if (services.length >= max) {
      showToast(`最多保存 ${max} 个搜索服务，请先删除不用的`);
      return;
    }
    setEditingId('new');
    setName('');
    setUrl('');
    setAuthMode('none');
    setToken('');
    invalidateTest();
  }

  function startEdit(service: V9SearchMcpService) {
    setEditingId(service.id);
    setName(service.name);
    setUrl(service.url);
    setAuthMode(service.authMode);
    setToken('');
    invalidateTest();
  }

  function cancelEdit() {
    setEditingId(null);
    setToken('');
    invalidateTest();
  }

  async function runTest() {
    if (!modelSource?.testSearchMcp || testing) return;
    if (!url.trim()) {
      showToast('请填写 MCP 服务地址');
      return;
    }
    if (tokenRequired()) {
      showToast('请填写 Bearer Token');
      return;
    }
    setTesting(true);
    setTestError('');
    setTestResult(null);
    try {
      const result = await modelSource.testSearchMcp({
        // 带上 id：编辑已有服务时，Token 留空可沿用该服务已存的凭据。
        id: editingService ? editingService.id : undefined,
        name: name.trim(),
        url: url.trim(),
        authMode,
        token: authMode === 'bearer' ? token.trim() : '',
      });
      setTestResult(result);
      if (result.ok) {
        showToast(result.emptyResult ? '连接成功，试搜返回 0 条结果' : '测试通过');
      } else {
        showToast(result.error?.message || '测试失败');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '测试失败';
      setTestError(message);
      showToast(message);
    } finally {
      setTesting(false);
    }
  }

  async function save() {
    if (!modelSource?.saveSearchMcp) {
      onBack();
      return;
    }
    if (!url.trim()) {
      showToast('请填写 MCP 服务地址');
      return;
    }
    if (tokenRequired()) {
      showToast('请填写 Bearer Token');
      return;
    }
    // 只改名称时沿用原验证结论：地址、认证方式没变且没输入新 Token。
    const reuseVerified = Boolean(
      editingService
      && editingService.verified
      && editingService.url === url.trim()
      && editingService.authMode === authMode
      && !token.trim()
    );
    if (!testResult?.ok && !reuseVerified) {
      showToast('请先测试连接，测试通过后才能保存');
      return;
    }
    setSaving(true);
    try {
      const result = await modelSource.saveSearchMcp({
        id: editingService ? editingService.id : undefined,
        name: name.trim(),
        url: url.trim(),
        authMode,
        token: authMode === 'bearer' ? token.trim() : '',
        // 新增默认使用；编辑不改变该服务原来的启停状态。
        enable: editingService ? editingService.enabled : true,
      });
      setConfig(result.config);
      setToken('');
      setEditingId(null);
      const saved = result.service;
      if (saved && saved.enabled) showToast('已保存并在使用');
      else if (result.requiresTest) showToast('已保存；测试通过后才能使用');
      else showToast('已保存');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  async function toggleService(service: V9SearchMcpService) {
    if (!modelSource?.setSearchMcpEnabled || togglingId) return;
    setTogglingId(service.id);
    try {
      const next = await modelSource.setSearchMcpEnabled(!service.enabled, service.id);
      setConfig(next.config);
      showToast(service.enabled ? '已停用自定义搜索' : '已切换使用中的搜索服务');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '切换失败');
    } finally {
      setTogglingId(null);
    }
  }

  async function confirmRemove() {
    if (!modelSource?.removeSearchMcp || !sheetService || removing) return;
    const id = sheetService.id;
    setRemoving(true);
    try {
      const next = await modelSource.removeSearchMcp(id);
      setConfig(next.config);
      if (editingId === id) {
        setEditingId(null);
        setToken('');
        invalidateTest();
      }
      setSheetService(null);
      showToast('已删除搜索服务');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '删除失败');
    } finally {
      setRemoving(false);
    }
  }

  const inputStyle = [
    styles.rowInput,
    {
      color: colors.ink,
      ...(Platform.OS === 'web'
        ? { outlineStyle: 'solid' as const, outlineWidth: 0 }
        : null),
    },
  ];
  const tallInputStyle = [
    styles.modelInputTall,
    {
      color: colors.ink,
      ...(Platform.OS === 'web'
        ? { outlineStyle: 'solid' as const, outlineWidth: 0 }
        : null),
    },
  ];

  return (
    <SettingsPage
      testID="settings:search-mcp:screen"
      title="联网搜索"
      subtitle="连接远程 MCP 搜索服务"
      onBack={onBack}
      overlay={
        <SettingsSheet visible={!!sheetService} title="删除搜索服务" onClose={() => setSheetService(null)}>
          {sheetService && (
            <View>
              <View style={[styles.sheetModelBox, { backgroundColor: colors.soft }]}>
                <Text numberOfLines={1} style={[styles.sheetModelName, { color: colors.ink }]}>
                  {sheetService.name || '未命名搜索服务'}
                </Text>
                <Text numberOfLines={1} style={[styles.sheetModelDesc, { color: colors.mut }]}>{sheetService.url}</Text>
              </View>
              <Pressable
                testID="settings:search-mcp-delete-confirm"
                accessibilityRole="button"
                disabled={removing}
                onPress={() => void confirmRemove()}
                style={[styles.sheetAction, { backgroundColor: colors.soft, opacity: removing ? 0.5 : 1 }]}
              >
                <Text style={[styles.sheetActionText, { color: colors.down }]}>
                  {removing ? '删除中…' : sheetService.enabled ? '删除该服务（正在使用）' : '删除该服务'}
                </Text>
              </Pressable>
            </View>
          )}
        </SettingsSheet>
      }
    >
      {loading ? (
        <Text style={[styles.fieldHint, { color: colors.mut }]}>正在读取配置…</Text>
      ) : null}
      {!!loadError && <Text style={[styles.testError, { color: colors.down }]}>{loadError}</Text>}

      {services.length > 0 ? (
        <>
          <Text testID="settings:search-mcp-count" style={[styles.sectionLabel, desktop && { color: colors.mut }]}>
            {`搜索服务 ${services.length} / ${config?.maxServices ?? 100}`}
          </Text>
          <SettingsCard testID="settings:search-mcp-list">
            {services.map((service, index) => (
              <View
                key={service.id}
                testID={`settings:search-mcp-service:${service.id}`}
                style={[styles.serviceRow, index > 0 && styles.bordered, { borderTopColor: colors.line }]}
              >
                <Pressable
                  testID={`settings:search-mcp-edit:${service.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`编辑 ${service.name || service.url}`}
                  onPress={() => startEdit(service)}
                  style={({ pressed }) => [styles.serviceMain, pressed && { opacity: 0.6 }]}
                >
                  <Text numberOfLines={1} style={[styles.modelTitle, { color: colors.ink }]}>
                    {service.name || '未命名搜索服务'}
                  </Text>
                  <Text numberOfLines={1} style={[styles.modelSub, { color: colors.mut }]}>{service.url}</Text>
                  <Text numberOfLines={1} style={[styles.fieldHint, { color: service.enabled ? colors.ink : colors.mut }]}>
                    {serviceStatus(service)}
                  </Text>
                </Pressable>
                <SettingsToggle
                  testID={`settings:search-mcp-toggle:${service.id}`}
                  label={`${service.name || service.url} 使用中`}
                  value={service.enabled}
                  onChange={() => void toggleService(service)}
                />
              </View>
            ))}
            <Pressable
              testID="settings:search-mcp-add"
              accessibilityRole="button"
              accessibilityLabel="新增搜索服务"
              onPress={startCreate}
              style={({ pressed }) => [
                styles.addRow,
                styles.bordered,
                { borderTopColor: colors.line },
                pressed && { opacity: 0.6 },
              ]}
            >
              <View style={[styles.plusBox, { backgroundColor: colors.soft }]}>
                <V9Icon name="plus" size={18} color={colors.ink} />
              </View>
              <View style={styles.customMain}>
                <Text style={[styles.customTitle, { color: colors.ink }]}>新增搜索服务</Text>
                <Text style={[styles.customSub, { color: colors.mut }]}>Streamable HTTP MCP 地址</Text>
              </View>
            </Pressable>
          </SettingsCard>
        </>
      ) : null}

      {editingId ? (
        <>
          <Text style={[styles.fieldLabel, desktop && { color: colors.mut }]}>
            {editingService ? '编辑服务' : '新增服务'}
          </Text>
          <SettingsCard testID="settings:search-mcp-form" style={styles.fieldCard}>
            <View style={styles.fieldRow}>
              <Text style={[styles.fieldRowLabel, { color: colors.ink }]}>服务名称</Text>
              <TextInput
                testID="settings:search-mcp-name"
                accessibilityLabel="搜索服务名称"
                value={name}
                onChangeText={(value) => { setName(value); invalidateTest(); }}
                onFocus={() => setFocusedField('name')}
                onBlur={() => setFocusedField(null)}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder="例如：我的搜索服务"
                placeholderTextColor={colors.mut}
                style={inputStyle}
              />
            </View>
            <View style={styles.fieldRow}>
              <Text style={[styles.fieldRowLabelWide, { color: colors.ink }]}>MCP 地址</Text>
              <TextInput
                testID="settings:search-mcp-url"
                accessibilityLabel="MCP 服务地址"
                value={url}
                onChangeText={(value) => { setUrl(value); invalidateTest(); }}
                onFocus={() => setFocusedField('url')}
                onBlur={() => setFocusedField(null)}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                placeholder="https://服务地址/mcp"
                placeholderTextColor={colors.mut}
                style={inputStyle}
              />
            </View>
            <View style={styles.fieldRow}>
              <Text style={[styles.fieldRowLabel, { color: colors.ink }]}>认证方式</Text>
              <SettingsSegment
                testID="settings:search-mcp-auth"
                width={200}
                value={authMode}
                onChange={(value) => { setAuthMode(value); invalidateTest(); }}
                options={[
                  { id: 'none', label: '无需认证' },
                  { id: 'bearer', label: 'Bearer Token' },
                ]}
              />
            </View>
            <Text style={[styles.fieldHint, { color: colors.mut }]}>
              仅支持远程 Streamable HTTP 服务；多个服务可同时保存，同一时间只有一个在使用。
            </Text>
          </SettingsCard>

          {authMode === 'bearer' && (
            <>
              <Text style={[styles.fieldLabel, desktop && { color: colors.mut }]}>Bearer Token</Text>
              <SettingsCard testID="settings:search-mcp-token-card" style={styles.fieldCard}>
                <View style={styles.keyHead}>
                  <Text style={[styles.fieldRowLabel, { color: colors.ink }]}>Token</Text>
                  <Pressable
                    testID="settings:search-mcp-token-toggle"
                    accessibilityRole="button"
                    onPress={() => setShowToken((value) => !value)}
                    hitSlop={8}
                  >
                    <Text style={[styles.keyToggleText, { color: colors.ink }]}>{showToken ? '隐藏' : '显示'}</Text>
                  </Pressable>
                </View>
                <View style={[styles.keyBox, { backgroundColor: colors.soft, borderColor: focusBorder('token') }]}>
                  <TextInput
                    testID="settings:search-mcp-token"
                    accessibilityLabel="Bearer Token"
                    value={token}
                    onChangeText={(value) => { setToken(value); invalidateTest(); }}
                    onFocus={() => setFocusedField('token')}
                    onBlur={() => setFocusedField(null)}
                    secureTextEntry={!showToken}
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholder={editingService?.hasToken ? '已保存，留空不修改' : '输入 Bearer Token'}
                    placeholderTextColor={colors.mut}
                    style={tallInputStyle}
                  />
                </View>
              </SettingsCard>
            </>
          )}

          <Text style={[styles.fieldLabel, desktop && { color: colors.mut }]}>连接测试</Text>
          <SettingsCard testID="settings:search-mcp-test-card" style={styles.fieldCard}>
            <View style={styles.modelTestRow}>
              <View
                style={[
                  styles.statusDot,
                  {
                    backgroundColor: testing
                      ? colors.warn
                      : testResult?.ok
                        ? colors.up
                        : testResult || testError
                          ? colors.down
                          : colors.line,
                  },
                ]}
              />
              <View style={styles.modelTestCopy}>
                <Text style={[styles.testTitle, { color: colors.ink }]}>测试连接</Text>
                <Text testID="settings:search-mcp-test-status" style={[styles.testStatus, { color: colors.mut }]}>
                  {testing
                    ? '测试中…'
                    : testResult?.ok
                      ? '测试通过'
                      : testResult || testError
                        ? '测试失败'
                        : '尚未测试'}
                </Text>
                <Text style={[styles.fieldHint, { color: colors.mut }]}>
                  测试和使用时，搜索词和要读取的公开网址会发送给你选择的搜索服务。
                </Text>
                {testResult?.ok ? (
                  <>
                    <Text style={[styles.fieldHint, { color: colors.mut }]}>
                      {`搜索可用${testResult.capabilities.fetch ? ' · 网页读取可用' : ' · 网页读取不可用'}`}
                    </Text>
                    {testResult.emptyResult ? (
                      <Text style={[styles.fieldHint, { color: colors.mut }]}>连接成功，但试搜返回 0 条结果</Text>
                    ) : testResult.sample ? (
                      <Text testID="settings:search-mcp-sample" style={[styles.fieldHint, { color: colors.mut }]} numberOfLines={2}>
                        {`样例来源：${testResult.sample.title || testResult.sample.url}`}
                      </Text>
                    ) : null}
                  </>
                ) : null}
                {testResult && !testResult.ok && testResult.error ? (
                  <Text testID="settings:search-mcp-error" style={[styles.testError, { color: colors.down }]}>
                    {testResult.error.message}
                  </Text>
                ) : null}
                {testResult && !testResult.ok && testResult.error && SEARCH_MCP_ERROR_HINT[testResult.error.code] ? (
                  <Text style={[styles.fieldHint, { color: colors.mut }]}>
                    {SEARCH_MCP_ERROR_HINT[testResult.error.code]}
                  </Text>
                ) : null}
                {!!testError && <Text style={[styles.testError, { color: colors.down }]}>{testError}</Text>}
              </View>
              <Pressable
                testID="settings:search-mcp-test"
                accessibilityRole="button"
                disabled={testing}
                onPress={() => void runTest()}
                style={({ pressed }) => [styles.testButton, { backgroundColor: colors.card }, (pressed || testing) && { opacity: 0.7 }]}
              >
                <Text style={[styles.testButtonText, { color: colors.on }]}>
                  {testing ? '测试中…' : testResult?.ok ? '重新测试' : '测试'}
                </Text>
              </Pressable>
            </View>
          </SettingsCard>

          <Pressable
            testID="settings:search-mcp-save"
            accessibilityRole="button"
            disabled={saving}
            onPress={() => void save()}
            style={({ pressed }) => [
              styles.save,
              { backgroundColor: colors.card, opacity: saving ? 0.45 : 1 },
              pressed && { opacity: saving ? 0.45 : 0.7 },
            ]}
          >
            <Text style={[styles.saveText, { color: colors.on }]}>
              {saving ? '保存中…' : editingService ? '保存' : '保存并启用'}
            </Text>
          </Pressable>

          {editingService ? (
            <Pressable
              testID="settings:search-mcp-delete"
              accessibilityRole="button"
              onPress={() => setSheetService(editingService)}
              style={({ pressed }) => [styles.deleteButton, { backgroundColor: colors.soft }, pressed && { opacity: 0.6 }]}
            >
              <Text style={[styles.deleteText, { color: colors.down }]}>删除该服务</Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="settings:search-mcp-cancel"
            accessibilityRole="button"
            onPress={cancelEdit}
            style={({ pressed }) => [styles.cancelButton, pressed && { opacity: 0.6 }]}
          >
            <Text style={[styles.cancelText, { color: colors.mut }]}>取消</Text>
          </Pressable>
        </>
      ) : (
        <Text style={[styles.fieldHint, { color: colors.mut }]}>
          点任一服务可编辑；同一时间只有一个服务在使用。
        </Text>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  sectionLabel: { marginBottom: 8, marginLeft: 2, fontSize: 12, fontWeight: '700', letterSpacing: 0.5 },
  customCard: { marginBottom: 22 },
  customRow: { minHeight: 68, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14 },
  plusBox: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: 13 },
  customMain: { flex: 1, gap: 3 },
  customTitle: { fontSize: 13, fontWeight: '700' },
  customSub: { fontSize: 11 },
  modelWrap: { position: 'relative' },
  bordered: { borderTopWidth: 1 },
  providerBlock: {},
  providerRow: { minHeight: 76, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  letterBox: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: 13 },
  letterText: { fontSize: 16, fontWeight: '800' },
  providerExpand: { paddingBottom: 8 },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  capChip: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8 },
  capChipText: { fontSize: 10, fontWeight: '600' },
  syncButton: { minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 12, marginHorizontal: 14, marginBottom: 10 },
  syncButtonText: { fontSize: 12, fontWeight: '700' },
  modelMain: { flex: 1, gap: 4 },
  modelTitle: { flexShrink: 1, fontSize: 13, fontWeight: '700' },
  modelSub: { fontSize: 11, lineHeight: 15 },
  modelRow: { minHeight: 76, flexDirection: 'row', alignItems: 'center', gap: 12, paddingLeft: 14, paddingRight: 52 },
  // 搜索服务列表
  serviceRow: { minHeight: 76, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  serviceMain: { flex: 1, minWidth: 0, gap: 3 },
  addRow: { minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14 },
  deleteButton: { minHeight: 48, alignItems: 'center', justifyContent: 'center', borderRadius: 14, marginTop: 10 },
  deleteText: { fontSize: 12, fontWeight: '700' },
  cancelButton: { minHeight: 44, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  cancelText: { fontSize: 12, fontWeight: '600' },
  ringOuter: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  ringInner: { width: 10, height: 10, borderRadius: 5 },
  more: { position: 'absolute', right: 6, top: 18, width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 28 },
  emptyIcon: { width: 48, height: 48, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  emptyText: { fontSize: 13, fontWeight: '700' },
  emptyHint: { fontSize: 11 },
  // 弹层
  sheetModelBox: { borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, gap: 4, marginBottom: 10 },
  sheetModelName: { fontSize: 13, fontWeight: '700' },
  sheetModelDesc: { fontSize: 11 },
  sheetHint: { borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 10 },
  sheetToolsRow: { minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10, marginBottom: 10 },
  sheetToolsCopy: { flex: 1, minWidth: 0, gap: 3 },
  sheetToolsTitle: { fontSize: 12, fontWeight: '700' },
  sheetToolsHint: { fontSize: 10, lineHeight: 15 },
  sheetHintText: { fontSize: 11, lineHeight: 16 },
  sheetAction: { minHeight: 52, alignItems: 'center', justifyContent: 'center', borderRadius: 12, marginBottom: 10 },
  sheetActionText: { fontSize: 13, fontWeight: '700' },
  // 添加表单（截图样式：标签在左、值在右、chips 选择）
  fieldLabel: { marginBottom: 8, marginLeft: 2, fontSize: 12, fontWeight: '700', letterSpacing: 0.5 },
  fieldCard: { marginBottom: 20 },
  fieldRow: { minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 10 },
  toolsRow: { minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  toolsCopy: { flex: 1, minWidth: 0, gap: 4 },
  searchSave: { minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 10, marginHorizontal: 14, marginBottom: 12 },
  searchSaveText: { fontSize: 12, fontWeight: '700' },
  fieldRowLabel: { width: 56, fontSize: 13, fontWeight: '700' },
  // 包含英文缩写的标签（如「MCP 地址」）比 4 个汉字宽，固定 56 会折行。
  fieldRowLabelWide: { width: 76, fontSize: 13, fontWeight: '700' },
  chipsWrap: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { minHeight: 36, paddingHorizontal: 14, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  chipText: { fontSize: 13, fontWeight: '700' },
  rowInput: { flex: 1, fontSize: 14, paddingVertical: 8, textAlign: 'left' },
  supplierOption: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 4, paddingVertical: 10, borderRadius: 12, marginBottom: 4 },
  supplierIcon: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 12, overflow: 'hidden' },
  supplierOptionText: { flex: 1, fontSize: 14, fontWeight: '600' },
  keyHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingTop: 12 },
  keyToggleText: { fontSize: 12, fontWeight: '700' },
  keyBox: { minHeight: 52, borderRadius: 12, borderWidth: 1, marginHorizontal: 14, marginVertical: 10, justifyContent: 'center', paddingHorizontal: 14 },
  modelInputTall: { fontSize: 14, paddingVertical: 12, textAlign: 'left' },
  fieldHint: { fontSize: 10, marginBottom: 10, marginHorizontal: 14 },
  modelTestRow: { minHeight: 72, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  statusDot: { width: 10, height: 10, borderRadius: 5 },
  modelTestCopy: { flex: 1, gap: 3 },
  testTitle: { fontSize: 13, fontWeight: '700' },
  testStatus: { fontSize: 11 },
  testError: { fontSize: 10, lineHeight: 14 },
  testButton: { minHeight: 38, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 18, borderRadius: 11 },
  testButtonText: { fontSize: 12, fontWeight: '700' },
  save: { minHeight: 52, alignItems: 'center', justifyContent: 'center', marginTop: 4, marginBottom: 14, borderRadius: 14 },
  saveText: { fontSize: 14, fontWeight: '700' },
});
