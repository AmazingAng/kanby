# Review before required pull requests merge

Manual submission and approval accept open or merged required PRs. An open PR
with a known head can serve as the delivery evidence. A closed unmerged or
unreachable required PR blocks the transition, including when it closes after
the initial read and before the write. Reference PRs do not participate.

Review remains bound to the submitted head, the designated reviewer and the
checklist. A new head invalidates a pending submission. Merging the reviewed
head does not invalidate it. GitHub-triggered submission still waits for all
required PRs to merge, so a partial merge does not notify the reviewer early.

Tests exercise the Agent and member API routes against migrated SQLite, a
concurrent close during submission and approval, and signed GitHub delivery.
Work in an isolated checkout using the existing Node toolchain and dependencies.
No new dependencies or migrations are needed.

## Verification

Spec approval: not obtained (autonomous run). The existing repository suite
was run in an isolated checkout with Node 22.22.1.

- `npm run gauntlet`: 23/23 layers, including the Worker build, SQLite-backed
  Agent and web APIs, CLI via loopback, types, lint, formatting, dependency
  audit, and the signed GitHub merge flow. The final shuffled suite passed
  471 tests. Mutation checks killed 173/173, including the Open PR allowance
  and the write-time guards for submission and approval.
- A focused coverage run of `tests/task-submissions.test.ts`,
  `tests/github-automation.test.ts`, `tests/task-commands.test.ts`, and
  `tests/task-lifecycle.test.ts` covered all 12 changed executable statements
  in `lib/task-submissions.ts`. The line gate rejected a negative control
  with one changed statement marked unexecuted.
- The first focused run on the old implementation failed five new expectations.
  The sandboxed full suite could not bind loopback sockets. The isolated run
  with loopback available completed. Production behavior was not exercised.
