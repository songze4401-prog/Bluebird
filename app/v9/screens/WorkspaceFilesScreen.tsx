import React, { useEffect, useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';

import { V9Icon } from '../assets/icons';
import type { V9FileReadResult, V9FileSource } from '../backend/types';
import { V9MarkdownText } from '../components/files/V9MarkdownText';
import { V9GlassSurface } from '../components/primitives/GlassSurface';
import { V9_WORKSPACE_FILES, type V9WorkspaceFile } from '../data/tasks-files-mock';
import { V9_GLASS } from '../theme';
import { useV9 } from '../V9Provider';

type Preview = { file: V9WorkspaceFile } & V9FileReadResult;

function FileTypeBadge({ type }: { type: V9WorkspaceFile['type'] }) {
  const { colors, resolvedTheme } = useV9();
  return (
    <View style={[styles.fileType, { backgroundColor: V9_GLASS[resolvedTheme].wash }]}>
      <Text style={[styles.fileTypeText, { color: colors.sec }]}>
        {type === 'DIR' ? '文件夹' : type}
      </Text>
    </View>
  );
}

/** 上一级目录；根目录返回 null。 */
function parentOf(path: string): string | null {
  if (!path || path === '.') return null;
  const parts = path.split('/').filter(Boolean);
  parts.pop();
  return parts.length ? parts.join('/') : '.';
}

export function WorkspaceFilesScreen({ fileSource }: { fileSource?: V9FileSource }) {
  const { colors, fontScale, resolvedTheme, showToast } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  // 卡片用同一块玻璃，外面留一层软影；壁纸提亮后白卡与底几乎同色，
  // 文件卡额外补一条 outline 描边，保证边界清晰（任务行仍靠间距区分）。
  const cardShadow = { shadowColor: colors.ink };
  const [files, setFiles] = useState<V9WorkspaceFile[]>([]);
  // 当前目录：'.' 为工作区根目录；点文件夹进入，面包屑返回上一级。
  const [currentPath, setCurrentPath] = useState('.');
  // 注入数据源时首帧既不显示 mock 也不显示空态，等真实列表回来再渲染。
  // 否则切页会先闪一下冻结的假文件，再跳成真数据。
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(
    fileSource ? 'loading' : 'ready'
  );
  const [preview, setPreview] = useState<Preview | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  async function loadFiles(path = currentPath) {
    if (!fileSource) return;
    try {
      const live = await fileSource.list(path);
      setFiles(live);
      setStatus('ready');
    } catch {
      setStatus('error');
    }
  }

  useEffect(() => {
    if (!fileSource) return;
    let cancelled = false;
    // 直接同步 setState 会触发级联渲染（react-hooks/set-state-in-effect）；
    // 放到微任务里，保持切目录时先显示 loading 的既有行为。
    queueMicrotask(() => {
      if (!cancelled) setStatus('loading');
    });
    fileSource.list(currentPath).then((live) => {
      if (cancelled) return;
      setFiles(live);
      setStatus('ready');
    }).catch(() => {
      if (!cancelled) setStatus('error');
    });
    return () => { cancelled = true; };
  }, [fileSource, currentPath]);

  const visibleFiles = fileSource ? files : V9_WORKSPACE_FILES;

  // Web 端 Esc 关闭预览；真机点遮罩或关闭按钮。
  useEffect(() => {
    if (!preview || Platform.OS !== 'web') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreview(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [preview]);

  function closePreview() {
    setPreview(null);
    setEditing(false);
    setConfirmDelete(false);
  }

  async function openFile(file: V9WorkspaceFile) {
    // 文件夹：进入下一级目录，不触发文本读取。
    if (file.type === 'DIR') {
      if (fileSource) setCurrentPath(file.id);
      return;
    }
    if (!fileSource?.read) {
      showToast(`已选择 ${file.title}`);
      return;
    }
    const openBinary = async () => {
      if (!fileSource.open) {
        showToast('当前平台不支持打开此文件');
        return;
      }
      try {
        await fileSource.open(file.id, file.title);
        showToast(`已打开 ${file.title}`);
      } catch {
        showToast('文件打开失败');
      }
    };
    if (file.type === 'PNG') return openBinary();
    try {
      const result = await fileSource.read(file.id);
      setPreview({ file, ...result });
      setDraft(result.content);
      setEditing(false);
      setConfirmDelete(false);
    } catch (error) {
      if ((error as { status?: number })?.status === 415) return openBinary();
      showToast('文件读取失败');
    }
  }

  async function saveFile() {
    if (!preview || !fileSource?.save) return;
    setBusy(true);
    try {
      const version = await fileSource.save(preview.file.id, draft, preview.version);
      setPreview({ ...preview, content: draft, version });
      setEditing(false);
      showToast('文件已保存');
      void loadFiles();
    } catch {
      showToast('保存失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  async function deleteFile() {
    if (!preview || !fileSource?.remove) return;
    setBusy(true);
    try {
      await fileSource.remove(preview.file.id);
      closePreview();
      showToast('文件已删除');
      void loadFiles();
    } catch {
      showToast('删除失败');
    } finally {
      setBusy(false);
    }
  }

  async function uploadFile() {
    if (!fileSource?.upload) {
      showToast('已模拟上传入口');
      return;
    }
    try {
      const result = await DocumentPicker.getDocumentAsync({
        copyToCacheDirectory: true,
        multiple: false,
        type: '*/*',
        base64: Platform.OS === 'web',
      });
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      if (asset.size != null && asset.size > 10 * 1024 * 1024) {
        showToast('文件超过 10 MB 上传上限');
        return;
      }
      const base64 = asset.base64 || await new File(asset.uri).base64();
      await fileSource.upload(asset.name, base64);
      showToast(`已上传：${asset.name}`);
      void loadFiles();
    } catch {
      showToast('上传失败');
    }
  }

  return (
    <View testID="files:screen" style={styles.screen}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.head}>
          <Text style={[styles.title, { color: colors.ink }]}>文件</Text>
        </View>
        {fileSource && currentPath !== '.' ? (
          <View testID="files:path-bar" style={styles.pathBar}>
            <Pressable
              testID="files:path-up"
              accessibilityRole="button"
              accessibilityLabel="返回上一级"
              onPress={() => {
                const parent = parentOf(currentPath);
                if (parent) setCurrentPath(parent);
              }}
              style={[styles.pathUp, { backgroundColor: colors.soft }]}
            >
              <Text style={[styles.pathUpText, { color: colors.ink }]}>返回上一级</Text>
            </Pressable>
            <Text style={[styles.pathText, { color: colors.mut }]} numberOfLines={1}>
              {`工作区 / ${currentPath.split('/').join(' / ')}`}
            </Text>
          </View>
        ) : null}
        <View testID="files:file-grid" style={styles.grid}>
          {/* 上传入口固定第一格：和文件卡同尺寸，文件再多也不会被挤走。 */}
          <Pressable
            testID="files:upload"
            accessibilityRole="button"
            accessibilityLabel="上传文件"
            onPress={() => void uploadFile()}
            style={({ pressed }) => [
              styles.fileCard,
              cardShadow,
              { borderColor: glass.outline },
              pressed && styles.fileCardPressed,
            ]}
          >
            <V9GlassSurface mode={resolvedTheme} radius={20} style={StyleSheet.absoluteFill} />
            <View style={styles.uploadBody}>
              <View style={[styles.uploadIcon, { backgroundColor: colors.soft, borderColor: glass.hairline }]}>
                <V9Icon name="upload" size={17} color={colors.ink} />
              </View>
              <Text style={[styles.uploadTitle, { color: colors.ink }]}>上传文件</Text>
              <Text style={[styles.uploadHint, { color: colors.mut }]}>最大 10 MB</Text>
            </View>
          </Pressable>
          {visibleFiles.map((file) => (
            <Pressable
              key={file.id}
              testID={`files:file-card:${file.id}`}
              accessibilityRole="button"
              onPress={() => void openFile(file)}
              style={({ pressed }) => [
                styles.fileCard,
                cardShadow,
                { borderColor: glass.outline },
                pressed && styles.fileCardPressed,
              ]}
            >
              <V9GlassSurface mode={resolvedTheme} radius={20} style={StyleSheet.absoluteFill} />
              <FileTypeBadge type={file.type} />
              <Text style={[styles.fileSize, { color: colors.mut }]}>{file.size}</Text>
              <View style={styles.fileMain}>
                <Text style={[styles.fileTitle, { color: colors.ink, fontSize: 13 * fontScale }]} numberOfLines={2}>{file.title}</Text>
                <Text style={[styles.fileDate, { color: colors.mut }]}>{file.date}</Text>
              </View>
            </Pressable>
          ))}
        </View>
        {fileSource && status === 'loading' && (
          <View testID="files:loading" style={styles.empty}>
            <Text style={[styles.emptyText, { color: colors.mut }]}>正在读取文件…</Text>
          </View>
        )}
        {fileSource && status === 'error' && (
          <View testID="files:error" style={styles.empty}>
            <Text style={[styles.emptyText, { color: colors.mut }]}>文件列表加载失败</Text>
          </View>
        )}
        {fileSource && status === 'ready' && files.length === 0 && (
          <View testID="files:empty" style={styles.empty}>
            <Text style={[styles.emptyText, { color: colors.mut }]}>
              {currentPath === '.' ? '工作区里还没有文件' : '这个文件夹里还没有文件'}
            </Text>
          </View>
        )}
      </ScrollView>
      {preview && (
        <>
          <Pressable
            testID="files:preview-scrim"
            accessibilityRole="button"
            accessibilityLabel="关闭文件预览"
            onPress={closePreview}
            style={styles.previewScrim}
          />
          <View
            testID="files:preview"
            accessibilityRole="alert"
            accessibilityLabel="文件预览"
            style={[styles.previewSheet, { backgroundColor: glass.card }]}
          >
            <View style={styles.previewHead}>
              <Text style={[styles.previewTitle, { color: colors.ink }]} numberOfLines={1}>{preview.file.title}</Text>
              <Pressable
                testID="files:preview-close"
                accessibilityRole="button"
                accessibilityLabel="关闭预览"
                onPress={closePreview}
                style={[styles.previewClose, { backgroundColor: colors.soft }]}
              >
                <V9Icon name="close" size={16} color={colors.ink} />
              </Pressable>
            </View>
            <View style={styles.previewActions}>
              {preview.editable && fileSource?.save && !editing && (
                <Pressable
                  testID="files:preview-edit"
                  accessibilityRole="button"
                  onPress={() => setEditing(true)}
                  style={[styles.actionButton, { backgroundColor: colors.soft }]}
                >
                  <Text style={[styles.actionText, { color: colors.ink }]}>编辑</Text>
                </Pressable>
              )}
              {editing ? (
                <>
                  <Pressable
                    testID="files:preview-save"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => void saveFile()}
                    style={[styles.actionButton, { backgroundColor: colors.soft }]}
                  >
                    <Text style={[styles.actionText, { color: colors.ink }]}>保存</Text>
                  </Pressable>
                  <Pressable
                    testID="files:preview-cancel"
                    accessibilityRole="button"
                    onPress={() => { setEditing(false); setDraft(preview.content); }}
                    style={[styles.actionButton, { backgroundColor: colors.soft }]}
                  >
                    <Text style={[styles.actionText, { color: colors.ink }]}>取消</Text>
                  </Pressable>
                </>
              ) : null}
              {fileSource?.remove && !editing && (
                <Pressable
                  testID="files:preview-delete"
                  accessibilityRole="button"
                  onPress={() => setConfirmDelete(true)}
                  style={[styles.actionButton, styles.dangerAction]}
                >
                  <Text style={styles.dangerText}>删除</Text>
                </Pressable>
              )}
            </View>
            {confirmDelete && (
              <View testID="files:preview-confirm-delete" style={styles.confirmBar}>
                <Text style={styles.confirmText}>确认删除这个文件？不可恢复。</Text>
                <Pressable
                  testID="files:preview-delete-cancel"
                  accessibilityRole="button"
                  onPress={() => setConfirmDelete(false)}
                  style={[styles.confirmButton, { backgroundColor: glass.card }]}
                >
                  <Text style={[styles.actionText, { color: colors.ink }]}>取消</Text>
                </Pressable>
                <Pressable
                  testID="files:preview-delete-confirm"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void deleteFile()}
                  style={[styles.confirmButton, styles.dangerAction]}
                >
                  <Text style={styles.dangerText}>删除</Text>
                </Pressable>
              </View>
            )}
            <ScrollView testID="files:preview-content" style={styles.previewBody} showsVerticalScrollIndicator={false}>
              {editing ? (
                <TextInput
                  testID="files:preview-input"
                  accessibilityLabel="文件内容"
                  value={draft}
                  onChangeText={setDraft}
                  multiline
                  textAlignVertical="top"
                  style={[
                    styles.previewInput,
                    { color: colors.ink, backgroundColor: colors.soft, borderColor: glass.hairline },
                  ]}
                />
              ) : preview.file.type === 'MD' ? (
                <V9MarkdownText
                  testID="files:preview-markdown"
                  content={preview.content}
                  color={colors.ink}
                  codeBackground={colors.soft}
                />
              ) : (
                <Text testID="files:preview-text" style={[styles.previewText, { color: colors.ink }]}>{preview.content}</Text>
              )}
            </ScrollView>
          </View>
        </>
      )}
    </View>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  screen: { flex: 1, minHeight: 0 },
  scroll: { flex: 1 },
  content: { paddingTop: 26, paddingHorizontal: 18, paddingBottom: 92 },
  head: { width: '100%', flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 2, marginBottom: 18 },
  pathBar: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: -8, marginBottom: 14 },
  pathUp: { minHeight: 28, paddingHorizontal: 10, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  pathUpText: { fontSize: 11, fontWeight: '700' },
  pathText: { flex: 1, minWidth: 0, fontSize: 11 },
  title: { fontSize: 24, lineHeight: 28.8, fontWeight: '600', letterSpacing: -0.96 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  fileCard: { width: '47%', minHeight: 132, padding: 14, borderWidth: 1, borderRadius: 20, overflow: 'hidden', shadowOpacity: 0.04, shadowRadius: 18, shadowOffset: { width: 0, height: 7 } },
  uploadBody: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 },
  uploadIcon: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center', borderRadius: 12, borderWidth: 1 },
  uploadTitle: { fontSize: 12.5, fontWeight: '600' },
  uploadHint: { fontSize: 10 },
  fileCardPressed: { opacity: 0.72 },
  fileType: { alignSelf: 'flex-start', minWidth: 34, paddingHorizontal: 7, paddingVertical: 4, borderRadius: 8 },
  fileTypeText: { fontSize: 9, fontWeight: '700', letterSpacing: 0.18 },
  fileSize: { position: 'absolute', top: 16, right: 14, fontSize: 10, fontVariant: ['tabular-nums'] },
  fileMain: { marginTop: 'auto' },
  fileTitle: { lineHeight: 18.2, fontWeight: '600', letterSpacing: -0.07 },
  fileDate: { marginTop: 4, fontSize: 10.5 },
  empty: { alignItems: 'center', justifyContent: 'center', minHeight: 160, paddingHorizontal: 24 },
  emptyText: { fontSize: 12, textAlign: 'center' },
  previewScrim: { ...FILL, zIndex: 30, backgroundColor: 'rgba(21,23,21,.36)' },
  previewSheet: { position: 'absolute', left: 0, right: 0, bottom: 0, maxHeight: '82%', zIndex: 31, paddingHorizontal: 18, paddingTop: 16, paddingBottom: 24, borderTopLeftRadius: 20, borderTopRightRadius: 20 },
  previewHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  previewTitle: { flex: 1, fontSize: 14, fontWeight: '800' },
  previewClose: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: 10 },
  previewActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
  actionButton: { minHeight: 30, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderRadius: 10 },
  actionText: { fontSize: 11, fontWeight: '700' },
  dangerAction: { backgroundColor: 'rgba(214,69,69,.12)' },
  dangerText: { fontSize: 11, fontWeight: '700', color: '#d64545' },
  confirmBar: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10, padding: 10, borderRadius: 12, backgroundColor: 'rgba(214,69,69,.08)' },
  confirmText: { flex: 1, fontSize: 10, color: '#d64545' },
  confirmButton: { minHeight: 28, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10, borderRadius: 8 },
  previewBody: { marginTop: 14 },
  previewText: { fontSize: 12, lineHeight: 19 },
  previewInput: { minHeight: 240, padding: 12, borderWidth: 1, borderRadius: 12, fontSize: 12, lineHeight: 19 },
});
