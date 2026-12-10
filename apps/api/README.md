<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg" alt="Donate us"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow" alt="Follow us on Twitter"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Project setup

```bash
$ pnpm install
```

## Compile and run the project

```bash
# development
$ pnpm run start

# watch mode
$ pnpm run start:dev

# compiled API
$ pnpm run start:prod
```

## T28 PostgreSQL secrets and workload startup

Local development and test use `T28_SECRET_SOURCE=local` (the default) and a
`DATABASE_URL` in the process environment, `.env.local`, or `.env`. The local
API entry point retains the existing opt-in T36 and T38 behavior. AWS access
requires `T28_SECRET_SOURCE=aws` in the process environment and is limited to
development and staging in this slice.

Build once with `pnpm --filter @safethrift/api run build`. Run each managed
workload as a separate process with its own ECS task role and PostgreSQL login.

| Workload | Script | Exact resource setting | Secret name before the AWS-generated ARN suffix |
| --- | --- | --- | --- |
| API | `start:prod` | `T28_API_DATABASE_SECRET_ARN` | `safethrift/<environment>/api/postgresql` |
| T36 | `start:t36` | `T28_T36_DATABASE_SECRET_ARN` | `safethrift/<environment>/t36/postgresql` |
| T38 Stripe | `start:t38` | `T28_T38_DATABASE_SECRET_ARN` | `safethrift/<environment>/t38/stripe/postgresql` |
| T38 GoCardless | `start:t38` | `T28_T38_DATABASE_SECRET_ARN` | `safethrift/<environment>/t38/gocardless/postgresql` |

Each task supplies `NODE_ENV`, `AWS_REGION`, `T28_AWS_ACCOUNT_ID`, and only its
own complete Secrets Manager ARN, including the AWS-generated suffix. Use the
matching environment account and region. Each task role needs
`secretsmanager:GetSecretValue` on its exact ARN. ECS supplies
`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` for the task's temporary credentials.
The role belongs on `taskRoleArn`. The application checks the configured ARN
before retrieval, and AWS IAM enforces access. The secret is an `AWSCURRENT`
`SecretString` with the single field `connectionString`, containing the
workload's PostgreSQL URL with an explicit login and password. Encode reserved
characters in credentials as URL components. In managed mode the URL must use
the expected DNS name and `?sslmode=verify-full`, with the PostgreSQL
certificate trusted by Node (for example, through a deployment-managed
`NODE_EXTRA_CA_CERTS` bundle).

Supply `T28_DATABASE_BINDING` as separate, non-secret task configuration. Its
JSON fields are `environment` (`development` or `staging`), `workload` (`api`,
`t36`, or `t38`), `host`, `port` (integer), `database`, `login`, and `databaseId`
(UUID). Use four distinct logins in each environment and a distinct database
identity UUID for each environment database. Set `NODE_ENV` and
`T28_SECRET_SOURCE=aws` explicitly. Local mode is refused when ECS credential
configuration or a managed database binding is present. The secret URL must
match the independently configured endpoint, database and login.

Prisma and pg-boss verify each new PostgreSQL session before sending application
or queue queries. The checks compare `current_database()`, `session_user`,
`current_user`, the owner-maintained environment/workload/UUID marker, and the
session TLS state. T38 also checks the configured provider, sandbox environment,
and account against the login's database-owned scope. The client checks the
certificate chain and DNS name with TLS 1.2 or newer. Runtime roles can read their
own binding through the protected view. Use an endpoint that preserves the
authenticated PostgreSQL session identity and TLS checks.

- The managed API runs with T36 jobs, T38 webhook intake and savings simulation
  disabled. It still uses the existing JWT and Redis session configuration.
- The standalone T36 worker requires `T36_JOBS_ENABLED=true` and supports
  `disabled` or `simulate` delivery modes. Simulated SMS remains test-only.
