# 阶段 6D1 样例（PDF）

本目录记录内部 PDF 引擎的离线重建结果。**当前环境未验收 PDF 产物**：

- 引擎检查：soffice_missing（soffice: 未找到）
- 未生成任何 PDF 字节；未把预览缓存、占位文件或文本摘要冒充 PDF。
- 同源 DOCX 输入仍保留，可在装有 LibreOffice 的机器上重跑 `node scripts/office-pdf-samples.js`。

| 样例 | 同源 DOCX | SHA-256 | 源文件显式分页 | PDF |
| --- | --- | --- | ---: | --- |
| 项目周会纪要 | minutes.docx | fb14ed7ac80fc4ae5a6c5144ffdf27dede487f9ab7349bd2849373dbbbffaa7a | 1 | 未验收（无引擎） |
| 2026 年第四季度交付工作报告 | report.docx | b4efcb4ea91132c2098a3a2f4981e4d6622c024bc30a2f6df615ab53cd98fd23 | 1 | 未验收（无引擎） |

## 验收范围

- 本轮仅内部引擎；不对用户开放 PDF 制作，不宣称 PDF/A。
- 真实跨页、中文回读、页脚页码与表头重复需在可用引擎上按脚本输出复核。

## 性能实测

- 内部独立预算为 90000ms（仅内部调用，不扩大线上既有格式预算）；显式 0/负数/非法预算在启动前拒绝。
- 当前环境没有 LibreOffice，冷启动、排队、转换、PDF.js 校验耗时与进程树峰值 RSS 均未实测；专项中的耗时来自可控桩，不代表真实引擎。
- 模拟专项 `node tests/office-pdf-6d1.test.js` 44/44，覆盖共享槽峰值 1、清理与恢复；这是模拟证据，不是真实排版性能证据。
