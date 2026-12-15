import type { V9OfficeWorkbookCapabilities } from '../../backend/types';

/**
 * 阶段 6C3：XLSX 只读阅读器入口是否可用。
 * 单独看 capabilities.workbookPreview（available + formats ∩ 客户端 xlsx），
 * 与 officeTools/officeFormats 生成开关无关：关闭生成仍可读已交付原件。
 */
export function isOfficeWorkbookPreviewUsable(
  capability: V9OfficeWorkbookCapabilities | null | undefined
): boolean {
  if (!capability) return false;
  if (capability.available !== true) return false;
  if (capability.usable === false) return false;
  if (!Array.isArray(capability.formats) || !capability.formats.includes('xlsx')) return false;
  return (
    Number.isInteger(capability.maxRows) &&
    capability.maxRows > 0 &&
    Number.isInteger(capability.maxColumns) &&
    capability.maxColumns > 0 &&
    Number.isInteger(capability.maxCells) &&
    capability.maxCells > 0
  );
}