- The standalone T38 worker requires `T38_WORKER_ENABLED=true`,
  `T38_WEBHOOKS_ENABLED=false`, `T38_ENVIRONMENT=test`, and
  `T38_WORKER_PROVIDER=stripe` or `T38_WORKER_PROVIDER=gocardless`. Set that
  provider's `T38_STRIPE_TEST_ACCOUNT_ID` or `T38_GOCARDLESS_TEST_ACCOUNT_ID`.
  Each worker uses its own provider-specific login, exact secret ARN, and queue
  schema. Local fixture mode can still process both providers with `t38_jobs`.

A failed managed read or database connection exits before readiness. Startup
emits structured `t28.secret_retrieval` and `t28.startup_failure` events with
workload, environment, a timestamp and a fixed outcome or reason. Successful
retrieval also includes a hash of the version identifier for correlation.
Database credentials are resolved once at startup in this slice. The deployed
IAM and PostgreSQL grants, refresh and revocation behavior, and append-only
audit retention still require verification. Cryptographic and provider secrets
depend on their dedicated workload boundaries and the decisions in the
[T28 governance register](../../docs/T28-secrets-manager-governance.md).

### PostgreSQL identity and roles

On a dedicated development or staging database, install the Prisma schema as
the application owner and the pinned pg-boss schemas as their respective
queue owners. Use `jobs:migrate` for `t36_jobs` and
`T38_WORKER_PROVIDER=stripe pnpm --filter @safethrift/api payments:jobs:migrate`
for `t38_jobs_stripe`. Repeat with `T38_WORKER_PROVIDER=gocardless` for
`t38_jobs_gocardless`. Each owner installation uses its own explicit
`DATABASE_URL`.

The cluster administrator must restrict `CONNECT` on every other database
that accepts connections, including administrative and template databases.
PostgreSQL grants `CONNECT` to `PUBLIC` by default. Remove that grant on each
other database and grant access explicitly to its authorized logins. Each
environment uses its own four runtime logins. The installer refuses to proceed
if any of them can connect to another database on the cluster. It changes ACLs
only in the target database.

Provision new or restored databases with connections disabled until their
`CONNECT` ACLs are restricted. Keep the same restrictions when databases are
created, restored or reopened, and restrict database access in the cluster's
connection rules or managed equivalent. A target-database installation cannot
enforce future ACL changes or control other clusters. Use a cluster where its
administrator can meet these restrictions before enabling the managed workloads.

Run [database-identity.sql](../../packages/prisma/t28/database-identity.sql)
through `psql -X` from an authorized PostgreSQL superuser session. It applies
[workload-access.sql](../../packages/prisma/t28/workload-access.sql) in the same
transaction. Supply the following `-v name=value` variables as reviewed operator
inputs.

| Inputs | Required values |
| --- | --- |
| `t28_database`, `t28_environment`, `t28_database_id` | Connected database name, deployment environment, and independently recorded UUID |
| `t28_api_role`, `t28_t36_role`, `t28_t38_stripe_role`, `t28_t38_gocardless_role` | Four distinct restricted logins without role memberships or object ownership |
| `t28_stripe_account`, `t28_gocardless_account` | Reviewed provider sandbox account IDs |
| `t28_identity_owner`, `t28_lock_owner` | Distinct dedicated `NOLOGIN` roles without membership edges |
| `t28_app_owner` | Owner of the protected Prisma tables |
| `t28_t36_queue_owner`, `t28_t38_stripe_queue_owner`, `t28_t38_gocardless_queue_owner` | Distinct owners of their respective pinned queue schemas and objects |

Supply `t28_recovery_owner` as a separate `NOLOGIN` role without membership
edges. It owns the recovery ledger and its allocator.

The installer reconciles database and workload-schema ACLs for `PUBLIC` and the
known runtime logins. It refuses unexpected effective access to auxiliary
schemas, positive default grants, unexpected object ownership, and views,
foreign tables, elevated routines or unreviewed triggers in workload schemas.
Keep auxiliary schemas private to their owners. Review trusted extensions,
administrative roles and maintenance logins separately. The installer needs
superuser authority to assume the dedicated owners without membership, read the
server configuration and audit forced-RLS history. Keep that credential out of
runtime workloads and use it only for the reviewed installation. Reinstall
with the same database UUID and login-to-scope bindings. The installer
replaces its managed policies and identity objects in one transaction and
rejects unexpected dependencies. Schedule this while runtime workers are
stopped so the installer can acquire its DDL locks.

