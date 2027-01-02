import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Network from 'expo-network';
import { ANDROID_APP_VERSION_NAME } from '../../updates/constants';
import {
  downloadVerifiedAndroidUpdate,
  fetchAndroidReleaseHistory,
  fetchLatestAndroidUpdate,
  getAndroidReleasesPageUrl,
  openAndroidPackageInstaller,
  type AndroidDownloadProgress,
  type AndroidReleaseHistoryItem,
} from '../../updates/client';
import type { AndroidUpdateManifest } from '../../updates/types';
import { SettingsCard, SettingsRow, SettingsToggle } from './SettingsPrimitives';
import { useV9 } from '../../V9Provider';

const AUTO_UPDATE_KEY = 'bluebird.android.auto-update-wifi.v1';
const AUTO_PROMPTED_VERSION_KEY = 'bluebird.android.auto-update-prompted-version.v1';

interface AutoUpdateResult {
  manifest: AndroidUpdateManifest;
  file: Awaited<ReturnType<typeof downloadVerifiedAndroidUpdate>>;
}

let pendingAutomaticCheck: Promise<AutoUpdateResult | null> | null = null;

async function maybeDownloadAndroidUpdateAutomatically(): Promise<AutoUpdateResult | null> {
  if (pendingAutomaticCheck) return pendingAutomaticCheck;
  pendingAutomaticCheck = (async () => {
    if ((await AsyncStorage.getItem(AUTO_UPDATE_KEY)) !== 'true') return null;
    const network = await Network.getNetworkStateAsync();
    if (network.type !== Network.NetworkStateType.WIFI || network.isConnected === false) return null;
    const manifest = await fetchLatestAndroidUpdate();
    if (!manifest) return null;
    if ((await AsyncStorage.getItem(AUTO_PROMPTED_VERSION_KEY)) === String(manifest.versionCode)) return null;
    const file = await downloadVerifiedAndroidUpdate(manifest);
    await AsyncStorage.setItem(AUTO_PROMPTED_VERSION_KEY, String(manifest.versionCode));
    return { manifest, file };
  })();
  try {
    return await pendingAutomaticCheck;
  } finally {
    pendingAutomaticCheck = null;
  }
}

function promptInstall(manifest: AndroidUpdateManifest, file: AutoUpdateResult['file']) {
  Alert.alert(
    `发现新版本 ${manifest.versionName}`,
    '更新包已下载并完成 SHA-256 校验。现在打开 Android 系统安装器吗？',
    [
      { text: '以后再说', style: 'cancel' },
      {
        text: '安装更新',
        onPress: () => {
          void openAndroidPackageInstaller(file).catch(() => {
            Alert.alert('无法打开安装器', '请在系统提示中允许 Bluebird 安装应用，然后回到这里重试。');
          });
        },
      },
    ]
  );
}

/** Mounted once in the Android shell; checks on app resume and Wi-Fi arrival. */
export function AndroidAutoUpdateManager() {
  const inFlight = useRef(false);
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    let mounted = true;
    const check = async () => {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        const result = await maybeDownloadAndroidUpdateAutomatically();
        if (mounted && result) promptInstall(result.manifest, result.file);
      } catch {
        // Automatic checks are quiet; the About page exposes the manual retry path.
      } finally {
        inFlight.current = false;
      }
    };
    void check();
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void check();
    });
    const networkSubscription = Network.addNetworkStateListener((state) => {
      if (state.type === Network.NetworkStateType.WIFI && state.isConnected !== false) void check();
    });
    return () => {
      mounted = false;
      appStateSubscription.remove();
      networkSubscription.remove();
    };
  }, []);
  return null;
}

export function AndroidUpdatePanel() {
  if (Platform.OS !== 'android') return null;
  return <AndroidUpdatePanelContent />;
}

