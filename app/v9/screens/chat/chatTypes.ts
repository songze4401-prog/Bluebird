import type { V9ChatMessage } from '../../data/chat-mock';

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
  | { key: string; kind: 'office-deliveries' };