T38 integrity checks require standalone evidence tables, the validated scoped
foreign keys, observation uniqueness indexes, and the reviewed trigger definitions.
Run with the server default `session_replication_role = origin`, without an
installer-session override of that setting. The installer rejects unsafe
server and startup settings and effective runtime parameter grants. Each
managed database connection also requires `origin` before pool checkout.
Reinstallation verifies the existing guards and the new catalog before commit.

The identity owner controls the database marker, login-to-scope mappings, and
views. The views reject a copied marker when the stored and connected database
names differ. When restoring the same environment, retain its approved
database name and UUID and validate access against its existing binding.
For an environment clone, create the destination with a fresh UUID and its own
reviewed logins and bindings. Restore only approved application data into that
destination. Keep the source identity schema, queue state, and ACLs out of that
restore. A physical copy carries the source marker. Keep it disconnected from
runtime networks until the destination bindings and ACLs are installed. A
same-name copy with stale deployment configuration can present the source
identity. Keep the expected destination UUID in deployment configuration
independently of the database backup.

T36 renewals lock the member row before checking status and expiry and claiming
a reminder. The lock serializes the decision with concurrent member changes and
the expiry recorder, which locks the same row. PostgreSQL requires an UPDATE
privilege on at least one column for `SELECT … FOR UPDATE`. The lock owner has
`SELECT (member_id)` and `UPDATE (updated_at)` for its fixed, parameterized
function and `USAGE` on `public`. The installer verifies the owner privileges
and the EXECUTE ACL. T36 can execute the function inside its transaction and
has no member UPDATE privilege. The call sets a 2-second lock timeout and
10-second statement and idle-in-transaction limits for the transaction.
Prisma bounds the transaction at 10 seconds. Commit or rollback releases the
lock. T36's member reads project the ID, email, first name and eligibility
fields required for managed reminders. The local SMS projection is test-only.

### Queue maintenance

Worker roles own no schema objects. Normal pg-boss scheduling, job claims,
heartbeats, retries, dead-letter routing, cleanup and queue monitoring remain
enabled. Startup creates ordinary, unpartitioned queue metadata in the
preinstalled schema. Runtime migration and reindexing are disabled. T38 sends
sanitized `t28.queue_signal` error and warning events to stderr.

Use a separate scheduler or operator process with the queue owner's PostgreSQL
login, or with an approved login granted `CONNECT` and permission to `SET ROLE`
to that queue owner. Supply its credential as `T28_MAINTENANCE_DATABASE_URL`
using a trusted DNS endpoint and `?sslmode=verify-full`. Supply
`T28_MAINTENANCE_BINDING` separately with `environment`, `host`, `port`,
`database`, `databaseId`, `login`, and `owner`. Provide the Node trust bundle
and keep both the credential and the owner role out of runtime tasks. The
command checks the authenticated login, effective owner, schema ownership,
database name, UUID, environment, TLS state, and pg-boss schema version before
work. It uses one verified session for the checks and the maintenance.

Run these commands from the repository root.

```sh
node apps/api/scripts/t28-queue-maintenance.mjs archive
node apps/api/scripts/t28-queue-maintenance.mjs freshness
```

Schedule the T36 archive every five minutes. Monitor exit status and structured
`t28.queue_maintenance` records. Run the freshness check independently every
five minutes. It fails if any registered queue lacks a snapshot from the last
15 minutes. The [archive SQL](../../packages/prisma/t28/t36-queue-statistics.sql)
serializes concurrent runs and creates today's and tomorrow's UTC partitions
in the verified transaction. It drops partitions strictly older than seven
days before the current UTC date. After a missed run, verify the target and
rerun `archive` followed by `freshness`. Missed samples remain missing. Monitor
worker supervision separately because a fresh snapshot can contain stale
cached counts. The scheduler, its login, log routing and alerts require
external configuration.

