import React, { useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../assets/icons';
import type { V9FileSource } from '../backend/types';
import { V9_WORKSPACE_FILES, type V9WorkspaceFile } from '../data/tasks-files-mock';
import { useV9 } from '../V9Provider';

function FileTypeBadge({ type }: { type: V9WorkspaceFile['type'] }) {
  return (
    <View style={styles.fileType}>
      <Text style={styles.fileTypeText}>{type}</Text>
    </View>
  );
}

export function WorkspaceFilesScreen({ fileSource }: { fileSource?: V9FileSource }) {
  const { colors, fontScale, showToast } = useV9();
  const [files, setFiles] = useState<V9WorkspaceFile[]>([]);
  const [preview, setPreview] = useState<{ file: V9WorkspaceFile; content: string } | null>(null);

  // 注入真实工作区数据源时列出真实文件；失败或未注入时回退冻结 mock。
  useEffect(() => {
    if (!fileSource) return;
    let cancelled = false;
    fileSource.list().then((live) => {
      if (!cancelled && live.length > 0) setFiles(live);
    }).catch(() => {
      // 静默回退 mock。
    });
    return () => { cancelled = true; };
  }, [fileSource]);

  const visibleFiles = files.length > 0 ? files : V9_WORKSPACE_FILES;

  // Web 端 Esc 关闭预览；真机点遮罩或关闭按钮。
  useEffect(() => {
    if (!preview || Platform.OS !== 'web') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreview(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [preview]);

  async function openFile(file: V9WorkspaceFile) {
    if (!fileSource?.read) {
      showToast(`已选择 ${file.title}`);
      return;
    }
    try {
      const content = await fileSource.read(file.id);
      setPreview({ file, content });
    } catch {
      showToast('文件读取失败');
    }
  }

  return (
    <View testID="files:screen" style={styles.screen}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.head}>
          <Text style={[styles.title, { color: colors.ink }]}>文件</Text>
          <View style={styles.spacer} />
          <Pressable
            testID="files:upload"
            accessibilityRole="button"
            onPress={() => showToast('已模拟上传入口')}
            style={styles.upload}
          >
            <V9Icon name="upload" size={16} color="#151715" />
            <Text style={styles.uploadText}>上传</Text>
          </Pressable>
        </View>
        <View testID="files:file-grid" style={styles.grid}>
          {visibleFiles.map((file) => (
            <Pressable
              key={file.id}
              testID={`files:file-card:${file.id}`}
              accessibilityRole="button"
              onPress={() => void openFile(file)}
              style={({ pressed }) => [styles.fileCard, pressed && styles.fileCardPressed]}
            >
              <FileTypeBadge type={file.type} />
              <Text style={[styles.fileSize, { color: colors.mut }]}>{file.size}</Text>
              <View style={styles.fileMain}>
                <Text style={[styles.fileTitle, { color: colors.ink, fontSize: 12 * fontScale }]} numberOfLines={2}>{file.title}</Text>
                <Text style={[styles.fileDate, { color: colors.mut }]}>{file.date}</Text>
              </View>
            </Pressable>
          ))}
        </View>
      </ScrollView>
      {preview && (
        <>
          <Pressable
            testID="files:preview-scrim"
            accessibilityRole="button"
            accessibilityLabel="关闭文件预览"
            onPress={() => setPreview(null)}
            style={styles.previewScrim}
          />
          <View testID="files:preview" accessibilityRole="alert" accessibilityLabel="文件预览" style={styles.previewSheet}>
            <View style={styles.previewHead}>
              <Text style={styles.previewTitle} numberOfLines={1}>{preview.file.title}</Text>
              <Pressable
                testID="files:preview-close"
                accessibilityRole="button"
                accessibilityLabel="关闭预览"
                onPress={() => setPreview(null)}
                style={styles.previewClose}
              >
                <V9Icon name="close" size={16} color="#151715" />
              </Pressable>
            </View>
            <ScrollView testID="files:preview-content" style={styles.previewBody} showsVerticalScrollIndicator={false}>
              <Text style={styles.previewText}>{preview.content}</Text>
            </ScrollView>
          </View>
        </>
      )}
    </View>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    minHeight: 0,
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingTop: 26,
    paddingHorizontal: 18,
    paddingBottom: 92,
  },
  head: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginHorizontal: 2,
    marginTop: 2,
    marginBottom: 18,
  },
  title: {
    fontSize: 24,
    lineHeight: 28.8,
    fontWeight: '700',
    letterSpacing: -0.96,
    color: '#151715',
  },
  spacer: {
    flex: 1,
  },
  upload: {
    minHeight: 36,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    borderWidth: 1,
    borderColor: 'rgba(21,23,21,.09)',
    borderRadius: 10,
    backgroundColor: '#ffffff',
  },
  uploadText: {
    fontSize: 11,
    fontWeight: '800',
    color: '#151715',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  fileCard: {
    position: 'relative',
    // 46% 给 12px gap 留余量，窄屏上仍能稳定排成双列。
    width: '46%',
    aspectRatio: 1,
    minWidth: 0,
    padding: 14,
    borderRadius: 20,
    backgroundColor: '#ffffff',
    alignItems: 'flex-start',
    shadowColor: '#151715',
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 6,
  },
  fileCardPressed: {
    transform: [{ scale: 0.98 }],
  },
  fileType: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(21,23,21,.09)',
    borderRadius: 8,
    backgroundColor: '#f7f7f5',
  },
  fileTypeText: {
    fontSize: 9,
    fontWeight: '800',
    color: '#151715',
  },
  fileSize: {
    position: 'absolute',
    top: 16,
    right: 14,
    fontSize: 9,
  },
  fileMain: {
    marginTop: 'auto',
  },
  fileTitle: {
    lineHeight: 16.8,
    fontWeight: '700',
    color: '#151715',
  },
  fileDate: {
    marginTop: 4,
    fontSize: 10,
    color: '#151715',
  },
  previewScrim: {
    ...FILL,
    zIndex: 30,
    backgroundColor: 'rgba(21,23,21,.36)',
  },
  previewSheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    maxHeight: '82%',
    zIndex: 31,
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 24,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    backgroundColor: '#ffffff',
  },
  previewHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  previewTitle: {
    flex: 1,
    fontSize: 14,
    fontWeight: '800',
    color: '#151715',
  },
  previewClose: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
    backgroundColor: '#efefec',
  },
  previewBody: {
    marginTop: 14,
  },
  previewText: {
    fontSize: 12,
    lineHeight: 19,
    color: '#151715',
  },
});
