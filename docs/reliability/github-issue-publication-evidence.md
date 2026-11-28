# GitHub Issue publication evidence

The user approved the first handoff to a developer or Agent as the trigger. The [executable specification](github-issue-publication-spec.md) was completed autonomously without separate spec approval.

- The signed webhook and D1-compatible integration tests verify selected-repository settings, rejection of the retired paste-URL input, one Issue per development handoff, scope of the installation token call, omission of private handoff notes, and GitHub closure leaving the Kanby card open. The recovery tests cover a concurrent claim, token failure, definite HTTP rejection, lost or wrong-repository responses, an app-authored webhook, and lookup after a restart.
- `KANBY_XAPI=1 KANBY_PUBLIC_ORIGIN=https://kanby.dev npm run gauntlet` passed 21/21 layers and 368 tests across 46 files in normal and shuffled order. The new publication module had 97.10% line, 95.89% statement, 100% function, and 86.15% branch coverage. The mutation gate killed 129/129 mutants. The production dependency audit found zero vulnerabilities.
- An initial run demonstrated the missing repository setting and acceptance of the retired URL input. A release run caught an unsafe test-string conversion. The final release check passed after the test was corrected.
- The preview source snapshot before adding this evidence file had SHA-256 `11d5ebfd4e83f8af516bb8f64a0451cd0f5afb3e7a31ae65e0913a4d7658ef05`. xAPI applied `0022_github_issue_publications.sql` to the preview D1 binding, SHA-256 `e4452642bb97ff97405f4e8bb889486743b1e411f49da27c3222e5c7d561865f`. GitHub readback showed the live Kanby App still had Issues read access. The tests used a GitHub transport double. Production Issue creation requires the permission and repository in the [rollout guide](../GITHUB_DELIVERY_PILOT.md).

## Agent-first follow-up

- The real Agent API test exposes two eligible repositories, rejects a third repository, requires a task claim, queues the repository the Agent selected, and refuses to change an already queued route. The signed webhook tests still cover duplicate and uncertain delivery. Handoff by itself does not make a GitHub write.
- The xAPI release gauntlet passed 21/21 layers, 369 tests across 46 files, and 129/129 mutants. The publication module reached 97.82% line, 95.95% statement, 100% function, and 87.01% branch coverage.
- The preview source SHA-256, before updating this evidence file, was `fe08c780201aa1a1a0e9201691b01f5ed4c32437e1e97b68e0bfa1411b507a00`. xAPI applied `0023_github_agent_issue_routing.sql` to preview, SHA-256 `c606219263970b96e7dd8fedd7b0d36f040383de9d5ec2eda2b8fde27525ac2b`. The live App still reported read-only Issues permissions, so creation was verified against a GitHub transport double.
