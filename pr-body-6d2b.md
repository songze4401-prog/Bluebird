# 6D2B｜PDF 制作、分页阅读与三格式联调

分支：`feat/office-pdf-reader` → `main`，基线 `d3305ea`（已含 #306）。
仅公共后端与 V9 公共客户端；未访问或修改 TRAE 的 `D:/Bluebird-integration-20261216`、`desktop/`、`desktop-win/` 与桌面右栏。未合并，未进入 6D3。

## 交付

- 制作面板支持单选 PDF、Word+同源 PDF、独立 Excel；同源由用户显式勾选，稳定 `sourceId` 与模板写入 `outputPlan` 并参与幂等签名，未关联文件不传 `sourceId`。
- `page-preview` 四接口支持 PDF：已鉴权原件字节经 6D1 校验层读取真实页数/尺寸，再交给共享 `runner.openFromPdf`；`probe=0`、`layout=0`，PDF 不经 LibreOffice 重排或版本探测。缓存键按格式、字节哈希、PDF 解析/渲染版本与参数隔离。
- 能力按格式声明：无 LibreOffice 时 DOCX 分页不可用而 PDF 可读，`formats` 不再误报 Word；生成仍看 `officeTools ∩ officeFormats`，关闭生成不影响历史 PDF 阅读、下载与另存。
- V9 交付卡 PDF 不走文本摘要前置，直接打开统一阅读器；阅读器保留页码、缩放、翻页、搜索跳转、下载和另存。旧服务缺能力字段时不发页请求，旧 DOCX 语义保持兼容。

## 证据

- `tests/office-pdf-reader-6d2b.test.js` 18/18：真实 HTTP + 模拟模型 + 可控排版器，无 LO 路径覆盖单 PDF、同源三格式、两个入口、跨任务拒绝、旧版本、304、搜索降级、缓存与重启后阅读；`probe=0`、`layout=0`。日志：`C:/Users/Administrator/AppData/Local/Temp/6d2b-reader-final.log`。
- `office-preview-service` 169/169；`office-preview-engine` 106/106（首轮有一项 Windows 进程树终止确认偶发失败，原样复跑通过）；PDF 6D1 62、6D2A 79、DOCX 93、XLSX 227、Files、聊天派发 35、交付/恢复/任务关联全绿。
- 客户端 Jest 101/101：`office-compose-idempotency`、`office-delivery-ui`、`office-page-reader-api/controller`、`office-workbook-reader-ui`。
- 门禁：`sync-doc-counts --check`、`verify-api-capabilities`、`verify-dependency-baseline`、`tsc --noEmit`、`npm run lint`（0 errors，6 个既有 warning）通过。
- 真实引擎串行生成：`docs/samples/office-6d2b/`，端到端 20885 ms；PDF 首次阅读 381 ms、缓存阅读 11 ms。样例说明：`C:/Users/Administrator/WorkBuddy/2026-12-15-21-04-29/Bluebird-6d2b-reader/docs/samples/office-6d2b/README.md`。

## 桌面接入清单

TRAE 独占范围未改。公共层可复用：`isOfficePdfPagePreviewUsable()`、`V9OfficePagePreviewCapabilities.formatsAvailability/pdfReader`、`capabilities.pdfReader`。桌面接线沿用 `V9OfficeReaderOpenOptions { source, taskId, fileId, file, summary:null, capability, readerKind:'page' }`，下载/另存回调复用交付卡动作，不另写第二套阅读器。

## 未验证

- 本机未发现 Chrome / Edge 可执行文件，且本会话无浏览器控制插件；聊天页、任务中心、窄屏翻页搜索、下载哈希与另存冲突的真实浏览器验收未执行，无截图。
- iOS/Android 原生手势、旋转、系统返回与读屏未验证。
- 未使用真实付费模型；HTTP 链路使用模拟模型，渲染字节来自可控排版器。
- 全量回归交 GitHub Actions，等待架构验收。
