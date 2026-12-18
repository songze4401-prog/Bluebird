import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import type { MutableRefObject } from 'react';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import { readAsStringAsync } from 'expo-file-system/legacy';

import { V9_DEMO_ATTACHMENT, type V9ChatAttachment } from '../../data/chat-mock';
import type { V9ChatSource } from '../../backend/types';
import { subscribeDroppedFiles, type DroppedFile } from '../../desktop/chat/file-drop-bus';

// 与服务端 MAX_FILE_BYTES 对齐：超限的文件不读进内存，直接提示。
const MAX_FILE_BYTES = 10 * 1024 * 1024;

async function attachmentBase64(asset: { uri: string; file?: File }) {
  if (Platform.OS !== 'web') return readAsStringAsync(asset.uri, { encoding: 'base64' });
  const file = asset.file;
  if (!file) throw new Error('无法读取浏览器文件');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => reject(new Error('文件读取失败'));
    reader.onload = () => {
      const data = String(reader.result).split(',')[1];
      if (data) resolve(data);
      else reject(new Error('文件内容为空'));
    };
    reader.readAsDataURL(file);
  });
}

/**
 * 待发送附件：相册/拍照、系统文件、桌面拖拽、视频上传与文档解析轮询。
 * 切换会话时由聊天页调用 setAttachments([]) + clearDocPollTimers() 清空。
 */
