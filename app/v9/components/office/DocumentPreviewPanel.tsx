import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import type { V9OfficePreviewView, V9OfficeReaderRequest } from '../../backend/types';
import { useV9 } from '../../V9Provider';
import { V9DocPanelIcon } from '../primitives/DocPanelIcon';
import { OfficePageReader } from './OfficePageReader';
import { OfficeWorkbookReader } from './OfficeWorkbookReader';
import {
  isOfficePagePreviewUsable,
  isOfficePdfPagePreviewUsable,
} from './page-preview-utils';
import { isOfficeWorkbookPreviewUsable } from './workbook-preview-utils';

/**
 * 桌面右侧文档预览面板（单一宿主）。
 *
 * 面板只做三件事：选宿主、放操作、兜底摘要。
 *   - docx 且服务端 Word 分页能力可用 → 内嵌主线 OfficePageReader（分页/搜索/缩放）；
 *   - pdf 且服务端 PDF 阅读能力可用   → 同一 OfficePageReader，不取文本摘要、直达页图；
 *   - xlsx 且工作簿能力可用          → 内嵌主线 OfficeWorkbookReader（多表只读）；
 *   - 其余格式或能力缺失             → 摘要 + 下载原件 + 另存工作区。
 * 分页/工作簿的请求、缓存与释放全部由主线 controller 负责，面板不另开一套。
 */

const FORMAT_LABEL: Record<string, string> = {
  docx: 'Word',
  pdf: 'PDF',
  xlsx: 'Excel',
  md: 'Markdown',
  csv: 'CSV',
  txt: 'TXT',
};

/** 服务端能力关闭/引擎缺失时的可读原因；未列出的原因码原样展示。 */
const REASON_TEXT: Record<string, string> = {
  office_preview_disabled: '服务端未启用分页预览',
  office_preview_unsupported: '该格式暂不支持分页预览',
  office_preview_engine_missing: '排版引擎未安装',
  office_preview_fonts_missing: '排版字体缺失',
  office_preview_engine_unhealthy: '排版引擎正忙',
  office_preview_timeout: '排版超时',
  office_preview_cache_corrupted: '预览缓存损坏',
};

function nextName(name: string): string {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  const match = base.match(/^(.*)\((\d+)\)$/);
  if (match) return `${match[1]}(${Number(match[2]) + 1})${ext}`;
  return `${base}(2)${ext}`;
}

function truncateNote(summary: V9OfficePreviewView): string {
  if (!summary.truncated) return '';
  if (summary.kind === 'table') {
    return `预览仅显示前 100 行 / 30 列（共 ${summary.rowCount} 行），下载可获取完整原件。`;
  }
  return '预览仅显示前 64 KB，下载可获取完整原件。';
}

