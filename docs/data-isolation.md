# 数据目录隔离

> 状态：已实施（`server/data-dir.js` + `npm run check:data`）
> 日期：2026-12-05

## 1. 唯一规则

所有模块的数据目录只由 `server/data-dir.js` 解析：

1. `BLUEBIRD_DATA_DIR` 非空 → `path.resolve(它)`
2. 否则 → `<server>/data`

任何模块都不应再复制这段逻辑。`tests/data-dir.test.js` 会扫描 `server/**/*.js`，
发现第二份实现即失败。

## 2. 为什么要有这条规则

改造前，**37 个模块各自复制**同一段解析。其中 `server/agents/taint-policy.js`
的默认值漂移成了 `path.resolve(__dirname, '../../.data')`，也就是仓库根的 `.data/`：

- 单实例锁保护的是 `server/data`，taint 策略却写在 `.data/` —— **锁保护不到它**
- 备份脚本快照的是 `server/data` —— **备份会漏掉它**
- `.data/` 没有被 `.gitignore` 覆盖 —— **存在误提交风险**

这类漂移不会报错，只会让"数据到底在哪"变成考古问题。所以收敛成一个入口，
并用测试防止回退。

## 3. 多工作树（git worktree）

本仓库有第二个工作树 `Bluebird-main`（`git worktree list` 可见）。每个工作树
有自己的 `server/data`，因此**可以同时各跑一个 API 实例**，互不加锁、互不可见。

这不是故障，但排查时极易看错那一份。判断方法：

```bash
npm run check:data
```

输出会列出：

- 每个 worktree 的路径、分支、HEAD
- 它启动时**实际会用到**的数据目录（含 `BLUEBIRD_DATA_DIR` 覆盖）
- 目录是否存在、条目数、是否持有锁、锁对应进程是否还活着
- 冲突项：多个 worktree 指向同一目录、同目录双活锁、遗留的 `.data/`

退出码 `0` 表示无冲突，`1` 表示发现问题。

## 4. 约定

| 场景 | 做法 |
|---|---|
| 日常开发（单实例） | 什么都不用配，用 `<worktree>/server/data` |
| 同一台机器跑第二个实例 | 给第二个实例设 `BLUEBIRD_DATA_DIR` 指向独立目录 |
| 跑评测 / 压测 | 指向 `.eval-data/`（已在 `.gitignore`） |
| 备份 | `node scripts/bluebird-backup.js`，默认快照 `server/data` |

**不要**把两个实例指向同一个数据目录——启动锁会拒绝第二个实例，这是设计行为，
不是 bug。

## 5. 如果发现了历史的 `.data/`

`npm run check:data` 会报 `[遗留]`。处理顺序：

1. 先确认内容：`ls -la .data/`，通常是 `agent-taint-policies.json`
2. 停掉所有实例
3. 手工把文件移到 `server/data/`（或目标数据目录）
4. 再跑一次 `npm run check:data` 确认 `[遗留]` 消失

迁移前不要删除——里面可能是唯一的策略副本。

## 6. 相关文件

- `server/data-dir.js` —— 唯一解析入口
- `server/single-instance.js` —— 启动锁，使用同一入口
- `server/devices.js` —— 设备中心 `devices.json`，与 sessions/memory 共用同一数据目录；损坏时降级空列表并拒绝写入
- `scripts/check-data-isolation.js` —— 只读诊断
- `tests/data-dir.test.js` —— 纯函数测试 + 防回退扫描
