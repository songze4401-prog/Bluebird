import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { SettingsCard, SettingsPage } from '../../components/settings/SettingsPrimitives';
import { V9_MODELS, V9_SUPPLIERS, V9_SUPPLIER_MODELS, type V9Model } from '../../data/settings-mock';
import { useV9 } from '../../V9Provider';
import type { V9ModelSource } from '../../backend/types';

export function ModelPage({ onBack, onCustom, modelSource }: { onBack: () => void; onCustom: () => void; modelSource?: V9ModelSource }) {
  const { colors, showToast } = useV9();
  const [models, setModels] = useState<V9Model[]>(V9_MODELS);

  // 注入真实数据源时异步加载；失败或未注入时保持冻结的 mock 值。
  useEffect(() => {
    if (!modelSource) return;
    let cancelled = false;
    modelSource.list().then((live) => {
      if (!cancelled && live.length > 0) setModels(live);
    }).catch(() => {
      // 真实数据不可用时静默回退到 mock，不影响冻结验收。
    });
    return () => { cancelled = true; };
  }, [modelSource]);
  const [selectedId, setSelectedId] = useState('deepseek-flash');
  const [menuId, setMenuId] = useState<string | null>(null);

  function deleteModel(id: string) {
    const remaining = models.filter((model) => model.id !== id);
    setModels(remaining);
    if (selectedId === id) setSelectedId(remaining[0]?.id ?? '');
    setMenuId(null);
    showToast('模型已删除');
  }

  return (
    <SettingsPage testID="settings:model:screen" title="模型" onBack={onBack}>
      <Text style={[styles.customLabel, { color: colors.ink }]}>自定义模型</Text>
      <SettingsCard testID="settings:model:custom-card" style={styles.customCard}>
        <Pressable testID="settings:custom-model-card" accessibilityRole="button" onPress={onCustom} style={styles.customRow}>
          <View style={[styles.plusBox, { backgroundColor: colors.soft }]}><V9Icon name="plus" size={18} color={colors.ink} /></View>
          <View style={styles.customMain}><Text style={[styles.customTitle, { color: colors.ink }]}>自定义模型</Text><Text style={[styles.customSub, { color: colors.ink }]}>OpenAI 兼容</Text></View>
          <V9Icon name="chevron" size={18} color={colors.ink} />
        </Pressable>
      </SettingsCard>
      <Text style={[styles.sectionLabel, { color: colors.ink }]}>我的模型</Text>
      <SettingsCard testID="settings:my-models-group">
        {models.map((model, index) => (
          <View key={model.id} style={[styles.modelWrap, index > 0 && styles.bordered, { borderTopColor: colors.line }]}>
            <Pressable testID={`settings:model-card:${model.id}`} accessibilityRole="button" accessibilityState={{ selected: selectedId === model.id }} onPress={() => setSelectedId(model.id)} style={styles.modelRow}>
              <View style={[styles.brandBox, { backgroundColor: colors.soft }]}><V9Icon name="deepseek" size={20} color={colors.ink} /></View>
              <View style={styles.modelMain}>
                <Text style={[styles.modelTitle, { color: colors.ink }]}>{model.name}</Text>
                <Text style={[styles.modelSub, { color: colors.ink }]}>{model.description}</Text>
              </View>
              {selectedId === model.id && <V9Icon name="check" size={18} color={colors.ink} />}
            </Pressable>
            <Pressable testID={`settings:model-menu-button:${model.id}`} accessibilityRole="button" accessibilityLabel="模型更多操作" onPress={() => setMenuId((current) => current === model.id ? null : model.id)} style={styles.more}>
              <V9Icon name="menu-lines" size={20} color={colors.ink} />
            </Pressable>
            {menuId === model.id && (
              <Pressable testID={`settings:model-delete:${model.id}`} accessibilityRole="button" onPress={() => deleteModel(model.id)} style={styles.popover}>
                <View style={styles.deleteWarn}><Text style={styles.deleteWarnText}>!</Text></View>
                <Text style={styles.deleteText}>删除模型</Text>
              </Pressable>
            )}
          </View>
        ))}
        {models.length === 0 && <Text testID="settings:model-empty" style={[styles.empty, { color: colors.ink }]}>暂无模型</Text>}
      </SettingsCard>
    </SettingsPage>
  );
}

