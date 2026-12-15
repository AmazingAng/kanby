# 卡片关系与分类验证

2026-12-15，Tier 3。[验收规格](task-relations-spec.md)。用户授权自主开发，规格由开发者细化。Spec approval: not obtained (autonomous run). Independent verification: not performed.

## 范围与结果

- 起点 `98478e2`。使用 Node 22.22.1、npm 10.9.4 和 SQLite 3.51.2。工作区忽略的 outputs 包含旧构建的 TypeScript，直接执行全局类型检查会把这些文件算入，所以在干净克隆执行 `npm ci --offline --no-audit --no-fund` 和 `npm run gauntlet`。未新增依赖。
- `1f90e0b` 完整检查 27/27 通过，常规与乱序各 781/781，变异 233/233。包含类型、静态检查、格式、密钥扫描及负对照、CLI 契约与打包、Worker 构建和调度验证。生产依赖审计通过 high 门槛，仍有既存的 terser 中危提示 `GHSA-6jpm-p5cq-9q44`。
- 最终代码 `2862411` 增加了多个批次的来源显示、PR 头提交和两个页面测试。干净环境常规及覆盖率运行各 783/783 通过，类型、静态检查、格式和本次六项变异通过。合并时以当前 PR 的 GitHub CI 完整检查和 SQLite 兼容性任务为准。
- 下列专项覆盖三份新增的服务端文件。首次运行暴露网页请求边界和并发用例缺口。补齐后 13 个场景通过，语句 65/66、分支 69/73、函数 12/12、行 61/62。未覆盖部分包括未知异常重新抛出、旧行的缺省值和空关系回退。未对全部 UI 或共享模块的变更行作同等覆盖承诺。

```sh
npx vitest run tests/task-relations.test.ts --coverage --coverage.include=lib/task-relations.ts --coverage.include=lib/task-relation-row.ts --coverage.include=app/api/task-relations/route.ts --coverage.thresholds.lines=95 --coverage.thresholds.branches=90 --coverage.thresholds.functions=100 --coverage.thresholds.statements=95
MUTATION_FILTER='Task relations' node tools/mutants.mjs
npx vitest run tests/task-relations-panel.test.tsx tests/task-sync.test.ts tests/cli-turns.test.ts
```

## 行为与证据

1. `tests/task-relations.test.ts` 从 0050 建库、放入旧卡再升级。覆盖旧标题、空优先级、陈旧分类竞争、恢复、删除、事务回滚、重复请求、同一对卡反向竞争、非法输入和项目权限。注入建卡时目标归档和写入时其他 Agent 认领，确认没有留下卡片或连接。测试从已交付子卡创建独立修复，检查原卡除反向关系外不变。原有层级、子卡验收及依赖由仓库回归测试覆盖。
2. 同一组用例检查直接引用、所属功能、排除第二跳、PR 排序、SHA 和角色。`tests/cli-turns.test.ts` 用真实 CLI、本地 HTTP、实际 API 和 SQLite 创建修复、改类型、清优先级、解除和重建关系，核对文本与 JSON 上下文。
3. `tests/task-relations-panel.test.tsx` 由 React 渲染父卡、子卡、修复卡。覆盖跨批次合并、保留全部来源、过滤已完成和无关 Bug。fast-check 使用种子 196 运行 40 组不同的批次与重复关系。`tests/task-sync.test.ts` 检查打开的编辑器能接收分类和关联变化，保留本地草稿。
4. 新增八个接口场景、两个界面场景、CLI 场景和后续同步、PR、来源显示断言都先观察到失败。其余边界与随机场景作为补充回归。六个变异覆盖旧分类、抢占、孤卡、修复方向、归档过滤与 PR 数量上限。

## 补充验证与限制

- 临时 Chromium 夹具使用真实 KanbanApp、样式、任务、关系、项目、会话及活动路由。通过内存 SQLite 和模拟登录数据执行，替代 Next 导航、外部服务和辅助数据。1360px 和 390px 下均从已交付的 157 报告 P1 Bug，确认模板带入参考版本，生成独立的 196，关联 159、172。父卡 143 只展示一张修复卡，列明三处来源。随后解除一条关联、改为 P2、按类型和优先级筛选，仅匹配一张，157 保持已完成。关联区无横向溢出。
- 在临时 SQLite 中对 0051 做事务回滚、重新应用、非法分类和自关联约束检查，`PRAGMA integrity_check` 返回 ok。该演练只覆盖本地事务。已提交的 D1 迁移需按部署环境的备份和恢复流程处理。
- 临时浏览器与迁移演练未加入 CI。未连接线上 D1、真实微信或真实编程 Agent，没有迁移实际项目的文字引用。未做超大看板压测。摘要最多 24 张、每张 320 字及最近 3 条 PR，完整关系以卡片明细为准。上线需先应用 0051，再更新服务和 CLI。
