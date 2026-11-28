# GitHub delivery pilot

Create the card in Kanby. If an Issue already exists in the connected repository, its verified activity can be associated with a Kanby card from **GitHub 动态**. In the card, the **GitHub Issue / PR** panel lists each link independently. Agents can put `Kanby-Task: xapi/KANBY-123` on its own line in a PR body. Use the project's actual URL slug.

To publish Issues from Kanby, give the GitHub App **Issues: Read and write**, approve the updated permission for the installation, and choose one connected repository under **Settings → GitHub → 自动创建 Issue 的仓库**. The first **开发中** handoff to a project member or Agent publishes the card title, number, and URL. An already linked Issue is reused. The GitHub Issue can be closed independently; Kanby keeps its own acceptance state.

The worker stores the publication request before calling GitHub. If GitHub may have created the Issue but the response was lost, the recovery job checks for the App's exact Issue marker and waits for the signed `issues.opened` event. The **待核对** count shows unresolved requests. A second create is never sent for those requests.

The GitHub App must subscribe to **Pull request review** as well as **Pull request**. The existing Pull requests read permission supports both subscriptions. In Kanby, choose one already connected repository under **Settings → GitHub → Review 与验收试点仓库**. GitHub reviewers and PR authors must have signed in to Kanby and joined the project before a handoff can reach them.

Use a disposable Issue and two linked PRs for the smoke test. Ask a project member for review, submit a request for changes and verify the turns in both members’ queues. Merge the PRs and verify that the first merge leaves the card open. Once all linked PRs are merged and a linked pilot PR has reached the default branch, the card enters the owner's **待验收** queue. The owner confirms acceptance in Kanby. Remove an abandoned PR link if it is no longer part of the delivery.

## Rollout

Migration `0021_github_delivery_pilot.sql` replaces the single-link primary key while preserving existing rows and recovering imported Issue links. Apply the entire file atomically, after backing up and verifying the target D1. In a temporary `drizzle` directory for an existing xAPI environment, include only explicitly pending migrations. Previous Kanby migrations may have used a different import ledger. Confirm the preview database is separate, start from schema 0020, apply 0021, and verify the import smoke test before preparing the production cutover.

Migration `0022_github_issue_publications.sql` adds the publication configuration and queue. Apply it after 0021 and before deploying code that publishes Issues. Publication starts disabled for every project.

For production, schedule a write pause and take the final snapshot before applying the migration. Activate the tested preview artifact right after the database change. The old Worker expects a single-column conflict key, so rolling back only the Worker would break association writes. Before new writes, restore the pre-migration database snapshot with the previous Worker if needed. Once the new code accepts writes, preserve the multiple links and use a forward fix. Keep the pilot disabled until the GitHub App event subscription and chosen repository are confirmed.
