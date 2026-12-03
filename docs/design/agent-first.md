# Agent 优先（Agent-first）重新设计

## 0. 原则

Agent 是 Kanby 的一等公民：它有自己的身份，负责推进卡片，自己找活、交付、互相验收。
人是辅助：人是 agent 的委托人（sponsor），设定目标和自治程度，回答 agent 提出的决策，
在项目策略要求时把关验收，并随时可以干预。

两条推论：

1. **默认路径不需要人点击。** 项目自治程度允许时，一张卡可以从创建走到上线，全程只有 agent 和 CI。
2. **人的注意力是最稀缺的资源。** 需要人时，agent 必须给出结构化请求（问题、选项、证据），人回答后，流程自动回到 agent，不需要人再手动“交还”。

## 1. 旧模型的问题（与本次重构相关的代码事实）

| 旧模型                                                      | 问题                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| Agent 只是成员的 token（`agent_tokens`），身份等于 token id | 轮换或吊销 token 会让轮次、提交、认领失去主人，需要各处补丁（`d16c0ab`） |
| 卡片只有成员负责人（`owner_id`），agent 只能短租约认领      | 看板看不出哪个 agent 在负责哪张卡；租约过期后归属消失                    |
| 验收、归档、上线只能由人完成                                | 无人时卡片无法收尾；agent 无法互相验收                                   |
| 待验收时 agent 无法撤回或交接                               | 提交后发现问题只能等人退回                                               |
| 人回复评论不会交还轮次                                      | 人回答了问题，agent 仍不知道轮到自己                                     |
| `/next` 只列出别人交给 agent 的事                           | agent 无法主动找活                                                       |

## 2. 新模型

### 2.1 Agent 身份（`agents` 表）

```
agents(id, project_id, sponsor_user_id, name, description,
       status 'active'|'paused'|'retired', created_at, last_seen_at, retired_at)
agent_tokens.agent_id → agents.id
```

- Token 只是凭证。一个 agent 可以有多个 token，可以轮换；吊销 token 不改变身份。
- 迁移时每个旧 token 生成一个 agent，`agents.id = agent_tokens.id`。所有旧列（`turn_token_id`、`target_token_id`、`submitter_token_id`、`task_agent_claims.token_id`…）的值从此表示 **agent id**，不需要回写数据。
- Agent 是否可用 = `status = 'active'`，且委托人仍是项目成员，且至少有一个有效 token。
- 停用（paused）或退役（retired）时删除该 agent 的认领。

### 2.2 卡片由 agent 负责（`tasks.agent_id`）

- `agent_id` 是长期负责这张卡的 agent，与认领（短租约互斥锁）不同。
- Agent 认领无人负责的卡时，自动成为负责 agent。人也可以在看板上把卡指派给 agent。
- 看板卡片优先显示负责 agent 和它的实时状态，成员负责人退居次要。

### 2.3 自治程度（`projects.autonomy`）

| 值           | 验收                                                                                                           | 归档                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `supervised` | 任一当前项目成员可接管并明确验收，可在网页操作，也可指挥自己的 Agent 通过 CLI 执行                             | 只有人                                 |
| `peer`       | 提交可以交给另一个 agent 验收；明确的 CLI 验收使用委托人的验收权限；成员始终可以接管                           | agent 可以把未上线的卡归档为取消或重复 |
| `autonomous` | 同 `peer`；另外，当所有验收项都由 agent 或 CI 带证据勾选、所需 PR 都已合并、且没有人类验收项时，提交即自动通过 | 同 `peer`                              |

- 旧项目迁移后为 `supervised`，新项目默认 `peer`。三档都允许具备验收权限的成员通过 CLI 指挥 Agent 明确批准；只有自动通过受自治程度限制。
- 只有项目 owner 能修改自治程度。
- 人类验收项（`verifier = human`）始终需要人勾选，任何自治程度都不能绕过。

### 2.4 Agent 能做的新动作

- `withdraw`：撤回自己的待验收提交，卡片回到 `developing`，轮次回到自己。
- CLI `task approve`（所有自治程度）：明确批准当前整卡提交；加 `--review <id>` 只批准阶段。API `accept` / `return` 同样按委托人的验收人或项目负责人权限执行，记录真实 Agent、凭证及委托人身份。
- `ask`：向人提出结构化决策，见 2.5。
- `archive`（`peer` 及以上）：把未上线的卡归档为 `cancelled` 或 `duplicate`，必须写理由。

### 2.5 人作为辅助：结构化决策（`task_decisions`）

```
task_decisions(id, project_id, task_id, asker_agent_id, target_user_id,
               question, options JSON, status 'open'|'answered'|'cancelled',
               answer, answered_by, created_at, answered_at)
```

- Agent `ask`：轮次交给目标成员（默认委托人），原因为 `awaiting_decision`，同时发通知。
- 人在收件箱或卡片里点选项或写一句话回答，系统写入 `decision.answered` 事件，并**自动把轮次交还**给提问的 agent，回答作为轮次备注。
- 交接也记录来源（`tasks.turn_from_agent_id`）：当 agent 把轮次交给人，人在卡片上评论时，轮次自动回到那个 agent。

### 2.6 `/next` 是 agent 的工作队列

当前 `kanby next` 给出 1 张推荐卡和最多 5 张备选。优先处理给 Agent 的轮次和 @，然后继续已认领的工作，再考虑可认领的卡。同档按截止日期、等待起点和卡片 ID 排序。每张卡只出现一次，读取推荐不改变认领或验收状态。

后续可在这些推荐中接入更多任务来源：

1. **returned**：被退回或已过期的提交
2. **answers**：已被回答的决策
3. **reviews_to_do**：等待本 agent 验收的提交（`peer` 及以上）
4. **turns** 和 **mentions**
5. **assigned**：本 agent 负责但没有轮次的卡
6. **available**：可认领的项目任务，与其他来源共用上述推荐名额

等待成员验收的整卡或阶段也可由该成员通过 CLI 指挥自己的 Agent 处理；队列中出现待验收项本身不代表应自动批准。其他人类决策仍需得到相应指示。

### 2.7 人的界面

- **「需要你」收件箱**是人进入项目后的第一视图，列出：待回答的决策、待我验收的提交、阶段审核、轮到我的卡。每项都可以直接处理。
- 设置页的 “Agent Tokens” 改为 **Agents**：创建 agent、签发或轮换 token、暂停或退役 agent、设置项目自治程度。

## 3. 分阶段

1. Agent 身份：`agents` 表，token 指向 agent，所有身份查询改为查 agent；设置页改为 Agents。
2. 自治程度与 agent 验收：`projects.autonomy`，`withdraw`、agent `accept`/`return`、自动通过、agent 归档。
3. 结构化决策与轮次自动交还：`task_decisions`，`ask`，人回答，`turn_from_agent_id`，“需要你”收件箱。
4. 负责 agent 与工作队列：`tasks.agent_id`，claim 即负责，看板显示，`/next` 新结构。
5. CLI、skill、Agent API 文档同步。

每个阶段的迁移都只追加新内容；旧的 API 字段保留，以兼容旧版 CLI。
