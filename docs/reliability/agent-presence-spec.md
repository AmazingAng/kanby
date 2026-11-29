# Agent activity and waits

Show each observed Agent session separately on its linked card. Claim and card status remain separate. An uninstrumented session and a session with stale activity must not be classified as working or idle. An explicit open wait remains visible even if its connection becomes stale.

Claude Code hooks report known activity, idle, and permission attention using event metadata only. Explicit human and external waits stay open across unrelated prompts and heartbeats. A reply closes only its matching human wait. An external completion closes only its matching external wait. Closing a Claude process does not invent human acceptance.

Reports count observed human and external waiting time separately, clipped to the report period. Completed, cancelled, and still-open waits contribute only their observed intervals. Keep human response latency and its provenance unchanged. Do not attribute a delay to the Agent session owner as a recipient or treat missing telemetry as idle time.

Verify with the existing integration database, simulated Claude hook inputs, coverage, mutations, and the release gate. Use the existing session journal and authentication. This is the autonomous specification for the workflow the user approved.
