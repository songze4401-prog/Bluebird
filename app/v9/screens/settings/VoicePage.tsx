/**
 * 语音设置页（三段式）：一个总开关、一份通用模型配置、一列可随手切换的模型档案。
 *
 * 为什么有「档案」：模型/音色以前是配置里的单值字段，添加第二个模型只能改写，
 * 原来那条就没了。现在每条档案独立保存，点一下即切换，添加不会覆盖已有模型。
 */
import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import type { V9VoiceConfig, V9VoiceProfile, V9VoiceSource } from '../../backend/types';
import {
  SettingsCard,
  SettingsPage,
  SettingsRow,
  SettingsSegment,
  SettingsSheet,
  SettingsToggle,
} from '../../components/settings/SettingsPrimitives';
import { createDarkStyleSheet, useLegacyStyles } from '../../components/settings/legacyStyles';
import { useVoicePlayer } from '../../components/voice/useVoicePlayer';
import { isV9DesktopLayout } from '../../desktop/detect';
import { useV9 } from '../../V9Provider';

const MODES = [
  { id: 'off', label: '仅文本' },
  { id: 'all', label: '全部语音' },
  { id: 'smart', label: '智能混合' },
] as const;

const DEFAULT_ENDPOINT = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

const FALLBACK_VOICES = [{ id: 'Cherry', label: 'Cherry（女声）' }];

const MOCK_PROFILE: V9VoiceProfile = {
  id: 'p_demo',
  name: '千问语音',
  model: 'qwen3-tts-flash',
  voice: 'Cherry',
  languageType: 'Chinese',
  createdAt: null,
};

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
  model: MOCK_PROFILE.model,
  voice: MOCK_PROFILE.voice,
  languageType: MOCK_PROFILE.languageType,
  timeoutMs: 15000,
  activeProfileId: MOCK_PROFILE.id,
  profiles: [MOCK_PROFILE],
  voices: FALLBACK_VOICES,
};

// 服务端错误码是英文，直接展示对用户没有意义。
const PROFILE_ERROR_TEXT: Record<string, string> = {
  invalid_model: '模型名不合法（只能含字母、数字和 . _ : - /）',
  invalid_voice: '这个音色不可用',
  invalid_profile_name: '名称最多 20 个字',
  too_many_profiles: '最多保存 10 个语音模型',
  last_profile: '至少保留一个语音模型',
  profile_not_found: '这个模型已不存在，请刷新',
  invalid_profile: '请把名称和模型填完整',
};

function errorText(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  if (!message) return fallback;
  if (PROFILE_ERROR_TEXT[message]) return PROFILE_ERROR_TEXT[message];
  // 纯英文小写错误码不直接抛给用户；中文原因原样透出。
  return /^[a-z][a-z_]*$/.test(message) ? fallback : message;
}

type ProfileSheetState = { mode: 'create' } | { mode: 'edit'; profile: V9VoiceProfile };

