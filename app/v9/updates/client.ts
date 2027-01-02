import { File, Paths } from 'expo-file-system';
import {
  ANDROID_CURRENT_VERSION_CODE,
  ANDROID_PACKAGE,
  ANDROID_RELEASES_API_URL,
  ANDROID_RELEASES_PAGE_URL,
  ANDROID_UPDATE_MANIFEST_URL,
} from './constants';
import {
  isOfficialAndroidReleaseAssetUrl,
  parseAndroidUpdateManifest,
  validateManifestSecurity,
} from './manifest';
import type { AndroidUpdateManifest } from './types';

export interface AndroidReleaseHistoryItem {
  tagName: string;
  title: string;
  publishedAt: string;
  releaseNotes: string;
  url: string;
}

export interface AndroidDownloadProgress {
  bytesWritten: number;
  totalBytes: number;
}

const activeDownloads = new Map<string, Promise<File>>();

/** Fetch and strictly validate the public latest-release manifest. */
export async function fetchLatestAndroidUpdate(
  fetchImpl: typeof fetch = fetch
): Promise<AndroidUpdateManifest | null> {
  const response = await fetchImpl(`${ANDROID_UPDATE_MANIFEST_URL}?cacheBust=${Date.now()}`, {
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`);
  const parsed = parseAndroidUpdateManifest(await response.json());
  if (!parsed) throw new Error('更新清单格式无效');
  if (!isOfficialAndroidReleaseAssetUrl(parsed.apk.downloadUrl)) throw new Error('APK 下载地址不属于官方 Release');
  if (parsed.versionCode <= ANDROID_CURRENT_VERSION_CODE) return null;
  const errors = validateManifestSecurity(parsed, ANDROID_CURRENT_VERSION_CODE);
  if (errors.length > 0) throw new Error(errors.join('；'));
  if (parsed.package !== ANDROID_PACKAGE) throw new Error('APK 包名不匹配');
  return parsed;
}

/** Parse public GitHub releases into a small, safe-to-render history list. */
export function parseAndroidReleaseHistory(raw: unknown): AndroidReleaseHistoryItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
    const release = value as Record<string, unknown>;
    const tagName = typeof release.tag_name === 'string' ? release.tag_name : '';
    const publishedAt = typeof release.published_at === 'string' ? release.published_at : '';
    const title = typeof release.name === 'string' && release.name.trim() ? release.name.trim() : tagName;
    const url = typeof release.html_url === 'string' ? release.html_url : '';
    if (!/^android-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tagName)) return [];
    if (release.draft === true || !publishedAt || !Number.isFinite(Date.parse(publishedAt))) return [];
    try {
      const parsedUrl = new URL(url);
      if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'github.com' ||
          !parsedUrl.pathname.startsWith('/songze4401-prog/Bluebird/releases/tag/')) return [];
    } catch {
      return [];
    }
    return [{
      tagName,
      title: title.slice(0, 120),
      publishedAt,
      releaseNotes: typeof release.body === 'string' ? release.body.trim().slice(0, 5000) : '',
      url,
    }];
  });
}

export async function fetchAndroidReleaseHistory(
  fetchImpl: typeof fetch = fetch
): Promise<AndroidReleaseHistoryItem[]> {
  const response = await fetchImpl(ANDROID_RELEASES_API_URL, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!response.ok) throw new Error(`版本记录返回 HTTP ${response.status}`);
  return parseAndroidReleaseHistory(await response.json()).slice(0, 12);
}

async function verifyDownloadedFile(file: File, manifest: AndroidUpdateManifest): Promise<File> {
  if (!file.exists || file.size !== manifest.apk.size) {
    if (file.exists) file.delete();
    throw new Error('APK 文件大小与更新清单不一致');
  }
  const digest = await file.digest('SHA-256');
  if (digest.toLowerCase() !== manifest.apk.sha256.toLowerCase()) {
    file.delete();
    throw new Error('APK SHA-256 校验失败');
  }
  return file;
}

/** Download an APK to cache and verify its exact size and SHA-256 before use. */
export async function downloadVerifiedAndroidUpdate(
  manifest: AndroidUpdateManifest,
  onProgress?: (progress: AndroidDownloadProgress) => void
): Promise<File> {
  if (!isOfficialAndroidReleaseAssetUrl(manifest.apk.downloadUrl)) throw new Error('APK 下载地址不属于官方 Release');
  if (manifest.package !== ANDROID_PACKAGE) throw new Error('APK 包名不匹配');
  const securityErrors = validateManifestSecurity(manifest, ANDROID_CURRENT_VERSION_CODE);
  if (securityErrors.length > 0) throw new Error(securityErrors.join('；'));

  const alreadyDownloading = activeDownloads.get(manifest.apk.fileName);
  if (alreadyDownloading) return alreadyDownloading;
  const activeDownload = (async () => {
    const destination = new File(Paths.cache, manifest.apk.fileName);
    if (destination.exists) {
      try {
        return await verifyDownloadedFile(destination, manifest);
      } catch {
        // A stale or partial cache entry is removed by verifyDownloadedFile.
      }
    }
    const downloaded = await File.downloadFileAsync(manifest.apk.downloadUrl, destination, {
      idempotent: true,
      onProgress: ({ bytesWritten, totalBytes }) => onProgress?.({ bytesWritten, totalBytes }),
    });
    return verifyDownloadedFile(downloaded, manifest);
  })();
  activeDownloads.set(manifest.apk.fileName, activeDownload);
  try {
    return await activeDownload;
  } finally {
    if (activeDownloads.get(manifest.apk.fileName) === activeDownload) {
      activeDownloads.delete(manifest.apk.fileName);
    }
  }
}

export async function openAndroidPackageInstaller(file: File): Promise<void> {
  if (!file.exists) throw new Error('APK 文件不存在，请重新下载');
  await file.preview({ mimeType: 'application/vnd.android.package-archive' });
}

export function getAndroidReleasesPageUrl(): string {
  return ANDROID_RELEASES_PAGE_URL;
}
