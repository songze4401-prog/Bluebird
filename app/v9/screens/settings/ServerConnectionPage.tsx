import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import type { V9SavedServerConnection, V9ServerConnectionSource, V9ServerTestResult } from '../../backend/types';
import { SettingsCard, SettingsPage } from '../../components/settings/SettingsPrimitives';
import { useV9 } from '../../V9Provider';

export function ServerConnectionPage({ onBack, source }: { onBack: () => void; source: V9ServerConnectionSource }) {
  const { colors, showToast } = useV9();
  const [serverUrl, setServerUrl] = useState('');
  const [token, setToken] = useState('');
  const [saved, setSaved] = useState<V9SavedServerConnection | null>(null);
  const [testResult, setTestResult] = useState<V9ServerTestResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [cleartextConfirmedFor, setCleartextConfirmedFor] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    source.getSaved()
      .then((connection) => {
        if (!active || !connection) return;
        setSaved(connection);
        setServerUrl(connection.baseUrl);
      })
      .catch(() => {
        if (active) setLoadFailed(true);
      });
    return () => { active = false; };
  }, [source]);

  const normalizedUrl = useMemo(() => {
    try {
      return source.normalizeUrl(serverUrl);
    } catch {
      return '';
    }
  }, [serverUrl, source]);
  const testedSuccessfully = Boolean(
    testResult?.ok && testResult.baseUrl === normalizedUrl
  );
  const isCleartext = /^http:\/\//i.test(serverUrl.trim());

  function confirmHttpRisk(): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (approved: boolean) => {
        if (settled) return;
        settled = true;
        resolve(approved);
      };
      Alert.alert(
        'HTTP 连接风险',
        'HTTP 不加密，访问令牌和业务数据可能被网络中的其他人截获或篡改。仅在你信任的网络中继续；建议改用 HTTPS。',
        [
          { text: '取消', style: 'cancel', onPress: () => finish(false) },
          { text: '仍然继续', style: 'destructive', onPress: () => finish(true) },
        ],
        { cancelable: true, onDismiss: () => finish(false) }
      );
    });
  }

  async function testConnection() {
    if (isCleartext && !source.canUseCleartext(serverUrl)) {
      setTestResult({
        ok: false,
        kind: 'cleartext_disallowed',
        message: '此正式构建仅允许 HTTPS；Android 开发构建中的 HTTP 仅限本机或私网地址。',
      });
      return;
    }
    if (isCleartext && cleartextConfirmedFor !== normalizedUrl) {
      const approved = await confirmHttpRisk();
      if (!approved) return;
      setCleartextConfirmedFor(normalizedUrl);
    }
    setBusy(true);
    setTestResult(null);
    try {
      if (isCleartext) source.authorizeCleartext(serverUrl);
      const result = await source.test(serverUrl, token);
      setTestResult(result);
    } catch {
      setTestResult({
        ok: false,
        kind: 'service',
        message: '无法完成连接测试，请检查配置后重试。',
      });
    } finally {
      setBusy(false);
    }
  }

  async function saveConnection() {
    if (!testedSuccessfully) return;
    setBusy(true);
    try {
      await source.save(serverUrl, token);
      const next = await source.getSaved();
      setSaved(next);
      setToken('');
      showToast('服务器配置已保存');
    } catch {
      setTestResult({
        ok: false,
        kind: 'service',
        message: '配置未能安全保存，请重试。',
      });
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    try {
      await source.disconnect();
      setSaved(null);
      setToken('');
      setTestResult(null);
      setServerUrl('');
      showToast('服务器已断开');
    } catch {
      setTestResult({
        ok: false,
        kind: 'service',
        message: '无法清除服务器配置，请重试。',
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsPage
      testID="settings:server-connection:screen"
      title="Bluebird 服务器"
      subtitle="连接你自己的 Bluebird 后端"
      onBack={onBack}
    >
      <SettingsCard testID="settings:server-connection:form" style={styles.card}>
        <Text style={[styles.label, { color: colors.ink }]}>服务器地址</Text>
        <TextInput
          testID="settings:server-connection:url"
          accessibilityLabel="服务器地址"
          value={serverUrl}
          onChangeText={(value) => {
            setServerUrl(value);
            setTestResult(null);
            try {
              if (source.normalizeUrl(value) !== normalizedUrl) {
                setCleartextConfirmedFor(null);
                setToken('');
              }
            } catch {
              setCleartextConfirmedFor(null);
              setToken('');
            }
          }}
          placeholder="https://your-server.example"
          placeholderTextColor={colors.mut}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          textContentType="URL"
          editable={!busy}
          style={[styles.input, { color: colors.ink, backgroundColor: colors.soft, borderColor: colors.line }]}
        />

        <Text style={[styles.label, styles.tokenLabel, { color: colors.ink }]}>访问令牌</Text>
        <TextInput
          testID="settings:server-connection:token"
          accessibilityLabel="访问令牌"
          value={token}
          onChangeText={(value) => { setToken(value); setTestResult(null); }}
          placeholder={saved?.configured && normalizedUrl === saved.baseUrl
            ? '留空沿用已安全保存的令牌'
            : '粘贴 Bearer 令牌'}
          placeholderTextColor={colors.mut}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          editable={!busy}
          style={[styles.input, { color: colors.ink, backgroundColor: colors.soft, borderColor: colors.line }]}
        />
        <Text style={[styles.help, { color: colors.mut }]}>令牌不会回显；Android 上使用系统安全存储。更换服务器地址会清除未保存令牌；正式构建仅允许 HTTPS。</Text>
        {isCleartext && (
          <Text testID="settings:server-connection:http-warning" style={[styles.warning, { color: colors.down }]}>HTTP 不加密，访问令牌可能被网络中的其他人截获。建议使用 HTTPS。</Text>
        )}
        {loadFailed && <Text style={[styles.error, { color: colors.down }]}>读取本机连接配置失败。</Text>}
        {testResult && (
          <View testID="settings:server-connection:test-result" accessibilityLiveRegion="polite">
            {testResult.ok ? (
              <Text style={[styles.success, { color: colors.up }]}>
                已识别 {testResult.serverName} · 版本 {testResult.version}，/sessions 鉴权通过。
              </Text>
            ) : (
              <Text style={[styles.error, { color: colors.down }]}>{testResult.message}</Text>
            )}
          </View>
        )}

        <View style={styles.actions}>
          <Pressable
            testID="settings:server-connection:test"
            accessibilityRole="button"
            accessibilityState={{ disabled: busy || !serverUrl.trim(), busy }}
            disabled={busy || !serverUrl.trim()}
            onPress={testConnection}
            style={[styles.button, { backgroundColor: colors.soft }]}
          >
            {busy ? <ActivityIndicator size="small" color={colors.ink} /> : <Text style={[styles.buttonText, { color: colors.ink }]}>测试连接</Text>}
          </Pressable>
          {testedSuccessfully && (
            <Pressable
              testID="settings:server-connection:save"
              accessibilityRole="button"
              disabled={busy}
              onPress={saveConnection}
              style={[styles.button, { backgroundColor: colors.ink }]}
            >
              <Text style={[styles.buttonText, { color: colors.bg }]}>保存并连接</Text>
            </Pressable>
          )}
        </View>
      </SettingsCard>

      {saved?.configured && (
        <SettingsCard testID="settings:server-connection:saved" style={styles.savedCard}>
          <Text style={[styles.savedTitle, { color: colors.ink }]}>当前已保存</Text>
          <Text testID="settings:server-connection:saved-url" style={[styles.savedUrl, { color: colors.mut }]}>{saved.baseUrl}</Text>
          <Pressable
            testID="settings:server-connection:disconnect"
            accessibilityRole="button"
            disabled={busy}
            onPress={disconnect}
            style={[styles.button, styles.disconnectButton, { backgroundColor: colors.soft }]}
          >
            <Text style={[styles.buttonText, { color: colors.down }]}>断开连接</Text>
          </Pressable>
        </SettingsCard>
      )}
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  card: { padding: 16, marginBottom: 12, gap: 8 },
  label: { fontSize: 12, fontWeight: '700', marginTop: 2 },
  tokenLabel: { marginTop: 8 },
  input: { minHeight: 44, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, fontSize: 13 },
  help: { fontSize: 10, lineHeight: 15, marginTop: 1 },
  warning: { fontSize: 11, lineHeight: 16, fontWeight: '600', marginTop: 3 },
  error: { fontSize: 11, lineHeight: 16, marginTop: 5 },
  success: { fontSize: 11, lineHeight: 16, marginTop: 5 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 8 },
  button: { minHeight: 40, flex: 1, alignItems: 'center', justifyContent: 'center', borderRadius: 10, paddingHorizontal: 12 },
  buttonText: { fontSize: 12, fontWeight: '700' },
  savedCard: { padding: 16, gap: 9 },
  savedTitle: { fontSize: 13, fontWeight: '700' },
  savedUrl: { fontSize: 11 },
  disconnectButton: { flex: undefined, alignSelf: 'flex-start', minWidth: 100 },
});
