# 阶段 6B+1：免安装文档分页预览底座（原型）

> 状态：**原型 / 内部命令与测试**；6B+2 的服务契约、私有缓存、租约与接口见
> `docs/office-preview-service.md`（本文件保留 6B+1 引擎/字体/离线包与实测记录）。
> 目标：验证「实际 DOCX → 隔离排版进程 → 私有 PDF → 按页 PNG + 文本」的排版质量、
> 资源占用与离线部署可行性。

## 1. 范围

- 本轮只支持已交付的 DOCX（含 6B 历史文件），输入是已确认原件的字节。
- 不改写原件；中间 PDF 是可丢弃缓存，不注册为产物。
- 现有 `server/office/preview.js`（文本摘要）保持不变：
  `require('../office/preview')` 仍解析到 `preview.js`；分页能力在 `server/office/preview/` 目录下，
  通过 `require('../office/preview/runner')` 等显式路径使用。
- 不做：HTTP/鉴权/缓存/开关（6B+2）、V9 阅读器（6B+3）、PDF/PPTX 适配器实现。

## 2. 技术路线

```
DOCX 字节 ──verifyDocx──▶ LibreOffice headless（独立进程 + 独立 profile）
                              │  --convert-to pdf:writer_pdf_Export
                              ▼
                         私有 PDF（内存/临时目录）
                              │  pdfjs-dist（解析/文本/渲染指令）
                              ▼
                    @napi-rs/canvas 按页光栅化 → PNG（960 / 1600 宽）
```

- 排版引擎用 **LibreOffice 26.8.3 headless**（MPL-2.0），随服务端离线发行，不依赖桌面 Office 或全局 soffice。
- 光栅化：`pdfjs-dist@4.x` 只提供页面渲染指令，**不能单独栅格化**；用 `@napi-rs/canvas@1.2.1`（MIT，预编译原生模块）作为 Canvas 后端。
- 文本：pdfjs `getTextContent()` 按页提取，供 6B+2 搜索使用；页面坐标保留 PDF 点。

## 3. 模块职责（`server/office/preview/`）

| 文件 | 职责 |
| --- | --- |
| `engine.js` | 引擎契约（`probe/layout/renderPage/extractPageText/dispose`）、错误码与状态码、元数据校验 |
| `libreoffice.js` | LibreOffice 适配器：定位离线包、版本探测、字体状态、profile 字体替换表、隔离转换、残留清理 |
| `docx-layout.js` | DOCX 容器校验后交给引擎排版；损坏文件不进入转换进程 |
| `pdf-pages.js` | PDF 打开/逐页尺寸/嵌入字体名、按页 PNG 光栅化（像素预算）、按页文本 |
| `process-tree.js` | 外部进程运行、超时/取消杀整棵进程树、RSS 采样、低优先级 |
| `runner.js` | 单槽重型转换队列（复用 6A `conversion-queue`）、预算、会话缓存、统计 |
| `cli.js` | 内部开发命令：指定样例/输出目录/页码，默认只出首页 |
| `fonts.manifest.json` | 字体清单（家族、替代角色、许可、替换表） |
| `index.js` | 显式导出（避免与 `preview.js` 同名歧义） |

## 4. 离线依赖方案

### 4.1 引擎包（不提交 Git）

`vendor/office-preview/`（默认位置，可用 `BLUEBIRD_OFFICE_PREVIEW_ENGINE` 覆盖）：

```
vendor/office-preview/
  program/soffice.com          # LibreOffice 26.8.3 headless（Windows x64）
  program/soffice.bin 等
  program/msvcp140.dll 等      # VC++ 2015-2022 运行库（应用本地部署）
  Fonts/                       # 随包字体：NotoSerifCJKsc-*.otf、NotoSansCJKsc-*.otf
```

- 获取方式：官方 MSI（`LibreOffice_26.8.3_Win_x86-64.msi`，376 MB）用
  `msiexec /a <msi> /qn TARGETDIR=<目录>` **行政解包**，不安装到系统、不写注册表。
- 运行库：官方 MSI 依赖系统 VC++ 运行库；干净机器需把 VC 运行库 DLL（`msvcp140.dll`、
  `msvcp140_1.dll`、`msvcp140_codecvt_ids.dll`、`vcruntime140.dll`、`vcruntime140_1.dll`、
  `concrt140.dll`）放在 `program/` 下（应用本地部署，微软允许随应用分发）。
  本机复现用 Edge 附带的 14.51 版本；正式离线包应从微软官方 redist 提取同版本 DLL。
