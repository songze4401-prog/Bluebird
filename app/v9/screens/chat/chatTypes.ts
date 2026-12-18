import type { V9ChatMessage } from '../../data/chat-mock';
import type { V9OfficeDeliveryView } from '../../backend/types';

/** 聊天页当前打开的浮层；null 表示无。 */
export type ChatOverlay =
  | 'history'
  | 'attach'
  | 'call'
  | 'message-actions'
  | 'recall'
  | 'image-preview'
  | null;

/**
 * 反向列表的一行。数组顺序 = 视觉顺序的反向：
 * 第 0 项贴在输入框上方（最新），最后一项在视觉顶部（更早）。
 */
export type ThreadRow =
  | { key: string; kind: 'message'; message: V9ChatMessage }
  | { key: string; kind: 'typing' }
  | { key: string; kind: 'load-older' }
  | { key: string; kind: 'office-deliveries' }
  /** 模型在任务完成后单独发的一条消息（含文件）。 */
  | { key: string; kind: 'office-message'; delivery: V9OfficeDeliveryView };
