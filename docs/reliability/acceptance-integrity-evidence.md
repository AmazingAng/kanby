# Acceptance integrity evidence

Spec approval was not obtained in this autonomous run. The supplied reviews drove the specification. An independent review of this patch was not performed.

The new Agent and Web regressions reproduced seven failures on the previous implementation. The suite verifies cross-column drag revisions, neighboring card isolation, and a competing write between lookup and the database batch. It also verifies human criteria protection, legacy checklist preservation during review, Agent note editing on shipped cards, required resubmission after return and reopening, and compatibility of the legacy handoff alias.

The migration case starts from schema 0032 with a quoted delivery snapshot and more recent evidence. Applying 0033 preserves the submitted proof and keeps the changed delivery stale. The four acceptance and migration suites passed 75 tests on Node v22.22.1 and v22.23.0. The latter used SQLite 3.51.3. The existing submission suite also passed before the fix on v22.23.0, so the quoted snapshot case explicitly exercises the representation reported in review.

Reproduce the checks with `npm run gauntlet` and the `sqlite-compatibility` CI job. Production D1 data, deployed Worker behavior and live provider delivery are outside these tests.
