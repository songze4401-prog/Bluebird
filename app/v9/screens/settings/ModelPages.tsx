import React, { useEffect, useState } from 'react';
import { Animated, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { SettingsCard, SettingsPage } from '../../components/settings/SettingsPrimitives';
import { V9_MODELS, V9_SUPPLIERS, V9_SUPPLIER_MODELS, type V9Model } from '../../data/settings-mock';
import { useV9 } from '../../V9Provider';
import type { V9ModelSource } from '../../backend/types';

const BUILTIN_PROVIDER_ID = 'deepseek';

// 与服务端 MODEL_ID_RE 对齐（api-configs.js）：聚合供应商的官方命名带 `/`。
const MODEL_ID_OK_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/** 底部弹层：遮罩点击关闭，面板带安全区底部内边距。配色全部走主题。 */
function V9Sheet({
  visible,
  title,
  onClose,
  children,
}: {
  visible: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const { colors } = useV9();
  const insets = useSafeAreaInsets();
  const [progress] = useState(() => new Animated.Value(0));

  useEffect(() => {
    if (!visible) return;
    progress.setValue(0);
    Animated.timing(progress, { toValue: 1, duration: 200, useNativeDriver: true }).start();
  }, [visible, progress]);

  if (!visible) return null;

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="关闭弹层"
        onPress={onClose}
        style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0, 0, 0, 0.35)' }]}
      />
      <Animated.View
        style={[
          styles.sheetPanel,
          { backgroundColor: colors.surface, paddingBottom: Math.max(insets.bottom, 14) },
          {
            opacity: progress,
            transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [48, 0] }) }],
          },
        ]}
      >
        <View style={[styles.sheetGrab, { backgroundColor: colors.line }]} />
        <View style={styles.sheetHead}>
          <Text style={[styles.sheetTitle, { color: colors.ink }]}>{title}</Text>
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={10} style={styles.sheetClose}>
            <Text style={[styles.sheetCloseText, { color: colors.mut }]}>完成</Text>
          </Pressable>
        </View>
        {children}
      </Animated.View>
    </View>
  );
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
  const [models, setModels] = useState<V9Model[]>(V9_MODELS);
  const [selectedId, setSelectedId] = useState('deepseek-flash');
  const [sheetModel, setSheetModel] = useState<V9Model | null>(null);

  // 注入真实数据源时异步加载；失败或未注入时保持冻结的 mock 值。
  function applyLoaded(live: V9Model[], def: { providerId: string; modelId: string } | null) {
    setModels(live.length > 0 ? live : V9_MODELS);
    if (def) setSelectedId(def.modelId);
    else {
      const current = live.find((model) => model.isDefault);
      if (current) setSelectedId(current.id);
    }
  }

  async function reload() {
    if (!modelSource) return;
    const [live, def] = await Promise.all([modelSource.list(), modelSource.getDefault()]);
    applyLoaded(live, def);
  }

  useEffect(() => {
    if (!modelSource) return;
    let cancelled = false;
    Promise.all([modelSource.list(), modelSource.getDefault()]).then(([live, def]) => {
      if (!cancelled) applyLoaded(live, def);
    }).catch(() => {
      // 真实数据不可用时静默回退到 mock，不影响冻结验收。
    });
    return () => { cancelled = true; };
  }, [modelSource]);

  async function selectModel(model: V9Model) {
    setSelectedId(model.id);
    if (!modelSource || !model.providerId) return;
    try {
      await modelSource.setDefault(model.providerId, model.id);
      showToast('已设为默认模型');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '设置默认失败');
    }
  }

  async function deleteModel(model: V9Model) {
    setSheetModel(null);
    // 没有真实数据源时是冻结演示模式：只做本地移除，供 UI 验收使用。
    if (!modelSource) {
      const remaining = models.filter((item) => item.id !== model.id);
      setModels(remaining);
      if (selectedId === model.id) setSelectedId(remaining[0]?.id ?? '');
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

  function canDelete(model: V9Model) {
    // 真实数据源下内置模型不可删；演示模式保留本地删除入口。
    return Boolean(!modelSource || (model.providerId && model.providerId !== BUILTIN_PROVIDER_ID));
  }

  const sheetIsDefault = !!sheetModel && selectedId === sheetModel.id;
  const sheetCanDelete = !!sheetModel && canDelete(sheetModel);
  const sheetCanDeleteProvider = !!sheetModel
    && !!modelSource?.remove
    && !!sheetModel.providerId
    && sheetModel.providerId !== BUILTIN_PROVIDER_ID;

  return (
    <SettingsPage
      testID="settings:model:screen"
      title="模型"
      onBack={onBack}
      overlay={
        <V9Sheet visible={!!sheetModel} title="管理模型" onClose={() => setSheetModel(null)}>
          {sheetModel && (
            <View>
              <View style={[styles.sheetModelBox, { backgroundColor: colors.soft }]}>
                <Text numberOfLines={1} style={[styles.sheetModelName, { color: colors.ink }]}>{sheetModel.name}</Text>
                <Text numberOfLines={1} style={[styles.sheetModelDesc, { color: colors.mut }]}>{sheetModel.description}</Text>
              </View>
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
        </V9Sheet>
      }
    >
      <Text style={styles.sectionLabel}>自定义模型</Text>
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

      <Text style={styles.sectionLabel}>我的模型</Text>
      <SettingsCard testID="settings:my-models-group">
        {models.map((model, index) => (
          // key 必须带 providerId：不同供应商可能各自带同名模型（历史重复
          // 建供应商的数据尤其如此），单用 model.id 会撞 React key。
          <View key={`${model.providerId ?? 'local'}/${model.id}`} style={[styles.modelWrap, index > 0 && styles.bordered, { borderTopColor: colors.line }]}>
            <Pressable
              testID={`settings:model-card:${model.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected: selectedId === model.id }}
              onPress={() => selectModel(model)}
              style={[styles.modelRow, selectedId === model.id && { backgroundColor: colors.soft }]}
            >
              <View style={[styles.brandBox, { backgroundColor: colors.soft }]}>
                <V9Icon name="deepseek" size={22} color={colors.ink} />
              </View>
              <View style={styles.modelMain}>
                <View style={styles.modelTitleRow}>
                  <Text numberOfLines={1} style={[styles.modelTitle, { color: colors.ink }]}>{model.name}</Text>
                  {selectedId === model.id && (
                    <View style={[styles.defaultBadge, { backgroundColor: colors.ink }]}>
                      {/* 文字用 surface：与 ink 互为反色，深浅色模式下都清晰 */}
                      <Text style={[styles.defaultBadgeText, { color: colors.surface }]}>默认</Text>
                    </View>
                  )}
                </View>
                <Text numberOfLines={1} style={[styles.modelSub, { color: colors.mut }]}>{model.description}</Text>
              </View>
              <SelectRing selected={selectedId === model.id} colors={colors} />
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
        {models.length === 0 && (
          <View testID="settings:model-empty" style={styles.empty}>
            <View style={[styles.emptyIcon, { backgroundColor: colors.soft }]}>
              <V9Icon name="plus" size={22} color={colors.mut} />
            </View>
            <Text style={[styles.emptyText, { color: colors.mut }]}>还没有自定义模型</Text>
            <Text style={[styles.emptyHint, { color: colors.mut }]}>点上方「自定义模型」添加</Text>
          </View>
        )}
      </SettingsCard>
    </SettingsPage>
  );
}

type SupplierId = keyof typeof V9_SUPPLIER_MODELS | 'custom';

export function CustomModelPage({ onBack, modelSource }: { onBack: () => void; modelSource?: V9ModelSource }) {
  const { colors, showToast } = useV9();
  const [supplierOpen, setSupplierOpen] = useState(false);
  const [supplier, setSupplier] = useState<SupplierId | null>(null);
  const [modelId, setModelId] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [customModelId, setCustomModelId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success' | 'failed'>('idle');
  const [testError, setTestError] = useState('');
  const [createdProviderId, setCreatedProviderId] = useState<string | null>(null);
  const [addedSig, setAddedSig] = useState<string | null>(null);
  const [focusedField, setFocusedField] = useState<string | null>(null);

  function currentModelId() {
    return supplier === 'custom' ? customModelId.trim() : modelId;
  }

  function baseUrlForSave() {
    if (supplier === 'custom') return baseUrl.trim();
    if (supplier === 'deepseek') return 'https://api.deepseek.com/v1';
    if (supplier === 'qwen') return 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    return '';
  }

  function configSignature() {
    return `${supplier ?? ''}|${currentModelId()}|${baseUrlForSave()}|${apiKey.trim()}`;
  }

  function chooseSupplier(next: SupplierId) {
    if (supplier === next) {
      setSupplierOpen(false);
      return;
    }
    setSupplier(next);
    setSupplierOpen(false);
    setModelId('');
    setTestStatus('idle');
    setTestError('');
    // 供应商换了，之前建的供应商不再对应这份表单。
    setCreatedProviderId(null);
    setAddedSig(null);
  }

  /** 连接测试：内联校验 → 建/改供应商 → 真实连通性测试。返回可用的 providerId。 */
  async function runConnectionTest(): Promise<string | null> {
    if (testStatus === 'testing') return null;
    const selectedModel = currentModelId();
    const url = baseUrlForSave();
    if (!supplier || !apiKey.trim() || !selectedModel || !url) {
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
            baseUrl: url,
            apiKey: apiKey.trim(),
            models: [{ id: selectedModel, name: selectedModel }],
          });
          setAddedSig(sig);
        } else {
          const { providerId: newId } = await modelSource.add({
            name: supplierNameFor(supplier),
            baseUrl: url,
            apiKey: apiKey.trim(),
            modelId: selectedModel,
          });
          providerId = newId;
          setCreatedProviderId(newId);
          setAddedSig(sig);
        }
      } else if (!providerId) {
        const { providerId: newId } = await modelSource.add({
          name: supplierNameFor(supplier),
          baseUrl: url,
          apiKey: apiKey.trim(),
          modelId: selectedModel,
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

  const supplierName = supplier ? supplierNameFor(supplier) : '请选择供应商';
  const supplierIcon = supplier ? V9_SUPPLIERS.find((item) => item.id === supplier)?.icon ?? 'plus' : 'plus';
  const modelOptions = supplier && supplier !== 'custom' ? V9_SUPPLIER_MODELS[supplier] : [];
  const modelDescriptions: Record<string, string> = {
    'deepseek-chat': '通用对话 · 工具调用',
    'deepseek-reasoner': '深度推理 · 复杂任务',
    'qwen-max': '旗舰模型 · 复杂推理',
    'qwen-plus': '均衡模型 · 日常任务',
    'qwen-turbo': '快速模型 · 低延迟',
  };
  const statusDotColor = testStatus === 'success' ? colors.up : testStatus === 'failed' ? colors.down : testStatus === 'testing' ? colors.warn : colors.line;
  const canSave = !!supplier && !!apiKey.trim() && !!currentModelId() && (supplier !== 'custom' || !!baseUrl.trim());

  function inputBoxStyle(field: string) {
    return [
      styles.inputBox,
      { backgroundColor: colors.soft, borderColor: colors.line },
      focusedField === field && { borderColor: colors.ink, backgroundColor: colors.surface },
    ];
  }

  return (
    <SettingsPage
      testID="settings:custom-model:screen"
      title="自定义模型"
      onBack={onBack}
      overlay={
        <V9Sheet visible={supplierOpen} title="选择供应商" onClose={() => setSupplierOpen(false)}>
          <View testID="settings:supplier-options">
            {V9_SUPPLIERS.map((item) => (
              <Pressable
                key={item.id}
                testID={`settings:supplier-option:${item.id}`}
                accessibilityRole="button"
                accessibilityState={{ selected: supplier === item.id }}
                onPress={() => chooseSupplier(item.id)}
                style={[styles.supplierOption, supplier === item.id && { backgroundColor: colors.soft }]}
              >
                <View style={[styles.supplierIcon, { backgroundColor: colors.soft }]}>
                  <V9Icon name={item.icon as V9IconName} size={18} color={colors.ink} />
                </View>
                <Text style={[styles.supplierOptionText, { color: colors.ink }]}>{item.name}</Text>
                <SelectRing selected={supplier === item.id} colors={colors} />
              </Pressable>
            ))}
          </View>
        </V9Sheet>
      }
    >
      <Text style={styles.fieldLabel}>供应商</Text>
      <SettingsCard testID="settings:supplier-card" style={styles.fieldCard}>
        <Pressable
          testID="settings:supplier-trigger"
          accessibilityRole="button"
          onPress={() => setSupplierOpen(true)}
          style={styles.supplierTrigger}
        >
          <View style={[styles.supplierIcon, { backgroundColor: colors.soft }]}>
            <V9Icon name={supplierIcon as V9IconName} size={18} color={colors.ink} />
          </View>
          <Text style={[styles.supplierText, { color: colors.ink }]}>{supplierName}</Text>
          <V9Icon name="chevron" size={16} color={colors.mut} />
        </Pressable>
      </SettingsCard>

      {supplier === 'custom' && (
        <>
          <Text style={styles.fieldLabel}>接口地址</Text>
          <SettingsCard testID="settings:base-url-card" style={styles.fieldCard}>
            <View style={styles.fieldBody}>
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
                placeholder="https://api.example.com/v1"
                placeholderTextColor={colors.mut}
                style={[styles.modelInput, { color: colors.ink }]}
              />
            </View>
          </SettingsCard>
        </>
      )}

      <Text style={styles.fieldLabel}>模型选择</Text>
      <SettingsCard testID="settings:model-selection" style={styles.fieldCard}>
        {!supplier && (
          <View style={styles.modelChoiceDisabled}>
            <View style={[styles.supplierIcon, { backgroundColor: colors.soft }]}>
              <V9Icon name="plus" size={18} color={colors.mut} />
            </View>
            <View style={styles.modelChoiceCopy}>
              <Text testID="settings:model-placeholder" style={[styles.modelChoiceTitle, { color: colors.mut }]}>请选择模型</Text>
              <Text style={[styles.modelChoiceSub, { color: colors.mut }]}>先选择供应商</Text>
            </View>
          </View>
        )}
        {supplier === 'custom' && (
          <View style={styles.customModelBlock}>
            <TextInput
              testID="settings:custom-model-id"
              accessibilityLabel="自定义模型 ID"
              value={customModelId}
              onChangeText={setCustomModelId}
              onFocus={() => setFocusedField('customModelId')}
              onBlur={() => setFocusedField(null)}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="例如 deepseek-ai/DeepSeek-V3"
              placeholderTextColor={colors.mut}
              style={[styles.modelInputTall, { color: colors.ink, borderColor: focusedField === 'customModelId' ? colors.ink : colors.line }]}
            />
            <Text style={[styles.fieldHint, { color: colors.mut }]}>支持字母数字与 . _ : - /（聚合供应商命名）</Text>
          </View>
        )}
        {modelOptions.map((model) => (
          <Pressable
            key={model.id}
            testID={`settings:model-option:${model.id}`}
            accessibilityRole="button"
            accessibilityState={{ selected: modelId === model.id }}
            onPress={() => { setModelId(model.id); setTestStatus('idle'); setTestError(''); }}
            style={[styles.modelChoice, modelId === model.id && { backgroundColor: colors.soft }]}
          >
            <View style={[styles.supplierIcon, { backgroundColor: colors.surface }]}>
              <V9Icon name={supplier === 'qwen' ? 'qwen' : 'deepseek'} size={18} color={colors.ink} />
            </View>
            <View style={styles.modelChoiceCopy}>
              <Text style={[styles.modelChoiceTitle, { color: colors.ink }]}>{model.name}</Text>
              <Text style={[styles.modelChoiceSub, { color: colors.mut }]}>{modelDescriptions[model.id]}</Text>
            </View>
            <SelectRing selected={modelId === model.id} colors={colors} />
          </Pressable>
        ))}
      </SettingsCard>

      <Text style={styles.fieldLabel}>API Key</Text>
      <SettingsCard testID="settings:api-key-card" style={styles.fieldCard}>
        <View style={styles.fieldBody}>
          <TextInput
            testID="settings:api-key"
            accessibilityLabel="API Key"
            value={apiKey}
            onChangeText={setApiKey}
            onFocus={() => setFocusedField('apiKey')}
            onBlur={() => setFocusedField(null)}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="请输入 API Key"
            placeholderTextColor={colors.mut}
            style={[styles.modelInput, { color: colors.ink }]}
          />
        </View>
      </SettingsCard>

      <Text style={styles.fieldLabel}>连接测试</Text>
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

function supplierNameFor(supplier: SupplierId): string {
  return V9_SUPPLIERS.find((item) => item.id === supplier)?.name || '自定义供应商';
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
  modelRow: { minHeight: 76, flexDirection: 'row', alignItems: 'center', gap: 12, paddingLeft: 14, paddingRight: 52 },
  brandBox: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: 13, overflow: 'hidden' },
  modelMain: { flex: 1, gap: 4 },
  modelTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  modelTitle: { flexShrink: 1, fontSize: 13, fontWeight: '700' },
  defaultBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 7 },
  defaultBadgeText: { fontSize: 9, fontWeight: '800' },
  modelSub: { fontSize: 11 },
  ringOuter: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  ringInner: { width: 10, height: 10, borderRadius: 5 },
  more: { position: 'absolute', right: 6, top: 18, width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  empty: { alignItems: 'center', gap: 8, paddingVertical: 28 },
  emptyIcon: { width: 48, height: 48, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  emptyText: { fontSize: 13, fontWeight: '700' },
  emptyHint: { fontSize: 11 },
  // 弹层
  sheetPanel: { position: 'absolute', left: 0, right: 0, bottom: 0, borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingHorizontal: 18, paddingTop: 10 },
  sheetGrab: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 10 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  sheetTitle: { fontSize: 15, fontWeight: '700' },
  sheetClose: { paddingHorizontal: 8, paddingVertical: 4 },
  sheetCloseText: { fontSize: 12, fontWeight: '700' },
  sheetModelBox: { borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, gap: 4, marginBottom: 10 },
  sheetModelName: { fontSize: 13, fontWeight: '700' },
  sheetModelDesc: { fontSize: 11 },
  sheetHint: { borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12, marginBottom: 10 },
  sheetHintText: { fontSize: 11, lineHeight: 16 },
  sheetAction: { minHeight: 52, alignItems: 'center', justifyContent: 'center', borderRadius: 12, marginBottom: 10 },
  sheetActionText: { fontSize: 13, fontWeight: '700' },
  // 添加表单
  fieldLabel: { marginBottom: 8, marginLeft: 2, fontSize: 12, fontWeight: '700', letterSpacing: 0.5 },
  fieldCard: { marginBottom: 20 },
  fieldBody: { paddingHorizontal: 14, paddingVertical: 6 },
  supplierTrigger: { minHeight: 68, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14 },
  supplierText: { flex: 1, fontSize: 14, fontWeight: '600' },
  supplierIcon: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 12, overflow: 'hidden' },
  supplierOption: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 4, paddingVertical: 10, borderRadius: 12, marginBottom: 4 },
  supplierOptionText: { flex: 1, fontSize: 14, fontWeight: '600' },
  modelChoice: { minHeight: 68, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12, borderRadius: 12, marginBottom: 4 },
  modelChoiceDisabled: { minHeight: 68, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12, opacity: 0.5 },
  modelChoiceCopy: { flex: 1, gap: 3 },
  modelChoiceTitle: { fontSize: 13, fontWeight: '700' },
  modelChoiceSub: { fontSize: 11 },
  customModelBlock: { paddingHorizontal: 14, paddingVertical: 12, gap: 8 },
  modelInputTall: { minHeight: 52, fontSize: 14, paddingHorizontal: 14, borderRadius: 12, borderWidth: 1 },
  fieldHint: { fontSize: 10 },
  inputBox: { minHeight: 52, borderRadius: 12, borderWidth: 1, marginVertical: 8, justifyContent: 'center', paddingHorizontal: 14 },
  modelInput: { fontSize: 14, textAlign: 'left' },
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
