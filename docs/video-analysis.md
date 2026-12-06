# 视频画面分析（P0–P3）

本模块把上传的视频转成「带时间点的画面事件时间线」，并允许针对时间线追问、回答带时间引用；追问可选**局部高密重采样**，回到原片把目标时段的画面看细。

**本版本只做画面，不做音频**：没有 ASR、没有语音时间线、没有说话人分离。追问只依据画面事件，不依据台词或环境声。

## 接口

| 方法与路径 | 说明 |
|---|---|
| `POST /video/jobs` | 裸流上传（`application/octet-stream` 或 `video/*`），返回 `202 {job}` |
| `GET /video/jobs` | 当前用户的任务列表（最多 20 条，`limit` 可调） |
| `GET /video/jobs/:id` | 状态、阶段、进度、结果引用、错误码 |
| `GET /video/jobs/:id/timeline` | 画面事件时间线（`timeline` / `partial` / `failureCount`） |
| `DELETE /video/jobs/:id` | 进行中 → 取消（`202`）；终态 → 物理删除（`200`） |
| `GET /video/jobs/:id/asks` | 追问历史 |
| `GET /video/quota` | 当前用户当日配额用量与限额 |
| `GET /video/stats` | 当前用户任务量、失败码分布、平均处理耗时 |
| `GET /video/console` | 运维控制台（静态单页，无数据、无密钥） |
| `POST /video/jobs/:id/ask` | `{ "question": "...", "deep": true }` → `{ ask: { answer, citations, verified, deep } }` |

`/video` 路由必须注册在全局 `express.json` 之前：上传是裸流，body-parser 会提前消费请求体。追问路由单独挂 32KB JSON parser。

## 状态与失败语义

- 任务状态：`queued → probing → extracting → analyzing → indexing → done`，异常终态 `failed / cancelled`。
- 单帧抽帧失败进 `failures`，不终止整批；单批模型失败只记 `failures`，**失败文字不会写进时间线**；全部批次失败才整体失败。部分成功以 `partial: true` 交付。
- 上传原件与抽帧工作目录在终态删除；时间线正文作为 `video_timeline` 产物落 `artifact-store`，任务记录只存 `{id, version}` 引用。
- 追问只在 `done` 状态下允许；每个任务默认最多 10 次（含并发中的请求）；答案引用必须与时间线窗口高度重叠，否则先修引用、仍失败则 `verified: false`，不伪造引用。

## 检索与回答

`retrieveWindows` 是纯函数：中文二元组（过滤虚词组合）+ 时间提示（`90秒` / `1分20秒` / `01:20`）+ 总结意图（`总结/讲了什么/整体`）。零命中不调用模型，直接返回「画面时间线里没有找到与该问题相关的片段」。总结类问题均匀取样窗口。

## P2 局部高密重采样（`deep: true`）

只有具体问题才做深度扫描；总结类问题返回 `deep.reason = "no_windows"`，不做全片加密。

流程：定位 1–2 个目标窗口 → 窗口前后留 2 秒、每窗口取 6 帧 → 视觉模型产出更细事件 → 用高密事件替换窗口内的粗粒度事件 → 重新回答同一问题。深度扫描结果作为 `video_deep_scan` 产物单独留证，单次追问仍只计 1 次配额。

任意一步失败都不影响普通答案，`deep` 字段给出明确原因：

| `reason` | 含义 |
|---|---|
| `source_unavailable` | 原件已过保留期或已删除 |
| `no_windows` | 问题没有可定位的具体窗口（如总结类） |
| `no_timestamps` / `no_frames` | 重采样没有产出有效帧 |
| `no_events` | 高密帧没有解析出事件 |
| `deep_failed` | 抽帧/调用异常，附 `code` |

深度答案未核实（无合法引用）时保留原时间线答案，不用低置信结果覆盖。

### 原件保留策略

P0 原本在终态删除原件；P2 需要回到原片重采样，因此完成态原件按策略保留：

- 默认保留 24 小时（`BLUEBIRD_VIDEO_SOURCE_TTL_MS`），最多 7 天；设为 `0` 即回到「终态即删」，深度追问自动降级为 `source_unavailable`。
- 保留总量默认上限 2GB（`BLUEBIRD_VIDEO_SOURCE_MAX_BYTES`），超限时从最旧的开始逐出。
- 失败/取消任务仍立即删除；删除任务（`DELETE`）立即删除原件与深度产物引用。
- 保留期/容量回收在启动恢复、任务完成、深度追问前各执行一次。

## P3 产品化：配额、镜头采样、统计与控制台

### 每日配额

按用户、按 UTC 自然日计数，四个维度独立：任务数、上传流量、追问次数、深度重采样次数。超限统一返回 429 与 code `video_quota_exceeded`，`detail` 形如 `asks:2/2`。

计数在内存中同步累加、成功后原子落盘；落盘失败只记日志、不阻断请求（配额是成本护栏，不是数据正确性边界），重启会丢失最后一次未落盘计数。跨天在读取时自动重置，不依赖定时任务。