export function VoicePage({ onBack, voiceSource }: { onBack: () => void; voiceSource?: V9VoiceSource }) {
  const styles = useStyles();
  const { colors, showToast } = useV9();
  const [config, setConfig] = useState<V9VoiceConfig>(MOCK_CONFIG);
  const [apiKey, setApiKey] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [connection, setConnection] = useState('未测试');
  const [threshold, setThreshold] = useState('80');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [providerSheet, setProviderSheet] = useState(false);
  const [profileSheet, setProfileSheet] = useState<ProfileSheetState | null>(null);
  const [form, setForm] = useState({ name: '', model: '', voice: 'Cherry' });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const previewingRef = useRef(false);
  const player = useVoicePlayer(null);

  useEffect(() => {
    if (!voiceSource) return;
    let cancelled = false;
    voiceSource.loadConfig().then((loaded) => {
      if (!cancelled) {
        setConfig(loaded);
        setEndpoint(loaded.endpoint || '');
        setThreshold(String(loaded.threshold));
      }
    }).catch(() => { /* 保持本地演示配置 */ });
    return () => { cancelled = true; };
  }, [voiceSource]);

  // 真实数据源下等保存回执再更新界面：失败时保持已确认配置，
  // 否则界面显示已切换、服务端仍是旧值，且相同选项会被“已在用”判断挡住重试。
  async function apply(patch: Partial<V9VoiceConfig>): Promise<boolean> {
    if (!voiceSource) {
      setConfig((previous) => ({ ...previous, ...patch }));
      return true;
    }
    try {
      setConfig(await voiceSource.saveConfig(patch));
      return true;
    } catch {
      showToast('设置保存失败');
      return false;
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
      setProviderSheet(false);
      showToast('已保存');
    } catch (error) {
      showToast(errorText(error, '保存失败'));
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

  /** 试听：传 profile 时只临时用该档案，不改变当前激活项。 */
  async function preview(profile?: V9VoiceProfile) {
    if (!voiceSource) {
      showToast('未连接后端，无法试听');
      return;
    }
    if (previewingRef.current) return;
    previewingRef.current = true;
    try {
      const result = await voiceSource.test(undefined, profile?.id);
      player.replace(voiceSource.audioSource(result.url));
      player.play();
    } catch (error) {
      showToast(errorText(error, '试听失败，请检查 API Key'));
    } finally {
      previewingRef.current = false;
    }
  }

  async function activate(profile: V9VoiceProfile) {
    if (profile.id === config.activeProfileId) return;
    if (await apply({ activeProfileId: profile.id })) {
      showToast(`已切换到 ${profile.name}`);
    }
  }

  function openCreate() {
    setForm({ name: '', model: config.model, voice: config.voice });
    setConfirmDelete(false);
    setProfileSheet({ mode: 'create' });
  }

  function openEdit(profile: V9VoiceProfile) {
    setForm({ name: profile.name, model: profile.model, voice: profile.voice });
    setConfirmDelete(false);
    setProfileSheet({ mode: 'edit', profile });
  }

  async function submitProfile() {
    if (!profileSheet) return;
    if (!voiceSource) {
      showToast('未连接后端，无法保存');
      return;
    }
    const model = form.model.trim();
    if (!model) {
      showToast('请填写模型名');
      return;
    }
    const name = form.name.trim();
    setBusy(true);
    try {
      if (profileSheet.mode === 'create') {
        const next = await voiceSource.addProfile({ ...(name ? { name } : {}), model, voice: form.voice });
        setConfig(next);
        // 新加的模型通常就是要马上用的：直接切过去，省一次点击。
        const created = next.profiles[next.profiles.length - 1];
        if (created && created.id !== next.activeProfileId) {
          await apply({ activeProfileId: created.id });
        }
      } else {
        const next = await voiceSource.updateProfile(profileSheet.profile.id, {
          ...(name ? { name } : {}),
          model,
          voice: form.voice,
        });
        setConfig(next);
      }
      setProfileSheet(null);
      showToast(profileSheet.mode === 'create' ? '已添加语音模型' : '已保存');
    } catch (error) {
      showToast(errorText(error, '保存失败'));
    } finally {
      setBusy(false);
    }
  }

  async function deleteProfile() {
    if (!profileSheet || profileSheet.mode !== 'edit') return;
    if (!voiceSource) return;
    // 删除不可恢复：第一下只把按钮切成确认态。
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    try {
      const next = await voiceSource.removeProfile(profileSheet.profile.id);
      setConfig(next);
      setProfileSheet(null);
      setConfirmDelete(false);
      showToast('已删除语音模型');
    } catch (error) {
      showToast(errorText(error, '删除失败'));
    } finally {
      setBusy(false);
    }
  }

  const voices = config.voices.length > 0 ? config.voices : FALLBACK_VOICES;
  function voiceLabel(id: string): string {
    return voices.find((item) => item.id === id)?.label || id;
  }

  const desktop = isV9DesktopLayout();

  // 桌面版：设置全屏页里横向排布，模型列表与编辑面板常驻，不再用手机端底部弹层。
  if (desktop) {
    return (
      <SettingsPage
        testID="settings:voice-screen"
        title="语音"
        subtitle="语音输入、朗读与语音模型"
        onBack={onBack}
      >
        <View style={styles.field}>
          <SettingsCard testID="settings:voice:general">
            <SettingsRow
              label="语音输出"
              right={
                <SettingsToggle
                  testID="settings:voice:enabled"
                  label="语音输出"
                  value={config.enabled}
                  onChange={() => void apply({ enabled: !config.enabled })}
                />
              }
            />
            <View style={styles.cardBody}>
              <Text style={[styles.label, { color: colors.ink }]}>朗读模式</Text>
              <SettingsSegment
                testID="settings:voice:mode"
                width="100%"
                options={MODES}
                value={config.mode}
                onChange={(value) => void apply({ mode: value })}
              />
              <Text style={[styles.hint, { color: colors.mut }]}>
                智能混合：不超过阈值的回复读语音，更长的保持文字。
              </Text>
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
                    style={[styles.input, styles.thresholdInput, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
                  />
                </View>
              )}
            </View>
            <SettingsRow
              label="隐藏文字气泡"
              right={
                <SettingsToggle
                  testID="settings:voice:hide-text"
                  label="隐藏文字气泡"
                  value={config.hideText}
                  onChange={() => void apply({ hideText: !config.hideText })}
                />
              }
            />
          </SettingsCard>
        </View>

        <View style={styles.field}>
          <Text style={[styles.sectionLabel, { color: colors.ink }]}>语音模型</Text>
          <View style={styles.modelGrid}>
            <SettingsCard testID="settings:voice:profiles" style={styles.modelList}>
              {config.profiles.map((profile) => {
                const active = profile.id === config.activeProfileId;
                const selected =
                  profileSheet?.mode === 'edit' && profileSheet.profile.id === profile.id;
                return (
                  // 试听按钮与行选择是兄弟节点：嵌套 Pressable 在 Web 上会渲染成
                  // <button> 套 <button>，既是非法 DOM 也会让试听顺带触发行编辑。
                  <View
                    key={profile.id}
                    style={[styles.profileRow, selected && { backgroundColor: colors.soft }]}
                  >
                    <Pressable
                      testID={`settings:voice:profile:${profile.id}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => openEdit(profile)}
                      style={styles.profileMain}
                    >
                      <View style={[styles.ringOuter, { borderColor: active ? colors.ink : colors.line }]}>
                        {active && <View style={[styles.ringInner, { backgroundColor: colors.ink }]} />}
                      </View>
                      <View style={styles.profileText}>
                        <Text numberOfLines={1} style={[styles.profileName, { color: colors.ink }]}>
                          {profile.name}{active ? ' · 使用中' : ''}
                        </Text>
                        <Text numberOfLines={1} style={[styles.profileSub, { color: colors.mut }]}>
                          {profile.model} · {voiceLabel(profile.voice)}
                        </Text>
                      </View>
                    </Pressable>
                    <Pressable
                      testID={`settings:voice:profile-play:${profile.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={`试听 ${profile.name}`}
                      onPress={() => void preview(profile)}
                      style={styles.iconButton}
                    >
                      <Text style={[styles.playText, { color: colors.ink }]}>▶</Text>
                    </Pressable>
                  </View>
                );
              })}
              <Pressable
                testID="settings:voice:profile-add"
                accessibilityRole="button"
                onPress={openCreate}
                style={[styles.listAddRow, { borderTopColor: colors.line }]}
              >
                <V9Icon name="plus" size={14} color={colors.ink} />
                <Text style={[styles.listAddText, { color: colors.ink }]}>添加模型</Text>
              </Pressable>
            </SettingsCard>

            <SettingsCard testID="settings:voice:model-detail" style={styles.modelDetail}>
              {profileSheet ? (
                <View style={styles.cardBody}>
                  <View style={styles.detailHead}>
                    <Text style={[styles.detailTitle, { color: colors.ink }]}>
                      {profileSheet.mode === 'edit' ? '编辑模型' : '新建模型'}
                    </Text>
                    <View style={styles.detailHeadRight}>
                      {profileSheet.mode === 'edit' &&
                      profileSheet.profile.id === config.activeProfileId ? (
                        <Text style={[styles.detailBadge, { color: colors.mut }]}>使用中</Text>
                      ) : null}
                      <Pressable
                        testID="settings:voice:model-close"
                        accessibilityRole="button"
                        accessibilityLabel="关闭编辑面板"
                        onPress={() => setProfileSheet(null)}
                        hitSlop={8}
                      >
                        <Text style={[styles.detailClose, { color: colors.mut }]}>关闭</Text>
                      </Pressable>
                    </View>
                  </View>
                  <Text style={[styles.label, { color: colors.ink }]}>名称</Text>
                  <TextInput
                    testID="settings:voice:profile-name"
                    accessibilityLabel="语音模型名称"
                    value={form.name}
                    onChangeText={(value) => setForm((previous) => ({ ...previous, name: value }))}
                    placeholder="例如：男声播报"
                    placeholderTextColor={colors.mut}
                    maxLength={20}
                    style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
                  />
                  <Text style={[styles.label, { color: colors.ink }]}>模型</Text>
                  <TextInput
                    testID="settings:voice:profile-model"
                    accessibilityLabel="语音模型"
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={form.model}
                    onChangeText={(value) => setForm((previous) => ({ ...previous, model: value }))}
                    placeholder="qwen3-tts-flash"
                    placeholderTextColor={colors.mut}
                    style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
                  />
                  <Text style={[styles.label, { color: colors.ink }]}>音色</Text>
                  {/* 桌面详情面板比手机窄不到哪去，但 4 个音色名更长：用可换行的标签，不挤成一条省略号。 */}
                  <View testID="settings:voice:profile-voice" style={styles.voiceWrap}>
                    {voices.map((voice) => {
                      const selected = voice.id === form.voice;
                      return (
                        <Pressable
                          key={voice.id}
                          testID={`settings:voice:profile-voice:${voice.id}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          onPress={() => setForm((previous) => ({ ...previous, voice: voice.id }))}
                          style={[
                            styles.voiceChip,
                            {
                              borderColor: selected ? colors.ink : colors.line,
                              backgroundColor: selected ? colors.soft : 'transparent',
                            },
                          ]}
                        >
                          <Text style={[styles.voiceChipText, { color: selected ? colors.ink : colors.mut }, selected && styles.voiceChipTextActive]}>
                            {voice.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  <View style={styles.actions}>
                    {profileSheet.mode === 'edit' && (
                      <Pressable
                        testID="settings:voice:preview"
                        accessibilityRole="button"
                        onPress={() => void preview(profileSheet.profile)}
                        style={[styles.action, { borderColor: colors.line }]}
                      >
                        <Text style={[styles.actionText, { color: colors.ink }]}>试听</Text>
                      </Pressable>
                    )}
                    {profileSheet.mode === 'edit' &&
                    profileSheet.profile.id !== config.activeProfileId ? (
                      <Pressable
                        testID="settings:voice:use"
                        accessibilityRole="button"
                        onPress={() => void activate(profileSheet.profile)}
                        style={[styles.action, { borderColor: colors.line }]}
                      >
                        <Text style={[styles.actionText, { color: colors.ink }]}>设为使用</Text>
                      </Pressable>
                    ) : null}
                    <Pressable
                      testID="settings:voice:profile-save"
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void submitProfile()}
                      style={[styles.action, styles.actionPrimary, busy && styles.disabled]}
                    >
                      <Text style={styles.actionPrimaryText}>保存</Text>
                    </Pressable>
                  </View>
                  {profileSheet.mode === 'edit' && (
                    <Pressable
                      testID="settings:voice:profile-delete"
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={() => void deleteProfile()}
                      style={[styles.clearKey, { borderColor: confirmDelete ? colors.down : colors.line }]}
                    >
                      <Text style={[styles.clearKeyText, { color: confirmDelete ? colors.down : colors.ink }]}>
                        {confirmDelete ? '确认删除（不可恢复）' : '删除这个语音模型'}
                      </Text>
                    </Pressable>
                  )}
                </View>
              ) : (
                <View style={styles.detailEmpty}>
                  <Text style={[styles.detailEmptyText, { color: colors.mut }]}>
                    从左侧选择一个模型进行编辑，或点「添加模型」新建一个。
                  </Text>
                </View>
              )}
            </SettingsCard>
          </View>
        </View>

        <View style={styles.field}>
          <Text style={[styles.sectionLabel, { color: colors.ink }]}>接口与凭证</Text>
          <SettingsCard testID="settings:voice:provider">
            <View style={styles.cardBody}>
              <View style={styles.metaRow}>
                <Text style={[styles.hint, { color: colors.mut }]}>服务商</Text>
                <Text style={[styles.metaValue, { color: colors.ink }]}>DashScope（内置）</Text>
              </View>
              <Text style={[styles.label, { color: colors.ink }]}>TTS 接口地址</Text>
              <TextInput
                testID="settings:voice:endpoint"
                accessibilityLabel="TTS 接口地址"
                autoCapitalize="none"
                autoCorrect={false}
                value={endpoint}
                onChangeText={setEndpoint}
                placeholder="留空使用服务默认地址"
                placeholderTextColor={colors.mut}
                style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
              />
              <Text style={[styles.label, { color: colors.ink }]}>API Key</Text>
              <TextInput
                testID="settings:voice:api-key"
                accessibilityLabel="API Key"
                secureTextEntry
                value={apiKey}
                onChangeText={setApiKey}
                placeholder={config.apiKeySet ? '已保存，留空则不修改' : '输入 API Key'}
                placeholderTextColor={colors.mut}
                style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
              />
              <View style={styles.metaRow}>
                <Text style={[styles.hint, { color: colors.mut }]}>Key 状态</Text>
                <Text testID="settings:voice:key-state" style={[styles.metaValue, { color: colors.ink }]}>
                  {config.apiKeySet ? '已保存' : '未保存'}
                </Text>
              </View>
              <View style={styles.metaRow}>
                <Text style={[styles.hint, { color: colors.mut }]}>连通性</Text>
                <Text style={[styles.metaValue, { color: colors.ink }]}>{connection}</Text>
              </View>
              <View style={styles.actions}>
                <Pressable
                  testID="settings:voice:save"
                  accessibilityRole="button"
                  onPress={() => void saveCredentials()}
                  style={[styles.action, styles.actionPrimary]}
                >
                  <Text style={styles.actionPrimaryText}>保存凭证</Text>
                </Pressable>
                <Pressable
                  testID="settings:voice:check"
                  accessibilityRole="button"
                  onPress={() => void checkConnection()}
                  style={[styles.action, { borderColor: colors.line }]}
                >
                  <Text style={[styles.actionText, { color: colors.ink }]}>
                    {connection === '测试中…' ? '测试中…' : '测试连接'}
                  </Text>
                </Pressable>
              </View>
            </View>
          </SettingsCard>
        </View>
      </SettingsPage>
    );
  }

  return (
    <SettingsPage
      testID="settings:voice-screen"
      title="语音"
      subtitle="语音输入、朗读与语音模型"
      onBack={onBack}
      overlay={
        <>
          <SettingsSheet visible={providerSheet} title="通用模型配置" onClose={() => setProviderSheet(false)}>
            <View style={styles.sheetBody}>
              <Text style={[styles.label, { color: colors.ink }]}>TTS 接口地址</Text>
              <TextInput
                testID="settings:voice:endpoint"
                accessibilityLabel="TTS 接口地址"
                autoCapitalize="none"
                autoCorrect={false}
                value={endpoint}
                onChangeText={setEndpoint}
                placeholder="输入地址"
                placeholderTextColor={colors.mut}
                style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
              />
              <Text style={[styles.label, { color: colors.ink }]}>API Key</Text>
              <TextInput
                testID="settings:voice:api-key"
                accessibilityLabel="API Key"
                secureTextEntry
                value={apiKey}
                onChangeText={setApiKey}
                placeholder="输入API key"
                placeholderTextColor={colors.mut}
                style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
              />
              <View style={styles.actions}>
                <Pressable
                  testID="settings:voice:save"
                  accessibilityRole="button"
                  onPress={() => void saveCredentials()}
                  style={[styles.action, styles.actionPrimary]}
                >
                  <Text style={styles.actionPrimaryText}>保存</Text>
                </Pressable>
                <Pressable
                  testID="settings:voice:check"
                  accessibilityRole="button"
                  onPress={() => void checkConnection()}
                  style={[styles.action, { borderColor: colors.line }]}
                >
                  <Text style={[styles.actionText, { color: colors.ink }]}>测试连接</Text>
                </Pressable>
              </View>
              <Pressable
                testID="settings:voice:profile-add"
                accessibilityRole="button"
                onPress={() => {
                  // 页面只留一个配置入口：新增模型从这里进，避免和列表里的按钮重复。
                  setProviderSheet(false);
                  openCreate();
                }}
                style={[styles.clearKey, { borderColor: colors.line, flexDirection: 'row', alignItems: 'center', gap: 6 }]}
              >
                <V9Icon name="plus" size={13} color={colors.ink} />
                <Text style={[styles.clearKeyText, { color: colors.ink }]}>添加一个可切换的语音模型</Text>
              </Pressable>
            </View>
          </SettingsSheet>

          <SettingsSheet
            visible={!!profileSheet}
            title={profileSheet?.mode === 'edit' ? '编辑语音模型' : '添加语音模型'}
            onClose={() => setProfileSheet(null)}
          >
            <View style={styles.sheetBody}>
              <Text style={[styles.label, { color: colors.ink }]}>名称</Text>
              <TextInput
                testID="settings:voice:profile-name"
                accessibilityLabel="语音模型名称"
                value={form.name}
                onChangeText={(value) => setForm((previous) => ({ ...previous, name: value }))}
                placeholder="例如：男声播报"
                placeholderTextColor={colors.mut}
                maxLength={20}
                style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
              />
              <Text style={[styles.label, { color: colors.ink }]}>模型</Text>
              <TextInput
                testID="settings:voice:profile-model"
                accessibilityLabel="语音模型"
                autoCapitalize="none"
                autoCorrect={false}
                value={form.model}
                onChangeText={(value) => setForm((previous) => ({ ...previous, model: value }))}
                placeholder="qwen3-tts-flash"
                placeholderTextColor={colors.mut}
                style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
              />
              <Text style={[styles.label, { color: colors.ink }]}>音色</Text>
              <SettingsSegment
                testID="settings:voice:profile-voice"
                width="100%"
                options={voices}
                value={form.voice}
                onChange={(value) => setForm((previous) => ({ ...previous, voice: value }))}
              />
              <View style={styles.actions}>
                {profileSheet?.mode === 'edit' && (
                  <Pressable
                    testID="settings:voice:preview"
                    accessibilityRole="button"
                    onPress={() => void preview(profileSheet.profile)}
                    style={[styles.action, { borderColor: colors.line }]}
                  >
                    <Text style={[styles.actionText, { color: colors.ink }]}>试听</Text>
                  </Pressable>
                )}
                <Pressable
                  testID="settings:voice:profile-save"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void submitProfile()}
                  style={[styles.action, styles.actionPrimary, busy && styles.disabled]}
                >
                  <Text style={styles.actionPrimaryText}>保存</Text>
                </Pressable>
              </View>
              {profileSheet?.mode === 'edit' && (
                <Pressable
                  testID="settings:voice:profile-delete"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void deleteProfile()}
                  style={[styles.clearKey, { borderColor: confirmDelete ? colors.down : colors.line }]}
                >
                  <Text style={[styles.clearKeyText, { color: confirmDelete ? colors.down : colors.ink }]}>
                    {confirmDelete ? '确认删除（不可恢复）' : '删除这个语音模型'}
                  </Text>
                </Pressable>
              )}
            </View>
          </SettingsSheet>
        </>
      }
    >
      <View style={styles.field}>
        <SettingsCard testID="settings:voice:general">
          <SettingsRow
            label="语音输出"
            right={
              <SettingsToggle
                testID="settings:voice:enabled"
                label="语音输出"
                value={config.enabled}
                onChange={() => void apply({ enabled: !config.enabled })}
              />
            }
          />
          <Pressable
            testID="settings:voice:advanced-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: advancedOpen }}
            onPress={() => setAdvancedOpen((previous) => !previous)}
            style={[styles.advancedHead, { borderTopColor: colors.line }]}
          >
            <Text style={[styles.advancedLabel, { color: colors.ink }]}>高级</Text>
            <View style={advancedOpen ? styles.chevronOpen : undefined}>
              <V9Icon name="chevron" size={16} color={colors.mut} />
            </View>
          </Pressable>
          {advancedOpen && (
            <>
              <View testID="settings:voice:advanced" style={styles.cardBody}>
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
                      style={[styles.input, { color: colors.ink, borderColor: colors.line, backgroundColor: colors.soft }]}
                    />
                  </View>
                )}
              </View>
              <SettingsRow
                label="隐藏文字气泡"
                right={
                  <SettingsToggle
                    testID="settings:voice:hide-text"
                    label="隐藏文字气泡"
                    value={config.hideText}
                    onChange={() => void apply({ hideText: !config.hideText })}
                  />
                }
              />
            </>
          )}
        </SettingsCard>
      </View>

      <View style={styles.field}>
        <Text style={[styles.sectionLabel, { color: colors.ink }]}>通用模型配置</Text>
        <SettingsCard testID="settings:voice:provider">
          <View style={styles.cardBody}>
            <View style={styles.metaRow}>
              <Text style={[styles.hint, { color: colors.mut }]}>Key</Text>
              <Text testID="settings:voice:key-state" style={[styles.metaValue, { color: colors.ink }]}>{config.apiKeySet ? '已保存' : '未保存'}</Text>
            </View>
            <View style={styles.metaRow}>
              <Text style={[styles.hint, { color: colors.mut }]}>连通性</Text>
              <Text style={[styles.metaValue, { color: colors.ink }]}>{connection}</Text>
            </View>
          </View>
          <View style={styles.actionsRow}>
            <Pressable
              testID="settings:voice:config"
              accessibilityRole="button"
              onPress={() => setProviderSheet(true)}
              style={[styles.action, { borderColor: colors.line }]}
            >
              <Text style={[styles.actionText, { color: colors.ink }]}>配置 Key 与接口</Text>
            </Pressable>
            <Pressable
              testID="settings:voice:connect"
              accessibilityRole="button"
              onPress={() => void checkConnection()}
              style={[styles.action, { borderColor: colors.line }]}
            >
              <Text style={[styles.actionText, { color: colors.ink }]}>测试连接</Text>
            </Pressable>
          </View>
        </SettingsCard>
      </View>

      <View style={styles.field}>
        <Text style={[styles.sectionLabel, { color: colors.ink }]}>已配置模型</Text>
        <SettingsCard testID="settings:voice:profiles">
          {config.profiles.map((profile, index) => {
            const active = profile.id === config.activeProfileId;
            return (
              <View
                key={profile.id}
                style={[styles.profileRow, index > 0 && { borderTopWidth: 1, borderTopColor: colors.line }]}
              >
                <Pressable
                  testID={`settings:voice:profile:${profile.id}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => void activate(profile)}
                  style={styles.profileMain}
                >
                  <View style={[styles.ringOuter, { borderColor: active ? colors.ink : colors.line }]}>
                    {active && <View style={[styles.ringInner, { backgroundColor: colors.ink }]} />}
                  </View>
                  <View style={styles.profileText}>
                    <Text numberOfLines={1} style={[styles.profileName, { color: colors.ink }]}>
                      {profile.name}{active ? ' · 使用中' : ''}
                    </Text>
                    <Text numberOfLines={1} style={[styles.profileSub, { color: colors.mut }]}>
                      {profile.model} · {voiceLabel(profile.voice)}
                    </Text>
                  </View>
                </Pressable>
                <Pressable
                  testID={`settings:voice:profile-play:${profile.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`试听 ${profile.name}`}
                  onPress={() => void preview(profile)}
                  style={styles.iconButton}
                >
                  <Text style={[styles.playText, { color: colors.ink }]}>▶</Text>
                </Pressable>
                <Pressable
                  testID={`settings:voice:profile-menu:${profile.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`编辑 ${profile.name}`}
                  onPress={() => openEdit(profile)}
                  style={styles.iconButton}
                >
                  <V9Icon name="menu-lines" size={18} color={colors.mut} />
                </Pressable>
              </View>
            );
          })}
        </SettingsCard>
      </View>
    </SettingsPage>
  );
}

const lightStyles = StyleSheet.create({
  field: { marginBottom: 18 },
  sectionLabel: { marginBottom: 8, fontSize: 13, fontWeight: '800' },
  cardBody: { paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  metaRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  metaValue: { fontSize: 12, fontWeight: '700' },
  label: { fontSize: 12, fontWeight: '700' },
  hint: { fontSize: 11, lineHeight: 17 },
  inputRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  input: { flex: 1, minHeight: 38, paddingHorizontal: 10, borderRadius: 10, borderWidth: 1, fontSize: 12 },
  // 桌面：阈值只有 1–3 位数字，不要拉满整行。
  thresholdInput: { flexGrow: 0, flexBasis: 96, flexShrink: 0 },
  actions: { flexDirection: 'row', gap: 8 },
  actionsRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 14, paddingBottom: 12 },
  action: { flex: 1, minHeight: 36, alignItems: 'center', justifyContent: 'center', borderRadius: 10, borderWidth: 1 },
  actionPrimary: { backgroundColor: '#151715', borderColor: '#151715' },
  actionPrimaryText: { fontSize: 12, fontWeight: '700', color: '#ffffff' },
  actionText: { fontSize: 12, fontWeight: '700' },
  disabled: { opacity: 0.5 },
  clearKey: { alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1 },
  clearKeyText: { fontSize: 11 },
  profileRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, minHeight: 56 },
  profileMain: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 10 },
  profileText: { flex: 1, minWidth: 0, gap: 3 },
  profileName: { fontSize: 12, fontWeight: '700' },
  profileSub: { fontSize: 10 },
  ringOuter: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ringInner: { width: 8, height: 8, borderRadius: 4 },
  iconButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  playText: { fontSize: 13 },
  advancedHead: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
  },
  advancedLabel: { fontSize: 12, fontWeight: '700' },
  chevronOpen: { transform: [{ rotate: '90deg' }] },
  sheetBody: { gap: 10, paddingBottom: 10 },
  // 桌面：模型列表 + 编辑面板并排，列表定宽、详情吃掉剩余空间。
  modelGrid: { flexDirection: 'row', gap: 14, alignItems: 'flex-start' },
  modelList: { flexBasis: 300, flexGrow: 0, flexShrink: 0 },
  modelDetail: { flex: 1, minWidth: 0 },
  listAddRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    borderTopWidth: 1,
  },
  listAddText: { fontSize: 12, fontWeight: '700' },
  detailHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  detailHeadRight: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  detailClose: { fontSize: 12, fontWeight: '600' },
  detailTitle: { fontSize: 13, fontWeight: '800' },
  detailBadge: { fontSize: 10, fontWeight: '700' },
  detailEmpty: { paddingHorizontal: 16, paddingVertical: 48, alignItems: 'center' },
  detailEmptyText: { fontSize: 12, lineHeight: 18, textAlign: 'center' },
  voiceWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  voiceChip: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 9, borderWidth: 1 },
  voiceChipText: { fontSize: 12 },
  voiceChipTextActive: { fontWeight: '700' },
});

const darkStyles = createDarkStyleSheet(lightStyles);
function useStyles() {
  return useLegacyStyles(lightStyles, darkStyles);
}
