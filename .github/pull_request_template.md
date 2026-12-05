## 改动意图

<!-- 为什么改，而不是改了什么。链接相关 issue / 计划文档。 -->

## 影响面

- [ ] 后端：`server/`
- [ ] 前端：`app/v9/`
- [ ] 适配层：`lib/`
- [ ] 门禁/脚本：`scripts/`
- [ ] 文档：`docs/` / `AGENTS.md` / `README.md`
- [ ] 依赖：`package.json` / `package-lock.json`

## 自检结果

<!-- 全部跑过再提 PR；未跑的项目请说明原因。 -->

- [ ] `npx tsc --noEmit` — 0 error
- [ ] `npm run lint` — 0 问题
- [ ] `node scripts/run-tests.js` — 153 文件全过
- [ ] `npx jest --ci` — 32 套件 / 463 测试
- [ ] `node scripts/sync-doc-counts.js --check`
- [ ] `node scripts/verify-api-capabilities.js`
- [ ] `node scripts/verify-dependency-baseline.js`

若全量测试出现过失败：**必须写明首跑失败项与复跑结果**，不得只写"全绿"。

```
首跑：1 个失败（memory-bot.test.js）
单跑：通过
复跑全量：全部通过
```

## 风险自评

- [ ] 涉及落盘 / 原子写 / 损坏隔离
- [ ] 涉及单实例锁 / 数据目录解析
- [ ] 涉及鉴权 / 路径访问 / 上传
- [ ] 涉及超时 / 重试 / 幂等
- [ ] 涉及 API 契约或路由登记
- [ ] 涉及冻结项（`server/agents/*`、流式、归档能力、依赖范围）

涉及以上任一项，请在下方说明**为什么必须动**以及**如何保证不退化**。

## 测试说明

<!-- 新增/修改了哪些测试，断言的是什么行为。删除了哪些测试及原因。 -->

## 回滚方式

<!-- 一句话说明如何回滚。 -->

---

审查标准见 `docs/code-review-standard.md`。
S0/S1 问题必须解决后才能合并；S2 及以上需登记。
