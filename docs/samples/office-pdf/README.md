# 阶段 6D1 样例（PDF）

引擎：soffice.com；字体：ok / noto-cjk-2.004。
本目录仅作为内部引擎验收样例；本轮不开放 PDF 制作格式，不宣称 PDF/A。
验收说明：会议纪要第 2 页留白来自源文档显式分页，不是新增缺陷；工作报告跨页表头正常。

| 样例 | 同源 DOCX | DOCX SHA-256 | PDF | PDF 字节 | PDF SHA-256 | 页数 | 源文件显式分页 | 串行耗时(ms) | 引擎进程树峰值RSS(KB) | 文本回读 |
| --- | --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: | --- |
| 项目周会纪要 | minutes.docx | 9f6ac372592ac36945dd6487914d1a421b2865886edeed18cb69d1d0c8a4ed08 | minutes.pdf | 136938 | 46935edfd3bf5e34e40e6cc02a6dc724f1e74a5fc1b9a1e26e3604766241d619 | 3 | 1 | 35357 | 534348 | 关键文本/表格首尾/逐页页脚页码均命中；首次生成，无上一版可比较 |
| 2026 年第四季度交付工作报告 | report.docx | 8ed348f30660ebc6ce3fbecf5c6f5168b93534b0f46bcad8e08bdc4ce4782a9b | report.pdf | 183629 | 366c6b46c209806744df0e77e0bc347bea20e62aecc7087173069215e488d20f | 4 | 1 | 24132 | 541840 | 关键文本/表格首尾/逐页页脚页码均命中；首次生成，无上一版可比较 |

## 性能实测

- 串行冷启动（首个样例，含 DOCX Worker 与引擎首次排版）：35357 ms。
- Node 进程 RSS：基线 66696 KB / 结束 199136 KB；引擎进程树峰值 RSS 见上表（未采集时如实标注）。
- 所有数字均为本机本次串行重建实测；不同机器与负载下不可直接比较。

## 重建与只读检查

```bash
node scripts/office-pdf-samples.js
node scripts/office-pdf-samples.js --check
```

只读检查不需要 LibreOffice；重建比较语义与页数，不要求不同时间导出的哈希一致。
