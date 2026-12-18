/**
 * 工作区文件数据源：列表、读写、删除、打开、上传。
 *
 * 文件类型只认 MD / PNG / JSON，其余统一 FILE —— 这是冻结 UI 的图标契约。
 */
import * as Sharing from 'expo-sharing';
import { Platform } from 'react-native';

import type { V9FileSource } from '../../app/v9/backend/types';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';
import {
  deleteWorkspaceFile,
  downloadWorkspaceFile,
  downloadWorkspaceFileToCache,
  readWorkspaceText,
  saveWorkspaceText,
  uploadWorkspaceFile,
} from '../api/workspace-files';

import { formatFileDate, formatFileSize } from './format';
import { isLive } from './live';

export type LiveFileEntry = {
  path?: string;
  name?: string;
  type?: string;
  size?: number;
  mtime?: string;
};

export type V9FileType = 'MD' | 'PNG' | 'JSON' | 'FILE' | 'DIR';

/** 目录条目 → 列表项；目录排在最前，其余按服务端顺序（mtime 倒序）。 */
export function toFileEntry(row: LiveFileEntry): {
  id: string;
  title: string;
  type: V9FileType;
  size: string;
  date: string;
} {
  if (row.type === 'dir') {
    return {
      id: row.path ?? row.name ?? '',
      title: row.name ?? '',
      type: 'DIR',
      size: '',
      date: formatFileDate(row.mtime ?? ''),
    };
  }
  const ext = (row.name ?? '').split('.').pop()?.toUpperCase() ?? 'FILE';
  return {
    id: row.path ?? row.name ?? '',
    title: row.name ?? '',
    type: (ext === 'MD' || ext === 'PNG' || ext === 'JSON' ? ext : 'FILE') as V9FileType,
    size: formatFileSize(row.size ?? 0),
    date: formatFileDate(row.mtime ?? ''),
  };
}

export function createWorkspaceFileSource(): V9FileSource | undefined {
  if (!isLive()) return undefined;
  return {
    async list(path = '.') {
      const response = await apiFetch(API_PATHS.workspaceFiles(path));
      const payload: unknown = await response.json();
      const rows = (payload as { entries?: LiveFileEntry[] })?.entries ?? [];
      const entries = rows
        .filter((row) => (row.type === 'file' || row.type === 'dir') && row.name)
        .map(toFileEntry);
      // 目录优先，文件保持服务端 mtime 倒序。
      return entries.sort((a, b) => (a.type === 'DIR' ? 0 : 1) - (b.type === 'DIR' ? 0 : 1));
    },
    async read(id) {
      const result = await readWorkspaceText(id);
      return { content: result.content, version: result.version, editable: result.editable };
    },
    async save(id, content, version) {
      const result = await saveWorkspaceText(id, content, version);
      return result.version;
    },
    async remove(id) {
      await deleteWorkspaceFile(id);
    },
    async open(id, name) {
      if (Platform.OS === 'web') {
        const bytes = await downloadWorkspaceFile(id);
        if (typeof document === 'undefined') throw new Error('浏览器下载不可用');
        const buffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        const url = URL.createObjectURL(new Blob([buffer], { type: 'application/octet-stream' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        anchor.rel = 'noopener';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        return;
      }
      // 原生端走原生网络栈写缓存，正文不进 JS 内存。
      const local = await downloadWorkspaceFileToCache(id, name);
      if (await local.canPreview()) {
        await local.preview({ title: name });
      } else if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(local.uri, { dialogTitle: name });
      } else {
        throw new Error('当前设备无法打开该文件');
      }
    },
    async upload(name, base64) {
      await uploadWorkspaceFile({ directory: '.', name, base64 });
    },
  };
}
