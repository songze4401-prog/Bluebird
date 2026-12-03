import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import type { V9VoiceConfig, V9VoiceResult, V9VoiceSource } from '../../backend/types';
import { SettingsCard, SettingsPage, SettingsSegment, SettingsToggle } from '../../components/settings/SettingsPrimitives';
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

const MOCK_CONFIG: V9VoiceConfig = {
  enabled: false,
  mode: 'all',
  threshold: 80,
  hideText: false,
  provider: 'dashscope',
  region: 'beijing',
  apiKeySet: false,
  model: 'qwen3-tts-flash',
  voice: 'Cherry',
  languageType: 'Chinese',
  timeoutMs: 15000,
  voices: [{ id: 'Cherry', label: 'Cherry（女声）' }],
};

export function VoicePage({ onBack, voiceSource }: { onBack: () => void; voiceSource?: V9VoiceSource }) {
  const { colors, showToast } = useV9();
  const [config, setConfig] = useState<V9VoiceConfig>(MOCK_CONFIG);
  const [apiKey, setApiKey] = useState('');
  const [threshold, setThreshold] = useState('80');
  const [ audio, setAudio] = useState<V9VoiceResult | null>(null);
  const player = useVoicePlayer(audio ? voiceSource?.audioUri(audio.url) ?? null : null);
  const lastPreviewRef = useRef<V9VoiceResult | null>(null);

  // useAudioPlayer 会按 source 重建播放器；必须在 audio 更新后的 effect 里播放，
  // 否则 replace()+play() 作用在旧实例上，试听只响一下就被释放。
  // 去重按对象身份而不是 URL：服务端缓存命中时同一句的 URL 不变，按 URL 去重
  // 会让第二次点「试听」直接 return，无法重播。
  useEffect(() => {
    if (!audio || !voiceSource || lastPreviewRef.current === audio) return;
    lastPreviewRef.current = audio;
    player.replace(voiceSource.audioUri(audio.url));
    player.play();
  }, [audio, voiceSource, player]);


  useEffect(() => {
    if (!voiceSource) return;
    let cancelled = false;
    voiceSource.loadConfig().then((loaded) => {
      if (!cancelled) {
        setConfig(loaded);
        setThreshold(String(loaded.threshold));
      }
    }).catch(() => { /* 保持本地演示配置 */ });
    return () => { cancelled = true; };
  }, [voiceSource]);

  async function apply(patch: Partial<V9VoiceConfig> & { apiKey?: string }) {
    setConfig((previous) => ({ ...previous, ...patch }));
    if (!voiceSource) return;
    try {
      const trimmedKey = apiKey.trim();
      const next = await voiceSource.saveConfig({ ...patch, ...(trimmedKey ? { apiKey: trimmedKey } : {}) });
      setConfig(next);
      if (trimmedKey) setApiKey('');
    } catch {
      showToast('语音配置保存失败');
    }
  }

  async function preview() {
    if (!voiceSource) {
      showToast('已模拟试听');
      return;
    }
    try {
      const result = await voiceSource.test();
      setAudio(result);
    } catch {
      showToast('试听失败，请检查 API Key');
    }
  }

  return (
    <SettingsPage testID="settings:voice-screen" title="语音" onBack={onBack}>
      <SettingsCard testID="settings:voice:general">
        <SettingsToggle
          testID="settings:voice:enabled"
          label="语音输出"
          value={config.enabled}
          onChange={() => void apply({ enabled: !config.enabled })}
        />
        <Text style={styles.hint}>回复生成后由语音模型合成语音条；关闭后只显示文字。</Text>
        <SettingsSegment
          testID="settings:voice:mode"
          options={MODES}
          value={config.mode}
          onChange={(value) => void apply({ mode: value })}
        />
        <Text style={styles.hint}>智能混合：不超过阈值的回复读语音，更长的保持文字。</Text>
        {config.mode === 'smart' && (
          <View style={styles.row}>
            <Text style={styles.label}>字数阈值</Text>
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
              style={styles.input}
            />
          </View>
        )}
        <SettingsToggle
          testID="settings:voice:hide-text"
          label="隐藏文字气泡"
          value={config.hideText}
          onChange={() => void apply({ hideText: !config.hideText })}
        />
        <Text style={styles.hint}>开启后语音消息显示为语音气泡，点击播放。</Text>
      </SettingsCard>

      <SettingsCard testID="settings:voice:provider">
        <Text style={styles.sectionTitle}>千问语音（DashScope）</Text>
        <SettingsSegment
          testID="settings:voice:region"
          options={REGIONS}
          value={config.region}
          onChange={(value) => void apply({ region: value })}
        />
        <View style={styles.row}>
          <Text style={styles.label}>API Key</Text>
          <TextInput
            testID="settings:voice:api-key"
            accessibilityLabel="API Key"
            secureTextEntry
            value={apiKey}
            onChangeText={setApiKey}
            onEndEditing={() => { if (apiKey.trim()) void apply({}); }}
            placeholder={config.apiKeySet ? '已配置，输入可替换' : '未配置'}
            style={styles.input}
          />
        </View>
        {config.apiKeySet && (
          <Pressable
            testID="settings:voice:clear-key"
            accessibilityRole="button"
            onPress={() => void apply({ apiKey: '' })}
            style={styles.clearKey}
          >
            <Text style={styles.clearKeyText}>清除已保存的 API Key</Text>
          </Pressable>
        )}
        <View style={styles.row}>
          <Text style={styles.label}>模型</Text>
          <TextInput
            testID="settings:voice:model"
            accessibilityLabel="模型"
            value={config.model}
            onChangeText={(value) => setConfig((previous) => ({ ...previous, model: value }))}
            onEndEditing={() => void apply({ model: config.model })}
            style={styles.input}
          />
        </View>
        <SettingsSegment
          testID="settings:voice:voice"
          options={config.voices.map((item) => ({ id: item.id, label: item.label }))}
          value={config.voice}
          onChange={(value) => void apply({ voice: value })}
        />
        <Pressable testID="settings:voice:preview" accessibilityRole="button" onPress={() => void preview()} style={styles.preview}>
          <Text style={styles.previewText}>试听一句</Text>
        </Pressable>
      </SettingsCard>
      <Text style={[styles.footer, { color: colors.mut }]}>API Key 只保存在服务端，不会进入聊天记录。</Text>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  hint: { marginTop: 8, fontSize: 11, lineHeight: 17, color: '#6b6d68' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 12 },
  label: { width: 68, fontSize: 12, fontWeight: '700', color: '#151715' },
  input: { flex: 1, minHeight: 36, paddingHorizontal: 10, borderRadius: 10, borderWidth: 1, borderColor: 'rgba(21,23,21,.12)', fontSize: 12, color: '#151715' },
  sectionTitle: { fontSize: 13, fontWeight: '800', color: '#151715', marginBottom: 10 },
  preview: { marginTop: 14, minHeight: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: '#151715' },
  previewText: { fontSize: 12, fontWeight: '700', color: '#ffffff' },
  clearKey: { marginTop: 10, alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1, borderColor: 'rgba(21,23,21,.2)' },
  clearKeyText: { fontSize: 11, color: '#151715' },
  footer: { marginTop: 14, fontSize: 11, textAlign: 'center' },
});