- 包体：解包后约 1.6 GB（含全部语言与帮助），可裁剪 `help/`、`readmes/`、`share/gallery/` 等；
  原型未裁剪。**不提交 Git**（超过仓库二进制阈值），由部署脚本从离线介质复制。

### 4.2 字体（OFL 1.1，随包）

| 角色 | 字体 | 文件 | 许可 |
| --- | --- | --- | --- |
| 中文正文 / 西文正文（宋体、SimSun、Times New Roman 替代） | Noto Serif CJK SC | Regular / Bold OTF | SIL OFL 1.1 |
| 中文标题 / 西文标题（黑体、SimHei、Arial 替代） | Noto Sans CJK SC | Regular / Bold OTF | SIL OFL 1.1 |

- 加载：`SAL_FONTPATH` 指向随包字体目录（本机实测：只有放在 `SAL_FONTPATH` 的 OTF/TTF 会被
  headless 进程看到；LO 自带 `Fonts/` 目录在行政解包形态下不会被加载，Liberation 等 TTF 实测也未被加载，
  因此西文统一用 Noto CJK 自带拉丁字形）。
- 替换：每次转换的临时 profile 写入 `user/registrymodifications.xcu` 字体替换表
  （`Always=true`）：宋体/SimSun/Times New Roman → Noto Serif CJK SC；黑体/SimHei/Arial → Noto Sans CJK SC。
- 验证：PDF 嵌入字体只含 `NotoSerifCJKsc-*` / `NotoSansCJKsc-*`，不含 SimSun/SimHei/TimesNewRoman/Arial。
- 缺失：`probe().fonts.status = 'missing'` 并列出缺失文件；`fontVersion` 变为 `*-missing`。

## 5. 隔离与资源约束（含验收修订 P1-1 / P1-2 / P2-1 / P2-2）

- **每次转换**独立临时目录：`job-<rand>/{in,out,profile,tmp}`；profile 通过
  `-env:UserInstallation` 指向任务目录，不读写用户桌面配置；`TMP/TEMP` 也指向任务目录。
- 固定参数：`--headless --norestore --invisible --nodefault --nolockcheck --nologo --nofirststartwizard
  --convert-to pdf:writer_pdf_Export`；不执行宏，不加载外部资源。
- **单槽**：`runner` 复用 6A `conversion-queue`，默认 `maxConcurrent=1`。
- **绝对截止时间预算（P1-2）**：`runner.open` 以 `deadlineAt = now + 预算` 贯穿排队、版本探测、
  进程启动与转换；引擎不再用 `Math.max(1000, budget)` 放大剩余预算。预算耗尽时：
  排队前/后、版本探测前、启动前任一检查点立即抛 `office_preview_timeout`，不启动新进程。
- **终止并确认（P1-1）**：
  1. 超时/取消时先快照进程树（Windows 用 CIM 父子关系，POSIX 用进程组）；
  2. `taskkill /PID <pid> /T /F` **等待退出**并检查退出码/stderr（不再 fire-and-forget）；
  3. 轮询到进程树全部消失（默认 5s）后 `runProcess` 才 resolve；`close` 事件与终止确认都完成后
     才按正常路径删除任务目录；
  4. 终止失败（仍有存活 PID）返回 `killFailed=true`，引擎抛 `office_preview_kill_failed` 并在
     details 里带 `remainingPids` 与 `taskkill` 结果，不伪装成已取消/超时。
  5. 失败时保留目录并写入 `.unconfirmed-exit`。队列释放等待者，同一 Node 进程内所有
     LibreOffice 实例在探测和转换前检查隔离记录。仍有存活或无法确认退出的 PID 时返回
     `office_preview_engine_unhealthy`（503）。下一次调用确认全部退出并清理成功后自动恢复。
     没有可核验 PID 时保持停用。重启后内存状态不保留，过期扫描跳过标记目录，需人工确认后清理。
- **内存统计（P2-1）**：
  - 引擎侧：`startTreeRssSampler(rootPid, { excludePids })` 只统计本次转换根 PID 与其
    `soffice.bin` 子进程；转换前先快照已存在的 soffice PID 并排除；Windows 采样用
    `tasklist /FI "IMAGENAME eq soffice.bin"`（约 250ms/次，间隔 750ms，上一次未返回则跳过本轮），
    POSIX 用 `ps` 父子树；记录 `peakKb`、`samples`、`peakProcessCount`、`pids`。
  - Node 侧：渲染阶段单独记录 `process.memoryUsage().rss` 的前/后与峰值（见 §7）。
  - 局限：采样是间隔抽样，可能漏掉短于间隔的瞬时峰值；Windows 上 tasklist 只列到
    `soffice.bin` 工作进程（启动器 `soffice.com` 不常驻列表时进程数为 1）；RSS 含共享页；
    Node 侧内存含 pdfjs/canvas 缓存，GC 后不一定立即回落。
