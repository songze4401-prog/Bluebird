/**
 * 桌面拖拽文件的跨组件通道。
 *
 * 桌面壳（V9DesktopShell）负责接住窗口级 drop 事件并显示拖放提示，
 * 聊天页（ChatScreen）订阅后把文件变成待发送附件。放在独立模块里是为了
 * 让「接事件」和「用文件」解耦：壳不需要知道上传管线，聊天页也不需要
 * 自己挂 window 监听、和壳抢 drag 事件。
 */

/** 拖入文件的只读视图：不直接暴露 DOM File，方便非 web 包引用类型。 */
export type DroppedFile = {
  name: string;
  size: number;
  type: string;
  readAsDataURL: () => Promise<string>;
};

type DroppedFileListener = (files: DroppedFile[]) => void;

const listeners = new Set<DroppedFileListener>();

export function subscribeDroppedFiles(listener: DroppedFileListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 聊天页是否在订阅：不在对话页时壳可以提示而不是静默丢弃。 */
export function hasDropListeners(): boolean {
  return listeners.size > 0;
}

export function emitDroppedFiles(files: DroppedFile[]): void {
  listeners.forEach((listener) => listener(files));
}

function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => reject(new Error('文件读取失败'));
    reader.onload = () => {
      const result = String(reader.result || '');
      if (result) resolve(result);
      else reject(new Error('文件内容为空'));
    };
    reader.readAsDataURL(file);
  });
}

export function toDroppedFiles(list: FileList | File[]): DroppedFile[] {
  return Array.from(list).map((file) => ({
    name: file.name || '文件',
    size: file.size,
    type: file.type || '',
    readAsDataURL: () => readFileAsDataURL(file),
  }));
}
