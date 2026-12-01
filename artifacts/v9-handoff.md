# Bluebird v9 UI 重建交接

交接时间：2026-11-30

## 1. 项目位置与 Git 状态

- 仓库：`C:/Users/Administrator/Documents/Qoder/2026-10-27/975cfd2c/Bluebird`
- 分支：`feature/v9-ui-parity`
- 当前 HEAD：`e09a95a`（`Merge pull request #163 from songze4401-prog/feat/auto-confirm-write-clean-2026-11-28`）
- 工作区有大量既有未提交修改和新增文件，**不要清理、覆盖、reset 或 stash 用户现场**。
- 本轮没有 commit、push、创建 PR 或合并。
- `index.ts` 已恢复为应用正式入口，与 `artifacts/v9-preview/index.ts.bak` 哈希一致。

## 2. 本轮目标与硬约束

将冻结的 Bluebird v9 HTML 模板逐页移植到 Expo/React Native 工程。

必须遵守：

- 新实现全部位于 `app/v9/`，旧 `app/`、`components/`、`lib/`、`hooks/` UI 不作 v9 地基。
- mock-only：不接 `/chat`、`/memory`、`/monitoring` 等后端接口。
- 不在 UI 上新增或删减模板功能；没有的功能不接。
- 保留冻结模板的既有行为和缺陷，例如第二个工具标签仍切第一个详情、系统时间范围只改文案、调用链详情复用正文、自定义模型 800ms 固定测试成功、设备退出无实际效果。
- 用户完成逐屏确认前，不 commit、不 push、不创建 PR、不合并。
- 不输出、不记录任何 Token 或凭据。

## 3. 当前完成度

步骤 1–13 已完成：

1. 冻结参考与现场
2. 全量 UI 清单
3. 独立文件树
4. 设计令牌与资源
5. 应用外壳
6. 聊天主页面
7. 任务与文件页面
8. 设置主页与 14 类子页面
9. 记忆与系统页面
10. 8 个连接详情页
11. 基础建设与自动验收准备
12. 自动验证卡片与功能清单
13. 固定视口逐屏截图对比

最新追加修复：

- 历史对话抽屉改为 280ms `cubic-bezier(.2,.8,.2,1)` 同步平移。
- 抽屉、聊天主内容、状态栏共用同一 Animated 进度。
- 关闭动画完成后才卸载抽屉。
- 移除历史抽屉打开时顶部误显示的状态栏黑边；其他弹层变暗效果保持不变。

## 4. 关键文件

- `app/v9/ui-manifest.ts`：26 页、14 类覆盖层、58 图标的完整清单。
- `app/v9/acceptance-manifest.json`：56 张卡片、91 项功能的自动验收清单。
- `app/v9/navigation.ts`：页面与导航契约。
- `app/v9/V9Provider.tsx`：全局 UI 状态、Toast、页面转场、历史抽屉动画进度。
- `app/v9/V9Shell.tsx`：状态栏、壁纸、页面容器、底部导航、弹层变暗层。
- `app/v9/screens/ChatScreen.tsx`：聊天页、附件、图片预览、历史抽屉、消息操作。
- `app/v9/components/chat/ChatHistoryDrawer.tsx`：历史抽屉 UI 与平移动画。
- `app/v9/screens/settings/`：设置、记忆、系统、连接等页面。
- `tests/unit/ui-v9-rebuild-*.test.ts(x)`：v9 专项回归测试。
- `scripts/verify-v9-ui.js`：一键自动验收并生成逐项 JSON 报告。
- `scripts/compare-v9-screenshots.py`：固定视口截图差异计算与对照图生成。
- `tsconfig.v9.json`：只检查 v9 源码和专项测试，避免冻结快照干扰。

## 5. 自动验收命令

在仓库根目录运行：

```bash
npm run verify:v9
```

该命令会执行：

- 全部 `tests/unit/ui-v9-rebuild-*` Jest 测试
- `npx tsc -p tsconfig.v9.json`
- ESLint
- 逐项核对卡片/功能清单
- 生成 `artifacts/v9-verification/latest.json`

最新结果：

- 卡片：56/56
- 功能：91/91
- Jest：270/270
- TypeScript：通过
- ESLint：通过
- 缺失/重复/失败检查项：0

## 6. 截图对比结果

固定逻辑视口：`390×844`。

报告：

- `artifacts/v9-verification/screenshot-parity-report.json`
- `artifacts/v9-verification/screenshot-pages-contact-sheet.png`
- `artifacts/v9-verification/screenshot-overlays-contact-sheet.png`
- `artifacts/v9-verification/screenshot-review-contact-sheet.png`

最新汇总：

- 总屏幕状态：45
- aligned：9
- minor：23
- review：13
- missing：0

阈值：

- aligned：SSIM ≥ 0.95 且边缘差异 ≤ 0.08
- minor：SSIM ≥ 0.80 且边缘差异 ≤ 0.16
- 其余为 review

剩余 13 项 review：

- `chat`
- `settings`
- `memory`
- `system`
- `connections`
- `memory-overview`
- `memory-manage`
- `memory-profile`
- `overlay-history-drawer`
- `overlay-memory-detail`
- `overlay-attachment-sheet`
- `overlay-keyboard`
- `overlay-history-delete-menu`

这些 review 不等于功能缺失，主要是字体栅格化、阴影、长回复换行和滚动位置差的严格阈值结果；不要把它们直接改成 aligned 来掩盖差异。

## 7. 预览方式

当前预览地址：`http://127.0.0.1:4173`

如果服务未启动：

```bash
cd "C:/Users/Administrator/Documents/Qoder/2026-10-27/975cfd2c/Bluebird/artifacts/v9-preview"
python -m http.server 4173 --bind 127.0.0.1 --directory dist
```

重新导出预览：

```bash
cd "C:/Users/Administrator/Documents/Qoder/2026-10-27/975cfd2c/Bluebird"
cmp -s index.ts artifacts/v9-preview/index.ts.bak
trap 'cp artifacts/v9-preview/index.ts.bak index.ts' EXIT
cp artifacts/v9-preview/index.v9.tsx index.ts
npx expo export --platform web --output-dir artifacts/v9-preview/dist --clear
```

导出结束后必须确认 `index.ts` 已恢复。

## 8. WorkBuddy 接手的推荐顺序

1. 先运行 `npm run verify:v9`，确认当前基线仍为 270/270。
2. 打开 `screenshot-review-contact-sheet.png`，逐项人工复看 13 个 review。
3. 重点复看：
   - 聊天长回复的换行与键盘/附件面板滚动位置。
   - 历史抽屉开合动画、顶部黑边和右侧内容位移。
   - 记忆管理/画像/详情页的字体、行距和来源文案。
4. 如需调整，只改 `app/v9/` 和对应专项测试，不碰旧 UI 实现。
5. 修改后重新运行：
   - `npm run verify:v9`
   - 截图对比脚本
   - 浏览器控制台与业务网络请求检查
6. 等待用户明确批准后，才考虑 commit、push、PR 或合并。

## 9. 当前不要做的事情

- 不要 commit、push、创建 PR 或合并。
- 不要清理工作区或覆盖既有未提交修改。
- 不要把 mock 数据冒充真实后端能力。
- 不要新增模板没有的 UI 功能。
- 不要删除冻结参考、截图、报告或 `artifacts/v9-preview/index.ts.bak`。
- 不要在最终汇报中把 13 项 review 描述为“全像素一致”。
