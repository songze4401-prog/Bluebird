# 6B+2 分页预览服务：请求 / 响应样例（供 6B+3 直接使用）

所有路径都相对 `/agent-tasks/:taskId/office-files/:fileId`，全部要求 `Authorization: Bearer <token>`。
每次请求服务端都会先复核任务归属、清单与原件字节；缓存命中、304 与搜索结果同样需要授权。

## 推荐调用顺序（6B+3 阅读器）

1. `POST .../page-preview`（无请求体）首次打开：
   - `202` → 读取 `version`、`retryAfterMs`、`leaseTtlMs`，进入等待（PDF 已发布但文本索引仍在提取时
     重复 `POST` 同样返回 `202`，不会提前返回 `ready`）；
   - `200` → 已就绪，直接使用 `version` 拉取首页。
2. 等待期间**按 `retryAfterMs`（默认 800ms）轮询** `GET .../page-preview`：
   - 每次轮询都会续租；**租约时长 `leaseTtlMs` 默认 10000ms**；
   - 客户端必须保证轮询间隔小于 `leaseTtlMs`（建议 ≤ `leaseTtlMs / 2`，或直接使用 `retryAfterMs`）；
   - 页面隐藏/暂停时继续低频轮询，或退出阅读器后停止轮询（租约到期会取消未完成排版，不占槽）；
   - `POST` 返回 `202` 后即使连接立即关闭也不会取消，取消只由租约到期触发。
3. `status === 'ready'` 后：
   - `GET .../page-preview/pages/:page?width=960&version=<version>` 拉页图（`If-None-Match` 可 304）；
   - `GET .../page-preview/search?q=<词>&version=<version>[&cursor=<nextCursor>]` 搜索。
4. `status === 'failed'` 且 `retryable === true`：用户重试或重新打开时再次 `POST .../page-preview`（显式重试）。
5. `status === 'unsupported'`：展示 6B 文本摘要 + 下载/另存，不显示分页阅读入口。

样例文件：
- `post-202-preparing.json`
- `status-ready.json`
- `status-failed.json`
- `status-unsupported.json`
- `page-headers-200.txt` / `page-headers-304.txt`
- `search.json`
- `error-stale-version.json`
- `capabilities.json`
