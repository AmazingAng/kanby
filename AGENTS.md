# Kanby collaboration preferences

- Every change to `main` goes through a GitHub pull request, including documentation and small fixes. Never commit or push directly to `main`.
- Fetch the latest `origin/main` and create a topic branch from it. Include only changes belonging to the current request. Preserve unrelated work and use an isolated worktree when necessary.
- Run the appropriate checks, commit on the topic branch, push that branch to `origin`, and open a PR targeting `main`. Include a summary and the checks run.
- Once checks pass and required reviews are satisfied, merge through GitHub without asking for routine confirmation. If the user asks to review before merging, leave the PR open. Never force-push or bypass failing checks or branch protections.
- Report the PR link and its status. After merging, include the resulting commit on `origin/main`.