function AndroidUpdatePanelContent() {
  const { colors, showToast } = useV9();
  const [autoUpdate, setAutoUpdate] = useState(false);
  const [autoSettingLoaded, setAutoSettingLoaded] = useState(false);
  const [update, setUpdate] = useState<AndroidUpdateManifest | null>(null);
  const [checkLabel, setCheckLabel] = useState('点按检查');
  const [checking, setChecking] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<AndroidDownloadProgress | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [history, setHistory] = useState<AndroidReleaseHistoryItem[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);

  const checkForUpdate = useCallback(async (showFeedback = false) => {
    setChecking(true);
    setCheckLabel('正在检查…');
    try {
      const latest = await fetchLatestAndroidUpdate();
      setUpdate(latest);
      setCheckLabel(latest ? `可更新到 ${latest.versionName}` : '已是最新版本');
      if (showFeedback) showToast(latest ? `发现新版本 ${latest.versionName}` : '当前已是最新版本');
    } catch {
      setUpdate(null);
      setCheckLabel('更新源暂不可用');
      if (showFeedback) showToast('检查更新失败，请稍后重试');
    } finally {
      setChecking(false);
    }
  }, [showToast]);

  useEffect(() => {
    let mounted = true;
    void AsyncStorage.getItem(AUTO_UPDATE_KEY)
      .then((value) => {
        if (mounted) setAutoUpdate(value === 'true');
      })
      .catch(() => {
        if (mounted) setAutoUpdate(false);
      })
      .finally(() => {
        if (mounted) setAutoSettingLoaded(true);
      });
    return () => {
      mounted = false;
    };
  }, [checkForUpdate]);

  const toggleAutoUpdate = async () => {
    const next = !autoUpdate;
    setAutoUpdate(next);
    try {
      await AsyncStorage.setItem(AUTO_UPDATE_KEY, String(next));
    } catch {
      setAutoUpdate(!next);
      showToast('自动更新设置保存失败');
      return;
    }
    showToast(next ? '已开启 Wi-Fi 自动下载' : '已关闭自动下载');
    if (next) {
      try {
        const result = await maybeDownloadAndroidUpdateAutomatically();
        if (result) promptInstall(result.manifest, result.file);
      } catch {
        showToast('自动更新已开启，当前检查或下载失败，可稍后重试');
      }
    }
  };

  const openReleaseHistory = async () => {
    const nextOpen = !historyOpen;
    setHistoryOpen(nextOpen);
    if (!nextOpen || historyLoaded || historyLoading) return;
    setHistoryLoading(true);
    try {
      const items = await fetchAndroidReleaseHistory();
      setHistory(items);
      setHistoryLoaded(true);
    } catch {
      showToast('更新记录暂时无法读取');
    } finally {
      setHistoryLoading(false);
    }
  };

  const downloadUpdate = async () => {
    if (!update || downloading) return;
    setDownloading(true);
    setDownloadProgress({ bytesWritten: 0, totalBytes: update.apk.size });
    try {
      const file = await downloadVerifiedAndroidUpdate(update, setDownloadProgress);
      await AsyncStorage.setItem(AUTO_PROMPTED_VERSION_KEY, String(update.versionCode));
      promptInstall(update, file);
    } catch {
      showToast('下载或校验失败，请重试');
    } finally {
      setDownloading(false);
      setDownloadProgress(null);
    }
  };

  const openReleasePage = async () => {
    try {
      await Linking.openURL(getAndroidReleasesPageUrl());
    } catch {
      showToast('无法打开更新发布页');
    }
  };

  const downloadLabel = downloading && downloadProgress
    ? `正在下载 ${formatProgress(downloadProgress)}`
    : `下载更新 · ${formatBytes(update?.apk.size ?? 0)}`;

  return (
    <View testID="settings:about:android-updates" style={styles.container}>
      <SettingsCard testID="settings:about:updates-card">
        <SettingsRow
          testID="settings:about:check-updates"
          icon="refresh"
          label="检查更新"
          value={checkLabel}
          onPress={() => { if (!checking) void checkForUpdate(true); }}
        />
        <View style={[styles.bordered, { borderTopColor: colors.line }]}>
          <SettingsRow
            testID="settings:about:auto-update-row"
            icon="arrow-down"
            label="自动更新"
            right={(
              <SettingsToggle
                testID="settings:about:auto-update-toggle"
                label="Wi-Fi 自动下载更新"
                value={autoUpdate}
                onChange={() => { void toggleAutoUpdate(); }}
                disabled={!autoSettingLoaded}
              />
            )}
          />
          <Text style={[styles.rowHint, { color: colors.sec }]}>打开应用并连上 Wi-Fi 时自动下载，安装前会询问</Text>
        </View>
        <View style={[styles.bordered, { borderTopColor: colors.line }]}>
          <SettingsRow
            testID="settings:about:download-route"
            icon="globe"
            label="下载线路"
            value="GitHub 官方 · 1 个"
            onPress={() => { void openReleasePage(); }}
          />
        </View>
        <View style={[styles.bordered, { borderTopColor: colors.line }]}>
          <SettingsRow
            testID="settings:about:update-history"
            icon="file"
            label="更新记录"
            value={historyLoading ? '读取中…' : historyOpen ? '收起' : '查看'}
            onPress={() => { void openReleaseHistory(); }}
          />
        </View>
      </SettingsCard>

      {update && (
        <SettingsCard testID="settings:about:update-available-card" style={styles.updateCard}>
          <Text style={[styles.updateTitle, { color: colors.ink }]}>发现新版本 {update.versionName}</Text>
          <Text style={[styles.updateMeta, { color: colors.sec }]}>
            当前 {ANDROID_APP_VERSION_NAME} · {formatDate(update.publishedAt)} 发布
          </Text>
          {!!update.releaseNotes.trim() && (
            <Text testID="settings:about:update-notes" style={[styles.releaseNotes, { color: colors.ink }]}>
              {update.releaseNotes.trim()}
            </Text>
          )}
          <Pressable
            testID="settings:about:download-update"
            accessibilityRole="button"
            disabled={downloading}
            onPress={() => { void downloadUpdate(); }}
            style={[styles.downloadButton, { backgroundColor: colors.ink }, downloading && styles.disabled]}
          >
            <Text style={[styles.downloadButtonText, { color: colors.bg }]}>{downloadLabel}</Text>
          </Pressable>
          <Text style={[styles.installHint, { color: colors.sec }]}>下载后会打开 Android 安装确认</Text>
        </SettingsCard>
      )}

      {historyOpen && (
        <SettingsCard testID="settings:about:update-history-list" style={styles.historyCard}>
          {historyLoading ? (
            <Text style={[styles.historyHint, { color: colors.sec }]}>正在读取版本记录…</Text>
          ) : history.length === 0 ? (
            <Text style={[styles.historyHint, { color: colors.sec }]}>暂无 Android 发布记录</Text>
          ) : history.map((item, index) => (
            <View key={item.tagName} style={index > 0 ? [styles.historyEntry, { borderTopColor: colors.line }] : undefined}>
              <Pressable
                testID={`settings:about:release:${item.tagName}`}
                accessibilityRole="button"
                onPress={() => { void Linking.openURL(item.url).catch(() => showToast('无法打开版本详情')); }}
              >
                <Text style={[styles.historyTitle, { color: colors.ink }]}>{item.title}</Text>
                <Text style={[styles.historyDate, { color: colors.sec }]}>{formatDate(item.publishedAt)}</Text>
              </Pressable>
              {!!item.releaseNotes && <Text numberOfLines={3} style={[styles.historyNotes, { color: colors.sec }]}>{item.releaseNotes}</Text>}
            </View>
          ))}
        </SettingsCard>
      )}
    </View>
  );
}

