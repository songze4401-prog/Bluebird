import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import type { V9VoiceConfig, V9VoiceResult, V9VoiceSource } from '../../backend/types';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSegment, SettingsToggle } from '../../components/settings/SettingsPrimitives';
import { useVoicePlayer } from '../../components/voice/useVoicePlayer';
import { useV9 } from '../../V9Provider';

const MODES = [
  { id: 'off', label: '仅文本' },
  { id: 'all', label: '全部语音' },
  { id: 'smart', label: '智能混合' },
] as const;

const REGIONS = [
  { id: 'beijing', label: '北京' },
  { id: 'singapore', label: '新加坡' },
] as const;

const DEFAULT_ENDPOINT = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

const MOCK_CONFIG: V9VoiceConfig = {
  enabled: false,
  mode: 'all',
  threshold: 80,
  hideText: false,
  provider: 'dashscope',
  region: 'beijing',
  apiKeySet: false,
  endpoint: DEFAULT_ENDPOINT,
  savedAt: null,
  model: 'qwen3-tts-flash',
  voice: 'Cherry',
  languageType: 'Chinese',
  timeoutMs: 15000,
  voices: [{ id: 'Cherry', label: 'Cherry' }],
};

export function VoicePage({ onBack, voiceSource }: { onBack: () => void; voiceSource?: V9VoiceSource }) {
  const { colors, showToast } = useV9();
  const [config, setConfig] = useState<V9VoiceConfig>(MOCK_CONFIG);
  const [apiKey, setApiKey] = useState('');
  const [endpoint, setEndpoint] = useState(DEFAULT_ENDPOINT);
  const [connection, setConnection] = useState('未测试');
  const [threshold, setThreshold] = useState('80');
  const [audio, setAudio] = useState<V9VoiceResult | null>(null);
  const player = useVoicePlayer(audio ? voiceSource?.audioSource(audio.url) ?? null : null);
  const lastPreviewRef = useRef<V9VoiceResult | null>(null);

  useEffect(() => {
    if (!voiceSource) return;
    let cancelled = false;
    voiceSource.loadConfig().then((loaded) => {
      if (!cancelled) {
        setConfig(loaded);
        setEndpoint(loaded.endpoint || DEFAULT_ENDPOINT);
        setThreshold(String(loaded.threshold));
      }
    }).catch(() => { /* 保持本地演示配置 */ });
    return () => { cancelled = true; };
  }, [voiceSource]);

  // useAudioPlayer 会按 source 重建播放器；必须在 audio 更新后的 effect 里播放。
  // 按对象身份去重：缓存命中时 URL 不变，但仍允许再次点击试听。
  useEffect(() => {
    if (!audio || !voiceSource || lastPreviewRef.current === audio) return;
    lastPreviewRef.current = audio;
    player.replace(voiceSource.audioSource(audio.url));
    player.play();
  }, [audio, voiceSource, player]);

  async function apply(patch: Partial<V9VoiceConfig>) {
    setConfig((previous) => ({ ...previous, ...patch }));
    if (!voiceSource) return;
    try {
      setConfig(await voiceSource.saveConfig(patch));
    } catch {
      showToast('设置保存失败');
    }
  }

  async function saveCredentials() {
    if (!voiceSource) {
      showToast('未连接后端，无法保存');
      return;
    }
    const key = apiKey.trim();
    const url = endpoint.trim();
    try {
      const next = await voiceSource.saveConfig({ ...(key ? { apiKey: key } : {}), endpoint: url });
      setConfig(next);
      setEndpoint(next.endpoint || url);
      setApiKey('');
      setConnection('未测试');
      showToast('已保存');
    } catch (error) {
      showToast(`保存失败：${error instanceof Error ? error.message : '未知错误'}`);
    }
  }

  async function clearKey() {
    if (!voiceSource) return;
    try {
      const next = await voiceSource.saveConfig({ apiKey: '' });
      setConfig(next);
      setConnection('未测试');
      showToast('已清除 API Key');
    } catch {
      showToast('清除失败');
    }
  }

  async function checkConnection() {
    if (!voiceSource) {
      showToast('未连接后端，无法测试');
      return;
    }
    setConnection('测试中…');
    try {
      const result = await voiceSource.connect();
      setConnection(result.ok ? `连接正常 · ${result.elapsedMs}ms` : `连接失败：${result.error || result.code || '未知错误'}`);
    } catch (error) {
      setConnection(`连接失败：${error instanceof Error ? error.message : '未知错误'}`);
    }
  }

  async function preview() {
    if (!voiceSource) {
      showToast('已模拟试听');
      return;
    }
    try {
      setAudio(await voiceSource.test());
    } catch {
      showToast('试听失败，请检查 API Key');
    }
  }

  return (
    <SettingsPage testID="settings:voice-screen" title="语音" onBack={onBack}>
      <View style={styles.field}>
        <SettingsCard testID="settings:voice:general">
          <SettingsRow
            label="语音输出"
            right={<SettingsToggle testID="settings:voice:enabled" label="语音输出" value={config.enabled} onChange={() => void apply({ enabled: !config.enabled })} />}
          />
          <View style={styles.cardBody}>
            <Text style={[styles.hint, { color: colors.mut }]}>回复生成后由语音模型合成语音条；关闭后只显示文字。</Text>
            <Text style={[styles.label, { color: colors.ink }]}>朗读模式</Text>
            <SettingsSegment
              testID="settings:voice:mode"
              width="100%"
              options={MODES}
              value={config.mode}
              onChange={(value) => void apply({ mode: value })}
            />
            <Text style={[styles.hint, { color: colors.mut }]}>智能混合：不超过阈值的回复读语音，更长的保持文字。</Text>
            {config.mode === 'smart' && (
              <View style={styles.inputRow}>
                <Text style={[styles.label, { color: colors.ink }]}>字数阈值</Text>
                <TextInput
                  testID="settings:voice:threshold"
                  accessibilityLabel="字数阈值"
                  keyboardType="number-pad"
                  value={threshold}
                  onChangeText={setThreshold}
                  onEndEditing={() => {
                    const value = Number(threshold);
                    if (Number.isInteger(value) && value >= 1 && value <= 600) void apply({ threshold: value });
                    else setThreshold(String(config.threshold));
                  }}
                  style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.surface }]}
                />
              </View>
            )}
          </View>
          <SettingsRow
            label="隐藏文字气泡"
            right={<SettingsToggle testID="settings:voice:hide-text" label="隐藏文字气泡" value={config.hideText} onChange={() => void apply({ hideText: !config.hideText })} />}
          />
        </SettingsCard>
      </View>

      <View style={styles.field}>
        <Text style={[styles.fieldLabel, { color: colors.ink }]}>千问语音（DashScope）</Text>
        <SettingsCard testID="settings:voice:provider">
          <View style={styles.cardBody}>
            <Text style={[styles.status, { color: colors.mut }]}>
              {config.apiKeySet ? `已保存 Key${config.savedAt ? ` · ${new Date(config.savedAt).toLocaleString('zh-CN')}` : ''}` : '未保存 Key'}
            </Text>
            <Text style={[styles.status, { color: colors.mut }]} numberOfLines={2}>接口：{config.endpoint}</Text>
            <Text style={[styles.status, { color: colors.mut }]}>连通性：{connection}</Text>

            <Text style={[styles.label, { color: colors.ink }]}>地域</Text>
            <SettingsSegment
              testID="settings:voice:region"
              width="100%"
              options={REGIONS}
              value={config.region}
              onChange={(value) => void apply({ region: value })}
            />

            <Text style={[styles.label, { color: colors.ink }]}>TTS 接口地址</Text>
            <TextInput
              testID="settings:voice:endpoint"
              accessibilityLabel="TTS 接口地址"
              autoCapitalize="none"
              autoCorrect={false}
              value={endpoint}
              onChangeText={setEndpoint}
              placeholder={DEFAULT_ENDPOINT}
              placeholderTextColor={colors.mut}
              style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.surface }]}
            />

            <View style={styles.inputRow}>
              <Text style={[styles.label, { color: colors.ink }]}>API Key</Text>
              <TextInput
                testID="settings:voice:api-key"
                accessibilityLabel="API Key"
                secureTextEntry
                value={apiKey}
                onChangeText={setApiKey}
                placeholder={config.apiKeySet ? '已配置，输入可替换' : '未配置'}
                placeholderTextColor={colors.mut}
                style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.surface }]}
              />
            </View>

            <View style={styles.actions}>
              <Pressable testID="settings:voice:save" accessibilityRole="button" onPress={() => void saveCredentials()} style={[styles.action, styles.actionPrimary]}>
                <Text style={styles.actionPrimaryText}>保存</Text>
              </Pressable>
              <Pressable testID="settings:voice:connect" accessibilityRole="button" onPress={() => void checkConnection()} style={[styles.action, { borderColor: colors.line }]}>
                <Text style={[styles.actionText, { color: colors.ink }]}>测试连接</Text>
              </Pressable>
            </View>
            {config.apiKeySet && (
              <Pressable
                testID="settings:voice:clear-key"
                accessibilityRole="button"
                onPress={() => void clearKey()}
                style={[styles.clearKey, { borderColor: colors.line }]}
              >
                <Text style={[styles.clearKeyText, { color: colors.ink }]}>清除已保存的 API Key</Text>
              </Pressable>
            )}

            <View style={styles.inputRow}>
              <Text style={[styles.label, { color: colors.ink }]}>模型</Text>
              <TextInput
                testID="settings:voice:model"
                accessibilityLabel="模型"
                value={config.model}
                onChangeText={(value) => setConfig((previous) => ({ ...previous, model: value }))}
                onEndEditing={() => void apply({ model: config.model })}
                style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.surface }]}
              />
            </View>

            <Text style={[styles.label, { color: colors.ink }]}>音色</Text>
            <SettingsSegment
              testID="settings:voice:voice"
              width="100%"
              options={config.voices.map((item) => ({ id: item.id, label: item.label }))}
              value={config.voice}
              onChange={(value) => void apply({ voice: value })}
            />

            <Pressable testID="settings:voice:preview" accessibilityRole="button" onPress={() => void preview()} style={styles.preview}>
              <Text style={styles.previewText}>试听一句</Text>
            </Pressable>
          </View>
        </SettingsCard>
      </View>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  field: { marginBottom: 18 },
  fieldLabel: { marginBottom: 8, fontSize: 13, fontWeight: '800' },
  cardBody: { paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  label: { fontSize: 12, fontWeight: '700' },
  hint: { fontSize: 11, lineHeight: 17 },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  input: { flex: 1, minHeight: 38, paddingHorizontal: 10, borderRadius: 10, borderWidth: 1, fontSize: 12 },
  status: { fontSize: 11, lineHeight: 16 },
  actions: { flexDirection: 'row', gap: 8 },
  action: { flex: 1, minHeight: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 10, borderWidth: 1 },
  actionPrimary: { backgroundColor: '#151715', borderColor: '#151715' },
  actionPrimaryText: { fontSize: 12, fontWeight: '700', color: '#ffffff' },
  actionText: { fontSize: 12, fontWeight: '700' },
  clearKey: { alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1 },
  clearKeyText: { fontSize: 11 },
  preview: { minHeight: 38, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: '#151715' },
  previewText: { fontSize: 12, fontWeight: '700', color: '#ffffff' },
});
