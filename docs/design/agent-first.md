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
- Agent 认领无人负责的卡时，自动成为负责 agent，并记一条 `task.agent_assigned` 事件。认领到期后负责关系仍在。
- 任一成员可在卡片详情里把卡交给本项目未退役的 agent，或取消负责 agent（`POST /api/task-agent`）。Agent 不能改派。
- Agent 退役时，它负责的卡变为无人负责（触发器）；暂停或委托人离开时保留，看板标注“已暂停”或“暂不可用”。
- 负责关系不改变卡片版本（`updated_at`），与轮次一样不会和打开的编辑器冲突。
- 看板卡片在没有有效认领时显示“<委托人> 的 <agent> 负责”，有认领时仍显示“已领取”和最新进度。
- 迁移时，现有认领（未上线、未归档）的 agent 成为负责 agent。

### 2.3 自治程度（`projects.autonomy`）

| 值           | 验收                                                                                                           | 归档                                   |
| ------------ | -------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `supervised` | 不自动通过；任一当前项目成员或其 Agent 可明确验收                                                              | 只有人                                 |
| `peer`       | 同 `supervised`；提交可以指定另一个 agent 作为验收人                                                           | agent 可以把未上线的卡归档为取消或重复 |
| `autonomous` | 同 `peer`；另外，当所有验收项都由 agent 或 CI 带证据勾选、所需 PR 都已合并、且没有人类验收项时，提交即自动通过 | 同 `peer`                              |

- 旧项目迁移后为 `supervised`，新项目默认 `peer`。
- **明确验收不受自治程度限制。** 任一当前项目成员都可以接管并决定一份待验收的交付（通过或退回），成员的 `task:write` Agent 以委托人的成员权限同样可以，包括提交它的那个 Agent。审计记录真实 Agent、所用凭证和委托人。自治程度只管两件事：系统是否自动通过，以及 Agent 能否归档。
- “是人让 Agent 验收的”服务端无法验证，因此不在代码里限制，而写进 Agent 的 skill：Agent 只在有人要求时验收；`supervised` 项目里只在用户明确指示时验收；没有用户对这份交付的明确指示，不验收自己提交的交付。
- 只有项目 owner 能修改自治程度。
- 人类验收项（`verifier = human`）始终需要人勾选，任何自治程度都不能绕过。

### 2.4 Agent 能做的新动作

- `withdraw`：撤回自己的待验收提交，卡片回到 `developing`，轮次回到自己。
- CLI `task approve`（所有自治程度）：明确批准当前整卡提交；加 `--review <id>` 只批准阶段。API `accept` / `return` 同样适用：委托人是当前项目成员即可，记录真实 Agent、凭证及委托人身份。
- `ask`：向人提出结构化决策，见 2.5。
- `archive`（`peer` 及以上）：把未上线的卡归档为 `cancelled` 或 `duplicate`，必须写理由。

### 2.5 人作为辅助：结构化决策（`task_decisions`）

```
task_decisions(id, project_id, task_id, asker_agent_id, target_user_id,
               question, options JSON, status 'open'|'answered'|'cancelled',
               answer, answered_by, created_at, answered_at)
```

- Agent `ask`（API `action: "ask"`，CLI `task ask`）：轮次交给目标成员（默认委托人），原因为 `awaiting_decision`，写入 `decision.asked` 事件并发通知。同一 agent 在同一张卡上的新问题会取消旧问题。卡片有待验收的交付时不能提问，需先撤回。
- 人在「需要你」收件箱里点选项或写一句话回答（`POST /api/task-decisions`），系统写入 `decision.answered` 事件，并**自动把轮次交还**给提问的 agent（原因 `developing`），问题和回答作为轮次备注。被询问的成员或项目 owner 可以回答。
- 人在卡片上评论也算回答：当轮次是 agent 以 `awaiting_decision` 或 `blocked` 交给这位成员的，评论会回答当前轮次绑定的待决策问题，并把轮次交还给那个 agent。追问或“先停一下”同样交还，由 agent 按内容理解；多一次来回的代价远小于没人察觉的卡住。网页与小程序也可以通过决策 ID 明确答复。另一个 Agent 无法替换当前决策，过期的评论或答复不能夺回更新的轮次。
- Agent 若已停用、退役或失去有效 token，轮次交还给它的委托人。卡片上线或归档时，未回答的问题自动取消。

### 2.6 `/next` 是 agent 的工作队列

当前 `kanby next` 给出 1 张推荐卡和最多 5 张备选。优先处理给 Agent 的轮次和 @，然后继续已认领的工作，再考虑可认领的卡。同档按截止日期、等待起点和卡片 ID 排序。每张卡只出现一次，读取推荐不改变认领或验收状态。

第 4 阶段已接入两个来源：`answer`（提问已被答复、轮次已交还，排在最前一档）和 `owned`（本 agent 负责、无人占用轮次的卡，与 `resume` 同档、先于 `claim`）。另一个可用 agent 负责的卡不再作为 `claim` 推荐。

原计划的来源现在都已接入，对应关系如下：

| 原计划来源                       | 现在的 `action`                                   |
| -------------------------------- | ------------------------------------------------- |
| returned（被退回的提交）         | `turn`：退回时轮次交还提交者，原因为 `developing` |
| answers（已被回答的决策）        | `answer`                                          |
| reviews_to_do（等本 agent 验收） | `review`                                          |
| turns、mentions                  | `turn`、`decision`、`mention`                     |
| assigned（本 agent 负责）        | `owned`                                           |
| available（可认领）              | `claim`                                           |

提交在等待验收期间过期时，轮次仍在验收人手里。提交者的队列里会出现 `resubmit`（最先处理的一档），网页「轮到我」和微信 /next 也会列出“交付已变化 · 待重新提交”；重新提交、通过或退回后自动消失。验收人也可以“按当前内容验收”（`--current-version`）或退回。

等待成员验收的整卡或阶段也可由该成员通过 CLI 指挥自己的 Agent 处理；队列中出现待验收项本身不代表应自动批准。其他人类决策仍需得到相应指示。

### 2.7 人的界面

- **「需要你」收件箱**是人进入项目后的第一视图，列出：待回答的决策、待我验收的提交、阶段审核、轮到我的卡。每项都可以直接处理。
- 设置页的 “Agent Tokens” 改为 **Agents**：创建 agent、签发或轮换 token、暂停或退役 agent、设置项目自治程度。

## 3. 分阶段

1. Agent 身份：`agents` 表，token 指向 agent，所有身份查询改为查 agent；设置页改为 Agents。
2. 自治程度与 agent 验收：`projects.autonomy`，`withdraw`、agent `accept`/`return`、自动通过、agent 归档。
3. 结构化决策与轮次自动交还：`task_decisions`，`ask`，人回答（收件箱或卡片决策区），轮次自动交还。
4. 负责 agent 与工作队列：`tasks.agent_id`，claim 即负责，看板显示，`/next` 新结构。
5. CLI、skill、Agent API 文档同步：`docs/AGENT_API.md` 补齐第 1–4 阶段；服务器在响应头 `Kanby-Cli-Version` 中给出 CLI 版本，旧 CLI 会提示更新；CLI 能显示过期交付的变化并按当前内容验收。

五个阶段均已完成（2026-12-09）。

每个阶段的迁移都只追加新内容；旧的 API 字段保留，以兼容旧版 CLI。