function formatBytes(bytes: number): string {
  if (!bytes) return '—';
  const megabytes = bytes / (1024 * 1024);
  return `${megabytes >= 10 ? Math.round(megabytes) : megabytes.toFixed(1)} MB`;
}

function formatProgress(progress: AndroidDownloadProgress): string {
  if (progress.totalBytes <= 0) return formatBytes(progress.bytesWritten);
  const percent = Math.min(100, Math.round((progress.bytesWritten / progress.totalBytes) * 100));
  return `${percent}%`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

const styles = StyleSheet.create({
  container: { gap: 14 },
  bordered: { borderTopWidth: StyleSheet.hairlineWidth },
  rowHint: { marginLeft: 48, marginRight: 12, marginTop: -5, marginBottom: 12, fontSize: 12, lineHeight: 18 },
  updateCard: { padding: 16, gap: 9 },
  updateTitle: { fontSize: 19, fontWeight: '800' },
  updateMeta: { fontSize: 12 },
  releaseNotes: { fontSize: 13, lineHeight: 20, marginTop: 4 },
  downloadButton: { minHeight: 52, alignItems: 'center', justifyContent: 'center', borderRadius: 13, marginTop: 7, paddingHorizontal: 16 },
  downloadButtonText: { fontSize: 15, fontWeight: '800' },
  disabled: { opacity: 0.55 },
  installHint: { textAlign: 'center', fontSize: 12 },
  historyCard: { paddingHorizontal: 14, paddingVertical: 8 },
  historyHint: { paddingVertical: 12, fontSize: 13 },
  historyEntry: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: 12 },
  historyTitle: { fontSize: 14, fontWeight: '700' },
  historyDate: { marginTop: 4, fontSize: 11 },
  historyNotes: { marginTop: 6, fontSize: 12, lineHeight: 18 },
});