Leaving native persisted statistics off is acceptable for this sandbox slice.
Supervision still refreshes cached queue gauges. The T36 owner archive
preserves gauges and histograms without native throughput deltas. T38 has
cached gauges and error/warning signals, with no historical archive. Review
throughput and T38 history requirements before relying on these queues for
operational service levels.

For reindexing, select `t36_jobs`, `t38_jobs_stripe`, or
`t38_jobs_gocardless` and use the corresponding verified owner binding.

```sh
node apps/api/scripts/t28-queue-maintenance.mjs reindex-plan t36_jobs
node apps/api/scripts/t28-queue-maintenance.mjs reindex t36_jobs
```

Review the plan and run one owner reindex at a time per schema. The commands come
from pg-boss 12.38.0 `getReindexCommands()`, including concurrent rebuilds and
cleanup of invalid rebuild leftovers when applicable. The execution command
rechecks identity, regenerates the plan and runs it outside a transaction.
`--force` explicitly includes eligible indexes without a bloat threshold.
After an interruption, inspect the fresh plan and retry the remaining work.
Failure output contains a reason and, for PostgreSQL errors, a SQLSTATE.

### T38 sandbox and future intake

Each standalone payment worker loads only the processing module. The managed
API serves neither payment webhook route. PostgreSQL enables and forces RLS on
deliveries, events, payment observations and mandate observations. A restrictive
policy matches the row's provider, sandbox environment and account against the
protected binding for `session_user`. This applies to visible rows and to
proposed insert or update rows. Each worker can read its existing events and
observations, change event processing metadata, and append observations.
Delivery intake, new event rows, scope changes, observation updates/deletes,
financial tables and other workload queues are denied. The application also
checks the scope during recovery and processing.

Database triggers validate new observations against the queued parent event.
A deferred trigger requires the observation and quarantine transition to
commit together, with matching transaction timestamps from PostgreSQL.
Quarantine requires a serializable transaction. The database checks the
reason against the observed facts for that resource and scope. When a new
observation establishes a conflict, it checks at commit that every affected
quarantined event carries the conflicting classification. Event identity and
stored evidence are immutable.

For managed recovery, PostgreSQL issues the job ID and inserts the job,
generation, and event update in one transaction. The dedicated owner records
the attempt in `t28_recovery.attempts` under forced RLS. Runtime roles have
no direct ledger or queue identity registry access. The queue guards protect
reserved IDs in both provider schemas and consume a single authorization for
each allocator insertion. Managed processing requires a matching issued ID
and locks its active queue row. Queue cleanup leaves the reservation and
attempt history in place, and recovery is capped at three generations.

The pinned pg-boss failure and expiry paths delete a row and try to insert it
again with the same ID. In the managed provider queues, that insertion is
skipped for reserved IDs. Recovery can allocate a fresh generation when the
row becomes absent. Ordinary jobs retain pg-boss retries and dead-letter
handling. A managed recovery generation may be delivered more than once
while its original row exists. A deleted row cannot be recreated.

Managed recovery waits while the previous job row exists, regardless of its
status. Once it is absent, recovery can allocate the next generation or send
an event with three consumed generations to review. The provider runtime can
still remove its own queue rows. Trusted terminal outcomes would require a
separate principal with an independently authenticated source of lifecycle
events and a protected outcome record.

The installer audits historical data before commit. A known initial job ID
can be reserved as generation zero. Its ledger timestamp records registration,
and existing evidence timestamps are preserved. Pre-upgrade IDs stay reserved.
Any physical rows already present for those IDs have unverified provenance and
are ineligible for managed processing. Recovery can proceed after normal
queue removal, subject to the existing generation cap. Existing recoveries without
durable history and incompatible evidence or event states fail the upgrade
with affected event IDs. Reconcile those records against authoritative history
in a separately approved process before retrying.

