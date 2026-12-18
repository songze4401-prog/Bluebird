import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import type {
  V9OfficeDeliveryView,
  V9OfficeFileView,
  V9OfficePagePreviewCapabilities,
  V9OfficePreviewView,
  V9OfficeSource,
  V9OfficeWorkbookCapabilities,
} from '../../backend/types';
import { V9_GLASS, V9_RADII } from '../../theme';
import { V9GlassSurface } from '../primitives/GlassSurface';
import {
  isOfficePagePreviewUsable,
  isOfficePdfPagePreviewUsable,
} from '../office/page-preview-utils';
import { isOfficeWorkbookPreviewUsable } from '../office/workbook-preview-utils';
import { useV9 } from '../../V9Provider';
import { isV9DesktopLayout } from '../../desktop/detect';

const STATE_ICON: Record<string, 'file' | 'check' | 'alert' | 'refresh' | 'close'> = {
  making: 'refresh',
  confirming: 'refresh',
  ready: 'check',
  failed: 'alert',
  cancelled: 'close',
  unavailable: 'alert',
};

const FORMAT_LABEL: Record<string, string> = {
  docx: 'Word',
  pdf: 'PDF',
  xlsx: 'Excel',
  md: 'Markdown',
  csv: 'CSV',
  txt: 'TXT',
};

/**
 * 办公交付卡片（阶段 5C）。
 *
 * 六态由服务端查询接口归一（empty/confirming/unavailable/ready + 任务状态），
 * 客户端不猜、不从模型回复文本判断。ready 态展示真实文件名/格式/大小，
 * 支持预览、下载、另存工作区；同名冲突提示改名，绝不静默覆盖。
 */