- **资源释放（P2-2）**：`runner.open` 在拿到 handle 后若元数据校验或会话初始化抛错，
  必定 `engine.dispose(handle)`（删除临时目录、关闭 PDF 文档）再向上抛错。
- **残留清理**：`sweepStaleJobs(workRoot, { olderThanMs })` 只删过期的 `job-*` 目录；runner 启动时执行。
- **诊断开关**：`BLUEBIRD_OFFICE_PREVIEW_NO_RSS=1` 可跳过采样用于 A/B 对比（仅本地诊断）。

## 6. 开发命令

```bash
# 1) 探测引擎与字体（无引擎退出码 2）
node server/office/preview/cli.js --probe

# 2) 转换样例（默认只出第 1 页；--pages all 导出全部页）
BLUEBIRD_OFFICE_SOFFICE=<bundle>/program/soffice.com \
BLUEBIRD_OFFICE_PREVIEW_FONTS=<bundle>/Fonts \
node server/office/preview/cli.js \
  --file docs/samples/office-6b/minutes.docx --out .tmp/preview/minutes --pages all --width 960

# 3) 完整评测（冷/热/长文/并发/取消/超时/损坏/无引擎/残留清理 + 截图与 metrics.json）
BLUEBIRD_OFFICE_SOFFICE=<bundle>/program/soffice.com \
BLUEBIRD_OFFICE_PREVIEW_FONTS=<bundle>/Fonts \
node scripts/office-preview-eval.js --out docs/samples/office-preview
```

## 7. 实测数据（2026-12-15，修订后）

环境：Windows 11（10.0.26100）x64、Intel i3-9100F 4 核、12 GB 内存、Node v22.22.2；
引擎 LibreOffice 26.8.3.1；字体 `noto-cjk-2.004`；依赖 `pdfjs-dist` + `@napi-rs/canvas@1.2.1`。
完整数据见 `docs/samples/office-preview/metrics.json` 与 `profile-template.json`。
说明：测量在共享开发机上进行，冷启动数值受机器负载影响有波动（同一份 minutes 在两次评测中
分别为 18–24s 与 23–28s）；重型测试全部串行执行。

| 指标 | 目标 | 实测（minutes / report） | 结论 |
| --- | --- | --- | --- |
| 冷启动首屏（3 次） | ≤ 5000 ms | 总耗时 23.7–27.8 s / 15.2–15.4 s；其中排版 22.8–26.5 s / 14.6–14.7 s | **超标**，见 §7.1 |
| 热读首页（PDF 已生成，10 次） | ≤ 500 ms | 中位 76 ms / 76 ms；P95 131 ms / 124 ms | 达标 |
| 翻页（第 2 页起） | — | 57–66 ms / 69–79 ms | — |
| 峰值进程树 RSS（引擎侧） | ≤ 512 MiB | 527.9–529.3 MiB / 528.8–537.9 MiB | 略超 3–5% |
| Node 侧渲染内存增量 | — | +43.9 MB（98→142 MB）/ +33.9 MB（138→172 MB） | 单独记录 |
| 主服务事件循环 P95 | ≤ 100 ms | 22.2–23.2 ms / 20.5–22.2 ms | 达标 |
| 高清档 1600 宽 | — | 1600×2263，288 KB / 293 KB | — |
| 中间 PDF | — | 137 KB / 184 KB（3 / 4 页） | — |
| 30 页以上长文 | — | 47 页，排版 14.8 s，首页 110 ms，末页 76 ms，RSS 526.9 MiB | — |
| 并发 3 次打开 | 串行不超载 | 峰值 1，全部成功，总 48.9 s | — |
| 快速取消（400 ms 后 abort） | 终止并确认 | `office_preview_cancelled`，3.41 s（含终止确认），残留 job 0，taskkill 0 | — |
| 超时（预算 1500 ms） | 终止并确认 | `office_preview_timeout`，4.14 s（1.5 s 预算 + 终止确认），残留 job 0 | — |
| 损坏文件 | 显式失败 | `office_preview_layout_failed` | — |
| 无引擎 | 显式不可用 | `office_preview_engine_missing`（probe 与 layout 均明确） | — |
| 重启残留清理 | 清理过期目录 | 过期 `job-*` 被删除，未过期保留 | — |
| 关闭后孤儿进程 | 0 | 0 | 达标 |

采样口径：引擎侧 RSS 每 750 ms 采一次（本次 minutes 43–52 次、report 30 次采样，进程数 1）；
取消/超时结果里的 `kill.pids` 为 CIM 进程树快照（3 个 PID），`taskkill` 退出码 0。

