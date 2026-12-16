import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import type {
  V9WechatLogin,
  V9WechatSource,
  V9WechatStatus,
} from '../../backend/types';
import { SettingsCard, SettingsPage, SettingsRow } from '../../components/settings/SettingsPrimitives';
import { createDarkStyleSheet, useLegacyStyles } from '../../components/settings/legacyStyles';
import { isV9DesktopLayout } from '../../desktop/detect';
import { useV9 } from '../../V9Provider';

const POLL_MS = 2500;
const TERMINAL_STATES = new Set(['confirmed', 'expired', 'verify_code_blocked']);

function maskBotId(botId: string | undefined): string {
  const value = String(botId || '');
  if (!value) return '已连接';
  if (value.length <= 12) return value;
  return `${value.slice(0, 8)}…${value.slice(-6)}`;
}

export function WechatClawBotPage({
  onBack,
  wechatSource,
  onStatusChange,
}: {
  onBack: () => void;
  wechatSource?: V9WechatSource;
  onStatusChange?: (status: V9WechatStatus) => void;
}) {
  const styles = useStyles();
  const desktop = isV9DesktopLayout();
  const { colors, showToast } = useV9();
  const [status, setStatus] = useState<V9WechatStatus | null>(null);
  const [loading, setLoading] = useState(Boolean(wechatSource));
  const [error, setError] = useState<string | null>(
    wechatSource ? null : '当前没有连接真实后端，微信通道不可用。'
  );
  const [login, setLogin] = useState<V9WechatLogin | null>(null);
  const [loginState, setLoginState] = useState<string>('idle');
  const [verifyCode, setVerifyCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [termsOpen, setTermsOpen] = useState(false);

  const refreshStatus = useCallback(async () => {
    if (!wechatSource) {
      setLoading(false);
      setError('当前没有连接真实后端，微信通道不可用。');
      return;
    }
    try {
      const next = await wechatSource.status();
      setStatus(next);
      setError(null);
      onStatusChange?.(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : '微信通道状态读取失败');
    } finally {
      setLoading(false);
    }
  }, [wechatSource, onStatusChange]);

  useEffect(() => {
    if (!wechatSource) return;

    let alive = true;
    wechatSource
      .status()
      .then(next => {
        if (!alive) return;
        setStatus(next);
        setError(null);
        onStatusChange?.(next);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : '微信通道状态读取失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [wechatSource, onStatusChange]);

  useEffect(() => {
    if (!login || !wechatSource) return;
    if (TERMINAL_STATES.has(loginState) || loginState === 'need_verifycode') return;

    let alive = true;
    const timer = setInterval(async () => {
      try {
        const result = await wechatSource.pollLogin(login.qrcode, verifyCode || undefined);
        if (!alive) return;
        setLoginState(result.status);
        if (result.status === 'confirmed') {
          setLogin(null);
          showToast('微信已连接');
          await refreshStatus();
        }
      } catch {
        if (alive) setLoginState('error');
      }
    }, POLL_MS);

    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [login, loginState, verifyCode, wechatSource, refreshStatus, showToast]);

  async function startLogin() {
    if (!wechatSource || busy) {
      if (!wechatSource) showToast('未配置后端地址，无法连接微信');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await wechatSource.startLogin();
      setLogin(next);
      setLoginState('wait');
      setVerifyCode('');
      // 手机端无法自己扫自己：直接打开微信连接页，由微信 App 完成确认。
      try {
        await Linking.openURL(next.url);
      } catch {
        // 打开失败时保留“打开微信连接页”按钮作为兜底。
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '微信二维码生成失败');
    } finally {
      setBusy(false);
    }
  }

  async function submitVerifyCode() {
    if (!login || !wechatSource) return;
    const code = verifyCode.trim();
    if (!code) return;
    setBusy(true);
    try {
      const result = await wechatSource.pollLogin(login.qrcode, code);
      setLoginState(result.status);
      if (result.status === 'confirmed') {
        setLogin(null);
        showToast('微信已连接');
        await refreshStatus();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '验证码提交失败');
    } finally {
      setBusy(false);
    }
  }

  function confirmDisconnect() {
    Alert.alert('断开微信连接', '断开后微信里的 ClawBot 将不再回复，确定吗？', [
      { text: '取消', style: 'cancel' },
      {
        text: '断开',
        style: 'destructive',
        onPress: () => {
          if (!wechatSource) return;
          setBusy(true);
          wechatSource
            .disconnect()
            .then(next => {
              setStatus(next);
              onStatusChange?.(next);
              showToast('已断开微信连接');
            })
            .catch((err: unknown) => {
              setError(err instanceof Error ? err.message : '断开失败');
            })
            .finally(() => setBusy(false));
        },
      },
    ]);
  }

  const connected = Boolean(status && status.connected);
  const expired = loginState === 'expired' || loginState === 'verify_code_blocked';

  return (
    <SettingsPage
      testID="settings:wechat"
      title={desktop ? '微信 ClawBot' : ''}
      subtitle={desktop ? '在微信中与 Bluebird 收发消息' : undefined}
      onBack={onBack}
    >
      <View style={styles.hero}>
        <View style={styles.badge}>
          <View style={styles.eyes}>
            <View style={styles.eye} />
            <View style={styles.eye} />
          </View>
        </View>
        {!desktop && <Text style={[styles.title, { color: colors.ink }]}>微信 ClawBot</Text>}
        <Text style={[styles.description, { color: colors.ink }]}>
          在微信中与 Bluebird 收发消息。当你发消息后，微信 ClawBot 仅接收 Bluebird 在 24
          小时内的回复。
        </Text>
      </View>

      {loading ? (
        <View testID="settings:wechat:loading" style={styles.loading}>
          <ActivityIndicator />
        </View>
      ) : connected ? (
        <>
          <SettingsCard testID="settings:wechat:account-card" style={styles.card}>
            <SettingsRow
              label="我的 ClawBot"
              value={maskBotId(status?.account?.botId)}
              right={<View style={styles.dot} />}
            />
            <SettingsRow
              label="最近更新"
              value={status?.updatedAt ? new Date(status.updatedAt).toLocaleString() : '—'}
            />
          </SettingsCard>
          <Pressable
            testID="settings:wechat:disconnect"
            accessibilityRole="button"
            onPress={confirmDisconnect}
            disabled={busy}
            style={styles.disconnect}
          >
            <Text style={styles.disconnectText}>断开连接</Text>
          </Pressable>
        </>
      ) : (
        <>
          <SettingsCard testID="settings:wechat:connect-card" style={styles.card}>
            <Pressable
              testID="settings:wechat:connect"
              accessibilityRole="button"
              accessibilityLabel="连接新的 Bluebird"
              onPress={startLogin}
              disabled={busy}
              style={styles.connectRow}
            >
              <Text style={[styles.connectText, { color: colors.ink }]}>连接新的 Bluebird</Text>
              <Text style={[styles.chevron, { color: colors.ink }]}>›</Text>
            </Pressable>
          </SettingsCard>

          {login && (
            <SettingsCard testID="settings:wechat:login-card" style={styles.card}>
              <Text style={[styles.loginTitle, { color: colors.ink }]}>
                {loginState === 'need_verifycode'
                  ? '输入微信里显示的数字'
                  : expired
                    ? '二维码已过期'
                    : loginState === 'scaned'
                      ? '已扫码，请在微信里确认'
                      : '等待微信确认'}
              </Text>
              {loginState === 'need_verifycode' && (
                <View style={styles.verifyRow}>
                  <TextInput
                    testID="settings:wechat:verify-input"
                    value={verifyCode}
                    onChangeText={setVerifyCode}
                    keyboardType="number-pad"
                    placeholder="验证码"
                    placeholderTextColor={desktop ? colors.mut : '#9a9a98'}
                    style={[styles.verifyInput, { color: colors.ink, borderColor: colors.line }]}
                  />
                  <Pressable
                    testID="settings:wechat:verify-submit"
                    accessibilityRole="button"
                    onPress={submitVerifyCode}
                    disabled={busy || !verifyCode.trim()}
                    style={styles.verifyButton}
                  >
                    <Text style={styles.verifyButtonText}>提交</Text>
                  </Pressable>
                </View>
              )}
              <Pressable
                testID="settings:wechat:open"
                accessibilityRole="button"
                onPress={() => {
                  if (login?.url) void Linking.openURL(login.url);
                }}
                style={styles.openButton}
              >
                <Text style={styles.openButtonText}>打开微信连接页</Text>
              </Pressable>
              {expired && (
                <Pressable
                  testID="settings:wechat:retry"
                  accessibilityRole="button"
                  onPress={startLogin}
                  disabled={busy}
                  style={styles.openButton}
                >
                  <Text style={styles.openButtonText}>重新生成</Text>
                </Pressable>
              )}
              {loginState === 'error' && (
                <Text style={styles.errorText}>状态查询失败，稍后会自动重试。</Text>
              )}
            </SettingsCard>
          )}
        </>
      )}

      {error && (
        <Text testID="settings:wechat:error" style={styles.errorText}>
          {error}
        </Text>
      )}

      <Pressable
        testID="settings:wechat:terms"
        accessibilityRole="button"
        onPress={() => setTermsOpen(open => !open)}
        style={styles.terms}
      >
        <Text style={[styles.termsText, { color: colors.ink }]}>使用条款</Text>
      </Pressable>
      {termsOpen && (
        <Text testID="settings:wechat:terms-body" style={[styles.termsBody, { color: colors.ink }]}>
          微信 ClawBot 仅作为你个人与 Bluebird 之间的消息通道，不支持群聊，也不会自动操作你的微信。
          消息会进入 Bluebird 当前会话，回复仅在你发消息后的 24 小时内发送。请勿在微信里发送密码、密钥等敏感信息。
        </Text>
      )}
    </SettingsPage>
  );
}

const lightStyles = StyleSheet.create({
  hero: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 26,
  },
  badge: {
    width: 76,
    height: 76,
    borderRadius: 18,
    backgroundColor: '#fa5151',
    alignItems: 'center',
    justifyContent: 'center',
  },
  eyes: {
    flexDirection: 'row',
    gap: 10,
  },
  eye: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#ffffff',
  },
  title: {
    marginTop: 18,
    fontSize: 22,
    fontWeight: '600',
  },
  description: {
    marginTop: 12,
    maxWidth: 300,
    textAlign: 'center',
    fontSize: 13,
    lineHeight: 21,
    opacity: 0.82,
  },
  card: {
    marginBottom: 14,
    overflow: 'hidden',
  },
  loading: {
    paddingVertical: 30,
    alignItems: 'center',
  },
  dot: {
    width: 9,
    height: 9,
    borderRadius: 4.5,
    backgroundColor: '#32c759',
  },
  disconnect: {
    alignItems: 'center',
    paddingVertical: 14,
  },
  disconnectText: {
    color: '#e5484d',
    fontSize: 13,
  },
  connectRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 17,
  },
  connectText: {
    fontSize: 13,
  },
  chevron: {
    fontSize: 20,
    opacity: 0.35,
  },
  loginTitle: {
    fontSize: 13,
    paddingHorizontal: 16,
    paddingTop: 16,
  },
  verifyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  verifyInput: {
    flex: 1,
    height: 38,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 12,
    fontSize: 13,
  },
  verifyButton: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#151715',
  },
  verifyButtonText: {
    color: '#ffffff',
    fontSize: 12,
  },
  openButton: {
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  openButtonText: {
    color: '#1677ff',
    fontSize: 12,
  },
  errorText: {
    color: '#e5484d',
    fontSize: 12,
    paddingHorizontal: 18,
    paddingVertical: 10,
  },
  terms: {
    alignItems: 'center',
    paddingVertical: 22,
  },
  termsText: {
    fontSize: 12,
    opacity: 0.55,
  },
  termsBody: {
    fontSize: 12,
    lineHeight: 19,
    opacity: 0.7,
    paddingHorizontal: 18,
    paddingBottom: 20,
  },
});

const darkStyles = createDarkStyleSheet(lightStyles);
function useStyles() {
  return useLegacyStyles(lightStyles, darkStyles);
}
