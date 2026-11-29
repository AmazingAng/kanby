# Delivery verification evidence

The detailed specification was produced autonomously from the agreed P1 roadmap.

- The Agent and web routes exercise the same verifier rules. The reviewer can pass the first of two human checks and receives an incomplete-acceptance error until the second passes.
- Signed GitHub events exercise the exact workflow and current PR head, including a competing head update between the initial lookup and the database write. Older failures cannot override newer success.
- Mini API regression covers invalid evidence, missing evidence, a successful human check, and the legacy approval action.
- Metric tests pair approval with the original submission by ID and cover child tasks, invalid intervals, period boundaries, empty samples, and historical cards with no submission event.

Validation targets SQLite/D1-compatible migrations and synthetic provider events. Production migrations and a new WeChat package are separate release operations.

The full gauntlet passed all 22 layers, including 422 tests, 150 killed mutations, the production Worker build, and schedule verification.
