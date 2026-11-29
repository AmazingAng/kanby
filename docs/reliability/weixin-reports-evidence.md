# WeChat reports evidence

Spec approval was not obtained (autonomous run). The technical scope and expected behavior are recorded in the [specification](weixin-reports-spec.md).

| Behavior                                                   | Evidence                                                                                                                                                                                |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full average for waits resolved in the selected period     | Session API tests cover human and external replies, cancelled and open waits, and two samples with one starting before the period. The full-elapsed mutation was killed.                |
| Personal opt-in and date selection                         | D1 integration tests cover login, same-origin mutation, independent report toggles, 09:00 Asia/Shanghai, and complete dates for yesterday and seven days.                               |
| One delivery attempt per recipient, project and local date | Concurrent ticks, preference changes, live membership removal and provider failure run against migrated D1. Duplicate-day and removed-member mutations were killed.                     |
| Signed scheduling                                          | Integration tests drive the recovery route with a valid and an invalid HMAC. An unsigned preview tick returned 403. Preview subscription GET and PUT rejected unauthenticated requests. |

The xAPI release gauntlet passed 21 layers, 376 tests in normal and shuffled order, and 135 mutation checks. The production dependency audit reported zero vulnerabilities. Source fingerprint `e864adf4302532e8f5ba9d5b5cb7d5ea5c6a9a87e6a00d2822ae4a71194de1b8` excludes this evidence file.

xAPI applied migration `0025_weixin_report_preferences.sql` to the preview DB and activated deployment `44df9e0e-91f4-40fb-baa9-e81d8a19e413`. Preview `/demo` returned 200 and its scheduled tick remained paused. The integration suite used a WeChat transport double. A delivery attempt may be recorded as failed or awaiting confirmation when the provider result is ambiguous.
