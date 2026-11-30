# GitHub history and pull request identity

Project history carries the head repository ID, commit SHA and source timestamp returned by GitHub. Only a confirmed same-repository pull request is eligible for automatic Kanby linking. A deleted or inaccessible head repository cannot supply that confirmation. History can fill an unknown head for a previously linked PR, including a history entry that was already imported. A known or newer observation wins over old history.

This patch exercises the project backfill through the GitHub REST response boundary and D1. Older PRs beyond the bounded history response need a targeted refresh. Links already created by old recovery are retained for human inspection because the persisted data does not establish that they were unintended.
