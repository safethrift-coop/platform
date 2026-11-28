# T06 — Local Development Services

**FORMALLY ACCEPTED on 2026-11-28.** The project owner accepted T06 against
the original master-plan criteria. T01, its sole dependency, was formally
accepted on 2026-11-19. [Master plan](master-plan/Safethrift-T01-T53-Original-Master-Plan.txt#L30-L36) · [T01 acceptance](T01-repository-governance-acceptance.md)

The implementation and its initial acceptance evidence reached `main` through
[implementation PR #5](https://github.com/safethrift-coop/platform/pull/5) and
[documentation PR #6](https://github.com/safethrift-coop/platform/pull/6).
The November 28 runtime verification used commit `99939b23e57206088032a5ae986f38b0f972042d`
and established the following results.

- `npm run dev:services` exited 0. All three existing containers kept their IDs and start times and shared the `platform_default` network.
- PostgreSQL 16.13 became healthy after its container restarted. A fresh connection read the same committed marker from the maintenance database. The named volume `platform_postgres_data` remained mounted at `/var/lib/postgresql/data`, and cleanup removed the marker table.
- Redis 7.4.7 returned an authenticated `PONG`. MailHog served its UI with HTTP 200 and completed the SMTP probe without sending email.

The runtime evidence commit `ecc310167298f12656d1ccfb8be795047984db0c` is a
parent of the PR #7 merge commit on `main`, `2fbafb3a271465cb03a3a896f8ecde6d0bb52e89`.
[Runtime verification record](T06-development-services-acceptance.md#post-merge-runtime-verification-2026-11-28) · [Runtime evidence PR #7](https://github.com/safethrift-coop/platform/pull/7) · [Passing PR #7 CI check](https://github.com/safethrift-coop/platform/actions/runs/46165738308/job/141042741689)
