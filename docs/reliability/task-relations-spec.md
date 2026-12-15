# 卡片类型、优先级与工作关系

2026-12-15，Tier 3。目标是原交付、缺陷和后续工作各自可验收，使用同一份上下文，保留两级卡片。由开发者按用户授权自主制定验收条件。

## 可执行场景

1. 升级现有项目，旧卡默认为普通任务、未定优先级。成员和有写权限的 Agent 可以创建或修改功能、Bug、改进、任务及 P0–P3，可取消优先级。修改分类时发现原分类已变化则拒绝旧写入。不解析标题，不更改交付版本或认领。
2. 在已交付子卡 157 上报告 Bug 或创建改进，一次写入独立卡、类型、优先级和关系。新卡没有父卡。原卡、父卡、验收、轮次和已有依赖保持不变。复用创建幂等机制。目标丢失或写入失败时不留下孤卡。
3. 在 196 上添加修复 157 和关联 159、172。修复有方向，关联双向去重，允许解除关系。拒绝自指、跨项目、归档、无权限、非法类型和冲突关系。记录活动。归档隐藏关联，恢复后重现，永久删除清除连接。保留原有子卡不可再拆分的限制。
4. 父卡 143 汇总直接关联及一层子卡的外部工作，按卡去重，展示未解决 Bug、优先级和改进，与子卡交付数分开。网页可筛选和跳转，提供 Bug 模板。Agent 详情和 CLI context 展示直接关系和所属功能摘要、状态、交付线索。禁止无限展开、跨项目泄露及把关联自动变成阻塞。
5. 用真实 CLI 子进程、本地 HTTP、迁移后的 SQLite、模拟浏览器会话和页面组件覆盖上述路径。保留现有授权、认领、交付和嵌套保护。验证并发、负例和变异测试。

## 执行与交付

从 origin/main 创建 codex/task-relations，按规格、实现与验证分批提交，通过 PR 合并。使用现有依赖，在 drizzle/0051_task_relations.sql 追加迁移，更新 db/schema.ts、lib、app/api、components、packages/cli、skills/kanby 和 docs/AGENT_API.md。检查增加 tests/task-relations.test.ts、tests/task-relations.test.tsx 或同等命名的组件测试、tests/cli-turns.test.ts 及 tools/mutants.mjs。复用 npm run gauntlet 的 coverage 和 dist 输出，报告写入 docs/reliability/task-relations-evidence.md。不更改线上数据、不部署或发布。
