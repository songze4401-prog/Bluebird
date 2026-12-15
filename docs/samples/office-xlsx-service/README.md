# Bluebird 6C2 · Excel 服务端只读接口样例

本目录的 JSON 由 `docs/samples/office-xlsx/expense-ledger.xlsx` 的受限解析结果生成，
用于固化 `GET /agent-tasks/:taskId/office-files/:fileId/preview` 与
`GET /.../sheet-window` 的实际字段。`fileId` 为示例占位值；`version` 是实际字节
SHA-256 派生的不透明版本标识 `wb1_<sha256>`。

| 文件 | 对应响应 |
| --- | --- |
| `capabilities.json` | `GET /` 的 `capabilities` 相关字段（XLSX 生成开启时示例；开关关闭时 `officeFormats` 为空，`workbookPreview` 仍可用） |
| `preview-response.json` | 交付文件预览（XLSX 返回 `kind:"workbook"` 轻量摘要，不含任何数据行/正文） |
| `sheet-window-response.json` | 工作表窗口（`sheetIndex=0&rowOffset=0&rowLimit=2&colOffset=0&colLimit=6`） |
| `sheet-window-stale-response.json` | 旧 `version` → 409 `office_workbook_version_stale`（带当前版本） |
| `sheet-window-invalid-response.json` | `rowLimit=100&colLimit=21` 超过单次 2000 数据单元格 → 400 `office_workbook_query_invalid` |

## 可复制请求

```bash
# 1) 读取交付列表，取得 fileId
curl -sS -H "Authorization: Bearer $TOKEN" \
  "$BASE/agent-tasks/$TASK_ID/office-files"

# 2) 轻量摘要：拿 version 与工作表列表（不返回整本数据）
curl -sS -H "Authorization: Bearer $TOKEN" \
  "$BASE/agent-tasks/$TASK_ID/office-files/$FILE_ID/preview"

# 3) 按窗口读取：version 必填；偏移从 0 开始；表头与合计行不计入数据行
curl -sS -H "Authorization: Bearer $TOKEN" \
  "$BASE/agent-tasks/$TASK_ID/office-files/$FILE_ID/sheet-window?version=$VERSION&sheetIndex=0&rowOffset=0&rowLimit=2&colOffset=0&colLimit=6"
```

- 路径沿用主线 `/agent-tasks/:taskId/office-files/:fileId`；所有接口先 `requireAuth`
  并逐次核对任务归属、已提交清单、逐文件长度/SHA-256 与原件容器校验。
- 仅 XLSX 支持 `sheet-window`；其他格式返回 **415** `office_workbook_unsupported`。
  生成开关 `BLUEBIRD_OFFICE_TOOLS=0` / `BLUEBIRD_OFFICE_XLSX=0` 只关闭新建，
  不影响历史/已交付 XLSX 的列表、摘要、窗口、下载、另存、备份与恢复。
- `preview` 保留旧响应字段（`fileId/name/format/mime/sizeBytes`）并追加
  `kind:"workbook"`、`version`、`sheets[]`；每张表仅含 `sheetIndex`（从 0 开始）、
  `name`、`rowCount`（仅数据行）、`columnCount`、`columns[{title,type}]`、
  `freezeHeader`、`autoFilter`、`hasTotals`。列类型来自 XML 样式/值的可确认推断
  （`date/text/number/money/percent/boolean`），不能可靠恢复时标 `unknown`，不读取
  或猜测任务输入里的原始列 key。长标题按 UTF-8 最多 256 字节、完整码点截断并标
  `titleTruncated:true`。

## 窗口查询规则

- `version` 必填，单个非空不透明字符串；`sheetIndex` 默认 `0`；`rowOffset`/`colOffset`
  默认 `0`；`rowLimit` 默认 `50`（1–100）；`colLimit` 默认 `12`（1–32）。
- 所有整数参数只接受**单个规范十进制非负整数**（`0` 或 `[1-9][0-9]*`），拒绝重复
  参数、数组/对象、负数、浮点、前导零、空白、未知参数；`rowLimit * colLimit`
  超过 2000 时 **在解析工作簿前**返回 400。`sheetIndex` 越界（含工作簿实际
  表数不足）返回 400，`version` 不匹配返回 409 + `currentVersion`。
- 数据行 `rowCount` 不包含表头与合计行；空表 `rowCount=0`、`rows=[]`、游标为 `null`。
- 窗口响应：`version, sheetIndex, rowOffset, colOffset, windowRows, windowColumns,
  rowCount, columnCount, columns, rows, totals?, nextRowOffset, nextColOffset`。
  - `rows` 为二维数组，每格 `{type, value, text, truncated?}`；整格空白为 `null`，
    空文本是 `{type:"text",value:"",text:""}`，`0` 与 `false` 保留原值。`type` 为
    `date/text/number/money/percent/boolean/unknown`。日期 `value/text` 为 UTC 1900
    日期系统换算的 `YYYY-MM-DD`；金额/百分比 `value` 是未舍入原生数字，`text` 按
    工作簿格式（金额两位小数并带 `¥`，百分比 `0.0#%`）。例子：金额缓存 `1.005` 的
    `value` 仍是 `1.005`，`text` 是 `¥1.01`；`0.125` 百分比 `value=0.125`、
    `text=12.5%`。文本字面量 `_x0041_`、`ID_x000A_99` 保持原文，不二次解码。
  - 合计只覆盖本次窗口列范围，单独放在 `totals`（与窗口列对齐，非合计列为 `null`；
    窗口内没有任何合计列时省略）。每项 `{op, type, value, text}`，`op` 为
    `SUM/AVERAGE/COUNT`，`value` 是容器已按同一公式重算校验的**未舍入缓存结果**
    （`1.005` 仍为 `1.005`），`type` 可为 `money/percent/number/error`；全空列
    `AVERAGE` 为 `{op:"AVERAGE",type:"error",value:"#DIV/0!",text:"#DIV/0!"}`。
    客户端不执行公式。
  - 响应体 UTF-8 上限 **512 KiB**：单元格文本按完整 Unicode 码点截断到最多
    4096 UTF-8 字节并标 `truncated:true`；标题 256 字节；仍超时二分减少实际返回
    行数（只要请求有数据行至少返回 1 行），`nextRowOffset` 准确指向下一未读行；
    `nextColOffset` 指向下一列块或 `null`。原件永不截断。
- 权限/交付状态沿用原路由：401、跨任务 `404 office_file_not_found`、
  `409 office_files_confirming/unavailable/empty`；原件字节变更或撤销后返回
  `409 office_files_unavailable`，列表显示 `unavailable`。
- 读取路径：首次由可终止 Worker 做完整容器校验并提取紧凑结构，结果按
  「实际字节 SHA-256 + 提取器版本」缓存在内存（32 MiB / 5 分钟空闲 / LRU / 单条
  超 8 MiB 绕过），全服务在途解析最多 1 个且同键并发合并；每次查询仍重新核对
  清单、任务归属与逐文件哈希，不跳过授权；窗口只在缓存结构上切片，不重建整本
  工作簿 JS 对象。响应 `Cache-Control: private, no-store`；日志不记录单元格、
  查询原文、token 或路径。
