# Agent activity and waits evidence

The implementation followed the approved workflow outcome and an autonomous
[technical specification](agent-presence-spec.md). The release gate ran in the
existing clean `main` checkout with repository dependencies. The preview build
used a separate source copy without the checkout's `.env`.

| Behavior                                                | Verification                                                                                                                                               |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two Agents can have different states on one card        | Integration tests start concurrent sessions and read board and task detail projections.                                                                    |
| An explicit wait stays open until its matching response | API tests reject wrong request IDs and reject using human replies for external waits.                                                                      |
| Heartbeat cannot make stale work look active            | The test advances server time while keeping a supervisor heartbeat alive. A separate session stays visibly waiting with a stale signal.                    |
| The report clips waits to the selected period           | Journal replay tests cover a pre-period human wait, a cancelled wait and an external wait still open at cutoff.                                            |
| Claude hook data stays metadata-only                    | Real CLI subprocess tests exercise malformed, repeated, permission, stop and idle hook signals. The session history contains phases without hook payloads. |

`KANBY_XAPI=1 KANBY_PUBLIC_ORIGIN=https://kanby.dev npm run gauntlet` passed all 21
layers. There were 373 tests in both the normal and shuffled suite, 132 of 132
mutations killed, 100% session API and implementation line coverage, and zero
reported vulnerabilities in the production dependency audit.

The source fingerprint before this evidence file was
`282cdfc8d8d8c2955fb5e7741e8d5e24a2489e5910f7aa6b2581164b662b741a`.
Preview D1 applied `0024_agent_presence.sql` with SHA-256
`f5b97a533ab6b669d387fc46700822c2ba485e328ca0f254c64e9164cf311208`.

The real Claude desktop and WeChat runtime were outside this verification. The
adapter can miss telemetry when signals fail to reach the server. Permissions
reported by Claude are activity signals, while elapsed wait accounting requires
an explicit request. Legacy CLI wrappers could generate acceptance waits when
their client exited successfully. Those records retain their original history.
