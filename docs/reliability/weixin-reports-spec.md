# Average wait and WeChat reports

- Wait averages use the full elapsed time of explicit waits resolved during the selected period. Human replies and external unblocks have separate counts and averages. Cancelled and pending waits keep their existing totals and do not enter the averages. An empty sample has a null average.
- A signed-in project member can subscribe their own active WeChat binding to yesterday's report, the rolling seven-day report, or both. Delivery starts at 09:00 Asia/Shanghai using the existing Worker tick and iLink transport. Reports use completed local dates and project summaries.
- The sender rechecks live membership, binding and preferences when claiming a day's message. A concurrent or replayed tick must reserve a recipient and day only once. Record delivery failures without retrying an ambiguous send or cancelling future days.
- Verify period boundaries, authenticated preferences, the signed scheduled path and concurrent delivery using migrated D1 and a transport double. Use the existing checkout, tooling and release checks.