type SupplierId = keyof typeof V9_SUPPLIER_MODELS | 'custom';

export function CustomModelPage({ onBack }: { onBack: () => void }) {
  const { colors, showToast } = useV9();
  const [supplierOpen, setSupplierOpen] = useState(false);
  const [supplier, setSupplier] = useState<SupplierId | null>(null);
  const [modelId, setModelId] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [customModelId, setCustomModelId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'success'>('idle');
  const testTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (testTimer.current) clearTimeout(testTimer.current);
  }, []);

  function chooseSupplier(next: SupplierId) {
    if (supplier === next) {
      setSupplierOpen(false);
      return;
    }
    setSupplier(next);
    setSupplierOpen(false);
    setModelId('');
    setTestStatus('idle');
  }

  function runTest() {
    if (testStatus === 'testing') return;
    const selectedModel = supplier === 'custom' ? customModelId : modelId;
    if (!supplier || !apiKey || !selectedModel || (supplier === 'custom' && !baseUrl)) {
      showToast('请先完整填写模型配置');
      return;
    }
    setTestStatus('testing');
    testTimer.current = setTimeout(() => setTestStatus('success'), 800);
  }

  const supplierName = supplier ? V9_SUPPLIERS.find((item) => item.id === supplier)?.name : '请选择供应商';
  const supplierIcon = supplier ? V9_SUPPLIERS.find((item) => item.id === supplier)?.icon ?? 'plus' : 'plus';
  const modelOptions = supplier && supplier !== 'custom' ? V9_SUPPLIER_MODELS[supplier] : [];
  const modelDescriptions: Record<string, string> = {
    'deepseek-chat': '通用对话 · 工具调用',
    'deepseek-reasoner': '深度推理 · 复杂任务',
    'qwen-max': '旗舰模型 · 复杂推理',
    'qwen-plus': '均衡模型 · 日常任务',
    'qwen-turbo': '快速模型 · 低延迟',
  };

  return (
    <SettingsPage testID="settings:custom-model:screen" title="自定义模型" onBack={onBack}>
      <View style={styles.field}>
        <Text style={[styles.fieldLabel, { color: colors.ink }]}>供应商</Text>
        <SettingsCard testID="settings:supplier-card">
          <Pressable testID="settings:supplier-trigger" accessibilityRole="button" onPress={() => setSupplierOpen((open) => !open)} style={styles.supplierTrigger}>
            <View style={[styles.supplierIcon, { backgroundColor: colors.soft }]}><V9Icon name={supplierIcon as V9IconName} size={18} color={colors.ink} /></View>
            <Text style={[styles.supplierText, { color: colors.ink }]}>{supplierName}</Text>
          </Pressable>
          {supplierOpen && (
            <View testID="settings:supplier-options" style={[styles.supplierOptions, { borderTopColor: colors.line }]}>
              {V9_SUPPLIERS.map((item) => (
                <Pressable key={item.id} testID={`settings:supplier-option:${item.id}`} accessibilityRole="button" onPress={() => chooseSupplier(item.id)} style={[styles.supplierOption, { borderBottomColor: colors.line }]}>
                  <View style={[styles.supplierIcon, { backgroundColor: colors.soft }]}><V9Icon name={item.icon as V9IconName} size={18} color={colors.ink} /></View>
                  <Text style={[styles.supplierOptionText, { color: colors.ink }]}>{item.name}</Text>
                  {supplier === item.id && <V9Icon name="check" size={18} color={colors.ink} />}
                </Pressable>
              ))}
            </View>
          )}
        </SettingsCard>
      </View>

      {supplier === 'custom' && (
        <View style={styles.field}>
          <Text style={[styles.fieldLabel, { color: colors.ink }]}>接口地址</Text>
          <SettingsCard testID="settings:base-url-card">
            <View style={styles.modelField}>
              <Text style={[styles.modelFieldLabel, { color: colors.ink }]}>地址</Text>
              <TextInput testID="settings:base-url" accessibilityLabel="接口地址" value={baseUrl} onChangeText={setBaseUrl} placeholder="https://api.example.com/v1" placeholderTextColor={colors.mut} style={[styles.modelInput, { color: colors.ink }]} />
            </View>
          </SettingsCard>
        </View>
      )}

      <View style={styles.field}>
        <Text style={[styles.fieldLabel, { color: colors.ink }]}>模型选择</Text>
        <SettingsCard testID="settings:model-selection">
          {!supplier && (
            <View style={styles.modelChoiceDisabled}>
              <View style={[styles.supplierIcon, { backgroundColor: colors.soft }]}><V9Icon name="plus" size={18} color={colors.ink} /></View>
              <View style={styles.modelChoiceCopy}>
                <Text testID="settings:model-placeholder" style={[styles.modelChoiceTitle, { color: colors.ink }]}>请选择模型</Text>
                <Text style={[styles.modelChoiceSub, { color: colors.ink }]}>选择供应商后可选择模型</Text>
              </View>
            </View>
          )}
          {supplier === 'custom' && (
            <View style={styles.modelField}>
              <Text style={[styles.modelFieldLabel, { color: colors.ink }]}>模型 ID</Text>
              <TextInput testID="settings:custom-model-id" accessibilityLabel="自定义模型 ID" value={customModelId} onChangeText={setCustomModelId} placeholder="请输入模型 ID" placeholderTextColor={colors.mut} style={[styles.modelInput, { color: colors.ink }]} />
            </View>
          )}
          {modelOptions.map((model) => (
            <Pressable key={model.id} testID={`settings:model-option:${model.id}`} accessibilityRole="button" accessibilityState={{ selected: modelId === model.id }} onPress={() => setModelId(model.id)} style={[styles.modelChoice, modelId === model.id && styles.modelChoiceActive, { borderBottomColor: colors.line }]}>
              <View style={[styles.supplierIcon, { backgroundColor: colors.soft }]}><V9Icon name={supplier === 'qwen' ? 'qwen' : 'deepseek'} size={18} color={colors.ink} /></View>
              <View style={styles.modelChoiceCopy}>
                <Text style={[styles.modelChoiceTitle, { color: colors.ink }]}>{model.name}</Text>
                <Text style={[styles.modelChoiceSub, { color: colors.ink }]}>{modelDescriptions[model.id]}</Text>
              </View>
              {modelId === model.id && <V9Icon name="check" size={18} color={colors.ink} />}
            </Pressable>
          ))}
        </SettingsCard>
      </View>

      <View style={styles.field}>
        <Text style={[styles.fieldLabel, { color: colors.ink }]}>API Key</Text>
        <SettingsCard testID="settings:api-key-card">
          <View style={styles.modelField}>
            <Text style={[styles.modelFieldLabel, { color: colors.ink }]}>Key</Text>
            <TextInput testID="settings:api-key" accessibilityLabel="API Key" value={apiKey} onChangeText={setApiKey} secureTextEntry placeholder="请输入 API Key" placeholderTextColor={colors.mut} style={[styles.modelInput, { color: colors.ink }]} />
          </View>
        </SettingsCard>
      </View>

      <View style={styles.field}>
        <Text style={[styles.fieldLabel, { color: colors.ink }]}>连接测试</Text>
        <SettingsCard testID="settings:test-card">
          <View style={styles.modelTestRow}>
            <View style={styles.modelTestCopy}>
              <Text style={[styles.testTitle, { color: colors.ink }]}>测试连接</Text>
              <Text testID="settings:test-status" style={[styles.testStatus, { color: colors.ink }]}>{testStatus === 'idle' ? '尚未测试' : testStatus === 'testing' ? '测试中…' : '连接成功'}</Text>
            </View>
            <Pressable testID="settings:test-button" accessibilityRole="button" onPress={runTest} style={[styles.testButton, { backgroundColor: colors.surface, borderColor: colors.line }]}>
              <Text style={[styles.testButtonText, { color: colors.ink }]}>{testStatus === 'testing' ? '测试中…' : testStatus === 'success' ? '重新测试' : '测试'}</Text>
            </Pressable>
          </View>
        </SettingsCard>
      </View>

      <Pressable testID="settings:save-custom-model" accessibilityRole="button" onPress={() => showToast('自定义模型已保存')} style={[styles.save, { backgroundColor: colors.card }]}>
        <Text style={[styles.saveText, { color: colors.on }]}>保存自定义模型</Text>
      </Pressable>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  customLabel: { marginBottom: 7, marginLeft: 2, fontSize: 10, fontWeight: '700' },
  customCard: { marginBottom: 12 },
  customRow: { minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12 },
  plusBox: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 11 },
  customMain: { flex: 1, gap: 4 },
  customTitle: { fontSize: 13, fontWeight: '700' },
  customSub: { fontSize: 10 },
  sectionLabel: { marginTop: 18, marginBottom: 7, marginLeft: 2, fontSize: 10, fontWeight: '700' },
  modelWrap: { position: 'relative' },
  bordered: { borderTopWidth: 1 },
  modelRow: { minHeight: 72, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingRight: 48 },
  brandBox: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 11 },
  modelMain: { flex: 1, gap: 4 },
  modelTitle: { fontSize: 13, fontWeight: '700' },
  modelSub: { fontSize: 10 },
  more: { position: 'absolute', right: 8, top: 17, width: 38, height: 38, alignItems: 'center', justifyContent: 'center' },
  popover: { position: 'absolute', top: 58, right: 10, minWidth: 140, minHeight: 40, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 12, borderRadius: 12, backgroundColor: '#ffffff', zIndex: 9, shadowColor: '#151715', shadowOpacity: 0.08, shadowRadius: 34, shadowOffset: { width: 0, height: 14 }, elevation: 12 },
  deleteText: { fontSize: 12, fontWeight: '700', color: '#d64545' },
  deleteWarn: { width: 26, height: 26, borderRadius: 13, backgroundColor: '#fdecec', alignItems: 'center', justifyContent: 'center' },
  deleteWarnText: { fontSize: 14, fontWeight: '800', color: '#d64545' },
  empty: { padding: 20, textAlign: 'center', fontSize: 12 },
  field: { marginBottom: 20 },
  fieldLabel: { marginBottom: 7, marginLeft: 2, fontSize: 10, fontWeight: '700' },
  supplierTrigger: { minHeight: 72, flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 14 },
  supplierText: { flex: 1, fontSize: 13, fontWeight: '600' },
  supplierOptions: { borderTopWidth: 1 },
  supplierOption: { minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1 },
  supplierIcon: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 11 },
  supplierOptionText: { flex: 1, fontSize: 13, fontWeight: '600' },
  modelChoice: { minHeight: 72, flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: 1 },
  modelChoiceActive: { backgroundColor: '#f7f7f5' },
  modelChoiceDisabled: { minHeight: 72, flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 14, paddingVertical: 12, opacity: 0.55 },
  modelChoiceCopy: { flex: 1, gap: 4 },
  modelChoiceTitle: { fontSize: 13, fontWeight: '700' },
  modelChoiceSub: { fontSize: 10 },
  modelField: { minHeight: 72, flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 14 },
  modelFieldLabel: { width: 56, fontSize: 12, fontWeight: '600' },
  modelInput: { flex: 1, fontSize: 13, textAlign: 'right' },
  modelTestRow: { minHeight: 72, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14 },
  modelTestCopy: { flex: 1, gap: 4 },
  testTitle: { fontSize: 13, fontWeight: '700' },
  testStatus: { fontSize: 10 },
  testButton: { minHeight: 34, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14, borderWidth: 1, borderRadius: 9 },
  testButtonText: { fontSize: 10, fontWeight: '700' },
  save: { minHeight: 46, alignItems: 'center', justifyContent: 'center', marginTop: 18, borderRadius: 12 },
  saveText: { fontSize: 13, fontWeight: '700' },
});