export function DocumentPreviewPanel({
  request,
  onClose,
  width,
}: {
  request: V9OfficeReaderRequest;
  onClose: () => void;
  width: number;
}) {
  const { colors, resolvedTheme, showToast } = useV9();
  // 另存面板由面板自持：桌面下卡片可能已滚出视口，冲突提示必须跟用户在同一视线里。
  // 草稿带上 openId：换文件时旧草稿自然失效，不用 effect 清状态。
  const [saveDraft, setSaveDraft] = useState<{
    openId: number;
    directory: string;
    name: string;
  } | null>(null);
  const saveTarget = saveDraft && saveDraft.openId === request.openId ? saveDraft : null;
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'download' | 'save' | null>(null);
  // 上下文代次守卫：面板卸载或换文件后，旧请求的迟到回调不得改状态/弹提示。
  const mountedRef = useRef(true);
  const openIdRef = useRef(request.openId);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    openIdRef.current = request.openId;
    // 换文件由壳按 openId 重新挂载面板，保存草稿/错误/忙碌态随实例一起重置；
    // 这里只更新代次，供在途动作判断自己是否仍属于当前文件。
  }, [request.openId]);
  const isCurrent = useCallback(
    (openId: number) => mountedRef.current && openIdRef.current === openId,
    []
  );

  const openSaveBar = useCallback(() => {
    setSaveError(null);
    setSaveDraft({ openId: request.openId, directory: '', name: request.file.name });
  }, [request.file.name, request.openId]);

  const runDownload = useCallback(async () => {
    if (busy) return;
    const openId = request.openId;
    setBusy('download');
    try {
      await request.source.download(request.taskId, request.fileId, request.file.name, request.file.mime);
      if (isCurrent(openId)) showToast(`已下载 ${request.file.name}`);
    } catch {
      if (isCurrent(openId)) showToast('下载失败，请重试');
    } finally {
      if (isCurrent(openId)) setBusy(null);
    }
  }, [busy, isCurrent, request, showToast]);

  const runSave = useCallback(async () => {
    if (busy || !saveTarget) return;
    const openId = request.openId;
    setBusy('save');
    setSaveError(null);
    try {
      const result = await request.source.saveToWorkspace(request.taskId, request.fileId, {
        directory: saveTarget.directory.trim() || '.',
        name: saveTarget.name.trim() || request.file.name,
      });
      if (!isCurrent(openId)) return;
      setSaveDraft(null);
      showToast(
        result.idempotent
          ? `已保存（工作区已有相同副本）：${result.path}`
          : `已另存到工作区：${result.path}`
      );
    } catch (error) {
      // 旧文件的冲突提示不能落到新文件的保存条上。
      if (!isCurrent(openId)) return;
      const code = (error as { code?: string })?.code;
      const existingPath = (error as { existingPath?: string })?.existingPath;
      if (code === 'office_save_conflict') {
        // 同名异内容：只建议文件名，绝不覆盖原文件。
        const base = String(existingPath || request.file.name).split(/[\\/]/).pop() || request.file.name;
        setSaveDraft((current) => (current ? { ...current, name: nextName(base) } : current));
        setSaveError('工作区已有同名文件且内容不同，请改名后重试');
      } else if (code === 'workspace_file_exists') {
        setSaveDraft((current) => (current ? { ...current, name: nextName(request.file.name) } : current));
        setSaveError('工作区已有同名文件，请改名后重试');
      } else {
        setSaveError('另存失败，请重试');
      }
    } finally {
      if (isCurrent(openId)) setBusy(null);
    }
  }, [busy, isCurrent, request, saveTarget, showToast]);

  // 宿主选择与主线阅读器保持一致：readerKind 优先，其次按摘要类型/扩展名推导。
  const kind =
    request.readerKind ??
    (request.summary?.kind === 'workbook' || request.file.format === 'xlsx' ? 'workbook' : 'page');
  // Word 与 PDF 走同一宿主，但能力口径不同：
  //   - Word 依赖 LibreOffice 排版；PDF 由 6D1 校验层直接读取，无 LO 仍可读；
  //   - 关闭分页能力时两者都退回摘要/下载，历史 PDF 不会因此不可读。
  const isPdf = request.file.format === 'pdf';
  const pageUsable =
    kind === 'page' &&
    (isPdf
      ? isOfficePdfPagePreviewUsable(request.capability)
      : request.file.format === 'docx' && isOfficePagePreviewUsable(request.capability));
  const workbookUsable =
    kind === 'workbook' && isOfficeWorkbookPreviewUsable(request.workbookCapability);

  // 阅读器收到的 request 只替换动作：下载走面板、另存打开面板输入条。
  // openId 不变，controller 不会因为面板重渲染而重建。
  const readerRequest = useMemo<V9OfficeReaderRequest>(
    () => ({
      ...request,
      onDownload: runDownload,
      onRequestSave: request.onRequestSave ? openSaveBar : undefined,
    }),
    [request, runDownload, openSaveBar]
  );

  const fallbackReason = (() => {
    if (isPdf && !isOfficePdfPagePreviewUsable(request.capability)) {
      const reason = request.capability?.pdfReader?.reason ?? request.capability?.reason ?? '';
      const text = REASON_TEXT[reason] ?? (reason ? reason : '服务端未启用 PDF 分页阅读');
      return `${text}；下载原件或另存到工作区可查看完整内容。`;
    }
    if (request.file.format === 'docx' && !isOfficePagePreviewUsable(request.capability)) {
      const reason = request.capability?.reason ?? '';
      const text = REASON_TEXT[reason] ?? (reason ? reason : '服务端未启用分页预览');
      return `${text}，已显示内容摘要；下载原件可查看完整排版。`;
    }
    if (request.file.format === 'xlsx' && !isOfficeWorkbookPreviewUsable(request.workbookCapability)) {
      return '服务端未启用 Excel 只读阅读器，已显示工作表摘要；下载原件可查看完整数据。';
    }
    return '该格式以摘要方式展示，下载原件可查看完整内容。';
  })();

  const renderSaveBar = () => (
    <View testID="desktop:doc-panel:save-bar" style={[styles.saveBar, { borderBottomColor: colors.line }]}>
      <TextInput
        testID="desktop:doc-panel:save-name"
        value={saveTarget?.name ?? ''}
        onChangeText={(next) => setSaveDraft((current) => (current ? { ...current, name: next } : current))}
        placeholder="文件名"
        placeholderTextColor={colors.mut}
        style={[styles.saveInput, { borderColor: colors.line, color: colors.ink }]}
      />
      <TextInput
        testID="desktop:doc-panel:save-directory"
        value={saveTarget?.directory ?? ''}
        onChangeText={(next) =>
          setSaveDraft((current) => (current ? { ...current, directory: next } : current))
        }
        placeholder="工作区目录（留空为根目录）"
        placeholderTextColor={colors.mut}
        style={[styles.saveInput, styles.saveInputWide, { borderColor: colors.line, color: colors.ink }]}
      />
      <Pressable
        testID="desktop:doc-panel:save-confirm"
        accessibilityRole="button"
        accessibilityLabel="确认另存"
        disabled={busy === 'save'}
        onPress={() => void runSave()}
        style={[styles.saveButton, { backgroundColor: colors.soft, opacity: busy === 'save' ? 0.5 : 1 }]}
      >
        <Text style={[styles.saveButtonText, { color: colors.ink }]}>
          {busy === 'save' ? '保存中…' : '保存'}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="取消另存"
        onPress={() => {
          setSaveDraft(null);
          setSaveError(null);
        }}
        style={[styles.saveButton, { backgroundColor: colors.soft }]}
      >
        <Text style={[styles.saveButtonText, { color: colors.sec }]}>取消</Text>
      </Pressable>
      {saveError ? <Text style={[styles.saveError, { color: colors.warn }]}>{saveError}</Text> : null}
    </View>
  );

  const renderSummary = () => {
    const summary = request.summary;
    return (
      <ScrollView style={styles.body} contentContainerStyle={styles.summaryContent}>
        <View style={[styles.notice, { backgroundColor: colors.soft }]}>
          <V9Icon name="info" size={13} color={colors.mut} />
          <Text style={[styles.noticeText, { color: colors.sec }]}>{fallbackReason}</Text>
        </View>
        {summary ? (
          <>
            {summary.note ? (
              <Text style={[styles.summaryNote, { color: colors.mut }]}>{summary.note}</Text>
            ) : null}
            {summary.kind === 'workbook' ? (
              <View style={styles.sheetList}>
                {(summary.sheets ?? []).map((sheet) => (
                  <View
                    key={sheet.sheetIndex}
                    style={[styles.sheetRow, { borderColor: colors.line }]}
                  >
                    <Text style={[styles.sheetName, { color: colors.ink }]} numberOfLines={1}>
                      {sheet.name}
                    </Text>
                    <Text style={[styles.sheetMeta, { color: colors.mut }]}>
                      {`${sheet.rowCount} 行 × ${sheet.columnCount} 列`}
                    </Text>
                  </View>
                ))}
              </View>
            ) : summary.kind === 'table' ? (
              <Text style={[styles.summaryText, { color: colors.ink }]}>
                {[summary.columns.join('  |  '), ...summary.rows.map((row) => row.join('  |  '))].join(
                  '\n'
                )}
              </Text>
            ) : (
              <Text style={[styles.summaryText, { color: colors.ink }]}>
                {summary.text || '（没有可显示的摘要）'}
              </Text>
            )}
            {truncateNote(summary) ? (
              <Text style={[styles.summaryNote, { color: colors.mut }]}>{truncateNote(summary)}</Text>
            ) : null}
          </>
        ) : (
          <Text style={[styles.summaryText, { color: colors.mut }]}>
            {isPdf
              ? 'PDF 不提供文本摘要，下载原件或另存到工作区可查看完整内容。'
              : '暂时没有可显示的内容，请下载原件查看。'}
          </Text>
        )}
      </ScrollView>
    );
  };

  return (
    <View
      testID="desktop:doc-panel"
      style={[styles.root, { width, backgroundColor: colors.surface, borderLeftColor: colors.line }]}
    >
      <View style={[styles.header, { borderBottomColor: colors.line }]}>
        <V9DocPanelIcon size={13} color={colors.mut} />
        <View style={styles.headerText}>
          <Text
            testID="desktop:doc-panel:title"
            numberOfLines={1}
            style={[styles.title, { color: colors.ink }]}
          >
            {request.file.name}
          </Text>
          <Text numberOfLines={1} style={[styles.meta, { color: colors.mut }]}>
            {`${FORMAT_LABEL[request.file.format] ?? request.file.format.toUpperCase()} · ${request.file.sizeLabel}`}
          </Text>
        </View>
        <Pressable
          testID="desktop:doc-panel:download"
          accessibilityRole="button"
          accessibilityLabel="下载原件"
          disabled={busy === 'download'}
          onPress={() => void runDownload()}
          style={[styles.actionButton, { backgroundColor: colors.soft, opacity: busy === 'download' ? 0.5 : 1 }]}
        >
          <Text style={[styles.actionText, { color: colors.ink }]}>
            {busy === 'download' ? '下载中…' : '下载'}
          </Text>
        </Pressable>
        {request.onRequestSave ? (
          <Pressable
            testID="desktop:doc-panel:save"
            accessibilityRole="button"
            accessibilityLabel="另存到工作区"
            onPress={openSaveBar}
            style={[styles.actionButton, { backgroundColor: colors.soft }]}
          >
            <Text style={[styles.actionText, { color: colors.ink }]}>另存</Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="desktop:doc-panel:close"
          accessibilityRole="button"
          accessibilityLabel="关闭预览面板"
          onPress={onClose}
          style={[styles.iconButton, { backgroundColor: colors.soft }]}
        >
          <V9Icon name="close" size={14} color={colors.ink} />
        </Pressable>
      </View>

      {saveTarget ? renderSaveBar() : null}

      <View style={styles.body}>
        {pageUsable ? (
          <OfficePageReader
            key={`page-${request.openId}`}
            embedded
            request={readerRequest}
            colors={colors}
            resolvedTheme={resolvedTheme}
            onClose={onClose}
            onToast={showToast}
          />
        ) : workbookUsable ? (
          <OfficeWorkbookReader
            key={`workbook-${request.openId}`}
            embedded
            request={readerRequest}
            colors={colors}
            resolvedTheme={resolvedTheme}
            onClose={onClose}
            onToast={showToast}
          />
        ) : (
          renderSummary()
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    width: 0,
    borderLeftWidth: 1,
    minWidth: 0,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  headerText: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 13,
    fontWeight: '600',
  },
  meta: {
    fontSize: 11,
    marginTop: 1,
  },
  actionButton: {
    minHeight: 26,
    paddingHorizontal: 10,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionText: {
    fontSize: 12,
    fontWeight: '600',
  },
  iconButton: {
    width: 26,
    height: 26,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  saveInput: {
    minWidth: 140,
    flexGrow: 1,
    flexBasis: 0,
    height: 30,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 8,
    fontSize: 12,
  },
  saveInputWide: {
    minWidth: 160,
  },
  saveButton: {
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  saveButtonText: {
    fontSize: 12,
    fontWeight: '600',
  },
  saveError: {
    flexBasis: '100%',
    fontSize: 11,
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
  summaryContent: {
    padding: 16,
    gap: 12,
  },
  notice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  noticeText: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    lineHeight: 18,
  },
  summaryNote: {
    fontSize: 12,
    lineHeight: 18,
  },
  summaryText: {
    fontSize: 13,
    lineHeight: 21,
  },
  sheetList: {
    gap: 8,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  sheetName: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    fontWeight: '600',
  },
  sheetMeta: {
    fontSize: 11,
  },
});