export function useChatAttachments({
  chatSource,
  generationRef,
  nextId,
  showToast,
  closeOverlay,
}: {
  chatSource?: V9ChatSource;
  generationRef: MutableRefObject<number>;
  nextId: (prefix: string) => string;
  showToast: (message: string) => void;
  closeOverlay: () => void;
}) {
  const [attachments, setAttachments] = useState<V9ChatAttachment[]>([]);
  // 文档解析轮询定时器：按附件 id 存，移除 chip 或就绪/失败时清理。
  const docPollTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const clearDocPollTimers = useCallback(() => {
    docPollTimers.current.forEach(clearTimeout);
    docPollTimers.current.clear();
  }, []);

  useEffect(() => () => {
    docPollTimers.current.forEach(clearTimeout);
    docPollTimers.current.clear();
  }, []);

  // 桌面拖拽：窗口级 drop 由桌面壳接住，这里消费成待发送附件。
  // 用 ref 转接最新闭包，订阅只建一次；手机端永远收不到事件。
  const droppedFilesRef = useRef<(files: DroppedFile[]) => void>(() => {});
  useEffect(() => {
    droppedFilesRef.current = (files) => {
      void addDroppedFiles(files);
    };
  });
  useEffect(() => subscribeDroppedFiles((files) => droppedFilesRef.current(files)), []);

  async function addAttachment(value: '拍照' | '相册' | '文件') {
    const epoch = generationRef.current;
    if (attachments.length >= 4) {
      showToast('最多 4 个');
      return;
    }
    if (value === '相册' || value === '拍照') {
      // 真机接真实图片/视频选择 + 上传；无 chatSource 时（验收/预览）保持 mock 行为。
      if (chatSource) {
        try {
          const permission = Platform.OS === 'web' ? { granted: true } : value === '拍照'
            ? await ImagePicker.requestCameraPermissionsAsync()
            : await ImagePicker.requestMediaLibraryPermissionsAsync();
          if (epoch !== generationRef.current) return;
          if (!permission.granted) {
            showToast('需要相册/相机权限');
            closeOverlay();
            return;
          }
          // 相册入口同时放行图片与视频；拍照仍只拍图片。
          const result = value === '拍照'
            ? await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.8 })
            : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], quality: 0.8 });
          if (epoch !== generationRef.current) return;
          if (result.canceled || !result.assets?.[0]) {
            closeOverlay();
            return;
          }
          const asset = result.assets[0];
          if (asset.type === 'video') {
            await addVideoAttachment(asset);
            closeOverlay();
            return;
          }
          const base64 = await attachmentBase64(asset);
          const mime = asset.mimeType || 'image/jpeg';
          const dataUrl = `data:${mime};base64,${base64}`;
          const name = asset.fileName || asset.uri.split('/').pop() || '图片.jpg';
          if (epoch !== generationRef.current) return;
          const uploadId = await chatSource.uploadImage(dataUrl, name);
          if (epoch !== generationRef.current) return;
          setAttachments((previous) => [
            ...previous,
            {
              id: nextId('image'),
              type: 'image',
              name,
              source: { uri: asset.uri },
              uploadId,
              mime,
              size: asset.fileSize ?? undefined,
            },
          ]);
        } catch {
          showToast('图片上传失败');
        }
        closeOverlay();
        return;
      }
      setAttachments((previous) => [...previous, { ...V9_DEMO_ATTACHMENT, id: nextId('image') }]);
    } else if (chatSource?.uploadFile) {
      // 真机走系统文件选择器：选中即上传，拿到服务端 id 后再入待发列表。
      await pickFiles();
    } else if (chatSource) {
      showToast('当前服务不支持文件上传');
    } else {
      setAttachments((previous) => [
        ...previous,
        { id: nextId(value), type: 'file', name: value },
      ]);
      showToast('已添加');
    }
    closeOverlay();
  }

  /** 文件选择 + 逐个上传。超过容量/大小上限的条目跳过并提示，不阻塞其它文件。 */
  async function pickFiles() {
    const epoch = generationRef.current;
    const source = chatSource;
    if (!source?.uploadFile) return;
    try {
      const result = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (epoch !== generationRef.current) return;
      const assets = result.assets ?? [];
      if (result.canceled || assets.length === 0) return;

      const room = 4 - attachments.length;
      if (room <= 0) {
        showToast('最多 4 个');
        return;
      }
      if (assets.length > room) showToast('最多 4 个');

      for (const asset of assets.slice(0, room)) {
        if (epoch !== generationRef.current) return;
        // 与服务端同样的硬上限：超限的文件不读进内存。
        if (typeof asset.size === 'number' && asset.size > MAX_FILE_BYTES) {
          showToast('文件超过 10MB');
          continue;
        }
        try {
          const base64 = await attachmentBase64(asset);
          // 部分平台的 mimeType 带 charset 参数，dataURL 里只保留 type/subtype。
          const mime = (asset.mimeType || 'application/octet-stream').split(';')[0].trim()
            || 'application/octet-stream';
          const name = asset.name || '文件';
          const attachmentId = nextId('file');
          if (epoch !== generationRef.current) return;
          const uploaded = await source.uploadFile(`data:${mime};base64,${base64}`, name);
          if (epoch !== generationRef.current) return;
          setAttachments((previous) => [
            ...previous,
            {
              id: attachmentId,
              type: 'file',
              name,
              mime,
              size: asset.size ?? undefined,
              fileId: uploaded.id,
              docStatus: uploaded.document?.status ?? 'queued',
            },
          ]);
          if (uploaded.document && source.getDocumentStatus) {
            pollDocumentStatus(attachmentId, uploaded.id);
          }
        } catch {
          showToast('文件上传失败');
        }
      }
    } catch {
      showToast('文件选择失败');
    }
  }

  /**
   * 桌面拖入的文件：规则与「+ → 文件/相册」完全一致。
   * 图片走 uploadImage（顺带给缩略图），其余走 uploadFile（文档解析轮询）。
   */
  async function addDroppedFiles(files: DroppedFile[]) {
    const source = chatSource;
    if (!source) {
      showToast('当前未连接服务');
      return;
    }
    const epoch = generationRef.current;
    const room = 4 - attachments.length;
    if (room <= 0) {
      showToast('最多 4 个');
      return;
    }
    if (files.length > room) showToast('最多 4 个');

    for (const file of files.slice(0, room)) {
      if (epoch !== generationRef.current) return;
      if (file.size > MAX_FILE_BYTES) {
        showToast('文件超过 10MB');
        continue;
      }
      const name = file.name || '文件';
      if (/^image\//i.test(file.type) && source.uploadImage) {
        try {
          const dataUrl = await file.readAsDataURL();
          if (epoch !== generationRef.current) return;
          const uploadId = await source.uploadImage(dataUrl, name);
          if (epoch !== generationRef.current) return;
          setAttachments((previous) => [
            ...previous,
            {
              id: nextId('image'),
              type: 'image',
              name,
              source: { uri: dataUrl },
              uploadId,
              mime: file.type || undefined,
              size: file.size || undefined,
            },
          ]);
        } catch {
          showToast('图片上传失败');
        }
        continue;
      }
      if (!source.uploadFile) {
        showToast('当前服务不支持文件上传');
        continue;
      }
      try {
        const dataUrl = await file.readAsDataURL();
        if (epoch !== generationRef.current) return;
        const mime = (file.type || 'application/octet-stream').split(';')[0].trim()
          || 'application/octet-stream';
        const attachmentId = nextId('file');
        const uploaded = await source.uploadFile(dataUrl, name);
        if (epoch !== generationRef.current) return;
        setAttachments((previous) => [
          ...previous,
          {
            id: attachmentId,
            type: 'file',
            name,
            mime,
            size: file.size || undefined,
            fileId: uploaded.id,
            docStatus: uploaded.document?.status ?? 'queued',
          },
        ]);
        if (uploaded.document && source.getDocumentStatus) {
          pollDocumentStatus(attachmentId, uploaded.id);
        }
      } catch {
        showToast('文件上传失败');
      }
    }
  }

  /** 停止某附件的文档轮询并清理定时器。 */
  function stopDocPoll(attachmentId: string) {
    const timer = docPollTimers.current.get(attachmentId);
    if (timer) {
      clearTimeout(timer);
      docPollTimers.current.delete(attachmentId);
    }
  }

  /**
   * 轮询文档解析状态：首次 500ms、之后 800ms，最长 90s。
   * ready/failed/无记录即停；移除 chip 时由 onRemoveAttachment 清理。
   */
  function pollDocumentStatus(attachmentId: string, fileId: string) {
    const source = chatSource;
    if (!source?.getDocumentStatus) return;
    const timers = docPollTimers.current;
    if (timers.has(attachmentId)) return;
    let polls = 0;
    const maxPolls = Math.ceil(90_000 / 800);
    const tick = async () => {
      if (!timers.has(attachmentId)) return;
      polls += 1;
      try {
        const doc = await source.getDocumentStatus!(fileId);
        if (!timers.has(attachmentId)) return;
        if (!doc) {
          stopDocPoll(attachmentId);
          return;
        }
        setAttachments((previous) =>
          previous.map((attachment) =>
            attachment.id === attachmentId
              ? {
                  ...attachment,
                  docStatus: doc.status,
                  pages: doc.pages,
                  chunkCount: doc.chunkCount,
                  docError: doc.error ?? undefined,
                }
              : attachment
          )
        );
        if (doc.status === 'ready' || doc.status === 'failed') {
          stopDocPoll(attachmentId);
          return;
        }
      } catch {
        /* 轮询失败继续重试，不阻塞聊天 */
      }
      if (!timers.has(attachmentId)) return;
      if (polls >= maxPolls) {
        stopDocPoll(attachmentId);
        return;
      }
      const timer = setTimeout(tick, 800);
      timers.set(attachmentId, timer);
    };
    const timer = setTimeout(tick, 500);
    timers.set(attachmentId, timer);
  }

  /**
   * 发送时等待文档解析就绪：逐个轮询到 ready/failed，最长 timeoutMs。
   * 返回是否全部就绪；超时/失败仍按可用内容发送。
   */
  async function waitForDocuments(
    pending: (V9ChatAttachment & { fileId: string })[],
    timeoutMs: number
  ) {
    const source = chatSource;
    if (!source?.getDocumentStatus) return { allSettled: true };
    const epoch = generationRef.current;
    const deadline = Date.now() + timeoutMs;
    const results = await Promise.all(
      pending.map(async (attachment) => {
        let status = attachment.docStatus;
        while (epoch === generationRef.current && Date.now() < deadline) {
          try {
            const doc = await source.getDocumentStatus!(attachment.fileId);
            if (generationRef.current !== epoch) return status;
            if (doc) {
              status = doc.status;
              setAttachments((previous) =>
                previous.map((a) =>
                  a.id === attachment.id
                    ? {
                        ...a,
                        docStatus: doc.status,
                        pages: doc.pages,
                        chunkCount: doc.chunkCount,
                        docError: doc.error ?? undefined,
                      }
                    : a
                )
              );
              if (doc.status === 'ready' || doc.status === 'failed') return status;
            }
          } catch {
            /* 继续重试 */
          }
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
        return status;
      })
    );
    return { allReady: results.every((s) => s === 'ready') };
  }

  /** 视频附件：与图片完全分开——走 /video/jobs 裸流上传，禁止 base64 读进内存。 */
  async function addVideoAttachment(asset: { uri: string; mimeType?: string | null; fileName?: string | null; duration?: number | null; fileSize?: number | null }) {
    if (Platform.OS === 'web' || !chatSource?.uploadVideo || !chatSource.getVideoJob) {
      showToast('当前环境不支持视频分析，请使用支持视频的客户端');
      return;
    }
    // 前端预检与服务端同样的硬上限，避免几分钟后才收到 413。
    const MAX_DURATION_MS = 30 * 60_000;
    const MAX_BYTES = 300 * 1024 * 1024;
    if (typeof asset.duration === 'number' && asset.duration > MAX_DURATION_MS) {
      showToast('视频超过 30 分钟上限');
      return;
    }
    if (typeof asset.fileSize === 'number' && asset.fileSize > MAX_BYTES) {
      showToast('视频超过 300MB 上限');
      return;
    }
    const name = asset.fileName || asset.uri.split('/').pop() || '视频.mp4';
    const chipId = nextId('video');
    setAttachments((previous) => [
      ...previous,
      { id: chipId, type: 'video', name, durationMs: asset.duration ?? undefined },
    ]);
    showToast('视频上传中…');
    try {
      const jobId = await chatSource.uploadVideo(
        asset.uri,
        asset.mimeType || 'video/mp4',
        name
      );
      setAttachments((previous) =>
        previous.map((attachment) =>
          attachment.id === chipId ? { ...attachment, uploadJobId: jobId } : attachment
        )
      );
    } catch {
      setAttachments((previous) => previous.filter((attachment) => attachment.id !== chipId));
      showToast('视频上传失败');
    }
  }

  return {
    attachments,
    setAttachments,
    addAttachment,
    addDroppedFiles,
    stopDocPoll,
    waitForDocuments,
    clearDocPollTimers,
  };
}
