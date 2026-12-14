# 阶段 6B 验收样例（可编辑 Word）

两份用生产渲染器生成的真实 `.docx`，全部为虚构数据，可直接用 Word 或 LibreOffice 打开。

| 文件 | 内容 | 覆盖点 |
| --- | --- | --- |
| `minutes.docx` | 项目周会纪要（会议信息、议题与结论、行动项表、风险与待确认、附原始记录） | 1–2 级标题、加粗段首标签、编号列表、项目符号（含二级）、表格、显式分页、中文正文、页脚页码 |
| `report.docx` | 2026 年第四季度交付工作报告（摘要、进展、28 行周度明细表、风险、下一步） | 跨页长表（表头 `tblHeader` 自动重复、行不跨页）、分页、页码、1–3 级标题、中文与数字混排 |

## 生成方式

```bash
node docs/samples/office-6b/generate.js
```

脚本直接调用生产渲染器（`server/office/docx/render.js`），不经过 Worker；生产链路始终在可终止 Worker 中渲染。
样例为确定性输出：同一份内容与模板重复生成得到相同字节。

## 已完成的自动验证

- 容器：ZIP 必需部件齐全（`[Content_Types].xml`、`_rels/.rels`、`word/document.xml`、`word/styles.xml`、`word/numbering.xml`、`word/footer1.xml`），主文档类型为 wordprocessingml。
- 结构：A4（11905×16837 twips）、页边距 1417 twips、`w:tbl`、`w:tblHeader`、`w:keepNext`、`w:br type="page"`、`w:numPr`、页脚 `PAGE` 域、宋体/黑体分别声明。
- 正文：用 mammoth 独立回读，标题、中文段落、列表项与表格单元格均存在。
- 两份样例均通过 `server/office/docx/container.js` 的 `verifyDocx`。

## 视觉验收待办

当前交付环境没有安装 Microsoft Word 或 LibreOffice，无法产出「打开后截图」这一项证据。
建议验收人用 Word 或 LibreOffice 打开上述两份文件，检查：中文无缺字、表格跨页时表头重复、
页脚页码连续、标题与正文未分离、无「文件已损坏/需要修复」提示，正文与表格可直接编辑。