Future managed intake requires separately approved HTTP workloads with their
own provider-scoped task roles, database logins and exact verification secret ARNs. Intake
will verify the signed raw request and provider account/environment before
persisting normalized evidence and enqueueing an event in the same transaction.
Review the intake RLS policies and scope bindings, delivery and event ACLs and
limited enqueue operations for the matching provider queue. The processing worker continues to receive event identifiers
through its queue. The evidence pipeline has no settlement or ledger authority.
Seeded events demonstrate sandbox processing only. A separately authorized
provider test is required for live intake evidence.

## Run tests

Build the API and run `pnpm --filter @safethrift/api test:t28-workloads` with
PostgreSQL server/client tools and OpenSSL available. The suite creates a fresh
loopback-only cluster, installs its own fixture roles and schemas, and uses
test TLS certificates and mocked AWS and Redis responses for startup. It
exercises real PostgreSQL ACLs and pooled identity checks. Effective AWS
permissions require tests under the deployed task roles.

```bash
# unit tests
$ pnpm run test

# e2e tests
$ pnpm run test:e2e

# isolated T24 synthetic KYC acceptance
$ pnpm run test:e2e:t24

# test coverage
$ pnpm run test:cov
```

The ordinary e2e command uses the explicit local test database and Redis
configuration supplied by CI. The T24 PostgreSQL suite requires a separate Linux
network and filesystem namespace, so it is discovered by `test/jest-t24-e2e.cjs`
and run through the existing `test/t24-harness-security.sh --acceptance` harness.
Install `bubblewrap`, `iproute2`, and PostgreSQL 16 before running
`pnpm --filter @safethrift/api test:e2e:t24`. The harness creates and cleans up its
own disposable databases and credentials; it rejects externally supplied
`DATABASE_URL`, `T24_TEST_DATABASE_URL`, or `PG*` configuration. CI runs both
commands as required checks.

Ubuntu 24.04's AppArmor user-namespace policy can prevent Bubblewrap from
configuring its isolated loopback interface (`Failed RTM_NEWADDR: Operation not
permitted`). The T24 CI step temporarily allows unprivileged user namespaces on
the disposable runner and restores the original policy when the step exits,
including on failure. The harness continues to enforce its network, filesystem,
database identity, and limited-role checks.

## Deployment

When you're ready to deploy your NestJS application to production, there are some key steps you can take to ensure it runs as efficiently as possible. Check out the [deployment documentation](https://docs.nestjs.com/deployment) for more information.

If you are looking for a cloud-based platform to deploy your NestJS application, check out [Mau](https://mau.nestjs.com), our official platform for deploying NestJS applications on AWS. Mau makes deployment straightforward and fast, requiring just a few simple steps:

```bash
$ pnpm install -g @nestjs/mau
$ mau deploy
```

With Mau, you can deploy your application in just a few clicks, allowing you to focus on building features rather than managing infrastructure.

## Resources

Check out a few resources that may come in handy when working with NestJS:

- Visit the [NestJS Documentation](https://docs.nestjs.com) to learn more about the framework.
- For questions and support, please visit our [Discord channel](https://discord.gg/G7Qnnhy).
- To dive deeper and get more hands-on experience, check out our official video [courses](https://courses.nestjs.com/).
- Deploy your application to AWS with the help of [NestJS Mau](https://mau.nestjs.com) in just a few clicks.
- Visualize your application graph and interact with the NestJS application in real-time using [NestJS Devtools](https://devtools.nestjs.com).
- Need help with your project (part-time to full-time)? Check out our official [enterprise support](https://enterprise.nestjs.com).
- To stay in the loop and get updates, follow us on [X](https://x.com/nestframework) and [LinkedIn](https://linkedin.com/company/nestjs).
- Looking for a job, or have a job to offer? Check out our official [Jobs board](https://jobs.nestjs.com).

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://twitter.com/kammysliwiec)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](https://github.com/nestjs/nest/blob/master/LICENSE).