### 7.1 冷启动超标的瓶颈分析

- 冷启动耗时 = LibreOffice 进程启动（~7–8 s，热 profile 复用实测 7.6 s）+ 每次转换新建 profile
  （~7–10 s）+ 首次页面光栅化（首次 ~0.7–1.3 s，含 pdfjs/canvas 模块加载；后续 ~60–80 ms）。
- 文档转换本身 < 1 s；瓶颈在 LO 自身启动与首次 profile 初始化。
- 可选优化（评估见 §7.2）：预生成 profile 模板复制可省约 40% 冷启动时间（14.75 s → 8.86 s），
  仍高于 5 s 目标；进一步需要常驻转换进程（本轮明确**不默认启用**）或 PDF 磁盘缓存（6B+2）。
- RSS 略超 512 MiB（3–5%）：来自 LO 进程加载全部模块与字体；模板复制不改变峰值（537.9→539.2 MiB）。

### 7.2 性能原型：预生成 profile 模板复制

`scripts/office-preview-profile-bench.js` 先用一次真实转换生成热 profile 模板（13.5 s，135 个文件，
约 1 MB），再对比「每次新建空 profile」与「复制模板到任务目录后启动」。**默认关闭**，
只有显式传 `profileTemplateDir` 才启用；不引入常驻 LibreOffice。

| 指标（minutes.docx，各 3 次） | 新建空 profile | 复制预生成模板 | 变化 |
| --- | --- | --- | --- |
| 冷启动排版中位 | 14754 ms | 8856 ms | −5898 ms（−40%） |
| 首屏渲染中位 | 172 ms | 135 ms | −37 ms |
| 峰值进程树 RSS 最大 | 537.9 MiB | 539.2 MiB | +1.3 MiB |
| 首页 PNG SHA-256 | `da273b3e9f…` | `da273b3e9f…`（6 次全部一致） | 排版结果一致 |

结论：模板复制能显著降低冷启动（约 40%），但受 LO 启动下限（~8 s）约束仍未达到 5 s 目标；
峰值内存无改善。生产是否启用留 6B+2 决策（需权衡隔离性：模板复制仍是每转换独立 profile 目录，
隔离性与新建空 profile 相同，只是省去首次初始化）。

## 8. 排版核对结论（两份真实样例）

- `minutes.docx`：3 页。标题、1–2 级标题、加粗、编号列表、项目符号（含二级）、表格（表头底色与边框）、
  显式分页、页脚「第 X 页 / 共 Y 页」全部正常；中文无缺字、无溢出。
  **源文档现象**：第 1 页放不下最后两条项目符号，溢出到第 2 页顶部，随后是显式分页，导致第 2 页
  大部分空白——这是样例内容量与分页设计导致的，不是渲染缺陷；未修改原样例。
- `report.docx`：4 页。第 2、3 页顶部自动重复表头（`tblHeader`），长表跨页行完整、无截断；
  第 3 页末尾为显式分页留白，第 4 页为「三、风险」编号列表与「四、下一步」，**无空白尾页**；
  页脚页码连续（1/4–4/4）。
- 项目符号在 LO 中渲染为实心圆点（●），与 Word 默认样式略有差异；字体为 Noto CJK，可能与用户机器上的
  Word（宋体/黑体）存在细微字宽差异——按任务书声明：**不承诺像素级一致**。
- 全页截图：`docs/samples/office-preview/{minutes,report}/pNN-w960.png`；
  高清首页 `p01-w1600.png`；缩略总览 `overview-minutes.png` / `overview-report.png`。

## 9. 已知限制与 6B+2 待办

- 无跨会话磁盘缓存、无 HTTP/鉴权/开关/并发去重/ETag/搜索接口（6B+2）。
- 冷启动超标（见 §7.1）；RSS 略超 512 MiB；模板复制原型可省约 40% 冷启动但仍未达标。
- 离线包体积大（解包 ~1.6 GB，未裁剪），需部署脚本/介质分发，不进 Git。
- 仅 Windows x64 实测；Linux 发行物需对应 LO 构建与 `soffice` 路径。
- `sweepStaleJobs` 仅按目录年龄清理；6B+2 需要按实例/进程存活判定。
- Windows 进程树 RSS 采样用 tasklist 过滤（只含 `soffice.bin`），CIM 仅用于终止前快照；
  CIM 被禁用时终止快照退化为仅根 PID（已用 tasklist 回退采样）。
- 模板复制方案默认关闭（`profileTemplateDir` 未设置即新建空 profile）。
- 预览不修改原件；预览图不得当原件下载（6B+2/6B+3 落实）。
