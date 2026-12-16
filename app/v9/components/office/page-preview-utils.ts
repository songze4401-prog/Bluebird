import type { V9OfficePagePreviewCapabilities } from '../../backend/types';

/** 分页阅读入口是否可用：服务端声明与客户端支持的交集必须可用。 */
/** PDF 阅读只依赖服务端 PDF 只读能力：无 LO 时仍可用，旧服务缺能力则不发请求。 */
export function isOfficePdfPagePreviewUsable(
  capability: V9OfficePagePreviewCapabilities | null | undefined
): boolean {
  if (!capability) return false;
  if (capability.enabled !== true || capability.available !== true) return false;
  if (capability.usable === false) return false;
  if (capability.pdfReader && capability.pdfReader.available !== true) return false;
  const availability = capability.formatsAvailability?.pdf;
  if (availability && availability.available !== true) return false;
  if (!Array.isArray(capability.formats) || !capability.formats.includes('pdf')) return false;
  if (
    !Array.isArray(capability.widths) ||
    !capability.widths.some((width) => width === 960 || width === 1600)
  ) {
    return false;
  }
  return true;
}

export function isOfficePagePreviewUsable(
  capability: V9OfficePagePreviewCapabilities | null | undefined
): boolean {
  if (!capability) return false;
  if (capability.enabled !== true || capability.available !== true) return false;
  if (capability.usable === false) return false;
  const availability = capability.formatsAvailability?.docx;
  if (availability && availability.available !== true) return false;
  if (!Array.isArray(capability.formats) || !capability.formats.includes('docx')) return false;
  if (
    !Array.isArray(capability.widths) ||
    !capability.widths.some((width) => width === 960 || width === 1600)
  ) {
    return false;
  }
  return true;
}
