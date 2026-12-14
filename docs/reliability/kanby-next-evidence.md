# Kanby 第一版委派与答复验证记录

2026-12-14，Tier 3。对应[路线图和验收场景](../design/kanby-next.md)。本次由开发者按用户的规划和开发授权自行确定第一版范围。Spec approval: not obtained (autonomous run). Independent verification: not performed.

## 可重复检查

代码和测试提交 `9166a05f5c4622890d692826e4c781ec259a641c`。本地使用隔离的干净克隆，执行 `npm ci --offline --no-audit` 后运行 `npm run gauntlet`。Node 22.22.1，npm 10.9.4，SQLite 3.51.2。未增加依赖或数据库迁移。

- 27/27 项检查全部通过。常规与随机顺序各 760/760 项通过，CLI 合同专项 18/18。包含类型、静态检查、格式、密钥扫描及对照、CLI 打包、Worker 生产构建与调度检查。
- 224/224 个变异均被检测，含新增的指定 Agent、同轮防重、旧问题不能夺回轮次、委派时校验前任负责人四项。阶段验收的五个对照用例也全部捕获预期错误。
- `npm run test:mini` 初次因分支覆盖不足失败，补充空答复和过期交接等用例后，68 项通过。该专项配置统计的语句 216/216、分支 154/154、函数 30/30、行 206/206。
- 下列 Runner 专项命令通过 10 项，语句 44/44、分支 30/30、函数 4/4、行 43/43。专项覆盖率仅适用于对应统计文件，未测量所有变更行覆盖率。

```sh
npx vitest run tests/runner.test.ts --coverage --coverage.include=app/api/v1/runner/route.ts --coverage.thresholds.lines=100 --coverage.thresholds.branches=100 --coverage.thresholds.functions=100 --coverage.thresholds.statements=100
```

## 验收场景与回归保护

1. `tests/agent-owner.test.ts` 在真实测试库中跨成员委派、竞争同一快照，检查准确轮次、归属和失败后的状态。覆盖暂停、缺少写权限、活跃认领、依赖和待验收等保护条件。
2. `tests/agent-decisions.test.ts` 将旧版评论自动交还的预期明确改为讨论不交还，验证抢占、过期答复和重复处理。另有 `tests/weixin-mini.test.ts` 覆盖小程序明确答复，`tests/turn-panel.test.tsx` 检查接单回执和待办分组。
3. `tests/runner.test.ts` 验证错误项目、不可执行的轮次、重复认领、旧租约和答复后的新轮次。`tests/cli-turns.test.ts` 通过本地 HTTP 及真实 CLI 子进程验证本机命令只执行一次。功能实现前曾分别观察到行为断言、组件断言、Runner 占位接口和 CLI 命令测试失败。

## 补充手工检查与边界

- 临时网页使用实际组件与样式，模拟三个项目及 API，检查桌面及 390px 宽度下的直接作答、部分加载失败提示、空状态和委派回执。
- 临时 SQLite 夹具中运行 `kanby runner <project>/KANBY-<number> --watch -- <program>`。本地测试程序首次提问后退出，由测试端明确答复 CSV，第二次启动读回答案并提交验收。测试端结束卡片后监听退出。未自动批准。
- 以上为补充检查，临时夹具未纳入持续集成。未连接生产、真实微信客户端或第三方编程 Agent。Runner 仅适用于可信的本机前台程序，继承工作目录、环境和项目凭证，不提供沙箱、多任务隔离或后台进程管理。
- 生产依赖审计通过仓库的 high 阈值，仍报告原有 terser 的中危提示 `GHSA-6jpm-p5cq-9q44`。本次锁文件只同步 CLI 版本，未改动该依赖。
