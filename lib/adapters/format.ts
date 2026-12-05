/**
 * 展示格式化：时间、文件大小、Agent 徽标。
 *
 * 这些函数此前埋在 index.ts 里，无法单独验证。抽出的目的只有一个：
 * 让"后端字段 → 界面文案"的规则可以被测试固定住。
 */

/** 聊天消息时间：只保留时分，24 小时制。解析失败返回空串（界面不渲染时间）。 */
export function formatChatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** 文件大小：B / KB / MB，保留一位小数。 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 文件日期：`9 月 3 日 14:05`。解析失败返回空串。 */
export function formatFileDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * Agent 徽标：英文取前两个字母大写，中文取前两个字，空值回退 AG。
 * 与设计稿的头像缩写规则一致。
 */
export function agentBadge(name: string): string {
  const text = String(name || '').trim();
  if (!text) return 'AG';
  return /^[\x20-\x7F]+$/.test(text) ? text.slice(0, 2).toUpperCase() : text.slice(0, 2);
}
