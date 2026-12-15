import type { V9OfficePagePreviewCapabilities } from '../../backend/types';

/** 分页阅读入口是否可用：服务端声明与客户端支持的交集必须可用。 */
export function isOfficePagePreviewUsable(
  capability: V9OfficePagePreviewCapabilities | null | undefined
): boolean {
  if (!capability) return false;
  if (capability.enabled !== true || capability.available !== true) return false;
  if (capability.usable === false) return false;
  if (!Array.isArray(capability.formats) || !capability.formats.includes('docx')) return false;
  if (
    !Array.isArray(capability.widths) ||
    !capability.widths.some((width) => width === 960 || width === 1600)
  ) {
    return false;
  }
  return true;
}