export function OfficeDeliveryCard({
  delivery,
  officeSource,
  onToast,
  onRefreshed,
  onLocateMessage,
  variant = 'card',
}: {
  delivery: V9OfficeDeliveryView;
  officeSource: V9OfficeSource;
  onToast: (message: string) => void;
  /** 交付状态刷新完成后回调（SSE 触发或用户点击重试后）。 */
  onRefreshed?: () => void;
  /** 定位到制作入口的原消息（P2-1）；任务中心没有聊天上下文时不传。 */
  onLocateMessage?: (messageId: string) => void;
  /**
   * 渲染形态：card = 任务中心的完整交付卡；message = 聊天里的 AI 文件消息
   * （只保留文件行与操作，去掉「制作完成」大卡头）。
   */
  variant?: 'card' | 'message';
}) {
  const { colors, resolvedTheme, openOfficeReader } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  // 轻量摘要弹层由卡片自持；分页阅读器统一挂在 V9Provider，卡片只传文件身份与动作。
  const [preview, setPreview] = useState<V9OfficePreviewView | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  // 摘要弹层内的分页能力（DOCX）：只服务「先看摘要再进阅读器」这条路径，
  // 关闭摘要时清空是预期行为。
  const [pageCapability, setPageCapability] = useState<V9OfficePagePreviewCapabilities | null>(null);
  // 6D2B：PDF 阅读入口的能力与摘要弹层解耦。打开/关闭任何摘要都不得清掉它，
  // 否则同卡 PDF 的阅读按钮会在用户看完 Word 摘要后凭空消失。
  // 记录能力对应的数据源与文件集合，换代后旧能力自动失效（不在 effect 里同步清状态）。
  const [pdfCapabilityState, setPdfCapabilityState] = useState<{
    capability: V9OfficePagePreviewCapabilities | null;
    source: V9OfficeSource;
    fileIds: string;
  } | null>(null);
  const [workbookCapability, setWorkbookCapability] = useState<V9OfficeWorkbookCapabilities | null>(
    null
  );
  const previewSeqRef = useRef(0);
  const pdfCapabilitySeqRef = useRef(0);
  const [busyFileId, setBusyFileId] = useState<string | null>(null);
  // 另存面板：用户可选择工作区目录和文件名；同名冲突时保留面板并给出改名建议，
  // 绝不静默覆盖。目录留空表示工作区根目录。
  const [saveTarget, setSaveTarget] = useState<{
    file: V9OfficeFileView;
    directory: string;
    name: string;
  } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 6D2B：PDF 不经过文本摘要前置。能力读取失败/旧服务缺字段时保持无阅读入口。
  // 数据源换代或文件集合变化时重新取；迟到结果用序号作废，绝不写回旧能力。
  const pdfFileIds = delivery.files
    .filter((file) => file.format === 'pdf')
    .map((file) => file.fileId)
    .join(',');
  useEffect(() => {
    const seq = pdfCapabilitySeqRef.current + 1;
    pdfCapabilitySeqRef.current = seq;
    if (!pdfFileIds || !officeSource.pagePreviewCapabilities) return undefined;
    let active = true;
    void officeSource.pagePreviewCapabilities().then((capability) => {
      if (!active || !mountedRef.current || seq !== pdfCapabilitySeqRef.current) return;
      setPdfCapabilityState({ capability: capability ?? null, source: officeSource, fileIds: pdfFileIds });
    }).catch(() => {
      if (!active || !mountedRef.current || seq !== pdfCapabilitySeqRef.current) return;
      setPdfCapabilityState({ capability: null, source: officeSource, fileIds: pdfFileIds });
    });
    return () => { active = false; };
  }, [officeSource, pdfFileIds]);

  // 只有与当前数据源、当前文件集合匹配的能力才算数；换代后旧能力自动作废。
  const pdfCapability =
    pdfCapabilityState && pdfCapabilityState.source === officeSource && pdfCapabilityState.fileIds === pdfFileIds
      ? pdfCapabilityState.capability
      : null;

  const isReady = delivery.state === 'ready';
  // message 形态：聊天里由 AI「发」出的文件消息，不渲染大卡头。
  const isMessage = variant === 'message';

  async function openPreview(file: V9OfficeFileView) {
    if (!file.previewable) return;
    // 每次打开分配新序号：A→B→A 或关闭后，旧摘要晚到不得覆盖当前视图。
    const seq = previewSeqRef.current + 1;
    previewSeqRef.current = seq;
    setPreviewLoadingId(file.fileId);
    try {
      const view = await officeSource.preview(delivery.taskId, file.fileId);
      if (!mountedRef.current || seq !== previewSeqRef.current) return;
      let pageCap: V9OfficePagePreviewCapabilities | null = null;
      let workbookCap: V9OfficeWorkbookCapabilities | null = null;
      if (view.format === 'xlsx' || view.kind === 'workbook') {
        // XLSX 单独看 capabilities.workbookPreview；与 Word 分页能力/生成开关无关。
        // 不把 xlsx 送进文档分页能力探测，也不在旧服务缺能力时发任何窗口请求。
        if (officeSource.workbookPreviewCapabilities) {
          try {
            workbookCap = await officeSource.workbookPreviewCapabilities();
          } catch {
            workbookCap = null;
          }
        }
      } else if (view.format === 'docx' && officeSource.pagePreviewCapabilities) {
        try {
          pageCap = await officeSource.pagePreviewCapabilities();
        } catch {
          pageCap = null;
        }
      }
      if (!mountedRef.current || seq !== previewSeqRef.current) return;

      // 桌面：所有可预览文件统一进右侧常驻面板；面板按格式选阅读器或摘要。
      if (isV9DesktopLayout()) {
        openOfficeReader({
          source: officeSource,
          taskId: delivery.taskId,
          fileId: file.fileId,
          file,
          summary: view,
          capability: pageCap,
          workbookCapability: workbookCap,
          readerKind: view.format === 'xlsx' || view.kind === 'workbook'
            ? 'workbook'
            : view.format === 'docx'
              ? 'page'
              : undefined,
          onDownload: () => runDownload(file),
          onRequestSave: () => setSaveTarget({ file, directory: '', name: file.name }),
        });
        return;
      }

      setPreview(view);
      setPageCapability(pageCap);
      setWorkbookCapability(workbookCap);
    } catch {
      if (mountedRef.current && seq === previewSeqRef.current) {
        onToast('预览读取失败，请重试');
      }
    } finally {
      if (mountedRef.current && seq === previewSeqRef.current) setPreviewLoadingId(null);
    }
  }

  function closePreview() {
    previewSeqRef.current += 1;
    setPreview(null);
    setPageCapability(null);
    setWorkbookCapability(null);
    setPreviewLoadingId(null);
  }

  function openPageReader() {
    if (!preview) return;
    const file = delivery.files.find((item) => item.fileId === preview.fileId);
    if (!file) return;
    openOfficeReader({
      source: officeSource,
      taskId: delivery.taskId,
      fileId: file.fileId,
      file,
      summary: preview,
      capability: pageCapability,
      readerKind: 'page',
      onDownload: () => runDownload(file),
      onRequestSave: () => {
        closePreview();
        setSaveTarget({ file, directory: '', name: file.name });
      },
    });
  }

  async function openPdfReader(file: V9OfficeFileView) {
    if (file.format !== 'pdf' || !officeSource.pagePreviewCapabilities) return;
    const capability = pdfCapability ?? (await officeSource.pagePreviewCapabilities().catch(() => null));
    if (!mountedRef.current) return;
    if (!isOfficePdfPagePreviewUsable(capability)) {
      onToast('PDF 分页阅读不可用，请下载原件查看');
      return;
    }
    if (pdfCapability !== capability) {
      setPdfCapabilityState({ capability, source: officeSource, fileIds: pdfFileIds });
    }
    openOfficeReader({
      source: officeSource,
      taskId: delivery.taskId,
      fileId: file.fileId,
      file,
      summary: null,
      capability,
      readerKind: 'page',
      onDownload: () => runDownload(file),
      onRequestSave: () => setSaveTarget({ file, directory: '', name: file.name }),
    });
  }

  function openWorkbookReader() {
    if (!preview) return;
    if (!isOfficeWorkbookPreviewUsable(workbookCapability)) return;
    const file = delivery.files.find((item) => item.fileId === preview.fileId);
    if (!file) return;
    openOfficeReader({
      source: officeSource,
      taskId: delivery.taskId,
      fileId: file.fileId,
      file,
      summary: preview,
      capability: null,
      workbookCapability,
      readerKind: 'workbook',
      onDownload: () => runDownload(file),
      onRequestSave: () => {
        closePreview();
        setSaveTarget({ file, directory: '', name: file.name });
      },
    });
  }

  async function runDownload(file: V9OfficeFileView) {
    if (busyFileId) return;
    setBusyFileId(file.fileId);
    try {
      await officeSource.download(delivery.taskId, file.fileId, file.name, file.mime);
      onToast(`已下载 ${file.name}`);
    } catch {
      onToast('下载失败，请重试');
    } finally {
      if (mountedRef.current) setBusyFileId(null);
    }
  }

  async function runSave(target: { file: V9OfficeFileView; directory: string; name: string }) {
    if (busyFileId) return;
    const { file } = target;
    setBusyFileId(file.fileId);
    try {
      const result = await officeSource.saveToWorkspace(delivery.taskId, file.fileId, {
        directory: target.directory.trim() || '.',
        name: target.name.trim() || file.name,
      });
      setSaveTarget(null);
      onToast(
        result.idempotent
          ? `已保存（工作区已有相同副本）：${result.path}`
          : `已另存到工作区：${result.path}`
      );
    } catch (error) {
      const code = (error as { code?: string })?.code;
      const existingPath = (error as { existingPath?: string })?.existingPath;
      if (code === 'office_save_conflict') {
        // 同名异内容：只建议文件名，保留用户选择的目录，绝不覆盖原文件。
        const base = String(existingPath || file.name).split(/[\\/]/).pop() || file.name;
        setSaveTarget({ ...target, name: nextName(base) });
        onToast('工作区已有同名文件且内容不同，请改名后重试');
      } else if (code === 'workspace_file_exists') {
        setSaveTarget({ ...target, name: nextName(file.name) });
        onToast('工作区已有同名文件，请改名后重试');
      } else {
        onToast('另存失败，请重试');
      }
    } finally {
      if (mountedRef.current) setBusyFileId(null);
    }
  }

  async function refresh() {
    if (busyFileId) return;
    setBusyFileId('refresh');
    try {
      await officeSource.listForTask(delivery.taskId);
      onRefreshed?.();
    } catch {
      onToast('状态刷新失败，请重试');
    } finally {
      if (mountedRef.current) setBusyFileId(null);
    }
  }

  return (
    <View
      testID={`office:card:${delivery.taskId}`}
      style={[
        isMessage ? [styles.messageBubble, { backgroundColor: glass.bubble }] : styles.card,
        preview?.format === 'docx' && !isMessage && styles.expandedSummary,
      ]}
    >
      {!isMessage ? (
        <>
          <V9GlassSurface mode={resolvedTheme} radius={16} style={StyleSheet.absoluteFill} />
          <View style={styles.head}>
            <View style={[styles.stateChip, { backgroundColor: glass.wash }]}>
              <V9Icon
                name={STATE_ICON[delivery.state] ?? 'file'}
                size={13}
                strokeWidth={1.8}
                color={colors.sec}
              />
              <Text style={[styles.stateText, { color: colors.sec }]}>{delivery.stateLabel}</Text>
            </View>
            {delivery.refreshFailed ? (
              <Pressable
                testID="office:refresh"
                accessibilityRole="button"
                accessibilityLabel="刷新交付状态"
                onPress={refresh}
                style={[styles.iconButton, { backgroundColor: glass.wash }]}
              >
                <V9Icon name="refresh" size={14} strokeWidth={1.8} color={colors.ink} />
              </Pressable>
            ) : null}
          </View>
          <Text style={[styles.message, { color: colors.sec }]} numberOfLines={3}>
            {delivery.message}
          </Text>
          {delivery.parentMessageId && onLocateMessage ? (
            <Pressable
              testID={`office:locate:${delivery.taskId}`}
              accessibilityRole="button"
              accessibilityLabel="查看制作这条交付的原消息"
              onPress={() => onLocateMessage(delivery.parentMessageId as string)}
              style={styles.locateRow}
            >
              <V9Icon name="chevron" size={11} color={colors.mut} />
              <Text style={[styles.locateText, { color: colors.mut }]}>查看原消息</Text>
            </Pressable>
          ) : null}
        </>
      ) : !isReady ? (
        <View testID={`office:status:${delivery.taskId}`} style={styles.messageStatusRow}>
          <V9Icon
            name={STATE_ICON[delivery.state] ?? 'file'}
            size={13}
            strokeWidth={1.8}
            color={colors.sec}
          />
          <Text style={[styles.messageStatusText, { color: colors.sec }]} numberOfLines={3}>
            {`${delivery.stateLabel}${delivery.message ? ` · ${delivery.message}` : ''}`}
          </Text>
          {delivery.refreshFailed ? (
            <Pressable
              testID="office:refresh"
              accessibilityRole="button"
              accessibilityLabel="刷新交付状态"
              onPress={refresh}
              style={[styles.iconButton, { backgroundColor: glass.wash }]}
            >
              <V9Icon name="refresh" size={14} strokeWidth={1.8} color={colors.ink} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {isReady ? (
        <View style={styles.fileList}>
          {delivery.files.map((file) => (
            <View key={file.fileId} style={[styles.fileRow, { borderTopColor: colors.line }]}>
              <V9Icon name="file" size={15} strokeWidth={1.7} color={colors.sec} />
              <View style={styles.fileMain}>
                <Text
                  testID={`office:file-name:${file.fileId}`}
                  style={[styles.fileName, { color: colors.ink }]}
                  numberOfLines={2}
                >
                  {file.name}
                </Text>
                <Text style={[styles.fileMeta, { color: colors.mut }]}>
                  {FORMAT_LABEL[file.format] ?? file.format} · {file.sizeLabel}
                </Text>
              </View>
              {file.previewable ? (
                <Pressable
                  testID={`office:preview:${file.fileId}`}
                  accessibilityRole="button"
                  accessibilityLabel={`预览 ${file.name}`}
                  onPress={() => void openPreview(file)}
                  style={[styles.fileAction, { backgroundColor: glass.wash }]}
                >
                  <Text style={[styles.fileActionText, { color: colors.ink }]}>
                    {previewLoadingId === file.fileId ? '…' : '预览'}
                  </Text>
                </Pressable>
              ) : null}
              {file.format === 'pdf' && isOfficePdfPagePreviewUsable(pdfCapability) ? (
                <Pressable
                  testID={`office:pdf-reader:${file.fileId}`}
                  accessibilityRole="button"
                  accessibilityLabel={`阅读 ${file.name}`}
                  onPress={() => void openPdfReader(file)}
                  style={[styles.fileAction, { backgroundColor: glass.wash }]}
                >
                  <Text style={[styles.fileActionText, { color: colors.ink }]}>阅读</Text>
                </Pressable>
              ) : null}
              <Pressable
                testID={`office:download:${file.fileId}`}
                accessibilityRole="button"
                accessibilityLabel={`下载 ${file.name}`}
                disabled={busyFileId === file.fileId}
                onPress={() => runDownload(file)}
                style={[styles.fileAction, { backgroundColor: glass.wash }]}
              >
                <Text style={[styles.fileActionText, { color: colors.ink }]}>
                  {busyFileId === file.fileId ? '…' : '下载'}
                </Text>
              </Pressable>
              <Pressable
                testID={`office:save:${file.fileId}`}
                accessibilityRole="button"
                accessibilityLabel={`另存 ${file.name} 到工作区`}
                disabled={busyFileId === file.fileId}
                onPress={() =>
                  setSaveTarget({ file, directory: '', name: file.name })
                }
                style={[styles.fileAction, { backgroundColor: glass.wash }]}
              >
                <Text style={[styles.fileActionText, { color: colors.ink }]}>另存</Text>
              </Pressable>
            </View>
          ))}
        </View>
      ) : null}
      {saveTarget ? (
        <View style={[styles.conflictBox, { backgroundColor: glass.wash }]}>
          <Text style={[styles.conflictText, { color: colors.sec }]}>
            另存到工作区（留空目录表示根目录；同名冲突会提示改名，绝不覆盖）：
          </Text>
          <TextInput
            testID="office:save-directory"
            accessibilityLabel="另存目录"
            value={saveTarget.directory}
            onChangeText={(value) => setSaveTarget({ ...saveTarget, directory: value })}
            placeholder="工作区根目录"
            placeholderTextColor={colors.mut}
            style={[styles.conflictInput, { color: colors.ink, borderColor: colors.line }]}
          />
          <TextInput
            testID="office:conflict-name"
            accessibilityLabel="另存文件名"
            value={saveTarget.name}
            onChangeText={(value) => setSaveTarget({ ...saveTarget, name: value })}
            style={[styles.conflictInput, { color: colors.ink, borderColor: colors.line }]}
          />
          <View style={styles.conflictActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消另存"
              onPress={() => setSaveTarget(null)}
              style={[styles.conflictButton, { backgroundColor: glass.wash }]}
            >
              <Text style={[styles.fileActionText, { color: colors.ink }]}>取消</Text>
            </Pressable>
            <Pressable
              testID="office:conflict-save"
              accessibilityRole="button"
              accessibilityLabel="用新名字另存"
              disabled={busyFileId === saveTarget.file.fileId || !saveTarget.name.trim()}
              onPress={() => runSave(saveTarget)}
              style={[styles.conflictButton, { backgroundColor: colors.ink }]}
            >
              <Text style={[styles.fileActionText, { color: colors.on }]}>另存</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
      {preview ? (
        <OfficePreviewBody
          preview={preview}
          onClose={closePreview}
          onDownload={() => {
            const file = delivery.files.find((item) => item.fileId === preview.fileId);
            closePreview();
            if (file) void runDownload(file);
          }}
          pageReaderAvailable={
            preview.format === 'docx' && isOfficePagePreviewUsable(pageCapability)
          }
          onOpenPageReader={openPageReader}
          workbookReaderAvailable={
            (preview.format === 'xlsx' || preview.kind === 'workbook') &&
            isOfficeWorkbookPreviewUsable(workbookCapability)
          }
          onOpenWorkbookReader={openWorkbookReader}
        />
      ) : null}
    </View>
  );
}

function nextName(name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  return `${stem} (2)${ext}`;
}

/** 预览弹层：txt/md 纯文本；csv 结构化表格（横向滚动）；截断提示 + 下载完整原件。 */
function OfficePreviewBody({
  preview,
  onClose,
  onDownload,
  pageReaderAvailable,
  onOpenPageReader,
  workbookReaderAvailable,
  onOpenWorkbookReader,
}: {
  preview: V9OfficePreviewView;
  onClose: () => void;
  onDownload: () => void;
  pageReaderAvailable?: boolean;
  onOpenPageReader?: () => void;
  workbookReaderAvailable?: boolean;
  onOpenWorkbookReader?: () => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const isWorkbook = preview.format === 'xlsx' || preview.kind === 'workbook';
  const truncateNote = preview.truncated && !isWorkbook
    ? preview.kind === 'table'
      ? `预览仅显示前 100 行 / 30 列（共 ${preview.rowCount} 行），下载可获取完整原件。`
      : '预览仅显示前 64 KB，下载可获取完整原件。'
    : '';

  return (
    <>
      <Pressable
        testID="office:preview-scrim"
        accessibilityRole="button"
        accessibilityLabel="关闭预览"
        onPress={onClose}
        style={styles.previewScrim}
      />
      <View testID="office:preview-sheet" accessibilityRole="alert" style={styles.previewSheet}>
        <V9GlassSurface mode={resolvedTheme} radius={0} style={StyleSheet.absoluteFill} />
        <View style={[styles.previewHead, { borderBottomColor: colors.line }]}>
          <View style={styles.previewTitleBox}>
            <Text style={[styles.previewTitle, { color: colors.ink }]} numberOfLines={1}>
              {preview.name}
            </Text>
            <Text style={[styles.previewMeta, { color: colors.mut }]}>
              {FORMAT_LABEL[preview.format] ?? preview.format} · {preview.sizeLabel}
            </Text>
          </View>
          {pageReaderAvailable && onOpenPageReader ? (
            <Pressable
              testID="office:page-reader-open"
              accessibilityRole="button"
              accessibilityLabel="分页阅读"
              onPress={onOpenPageReader}
              style={[styles.previewDownload, { backgroundColor: colors.ink }]}
            >
              <Text style={[styles.fileActionText, { color: colors.on }]}>分页阅读</Text>
            </Pressable>
          ) : null}
          {workbookReaderAvailable && onOpenWorkbookReader ? (
            <Pressable
              testID="office:workbook-reader-open"
              accessibilityRole="button"
              accessibilityLabel="打开表格阅读器"
              onPress={onOpenWorkbookReader}
              style={[styles.previewDownload, { backgroundColor: colors.ink }]}
            >
              <Text style={[styles.fileActionText, { color: colors.on }]}>阅读表格</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="下载完整原件"
            onPress={onDownload}
            style={[styles.previewDownload, { backgroundColor: glass.wash }]}
          >
            <Text style={[styles.fileActionText, { color: colors.ink }]}>下载原件</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭预览"
            onPress={onClose}
            style={[styles.previewClose, { backgroundColor: glass.wash }]}
          >
            <V9Icon name="close" size={14} color={colors.ink} />
          </Pressable>
        </View>
        {preview.note ? (
          <Text testID="office:preview-note" style={[styles.truncateNote, { color: colors.mut }]}>
            {preview.note}
          </Text>
        ) : null}
        {truncateNote ? (
          <Text testID="office:preview-truncated" style={[styles.truncateNote, { color: colors.mut }]}>
            {truncateNote}
          </Text>
        ) : null}
        {isWorkbook ? (
          <ScrollView testID="office:preview-workbook" style={styles.previewBody}>
            {workbookReaderAvailable ? (
              <Text style={[styles.previewText, { color: colors.mut }]}>
                点击「阅读表格」进入只读网格；原件下载与另存使用完整 XLSX 文件。
              </Text>
            ) : (
              <Text
                testID="office:workbook-unsupported"
                style={[styles.previewText, { color: colors.mut }]}
              >
                当前服务暂不支持内置表格阅读，可下载原件或另存到工作区。
              </Text>
            )}
            {(preview.sheets ?? []).map((sheet) => (
              <View
                key={`${sheet.sheetIndex}-${sheet.name}`}
                testID={`office:preview-workbook-sheet:${sheet.sheetIndex}`}
                style={[styles.workbookSheetRow, { borderBottomColor: colors.line }]}
              >
                <Text style={[styles.workbookSheetName, { color: colors.ink }]} numberOfLines={1}>
                  {sheet.name}
                </Text>
                <Text style={[styles.workbookSheetMeta, { color: colors.mut }]}>
                  {sheet.rowCount} 行 · {sheet.columnCount} 列
                  {sheet.hasTotals ? ' · 含合计' : ''}
                  {sheet.freezeHeader ? ' · 冻结表头' : ''}
                  {sheet.autoFilter ? ' · 原件含筛选' : ''}
                </Text>
              </View>
            ))}
            {(preview.sheets ?? []).length === 0 ? (
              <Text style={[styles.previewText, { color: colors.mut }]}>工作簿暂无工作表摘要。</Text>
            ) : null}
          </ScrollView>
        ) : preview.kind === 'table' ? (
          <ScrollView
            testID="office:preview-table"
            horizontal
            showsHorizontalScrollIndicator
            style={styles.previewBody}
          >
            <View>
              <View style={[styles.tableRow, { borderBottomColor: colors.line }]}>
                {preview.columns.map((column, index) => (
                  <Text
                    key={`h-${index}`}
                    style={[styles.tableCell, styles.tableHead, { color: colors.ink }]}
                    numberOfLines={1}
                  >
                    {column}
                  </Text>
                ))}
              </View>
              {preview.rows.map((row, rowIndex) => (
                <View
                  key={`r-${rowIndex}`}
                  style={[styles.tableRow, rowIndex % 2 === 1 && styles.tableRowAlt]}
                >
                  {row.map((cell, cellIndex) => (
                    <Text
                      key={`c-${rowIndex}-${cellIndex}`}
                      style={[styles.tableCell, { color: colors.sec }]}
                      numberOfLines={1}
                    >
                      {cell}
                    </Text>
                  ))}
                </View>
              ))}
              {preview.rows.length === 0 ? (
                <Text style={[styles.previewText, { color: colors.mut }]}>（空表格）</Text>
              ) : null}
            </View>
          </ScrollView>
        ) : (
          <ScrollView style={styles.previewBody} showsVerticalScrollIndicator>
            <Text testID="office:preview-text" style={[styles.previewText, { color: colors.ink }]}>
              {preview.text ?? ''}
            </Text>
          </ScrollView>
        )}
      </View>
    </>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  card: {
    borderRadius: V9_RADII.card,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(16, 40, 68, 0.08)',
    padding: 12,
    gap: 8,
  },
  // 聊天里的 AI 文件消息：与助手气泡同形，不带卡片描边/阴影。
  messageBubble: {
    alignSelf: 'flex-start',
    maxWidth: '86%',
    borderTopLeftRadius: 4,
    borderTopRightRadius: 16,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 6,
  },
  messageStatusRow: {
    alignSelf: 'flex-start',
    maxWidth: '86%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  messageStatusText: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    lineHeight: 17,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  stateChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: V9_RADII.pill,
    paddingHorizontal: 9,
    height: 24,
  },
  stateText: {
    fontSize: 11,
    fontWeight: '600',
  },
  iconButton: {
    width: 26,
    height: 26,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 13,
  },
  message: {
    fontSize: 12,
    lineHeight: 17,
  },
  locateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    alignSelf: 'flex-start',
    paddingVertical: 2,
  },
  locateText: {
    fontSize: 10,
    fontWeight: '500',
  },
  fileList: {
    gap: 0,
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
    borderTopWidth: 1,
    paddingVertical: 6,
  },
  fileMain: {
    flex: 1,
    minWidth: 0,
  },
  fileName: {
    fontSize: 12,
    fontWeight: '600',
  },
  fileMeta: {
    fontSize: 10,
    marginTop: 2,
  },
  fileAction: {
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileActionText: {
    fontSize: 11,
    fontWeight: '600',
  },
  conflictBox: {
    borderRadius: 12,
    padding: 10,
    gap: 8,
  },
  conflictText: {
    fontSize: 11,
    lineHeight: 16,
  },
  conflictInput: {
    minHeight: 36,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    fontSize: 12,
  },
  conflictActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  conflictButton: {
    minHeight: 32,
    paddingHorizontal: 14,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  expandedSummary: { minHeight: 340 },
  previewScrim: {
    ...FILL,
    zIndex: 40,
    backgroundColor: 'rgba(21,23,21,.4)',
  },
  previewSheet: {
    ...FILL,
    zIndex: 41,
    overflow: 'hidden',
  },
  previewHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: 46,
    paddingBottom: 12,
    borderBottomWidth: 1,
  },
  previewTitleBox: {
    flex: 1,
    minWidth: 0,
  },
  previewTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  previewMeta: {
    fontSize: 10,
    marginTop: 2,
  },
  previewDownload: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewClose: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 16,
  },
  truncateNote: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    fontSize: 11,
  },
  previewBody: {
    flex: 1,
    paddingHorizontal: 16,
    paddingBottom: 30,
  },
  previewText: {
    fontSize: 13,
    lineHeight: 21,
    paddingBottom: 24,
  },
  tableRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(16,40,68,.06)',
  },
  tableRowAlt: {
    backgroundColor: 'rgba(16,40,68,.03)',
  },
  tableCell: {
    width: 148,
    maxWidth: 148,
    fontSize: 12,
    lineHeight: 18,
    paddingHorizontal: 8,
    paddingVertical: 7,
  },
  tableHead: {
    fontWeight: '600',
  },
  workbookSheetRow: {
    paddingVertical: 10,
    borderBottomWidth: 1,
    gap: 2,
  },
  workbookSheetName: {
    fontSize: 13,
    fontWeight: '600',
  },
  workbookSheetMeta: {
    fontSize: 11,
  },
});