### 镜头切分采样

默认 `BLUEBIRD_VIDEO_SCENE_MODE=uniform`。设为 `shots` 后先用 ffmpeg `scene` 分数探测镜头边界，再按「每镜头取中点」采样；镜头数超过帧数上限时按时间顺序等间隔挑选。检测失败、超时或镜头不足时自动退回均匀抽帧，并在时间线产物的 `sampling` 字段记录 `{mode, scenes, fallback}`（`fallback` 为 `too_few_shots` / `video_scene_failed` / `video_scene_timeout` 等）。

### 统计与控制台

- `GET /video/stats`：任务总数、按状态分布、失败码 Top N、上传字节、完成任务平均处理耗时（只读任务表，不读产物）。
- `GET /video/quota`：当天用量与限额。
- `GET /video/console`：单页运维控制台，可填 Token、上传视频、看任务/时间线、追问并勾选深度重采样。页面不含数据与密钥；Token 只存浏览器 sessionStorage。该页由全局鉴权放行以便浏览器直接打开，页面内的数据请求仍自带 Bearer Token；响应带 `no-store` 与收紧的 CSP。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `BLUEBIRD_FFMPEG_PATH` / `BLUEBIRD_FFPROBE_PATH` | 空（走 PATH） | 二进制路径，支持 `.js` 形态的测试替身 |
| `BLUEBIRD_VIDEO_MAX_BYTES` | 300MB | 单次上传硬上限 |
| `BLUEBIRD_VIDEO_MAX_DURATION_SEC` | 1800 | 时长上限，超限直接失败 |
| `BLUEBIRD_VIDEO_MAX_FRAMES` | 48 | 均匀抽帧上限 |
| `BLUEBIRD_VIDEO_BATCH_SIZE` | 8 | 每批送入视觉模型的帧数 |
| `BLUEBIRD_VIDEO_EXTRACT_CONCURRENCY` | 4 | 抽帧并发 |
| `BLUEBIRD_VIDEO_ASK_PER_JOB` | 10 | 每个任务追问上限 |
| `BLUEBIRD_VIDEO_ASK_WINDOWS` | 8 | 单次送入模型的时间线窗口数 |
| `BLUEBIRD_VIDEO_SOURCE_TTL_MS` | 24h | 完成态原件保留时长；0 表示不保留 |
| `BLUEBIRD_VIDEO_SOURCE_MAX_BYTES` | 2GB | 保留原件总量上限 |
| `BLUEBIRD_VIDEO_DEEP_WINDOWS` | 2 | 深度追问的窗口数 |
| `BLUEBIRD_VIDEO_DEEP_FRAMES_PER_WINDOW` | 6 | 每窗口重采样帧数 |
| `BLUEBIRD_VIDEO_DEEP_PAD_SEC` | 2 | 重采样窗口前后留白（秒） |
| `BLUEBIRD_VIDEO_QUOTA_JOBS_PER_DAY` | 20 | 每用户每日任务数 |
| `BLUEBIRD_VIDEO_QUOTA_UPLOAD_BYTES_PER_DAY` | 2GB | 每用户每日上传流量 |
| `BLUEBIRD_VIDEO_QUOTA_ASKS_PER_DAY` | 100 | 每用户每日追问次数 |
| `BLUEBIRD_VIDEO_QUOTA_DEEP_PER_DAY` | 30 | 每用户每日深度重采样次数 |
| `BLUEBIRD_VIDEO_SCENE_MODE` | `uniform` | `shots` 时按镜头边界采样 |
| `BLUEBIRD_VIDEO_SCENE_THRESHOLD` | 0.3 | 镜头切换判定阈值 |

## 部署前置（整套代码落地后再执行）

运行环境需要 `ffmpeg` 与 `ffprobe`。**先落地代码、再安装二进制**：未安装期间上传会被正常接收，任务在 `probing` 阶段以 `video_ffmpeg_missing` 明确失败，不会静默产出空结果。安装后无需改配置（PATH 可见即可），或用上面两个环境变量指向自装路径。

## 数据布局

```
<DATA_DIR>/video/jobs.json                 任务表（原子写）
<DATA_DIR>/video/asks.json                 追问记录（原子写，按任务上限裁剪）
<DATA_DIR>/video/uploads/<id>.<ext>        上传原件（失败/取消即删；完成态按保留策略）
<DATA_DIR>/video/work/<id>/                抽帧目录（终态删除）
<DATA_DIR>/agents/artifact-contents/...    时间线与深度扫描正文（artifact-store）
```

## 本版本明确不做

- 音频转写与音画融合（ASR、FunASR/faster-whisper）；说话人分离依赖音频，不做。
- OCR：需要额外引擎（tesseract / 云 OCR）与版面后处理，本版未安装也未接入；画面文字只能由视觉模型顺带描述，不等同 OCR。
- v9 移动端页面：需要改 `app/v9/navigation.ts`、`ui-manifest.ts`、验收清单并做真机验证，本版以 API 与控制台交付，移动端页面留到有真机环境时做。
