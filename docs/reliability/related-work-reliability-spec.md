# 关联工作可靠性修复

2026-12-16，Tier 3。基于已合并的 #59，不更改历史卡或生产服务。自主执行。

1. 从同一张卡报告 Bug，网页沿用同一份草稿的提交键。模拟响应丢失、并发和失败重试，只有一个新卡、一条创建活动、一条关系和一个初始轮次。同一用户在同一项目用同一键改内容应冲突。其他用户独立。提交失败可恢复，不要求旧客户端传键。
2. 同一张卡的 Bug 与改进草稿在展开、收起和查询关联之间分别保留，提交成功仅清除对应草稿。未保存草稿不持久化到磁盘。
3. Agent 用同一键重复执行相同的 classify 命令可重放，不能覆盖后续分类或产生重复活动。更换意图报冲突，保留带 expected 的旧接口和原子写入检查。
4. 子卡指向外部 Bug 的 fixes 只提供背景，不能单独计入待修复。相关或被修复方向有任意一条符合条件即可计入，同一卡只算一次。已交付、归档以及当前功能内部的子卡不计入外部待办。
5. 网页、Agent 与 CLI 共用质量统计。父卡能读到一层子卡关联的外部工作、来源及方向。摘要最多 24 张，计数覆盖全部有效关联，不递归遍历。保持 320 字和 3 个 PR 的上限。
6. 复查 Claude 的 #59。反向新增和删除准确指向修复卡，并保留原关系及活动，正常方向仍可解除。

复用当前依赖和数据库，在 codex/related-work-reliability 分支提交，经 GitHub PR 合并。变更范围为 app/api、lib、components、packages/cli、skills/kanby、docs、tests 和 tools/mutants.mjs。复用 npm run gauntlet 的 coverage 与 dist。通过本机 Chromium、CLI 子进程与 SQLite 检查重放、并发、授权、失败回滚、未保存数据及统计偏差。结果保存到 docs/reliability/related-work-reliability-evidence.md。
