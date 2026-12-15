# 阶段 6B+1 预览产物（真实样例）

由 `scripts/office-preview-eval.js` 生成，输入是 `docs/samples/office-6b/` 的两份真实 DOCX（未修改）。

| 路径 | 内容 |
| --- | --- |
| `minutes/p01-w960.png` … `p03-w960.png` | 会议纪要全 3 页（960 宽） |
| `minutes/p01-w1600.png` | 会议纪要首页高清档 |
| `report/p01-w960.png` … `p04-w960.png` | 工作报告全 4 页（960 宽） |
| `report/p01-w1600.png` | 工作报告首页高清档 |
| `overview-minutes.png` / `overview-report.png` | 缩略总览（带页码标签） |
| `metrics.json` | 冷/热/长文/并发/取消/超时/损坏/无引擎/残留清理/孤儿进程的原始数据（含引擎侧进程树 RSS 与 Node 侧渲染内存增量） |
| `profile-template.json` | 预生成 profile 模板复制的对比（冷启动、峰值内存、首页 PNG SHA-256） |

## 排版核对

- 会议纪要：中文、标题、加粗、编号列表、项目符号、表格、分页、页脚页码正常。
  第 2 页顶部仅两条项目符号、其余大面积留白，是样例内容溢出 + 显式分页导致（源文档现象，未改样例）。
- 工作报告：第 2、3 页顶部表头自动重复，长表跨页无截断；第 4 页为「三、风险」「四、下一步」；
  页脚「第 X 页 / 共 Y 页」连续；无空白尾页。
- 嵌入字体仅 Noto Serif/Sans CJK SC（OFL 1.1），无系统 SimSun/SimHei/Times New Roman/Arial。

## 重新生成

```bash
BLUEBIRD_OFFICE_SOFFICE=<bundle>/program/soffice.com \
BLUEBIRD_OFFICE_PREVIEW_FONTS=<bundle>/Fonts \
node scripts/office-preview-eval.js --out docs/samples/office-preview
node scripts/office-preview-profile-bench.js --out docs/samples/office-preview
```

引擎包不随 Git 提交，获取方式见 `docs/office-preview-engine.md` §4。

## 6B+2 服务契约样例

分页预览服务的请求/响应样例（供 6B+3 阅读器直接使用）见 `docs/samples/office-preview/service/`。
