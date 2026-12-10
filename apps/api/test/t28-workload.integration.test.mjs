import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setDefaultResultOrder } from 'node:dns';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import {
  loopbackPort,
  postgresFixture,
  workloads,
} from './fixtures/t28-postgres.mjs';
import { resolveDatabaseConnection } from '../dist/core/database/database-connection.js';
import { PrismaService } from '../dist/core/database/prisma.service.js';
import { JobsService, QUEUES } from '../dist/core/jobs/jobs.service.js';
import {
  lockReminderMember,
  MembershipExpiryService,
} from '../dist/modules/reminders/membership-expiry.service.js';
import { RenewalScanService } from '../dist/modules/reminders/renewal-scan.service.js';
import { RemindersService } from '../dist/modules/reminders/reminders.service.js';
import { ReminderDeliveryService } from '../dist/modules/reminders/reminder-delivery.service.js';
import { PaymentJobsService } from '../dist/modules/payment-webhooks/payment-jobs.service.js';
import { PaymentWebhooksService } from '../dist/modules/payment-webhooks/payment-webhooks.service.js';

setDefaultResultOrder('ipv4first');
const exec = promisify(execFile);
const appDirectory = fileURLToPath(new URL('../', import.meta.url));
const mockPath = fileURLToPath(
  new URL('./fixtures/t28-startup-mocks.cjs', import.meta.url),
);
const logger = { info() {}, warn() {}, error() {} };
let fixture;

function taskEnvironment(
  profile,
  {
    binding = profile.binding,
    url = profile.url,
    certificate = true,
    accountScope = profile.accountScope,
  } = {},
) {
  const { environment, workload } = profile.binding;
  const account =
    environment === 'development' ? '111111111111' : '222222222222';
  const arn =
    'arn:aws:secretsmanager:eu-west-2:' +
    account +
    ':secret:safethrift/' +
    environment +
    '/' +
    (profile.provider ? workload + '/' + profile.provider : workload) +
    '/postgresql-Ab12Cd';
  return {
    PATH: process.env.PATH,
    NODE_ENV: environment,
    NODE_OPTIONS: '--dns-result-order=ipv4first',
    ...(certificate && { NODE_EXTRA_CA_CERTS: fixture.certificate }),
    AWS_REGION: 'eu-west-2',
    T28_AWS_ACCOUNT_ID: account,
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/t28-fixture-only',
    T28_SECRET_SOURCE: 'aws',
    ['T28_' + workload.toUpperCase() + '_DATABASE_SECRET_ARN']: arn,
    T28_DATABASE_BINDING: JSON.stringify(binding),
    T28_TEST_SECRET_URL: url,
    REDIS_HOST: 'localhost',
    REDIS_PORT: '6379',
    REDIS_PASSWORD: 'fixture-only',
    JWT_SECRET: 'synthetic-jwt-secret-for-t28-startup-test-only',
    T36_JOBS_ENABLED: String(workload === 't36'),
    T36_EMAIL_MODE: 'simulate',
    T38_WORKER_ENABLED: String(workload === 't38'),
    ...(profile.provider && { T38_WORKER_PROVIDER: profile.provider }),
    T38_WEBHOOKS_ENABLED: 'false',
    T38_ENVIRONMENT: 'test',
    ...(profile.provider && {
      ['T38_' + profile.provider.toUpperCase() + '_TEST_ACCOUNT_ID']:
        accountScope,
    }),
  };
}

async function runMaintenance(
  args,
  profile = fixture.maintenance.development,
  expectedFailure,
) {
  const env = {
    PATH: process.env.PATH,
    NODE_EXTRA_CA_CERTS: fixture.certificate,
    T28_MAINTENANCE_BINDING: JSON.stringify(profile.binding),
    T28_MAINTENANCE_DATABASE_URL: profile.url,
  };
  const result = await exec(
    process.execPath,
    [
      '--dns-result-order=ipv4first',
      'scripts/t28-queue-maintenance.mjs',
      ...args,
    ],
    { cwd: appDirectory, env },
  ).catch((error) => error);
  const output = result.stdout + result.stderr;
  assert.ok(
    !output.includes(profile.url),
    'Maintenance printed a database URL',
  );
  assert.ok(
    !output.includes(new URL(profile.url).password),
    'Maintenance printed a password',
  );
  const event = JSON.parse(output);
  assert.equal(event.event, 't28.queue_maintenance');
  if (expectedFailure) {
    assert.equal(result.code, 1);
    assert.equal(event.outcome, 'failure');
    assert.equal(event.reason, expectedFailure);
  } else {
    assert.equal(result.code, undefined, output);
    assert.equal(event.outcome, 'success');
  }
  return event;
}

async function until(check, message, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(message);
}

async function runTask(profile, fault, expectedFailure, whileReady) {
  const { workload } = profile.binding;
  const environment = taskEnvironment(profile, fault);
  if (fault?.localFallback) {
    delete environment.T28_SECRET_SOURCE;
    delete environment.T28_DATABASE_BINDING;
    delete environment.T28_API_DATABASE_SECRET_ARN;
    environment.DATABASE_URL = profile.url;
  }
  const port = workload === 'api' ? await loopbackPort() : undefined;
  if (port) environment.PORT = String(port);
  const entry =
    workload === 'api' ? ['dist/main.js'] : ['dist/worker.js', workload];
  const ready =
    workload === 'api'
      ? 'Safethrift API running'
      : 'Safethrift ' + workload + ' worker ready';
  const child = spawn(process.execPath, ['--require', mockPath, ...entry], {
    cwd: appDirectory,
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let failure;
  let closed = false;
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    output += chunk.toString();
  });
  child.on('error', () => {
    failure = 'spawn_failed';
  });
  child.on('close', () => {
    closed = true;
  });
  try {
    await until(
      () => output.includes(ready) || closed || failure,
      'Task did not start or exit',
    );
    assert.ok(
      !output.includes(environment.T28_TEST_SECRET_URL),
      'Task logged a PostgreSQL URL',
    );
    assert.ok(
      !output.includes(new URL(environment.T28_TEST_SECRET_URL).password),
      'Task logged a PostgreSQL password',
    );
    if (expectedFailure) {
      assert.equal(child.exitCode, 1);
      assert.ok(!output.includes(ready));
      assert.ok(
        output.includes('"reason":"' + expectedFailure + '"'),
        'Expected a sanitized startup reason',
      );
    } else {
      assert.ok(output.includes(ready), 'Expected task readiness');
      if (port) {
        const origin = 'http://127.0.0.1:' + port;
        assert.equal((await fetch(origin + '/health')).status, 200);
        for (const provider of ['stripe', 'gocardless']) {
          assert.equal(
            (
              await fetch(origin + '/api/v1/webhooks/' + provider, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{}',
              })
            ).status,
            404,
          );
        }
      }
      await whileReady?.(() => output);
      assert.ok(
        !output.includes(environment.T28_TEST_SECRET_URL) &&
          !output.includes(new URL(environment.T28_TEST_SECRET_URL).password),
        'Ready task logged a PostgreSQL credential',
      );
    }
  } finally {
    if (
      child.exitCode === null &&
      child.signalCode === null &&
      child.kill('SIGTERM')
    ) {
      try {
        await until(() => closed, 'Task shutdown timed out', 5000);
      } finally {
        if (!closed) child.kill('SIGKILL');
      }
    }
  }
}

async function managedOptions(profile, fault) {
  const env = taskEnvironment(profile, fault);
  const send = SecretsManagerClient.prototype.send;
  SecretsManagerClient.prototype.send = async (command) => ({
    ARN: command.input.SecretId,
    VersionId: 't28-fixture',
    SecretString: JSON.stringify({ connectionString: env.T28_TEST_SECRET_URL }),
  });
  try {
    const options = await resolveDatabaseConnection(
      profile.binding.workload,
      env,
    );
    return { ...options, ssl: { ...options.ssl, ca: fixture.ca } };
  } finally {
    SecretsManagerClient.prototype.send = send;
  }
}

async function withEnvironment(settings, run) {
  const previous = Object.fromEntries(
    Object.keys(settings).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, settings);
  try {
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function seedReminder(db) {
  const reference = randomUUID();
  const member = await db.member.create({
    data: {
      membershipNumber: reference,
      email: reference + '@example.invalid',
      firstName: 'Fixture',
      lastName: 'Member',
      dateOfBirth: new Date('1990-01-01'),
      phoneNumber: '0000',
      addressLine1: 'Fixture',
      city: 'Fixture',
      postcode: 'TEST',
      passwordHash: 'synthetic-value',
      membershipStatus: 'active',
      emailVerified: true,
    },
    select: { id: true },
  });
  const now = new Date();
  const date = (offset) =>
    new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + offset,
      ),
    );
  await db.membershipExpiryRecord.create({
    data: {
      memberId: member.id,
      expiresOn: date(7),
      sourceReference: 'fixture',
      authorityReference: 'fixture',
    },
  });
  const account = await db.memberAccount.create({
    data: {
      memberId: member.id,
      accountType: 'loan',
      accountNumber: reference,
    },
  });
  const application = await db.loanApplication.create({
    data: {
      memberId: member.id,
      requestedAmount: '100',
      loanPurpose: 'Fixture',
      requestedTermMonths: 2,
    },
  });
  const loan = await db.loan.create({
    data: {
      memberId: member.id,
      applicationId: application.id,
      loanAccountId: account.id,
      principalAmount: '100',
      termMonths: 2,
      installmentAmount: '50',
      maturityDate: date(60),
      loanStatus: 'active',
      disbursementDate: date(-2),
    },
  });
  await db.repaymentSchedule.create({
    data: {
      loanId: loan.id,
      installmentNumber: 1,
      dueDate: date(-1),
      principalDue: '50',
      totalDue: '50',
      status: 'due',
    },
  });
  return member.id;
}

describe(
  'T28 managed workload security with disposable PostgreSQL',
  { timeout: 300000 },
  () => {
    before(async () => {
      fixture = await postgresFixture();
    });
    after(async () => {
      await fixture?.stop();
    });

    for (const environment of ['development', 'staging']) {
      for (const identity of workloads) {
        it(
          environment +
            ' ' +
            identity +
            ' accepts its binding and rejects both other identities',
          async () => {
            const profile = fixture.profiles[environment][identity];
            await runTask(profile);
            const peer =
              fixture.profiles[environment][identity === 'api' ? 't36' : 'api'];
            const other =
              fixture.profiles[
                environment === 'development' ? 'staging' : 'development'
              ][identity];
            await runTask(
              profile,
              { url: peer.url },
              'database_secret_target_mismatch',
            );
            await runTask(
              profile,
              {
                url: peer.url,
                binding: { ...profile.binding, login: peer.binding.login },
              },
              'database_connection_failed',
            );
            await runTask(
              profile,
              {
                url: other.url,
                binding: { ...other.binding, environment },
              },
              'database_connection_failed',
            );
          },
        );
      }
    }

    it('requires verify-full, a trusted certificate and the expected database marker', async () => {
      const profile = fixture.profiles.development.api;
      await runTask(
        profile,
        { url: profile.url.replace('verify-full', 'disable') },
        'database_tls_required',
      );
      await runTask(
        profile,
        { certificate: false },
        'database_connection_failed',
      );
      await runTask(
        profile,
        {
          binding: { ...profile.binding, databaseId: randomUUID() },
        },
        'database_connection_failed',
      );
      await runTask(
        profile,
        { localFallback: true },
        'secret_source_not_allowed',
      );
    });

    it('fails closed when a payment worker has the wrong provider login or account scope', async () => {
      const { t38_stripe: stripe, t38_gocardless: goCardless } =
        fixture.profiles.development;
      await runTask(
        stripe,
        {
          url: goCardless.url,
          binding: { ...stripe.binding, login: goCardless.binding.login },
        },
        'database_connection_failed',
      );
      await runTask(
        stripe,
        { accountScope: 'acct_other' },
        'database_connection_failed',
      );
      await runTask(
        goCardless,
        { accountScope: 'ORother' },
        'database_connection_failed',
      );
    });

    it('rejects an incorrect database marker in both pg-boss pools before accessing queues', async () => {
      for (const identity of ['t36', 't38_stripe', 't38_gocardless']) {
        const profile = fixture.profiles.development[identity];
        const options = await managedOptions(profile, {
          binding: { ...profile.binding, databaseId: randomUUID() },
        });
        const prisma = { beforeDisconnect() {} };
        const jobs =
          identity === 't36'
            ? new JobsService(prisma, logger, options)
            : new PaymentJobsService(prisma, options);
        try {
          await assert.rejects(jobs.start(), /database_identity_mismatch/);
        } finally {
          await jobs.stop();
        }
      }
    });

    it('rechecks the binding on replacement Prisma and pg-boss sessions', async () => {
      const profiles = fixture.profiles.development;
      const { database, databaseId } = profiles.api.binding;
      const owner = new Client(fixture.adminOptions(database));
      await owner.connect();
      try {
        for (const identity of workloads) {
          const options = {
            ...(await managedOptions(profiles[identity])),
            maxUses: 1,
          };
          const db = new PrismaService(options);
          const jobs =
            identity === 'api'
              ? undefined
              : identity === 't36'
                ? new JobsService(db, logger, options)
                : new PaymentJobsService(db, options);
          try {
            await db.onModuleInit();
            await jobs?.start();
            await owner.query(
              'UPDATE t28_identity.database_binding SET database_id = $1',
              [randomUUID()],
            );
            try {
              await assert.rejects(
                db.$queryRaw`SELECT 1`,
                /database_identity_mismatch/,
              );
              if (jobs) {
                await assert.rejects(
                  jobs.boss.getDb().executeSql('SELECT 1'),
                  /database_identity_mismatch/,
                );
              }
            } finally {
              await owner.query(
                'UPDATE t28_identity.database_binding SET database_id = $1',
                [databaseId],
              );
            }
            assert.equal((await db.$queryRaw`SELECT 1 AS ok`)[0].ok, 1);
            if (jobs) await jobs.boss.getDb().executeSql('SELECT 1');
          } finally {
            await db.onModuleDestroy();
          }
        }
      } finally {
        await owner.end();
      }
    });

    it('keeps identity, policies and role switching inaccessible to all runtime logins', async () => {
      for (const profiles of Object.values(fixture.profiles)) {
        for (const identity of workloads) {
          const profile = profiles[identity];
          const runtime = await profile.connect();
          try {
            const {
              rows: [binding],
            } = await runtime.query(
              'SELECT * FROM t28_identity.current_binding',
            );
            assert.deepEqual(binding, {
              workload: profile.binding.workload,
              environment: profile.binding.environment,
              database_id: profile.binding.databaseId,
              payment_provider: profile.provider ?? null,
              payment_environment: profile.provider ? 'test' : null,
              payment_account_scope: profile.accountScope ?? null,
            });
            const {
              rows: [role],
            } = await runtime.query(`
              SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication,
                     EXISTS (SELECT 1 FROM pg_auth_members WHERE member = role.oid OR roleid = role.oid) AS memberships,
                     EXISTS (
                       SELECT 1 FROM pg_class AS object
                       JOIN pg_namespace AS ns ON ns.oid = object.relnamespace
                       WHERE object.relowner = role.oid AND ns.nspname IN
                         ('public', 't28_identity', 't36_jobs', 't38_jobs_stripe', 't38_jobs_gocardless')
                     ) AS owns_objects
              FROM pg_roles AS role WHERE rolname = session_user`);
            assert.deepEqual(role, {
              rolcanlogin: true,
              rolsuper: false,
              rolbypassrls: false,
              rolcreaterole: false,
              rolcreatedb: false,
              rolreplication: false,
              memberships: false,
              owns_objects: false,
            });
            for (const request of [
              'SELECT * FROM t28_identity.database_binding',
              'SELECT * FROM t28_identity.workload_binding',
              'SELECT * FROM t28_identity.maintenance_binding',
              "UPDATE t28_identity.database_binding SET environment = 'staging', database_id = gen_random_uuid()",
              "UPDATE t28_identity.workload_binding SET payment_account_scope = 'acct_other'",
              "INSERT INTO t28_identity.workload_binding (login, workload) VALUES (session_user, 'api')",
              'ALTER VIEW t28_identity.current_binding SET (security_barrier = false)',
              'ALTER FUNCTION t28_identity.lock_reminder_member(text) SECURITY INVOKER',
              'ALTER POLICY t28_payment_scope ON public.payment_webhook_events USING (true)',
              'ALTER TABLE public.payment_webhook_events DISABLE ROW LEVEL SECURITY',
              "SET session_replication_role = 'replica'",
              'ALTER TABLE public.payment_webhook_events DISABLE TRIGGER t28_event_transition',
              'DROP TRIGGER t28_event_transition ON public.payment_webhook_events',
              'CREATE OR REPLACE TRIGGER t28_event_transition AFTER UPDATE ON public.payment_webhook_events FOR EACH ROW EXECUTE FUNCTION t28_identity.check_t38_event_transition()',
              'SET ROLE t28_fixture_lock',
              'SET ROLE t28_fixture_identity',
              'SET ROLE t28_fixture_recovery',
              'SET ROLE t28_fixture_queue_owner',
              ...workloads
                .filter((peer) => identity !== peer)
                .map((peer) => 'SET ROLE ' + profiles[peer].binding.login),
            ]) {
              await assert.rejects(runtime.query(request), { code: '42501' });
            }
            if (identity !== 't36') {
              await assert.rejects(
                runtime.query('SELECT t28_identity.lock_reminder_member($1)', [
                  'denied',
                ]),
                { code: '42501' },
              );
            }
          } finally {
            await runtime.end();
          }
        }
      }
    });

    it('rejects unsafe installer roles before enabling identity or grants', async () => {
      const database = 'safethrift_t28_installer_test';
      await fixture.createDatabase(database, fixture.template);
      const variables = {
        ...fixture.installSettings.development,
        t28_database: database,
        t28_database_id: randomUUID(),
      };
      await assert.rejects(
        fixture.install(database, {
          ...variables,
          t28_lock_owner: 't28_missing_lock_owner',
        }),
        /requires distinct, non-privileged runtime and owner roles/,
      );
      for (const [change, undo, error] of [
        [
          'ALTER ROLE t28_fixture_lock LOGIN',
          'ALTER ROLE t28_fixture_lock NOLOGIN',
          /non-privileged/,
        ],
        [
          'ALTER ROLE t28_fixture_lock SUPERUSER',
          'ALTER ROLE t28_fixture_lock NOSUPERUSER',
          /non-privileged/,
        ],
        [
          'ALTER ROLE t28_fixture_lock BYPASSRLS',
          'ALTER ROLE t28_fixture_lock NOBYPASSRLS',
          /non-privileged/,
        ],
        [
          'GRANT pg_read_all_data TO t28_fixture_lock',
          'REVOKE pg_read_all_data FROM t28_fixture_lock',
          /memberships are unsafe/,
        ],
        [
          'GRANT t28_fixture_lock TO t28_development_t36',
          'REVOKE t28_fixture_lock FROM t28_development_t36',
          /memberships are unsafe/,
        ],
        [
          'ALTER ROLE t28_fixture_identity LOGIN',
          'ALTER ROLE t28_fixture_identity NOLOGIN',
          /non-privileged/,
        ],
        [
          'GRANT t28_fixture_queue_owner TO t28_development_t38_stripe',
          'REVOKE t28_fixture_queue_owner FROM t28_development_t38_stripe',
          /memberships are unsafe/,
        ],
        [
          'ALTER TABLE public.payment_webhook_events OWNER TO t28_development_t38_stripe',
          'ALTER TABLE public.payment_webhook_events OWNER TO t28_fixture_app_owner',
          /must start without object ownership/,
        ],
      ]) {
        await fixture.psql(database, ['-c', change]);
        try {
          await assert.rejects(fixture.install(database, variables), error);
        } finally {
          await fixture.psql(database, ['-c', undo]);
        }
      }
      const { stdout } = await fixture.psql(database, [
        '-Atc',
        "SELECT to_regnamespace('t28_identity') IS NULL",
      ]);
      assert.equal(stdout.trim(), 't');
    });

    it('rejects unrelated PUBLIC and explicit database CONNECT privileges', async () => {
      const unrelated = 'safethrift_t28_unrelated_test';
      await fixture.createDatabase(unrelated);
      const profiles = fixture.profiles.development;
      const database = profiles.api.binding.database;
      const variables = fixture.installSettings.development;
      for (const grantee of ['PUBLIC', profiles.t38_gocardless.binding.login]) {
        await fixture.psql('postgres', [
          '-c',
          `GRANT CONNECT ON DATABASE ${unrelated} TO ${grantee}`,
        ]);
        try {
          await assert.rejects(
            fixture.install(database, variables),
            /runtime roles have CONNECT on another database/,
          );
          const { stdout } = await fixture.psql('postgres', [
            '-Atc',
            `SELECT has_database_privilege('${profiles.t38_gocardless.binding.login}', '${unrelated}', 'CONNECT')`,
          ]);
          assert.equal(
            stdout.trim(),
            't',
            'The other database ACL must stay intact',
          );
        } finally {
          await fixture.psql('postgres', [
            '-c',
            `REVOKE CONNECT ON DATABASE ${unrelated} FROM ${grantee}`,
          ]);
        }
      }
      await fixture.install(database, variables);
      for (const profile of Object.values(profiles)) {
        const client = new Client({
          host: profile.binding.host,
          port: profile.binding.port,
          database: unrelated,
          user: profile.binding.login,
          password: decodeURIComponent(new URL(profile.url).password),
          ssl: { ca: fixture.ca },
        });
        try {
          await assert.rejects(client.connect(), { code: '42501' });
        } finally {
          await client.end();
        }
      }
    });

    it('rejects unsafe auxiliary objects and defaults, and reapplies reviewed ACLs on reinstall', async () => {
      const {
        api,
        t38_stripe: stripe,
        t38_gocardless: goCardless,
      } = fixture.profiles.development;
      const { database, databaseId } = api.binding;
      const variables = fixture.installSettings.development;
      const inspect = (sql) => fixture.psql(database, ['-Atc', sql]);
      await inspect(`
        CREATE SCHEMA t28_aux;
        CREATE VIEW t28_aux.financial AS SELECT current_balance FROM public.member_accounts;
        CREATE FUNCTION t28_aux.financial_count() RETURNS bigint LANGUAGE sql SECURITY DEFINER
          SET search_path = pg_catalog AS $$ SELECT count(*) FROM public.member_accounts $$;
        GRANT SELECT ON t28_aux.financial TO PUBLIC
      `);
      try {
        for (const [setup, undo, failure] of [
          [
            'GRANT USAGE ON SCHEMA t28_aux TO PUBLIC',
            'REVOKE USAGE ON SCHEMA t28_aux FROM PUBLIC',
            /access to an unexpected schema/,
          ],
          [
            `GRANT USAGE ON SCHEMA t28_aux TO ${stripe.binding.login}`,
            `REVOKE USAGE ON SCHEMA t28_aux FROM ${stripe.binding.login}`,
            /access to an unexpected schema/,
          ],
          [
            'SET ROLE t28_fixture_app_owner; CREATE VIEW public.unexpected AS SELECT current_balance FROM public.member_accounts',
            'DROP VIEW public.unexpected',
            /unexpected privileged object/,
          ],
          [
            `SET ROLE t28_fixture_app_owner; CREATE FUNCTION public.unexpected() RETURNS bigint
             LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT count(*) FROM public.member_accounts $$`,
            'DROP FUNCTION public.unexpected()',
            /unexpected privileged object/,
          ],
          [
            'ALTER DEFAULT PRIVILEGES FOR ROLE t28_fixture_app_owner IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC',
            'ALTER DEFAULT PRIVILEGES FOR ROLE t28_fixture_app_owner IN SCHEMA public REVOKE SELECT ON TABLES FROM PUBLIC',
            /unexpected default privilege/,
          ],
          [
            `ALTER DEFAULT PRIVILEGES FOR ROLE t28_fixture_app_owner IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO ${goCardless.binding.login}`,
            `ALTER DEFAULT PRIVILEGES FOR ROLE t28_fixture_app_owner IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM ${goCardless.binding.login}`,
            /unexpected default privilege/,
          ],
          [
            'GRANT SELECT ON public.member_accounts TO t28_fixture_maintenance_development',
            'REVOKE SELECT ON public.member_accounts FROM t28_fixture_maintenance_development',
            /unexpected remaining database or object ACL/,
          ],
        ]) {
          await inspect(setup);
          try {
            await assert.rejects(fixture.install(database, variables), failure);
          } finally {
            await inspect(undo);
          }
          const { stdout } = await inspect(
            'SELECT database_id FROM t28_identity.database_binding',
          );
          assert.equal(
            stdout.trim(),
            databaseId,
            'Rejected reinstall must preserve the binding',
          );
        }
        await assert.rejects(
          fixture.install(database, {
            ...variables,
            t28_database_id: randomUUID(),
          }),
          /requires the existing database and workload bindings/,
        );
        await inspect(`
          GRANT CREATE, TEMP ON DATABASE ${database} TO PUBLIC;
          GRANT SELECT (current_balance) ON public.member_accounts TO PUBLIC;
          GRANT SELECT ON public.member_accounts TO ${stripe.binding.login};
          GRANT USAGE ON SCHEMA t38_jobs_stripe TO ${goCardless.binding.login};
          GRANT EXECUTE ON FUNCTION t38_jobs_stripe.job_now() TO ${goCardless.binding.login}
        `);
        for (let reinstall = 0; reinstall < 2; reinstall++) {
          await fixture.install(database, variables);
          for (const profile of Object.values(fixture.profiles.development)) {
            const runtime = await profile.connect();
            try {
              const {
                rows: [row],
              } = await runtime.query(`
                SELECT database_id,
                       has_database_privilege(current_user, current_database(), 'CONNECT') AS connect,
                       has_database_privilege(current_user, current_database(), 'CREATE, TEMP') AS ddl
                FROM t28_identity.current_binding
              `);
              assert.deepEqual(row, {
                database_id: databaseId,
                connect: true,
                ddl: false,
              });
              await assert.rejects(
                runtime.query('SELECT * FROM t28_aux.financial'),
                { code: '42501' },
              );
              await assert.rejects(
                runtime.query('SELECT t28_aux.financial_count()'),
                { code: '42501' },
              );
              if (profile.provider) {
                await assert.rejects(
                  runtime.query(
                    'SELECT current_balance FROM public.member_accounts',
                  ),
                  { code: '42501' },
                );
              }
              if (profile === goCardless) {
                await assert.rejects(
                  runtime.query('SELECT t38_jobs_stripe.job_now()'),
                  { code: '42501' },
                );
              }
            } finally {
              await runtime.end();
            }
          }
        }
      } finally {
        await inspect(
          'DROP VIEW t28_aux.financial; DROP FUNCTION t28_aux.financial_count(); DROP SCHEMA t28_aux',
        );
      }
    });

    it('rejects a masked server replication default and unsafe managed connections', async () => {
      const { t38_stripe: stripe, t38_gocardless: goCardless } =
        fixture.profiles.development;
      const db = stripe.binding.database;
      const vars = fixture.installSettings.development;
      const server = (sql) => fixture.psql(db, ['-Atc', sql]);
      const show = async () => {
        const runtime = await stripe.connect();
        try {
          return (await runtime.query('SHOW session_replication_role')).rows[0]
            .session_replication_role;
        } finally {
          await runtime.end();
        }
      };
      await server("ALTER SYSTEM SET session_replication_role = 'replica'");
      try {
        await server('SELECT pg_reload_conf()');
        await until(
          async () => (await show()) === 'replica',
          'Fixture server default did not reload',
        );
        await assert.rejects(
          fixture.install(db, vars, {
            before: ["SET session_replication_role = 'origin'"],
          }),
          /42501: T28 found unsafe replication-role/,
        );
        await assert.rejects(
          fixture.install(db, vars),
          /42501: T28 found unsafe replication-role/,
        );
        for (const profile of [stripe, goCardless]) {
          await runTask(profile, undefined, 'database_connection_failed');
          const jobs = new PaymentJobsService(
            { beforeDisconnect() {} },
            await managedOptions(profile),
          );
          try {
            await assert.rejects(jobs.start(), /database_identity_mismatch/);
          } finally {
            await jobs.stop();
          }
        }
      } finally {
        await server('ALTER SYSTEM RESET session_replication_role');
        await server('SELECT pg_reload_conf()');
        await until(
          async () => (await show()) === 'origin',
          'Fixture server default did not reset',
        );
      }
      await fixture.install(db, vars);
    });

    it('fails closed on replication authority, unsupported relations and altered integrity guards', async () => {
      const stripe = fixture.profiles.development.t38_stripe;
      const { database, login } = stripe.binding;
      const variables = fixture.installSettings.development;
      const inspect = (sql) => fixture.psql(database, ['-Atc', sql]);
      const { stdout: restoreTrigger } = await inspect(`
        SELECT format('%s; ALTER TABLE public.payment_webhook_events ENABLE ALWAYS TRIGGER t28_event_transition;
                       COMMENT ON TRIGGER t28_event_transition ON public.payment_webhook_events IS %L',
                       pg_get_triggerdef(oid), obj_description(oid, 'pg_trigger'))
        FROM pg_trigger WHERE tgrelid = 'public.payment_webhook_events'::regclass
          AND tgname = 't28_event_transition'
      `);
      const { stdout: fkInfo } = await inspect(`
        SELECT json_build_object(
          'name', quote_ident(c.conname), 'definition', pg_get_constraintdef(c.oid),
          'trigger', (SELECT quote_ident(tgname) FROM pg_trigger
            WHERE tgconstraint = c.oid AND tgrelid = c.conrelid AND tgtype = 5 LIMIT 1))
        FROM pg_constraint AS c
        WHERE contype = 'f' AND conrelid = 'public.payment_observations'::regclass
      `);
      const fk = JSON.parse(fkInfo);
      const { stdout: additionalIndexes } = await inspect(`
        SELECT json_agg(json_build_object('name', indexrelid::regclass::text,
            'definition', pg_get_indexdef(indexrelid)) ORDER BY indexrelid)
        FROM pg_index WHERE indrelid IN ('public.payment_observations'::regclass, 'public.mandate_observations'::regclass)
          AND indisunique AND NOT indisprimary
      `);
      const { stdout: fks } = await inspect(`
        SELECT json_agg(json_build_object('table', c.conrelid::regclass::text, 'trigger', quote_ident(t.tgname)))
        FROM pg_constraint AS c JOIN pg_trigger AS t ON t.tgconstraint = c.oid
        WHERE c.contype = 'f' AND t.tgtype = 5 AND t.tgrelid = c.conrelid
          AND c.conrelid IN ('public.mandate_observations'::regclass, 't28_recovery.attempts'::regclass)
      `);
      for (const [setup, undo, failure] of [
        [
          `GRANT SET ON PARAMETER session_replication_role TO ${login}`,
          `REVOKE SET ON PARAMETER session_replication_role FROM ${login}`,
          /42501: T28 found unsafe replication-role/,
        ],
        [
          `CREATE ROLE t28_replication_group NOLOGIN;
           GRANT SET ON PARAMETER session_replication_role TO t28_replication_group;
           GRANT t28_replication_group TO ${login} WITH INHERIT TRUE, SET TRUE`,
          `REVOKE t28_replication_group FROM ${login};
           REVOKE SET ON PARAMETER session_replication_role FROM t28_replication_group;
           DROP ROLE t28_replication_group`,
          /P0001: T28 role memberships are unsafe/,
        ],
        [
          'GRANT SET ON PARAMETER session_replication_role TO PUBLIC',
          'REVOKE SET ON PARAMETER session_replication_role FROM PUBLIC',
          /42501: T28 found unsafe replication-role/,
        ],
        [
          `GRANT ALTER SYSTEM ON PARAMETER session_replication_role TO ${login}`,
          `REVOKE ALTER SYSTEM ON PARAMETER session_replication_role FROM ${login}`,
          /42501: T28 found unsafe replication-role/,
        ],
        [
          `ALTER ROLE ${login} SET session_replication_role = 'replica'`,
          `ALTER ROLE ${login} RESET session_replication_role`,
          /42501: T28 found unsafe replication-role/,
        ],
        [
          `ALTER DATABASE ${database} SET session_replication_role = 'replica'`,
          `ALTER DATABASE ${database} RESET session_replication_role`,
          /42501: T28 found unsafe replication-role/,
        ],
        [
          `ALTER ROLE ${login} IN DATABASE ${database} SET session_replication_role = 'replica'`,
          `ALTER ROLE ${login} IN DATABASE ${database} RESET session_replication_role`,
          /42501: T28 found unsafe replication-role/,
        ],
        [
          'SET ROLE t28_fixture_app_owner; CREATE TABLE public.t28_inherited () INHERITS (public.payment_webhook_events)',
          'DROP TABLE public.t28_inherited',
          /0A000: T28 integrity tables must be standalone/,
        ],
        [
          `SET ROLE t28_fixture_app_owner;
           CREATE TABLE public.t28_partitioned (LIKE public.payment_webhook_deliveries INCLUDING CONSTRAINTS)
             PARTITION BY LIST (provider);
           ALTER TABLE public.t28_partitioned ATTACH PARTITION public.payment_webhook_deliveries
             FOR VALUES IN ('stripe','gocardless')`,
          `ALTER TABLE public.t28_partitioned DETACH PARTITION public.payment_webhook_deliveries;
           DROP TABLE public.t28_partitioned`,
          /0A000: T28 integrity tables must be standalone/,
        ],
        [
          'ALTER TABLE public.payment_webhook_events DISABLE TRIGGER t28_event_transition',
          'ALTER TABLE public.payment_webhook_events ENABLE ALWAYS TRIGGER t28_event_transition',
          /55000: T28 missing, disabled or unexpected integrity trigger/,
        ],
        [
          'DROP TRIGGER t28_event_transition ON public.payment_webhook_events',
          restoreTrigger,
          /55000: T28 missing, disabled or unexpected integrity trigger/,
        ],
        [
          'ALTER FUNCTION t28_identity.check_t38_event_transition() SET search_path = public',
          'ALTER FUNCTION t28_identity.check_t38_event_transition() SET search_path = pg_catalog',
          /55000: T28 missing, disabled or unexpected integrity trigger/,
        ],
        ...[
          ['public.payment_observations', 't28_observation_commit'],
          ['public.payment_observations', 't28_observation_evidence'],
          ['public.mandate_observations', 't28_observation_commit'],
          ['public.mandate_observations', 't28_observation_evidence'],
          ['t38_jobs_gocardless.job_common', 't28_recovery_job_identity'],
        ].map(([table, trigger]) => [
          `ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`,
          `ALTER TABLE ${table} ENABLE ALWAYS TRIGGER ${trigger}`,
          /55000: T28 missing, disabled or unexpected integrity trigger/,
        ]),
        [
          'ALTER FUNCTION t28_recovery.allocate_attempt() SECURITY INVOKER',
          'ALTER FUNCTION t28_recovery.allocate_attempt() SECURITY DEFINER',
          /55000: T28 missing, disabled or unexpected integrity trigger/,
        ],
        [
          'ALTER FUNCTION t28_recovery.allocate_attempt() OWNER TO t28_fixture_app_owner',
          'ALTER FUNCTION t28_recovery.allocate_attempt() OWNER TO t28_fixture_recovery',
          /55000: T28 missing, disabled or unexpected integrity trigger/,
        ],
        [
          `GRANT EXECUTE ON FUNCTION t28_identity.check_t38_observation_commit() TO ${login}`,
          `REVOKE EXECUTE ON FUNCTION t28_identity.check_t38_observation_commit() FROM ${login}`,
          /55000: T28 missing, disabled or unexpected integrity trigger/,
        ],
        [
          'GRANT EXECUTE ON FUNCTION t28_identity.lock_t38_job(text, uuid) TO PUBLIC',
          'REVOKE EXECUTE ON FUNCTION t28_identity.lock_t38_job(text, uuid) FROM PUBLIC',
          /55000: T28 missing or unexpected managed job verifier/,
        ],
        [
          'CREATE TRIGGER t28_unexpected BEFORE UPDATE ON t28_recovery.attempts FOR EACH ROW EXECUTE FUNCTION t28_recovery.allocate_attempt()',
          'DROP TRIGGER t28_unexpected ON t28_recovery.attempts',
          /42501: T28 recovery ledger definition, ownership or privileges are unsafe/,
        ],
        [
          `ALTER TABLE public.payment_observations DISABLE TRIGGER ${fk.trigger}`,
          `ALTER TABLE public.payment_observations ENABLE TRIGGER ${fk.trigger}`,
          /23503: T28 missing or disabled scoped foreign key/,
        ],
        [
          `ALTER TABLE public.payment_observations DROP CONSTRAINT ${fk.name}`,
          `ALTER TABLE public.payment_observations ADD CONSTRAINT ${fk.name} ${fk.definition}`,
          /23503: T28 missing or unexpected scoped foreign key topology/,
        ],
        [
          'ALTER TABLE public.payment_observations ADD CONSTRAINT fixture_cascade FOREIGN KEY ("resourceId") REFERENCES t38_jobs_stripe.queue (name) ON UPDATE CASCADE NOT VALID',
          'ALTER TABLE public.payment_observations DROP CONSTRAINT fixture_cascade',
          /23503: T28 missing or unexpected scoped foreign key topology/,
        ],
        ...JSON.parse(fks).map(({ table, trigger }) => [
          `ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`,
          `ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`,
          /23503: T28 missing or disabled scoped foreign key/,
        ]),
        ...JSON.parse(additionalIndexes).map(({ name, definition }) => [
          `DROP INDEX ${name}; ${definition} WHERE "eventId" IS NOT NULL`,
          `DROP INDEX ${name}; ${definition}`,
          /23505: T28 missing or invalid observation uniqueness/,
        ]),
      ]) {
        await inspect(setup);
        try {
          await assert.rejects(fixture.install(database, variables), failure);
        } finally {
          await inspect(undo);
        }
        const { stdout } = await inspect(
          'SELECT database_id FROM t28_identity.database_binding',
        );
        assert.equal(stdout.trim(), stripe.binding.databaseId);
      }
      await fixture.install(database, variables);
      const runtime = await stripe.connect();
      try {
        await assert.rejects(
          runtime.query("SET session_replication_role = 'replica'"),
          { code: '42501' },
        );
      } finally {
        await runtime.end();
      }
    });

    it('upgrades consistent historical records and refuses unverifiable evidence or recovery history', async () => {
      const database = 'safethrift_t28_history_test';
      await fixture.createDatabase(database, fixture.template);
      const variables = {
        ...fixture.installSettings.development,
        t28_database: database,
        t28_database_id: randomUUID(),
      };
      const logins = {};
      for (const workload of workloads) {
        const login = 't28_history_' + workload;
        logins[workload] = await fixture.createLogin(login, database);
        variables['t28_' + workload + '_role'] = login;
      }
      const admin = new Client(fixture.adminOptions(database));
      const legacyJob = randomUUID();
      const processed = randomUUID();
      const invalid = randomUUID();
      const validSnapshot = async () => {
        const { rows } = await admin.query(
          `
          SELECT to_jsonb(event) AS event, to_jsonb(obs) AS observation
          FROM public.payment_webhook_events AS event
          JOIN public.payment_observations AS obs ON obs."eventId" = event.id
          WHERE event.id = $1`,
          [processed],
        );
        return rows;
      };
      try {
        await admin.connect();
        for (const [id, status, job] of [
          [processed, 'quarantined', legacyJob],
          [invalid, 'queued', null],
        ]) {
          await admin.query(
            `
            INSERT INTO public.payment_webhook_events
              (id, provider, environment, "accountScope", "providerEventId", "eventHash", "eventType",
               "resourceId", "resourceType", "occurredAt", evidence, status, reason, "processedAt", "jobId")
            VALUES ($1, 'stripe', 'test', $2, $1, repeat('a', 64), 'payment_intent.succeeded',
              $1, 'payment_intents', now(), '{}', $3::text,
              CASE WHEN $3 = 'quarantined' THEN 'unmatched_resource_no_business_rule' END,
              CASE WHEN $3 = 'quarantined' THEN now() END, $4)`,
            [id, variables.t28_stripe_account, status, job],
          );
          await admin.query(
            `
            INSERT INTO public.payment_observations
              (id, "eventId", provider, environment, "accountScope", "resourceId", "resourceType", fact, "occurredAt")
            SELECT gen_random_uuid()::text, id, provider, environment, "accountScope", "resourceId",
                   "resourceType", "eventType", "occurredAt"
            FROM public.payment_webhook_events WHERE id = $1`,
            [id],
          );
        }
        const before = await validSnapshot();
        assert.equal(before.length, 1);
        await assert.rejects(
          fixture.install(database, variables),
          /23514: T28 historical evidence or event state violates integrity/,
        );
        assert.deepEqual(await validSnapshot(), before);
        assert.equal(
          (
            await admin.query(
              "SELECT to_regnamespace('t28_recovery') AS ledger",
            )
          ).rows[0].ledger,
          null,
        );
        assert.equal(
          (
            await admin.query(
              'SELECT id FROM public.payment_observations WHERE "eventId" = $1',
              [invalid],
            )
          ).rowCount,
          1,
        );

        // Remove only the deliberately invalid synthetic observation, then
        // independently check that missing historical recovery IDs fail closed.
        await admin.query(
          'DELETE FROM public.payment_observations WHERE "eventId" = $1',
          [invalid],
        );
        await admin.query(
          "UPDATE public.payment_webhook_events SET reason = 'unmatched_resource_conflicting_observations' WHERE id = $1",
          [processed],
        );
        await assert.rejects(
          fixture.install(database, variables),
          /23514: T28 historical evidence or event state violates integrity/,
        );
        await admin.query(
          "UPDATE public.payment_webhook_events SET reason = 'unmatched_resource_no_business_rule' WHERE id = $1",
          [processed],
        );
        await admin.query(
          'UPDATE public.payment_webhook_events SET recoveries = 1 WHERE id = $1',
          [invalid],
        );
        await assert.rejects(
          fixture.install(database, variables),
          /23514: T28 legacy recovery job history cannot be verified/,
        );
        assert.equal(
          (
            await admin.query(
              'SELECT recoveries FROM public.payment_webhook_events WHERE id = $1',
              [invalid],
            )
          ).rows[0].recoveries,
          1,
        );
        await admin.query(
          'DELETE FROM public.payment_webhook_events WHERE id = $1',
          [invalid],
        );
        await admin.query(
          `SELECT t38_jobs_stripe.create_queue('t38-evidence', '{"policy":"standard"}')`,
        );
        await admin.query(
          `INSERT INTO t38_jobs_stripe.job (id, name, data, state)
            VALUES ($1, 't38-evidence', jsonb_build_object('eventId', $2::text), 'active')`,
          [legacyJob, processed],
        );
        await fixture.install(database, variables);
        await fixture.install(database, variables);
        assert.deepEqual(await validSnapshot(), before);
        assert.deepEqual(
          (
            await admin.query(
              'SELECT generation, job_id FROM t28_recovery.attempts WHERE event_id = $1',
              [processed],
            )
          ).rows,
          [{ generation: 0, job_id: legacyJob }],
        );
        const runtime = await logins.t38_stripe.connect();
        try {
          assert.equal(
            (
              await runtime.query(
                'SELECT t28_identity.lock_t38_job($1, $2) AS accepted',
                [processed, legacyJob],
              )
            ).rows[0].accepted,
            false,
          );
          assert.equal(
            (
              await runtime.query(
                'DELETE FROM t38_jobs_stripe.job_common WHERE id = $1',
                [legacyJob],
              )
            ).rowCount,
            1,
          );
          assert.equal(
            (
              await runtime.query(
                `INSERT INTO t38_jobs_stripe.job_common (id, name, data)
                VALUES ($1, 't38-evidence', jsonb_build_object('eventId', $2::text))`,
                [legacyJob, processed],
              )
            ).rowCount,
            0,
          );
        } finally {
          await runtime.end();
        }
      } finally {
        await admin.end();
      }
    });

    it('rejects a carried marker on a renamed clone and preserves the UUID on a same-name restore', async () => {
      const restored = 'safethrift_t28_restore_test';
      const backup = 'safethrift_t28_backup_test';
      const oldCopy = 'safethrift_t28_old_test';
      const databaseId = randomUUID();
      await fixture.createDatabase(restored, fixture.template);
      const variables = {
        ...fixture.installSettings.development,
        t28_database: restored,
        t28_database_id: databaseId,
      };
      let credential;
      for (const workload of workloads) {
        const login = 't28_restore_' + workload;
        variables['t28_' + workload + '_role'] = login;
        const created = await fixture.createLogin(login, restored);
        if (workload === 'api') credential = created;
      }
      const profile = {
        ...fixture.profiles.development.api,
        ...credential,
        binding: {
          ...fixture.profiles.development.api.binding,
          login: variables.t28_api_role,
        },
      };
      const target = (database, expectedId) => {
        const url = new URL(profile.url);
        url.pathname = '/' + database;
        return {
          url: url.href,
          binding: { ...profile.binding, database, databaseId: expectedId },
        };
      };
      await fixture.install(restored, variables);
      const restoredProfile = { ...profile, ...target(restored, databaseId) };
      await runTask(restoredProfile);
      await fixture.createDatabase(backup, restored);
      await fixture.psql('postgres', [
        '-c',
        `GRANT CONNECT ON DATABASE ${backup} TO ${profile.binding.login}`,
      ]);
      await runTask(
        profile,
        target(backup, databaseId),
        'database_connection_failed',
      );
      await fixture.psql('postgres', [
        '-c',
        `ALTER DATABASE ${restored} RENAME TO ${oldCopy}`,
        '-c',
        `ALTER DATABASE ${backup} RENAME TO ${restored}`,
      ]);
      await fixture.psql(restored, [
        '-c',
        `REVOKE CONNECT ON DATABASE ${oldCopy} FROM ` +
          workloads
            .map((workload) => variables['t28_' + workload + '_role'])
            .join(', '),
      ]);
      await runTask(restoredProfile);
      await runTask(
        profile,
        target(restored, randomUUID()),
        'database_connection_failed',
      );
    });

    it('locks, scans, delivers and supervises T36 with only the scoped runtime grants', async () => {
      const profile = fixture.profiles.development.t36;
      const { database } = profile.binding;
      const ownerOptions = fixture.adminOptions(database);
      const owner = new Client(ownerOptions);
      const seed = new PrismaClient({ adapter: new PrismaPg(ownerOptions) });
      const runtime = await profile.connect();
      await owner.connect();
      const db = new PrismaService(await managedOptions(profile));
      const jobs = new JobsService(db, logger, await managedOptions(profile));
      try {
        const id = await seedReminder(seed);
        for (const query of [
          'SELECT password_hash FROM public.members',
          'SELECT phone_number FROM public.members',
          'SELECT national_id_number FROM public.members',
          'UPDATE public.members SET updated_at = now()',
          'SELECT member_id FROM public.members FOR UPDATE',
          'SELECT new_value FROM public.audit_logs',
          'SELECT * FROM t28_identity.database_binding',
          'SELECT * FROM t38_jobs_stripe.queue',
          'CREATE TABLE t36_jobs.denied (id int)',
          'REINDEX INDEX t36_jobs.queue_stats_i1',
          'SELECT t36_jobs.create_queue(\'partition-denied\', \'{"policy":"standard","partition":true}\')',
        ]) {
          await assert.rejects(runtime.query(query), { code: '42501' });
        }

        await runtime.query('BEGIN');
        assert.equal(
          (
            await runtime.query(
              'SELECT t28_identity.lock_reminder_member($1) AS locked',
              [id],
            )
          ).rows[0].locked,
          true,
        );
        await owner.query("BEGIN; SET LOCAL lock_timeout = '100ms'");
        await assert.rejects(
          owner.query(
            'UPDATE public.members SET updated_at = now() WHERE member_id = $1',
            [id],
          ),
          { code: '55P03' },
        );
        await owner.query('ROLLBACK');
        await runtime.query('ROLLBACK');
        assert.equal(
          (
            await owner.query(
              'UPDATE public.members SET updated_at = now() WHERE member_id = $1',
              [id],
            )
          ).rowCount,
          1,
        );

        await withEnvironment(
          {
            T28_SECRET_SOURCE: 'aws',
            NODE_ENV: 'development',
            T36_EMAIL_MODE: 'simulate',
          },
          async () => {
            await db.onModuleInit();
            await jobs.start();
            const renewal = new RenewalScanService(
              db,
              jobs,
              new MembershipExpiryService(db),
            );
            await owner.query('BEGIN');
            await owner.query(
              'UPDATE public.members SET updated_at = now() WHERE member_id = $1',
              [id],
            );
            try {
              await assert.rejects(
                renewal.scan(),
                (error) =>
                  error.code === 'P2010' &&
                  [
                    error.meta?.code,
                    error.meta?.driverAdapterError?.cause?.originalCode,
                  ].includes('55P03'),
              );
            } finally {
              await owner.query('ROLLBACK');
            }
            assert.equal(
              await seed.reminderLog.count({ where: { memberId: id } }),
              0,
            );
            await db.$transaction(async (tx) => {
              await lockReminderMember(tx, id);
              const [settings] = await tx.$queryRaw`
                SELECT current_setting('lock_timeout') AS lock,
                       current_setting('statement_timeout') AS statement,
                       current_setting('idle_in_transaction_session_timeout') AS idle`;
              assert.deepEqual(settings, {
                lock: '2s',
                statement: '10s',
                idle: '10s',
              });
            });
            assert.equal(await renewal.scan(), 1);
            assert.equal(
              await new RemindersService(db, jobs, logger).scan(),
              1,
            );
            const delivery = new ReminderDeliveryService(
              db,
              jobs,
              {
                async send() {
                  return { outcome: 'simulated' };
                },
              },
              logger,
            );
            for (let i = 0; i < 2; i++) {
              const [job] = await jobs.boss.fetch(QUEUES.email, {
                includeMetadata: true,
              });
              await delivery.deliver({
                ...job,
                signal: new AbortController().signal,
              });
              await jobs.boss.complete(QUEUES.email, job.id);
            }
            assert.equal(
              await seed.reminderLog.count({
                where: { memberId: id, deliveryStatus: 'simulated' },
              }),
              2,
            );
            assert.equal(
              await seed.auditLog.count({
                where: { tableName: 'reminder_logs' },
              }),
              2,
            );

            const jobId = randomUUID();
            await jobs.boss.send(
              QUEUES.email,
              { privilegeProbe: jobId },
              { id: jobId, retryLimit: 0 },
            );
            const [probe] = await jobs.boss.fetch(QUEUES.email);
            assert.equal(probe.id, jobId);
            await jobs.boss.fail(QUEUES.email, jobId);
            const [dead] = await jobs.boss.findJobs(QUEUES.dead, {
              data: { privilegeProbe: jobId },
            });
            assert.equal(dead.sourceId, jobId);

            await runMaintenance(['freshness'], undefined, 'archive_missing');
            const maintenance = fixture.maintenance.development;
            await runMaintenance(
              ['archive'],
              {
                ...maintenance,
                binding: { ...maintenance.binding, databaseId: randomUUID() },
              },
              'database_identity_mismatch',
            );
            await runMaintenance(
              ['archive'],
              {
                ...profile,
                binding: { ...profile.binding, owner: profile.binding.login },
              },
              'database_error',
            );
            await runMaintenance(['freshness'], undefined, 'archive_missing');
            for (const [instant, partition] of [
              ['2030-01-08 23:59:59+00', 'queue_stats_20300108'],
              ['2030-01-09 00:00:01+00', 'queue_stats_20300109'],
            ]) {
              await owner.query(
                'CREATE OR REPLACE FUNCTION t36_jobs.job_now() RETURNS timestamptz LANGUAGE sql STABLE AS ' +
                  "$$ SELECT TIMESTAMPTZ '" +
                  instant +
                  "' $$",
              );
              // Run normal job maintenance before the external statistics job.
              await jobs.boss.supervise();
              const status = await runMaintenance(['archive']);
              assert.ok(status.queueCount >= Object.keys(QUEUES).length);
              assert.equal(status.archivedQueueCount, status.queueCount);
              assert.equal((await runMaintenance(['freshness'])).fresh, true);
              const result = await owner.query(
                'SELECT count(*)::int AS count FROM t36_jobs.' +
                  partition +
                  " WHERE name = 't36-reminder-email'",
              );
              assert.equal(result.rows[0].count, 1);
            }
            // The prior day retained its snapshot. Older install-time partitions expired.
            const children = await owner.query(
              "SELECT inhrelid::regclass::text AS name FROM pg_inherits WHERE inhparent = 't36_jobs.queue_stats'::regclass",
            );
            assert.deepEqual(children.rows.map(({ name }) => name).sort(), [
              't36_jobs.queue_stats_20300108',
              't36_jobs.queue_stats_20300109',
              't36_jobs.queue_stats_20300110',
            ]);
            await owner.query(`CREATE OR REPLACE FUNCTION t36_jobs.job_now()
              RETURNS timestamptz LANGUAGE sql STABLE AS
              $$ SELECT TIMESTAMPTZ '2030-01-09 00:20:01+00' $$`);
            await runMaintenance(['freshness'], undefined, 'archive_stale');
            assert.equal((await runMaintenance(['archive'])).fresh, true);
            await runMaintenance(
              ['reindex', 't38_jobs_stripe'],
              undefined,
              'database_identity_mismatch',
            );
            const plan = await runMaintenance([
              'reindex-plan',
              't36_jobs',
              '--force',
            ]);
            assert.ok(
              plan.commands.some((command) =>
                command.startsWith('REINDEX INDEX CONCURRENTLY'),
              ),
            );
            const reindex = await runMaintenance([
              'reindex',
              't36_jobs',
              '--force',
            ]);
            assert.equal(reindex.commandsExecuted, plan.commands.length);
            await assert.rejects(
              runtime.query('DROP TABLE t36_jobs.queue_stats_20300109'),
              { code: '42501' },
            );
            await assert.rejects(
              runtime.query(
                'INSERT INTO t36_jobs.queue_stats(name) VALUES ($1)',
                ['denied'],
              ),
              { code: '42501' },
            );
          },
        );
      } finally {
        await jobs.stop();
        await db.onModuleDestroy();
        await Promise.all([owner.end(), runtime.end(), seed.$disconnect()]);
      }
    });

    it('enforces T38 evidence derivation and processing transitions in direct SQL', async () => {
      const { t38_stripe: stripe, t38_gocardless: goCardless } =
        fixture.profiles.development;
      const database = stripe.binding.database;
      const seed = new PrismaClient({
        adapter: new PrismaPg(fixture.adminOptions(database)),
      });
      const ids = [];
      const occurrence = new Date();
      const badEvidence = {
        code: '23514',
        constraint: 't28_t38_observation_evidence',
      };
      const badTransition = {
        code: '23514',
        constraint: 't28_t38_event_transition',
      };
      const badCommit = {
        code: '23514',
        constraint: 't28_t38_observation_commit',
      };
      async function seedEvent(profile, more) {
        const event = await seed.paymentWebhookEvent.create({
          data: {
            provider: profile.provider,
            environment: 'test',
            accountScope: profile.accountScope,
            resourceId: randomUUID(),
            resourceType: profile === stripe ? 'payment_intents' : 'payments',
            eventType:
              profile === stripe
                ? 'payment_intent.succeeded'
                : 'payments.confirmed',
            occurredAt: occurrence,
            evidence: { amountMinor: '100', currency: 'GBP' },
            providerEventId: randomUUID(),
            eventHash: 'c'.repeat(64),
            ...more,
          },
        });
        ids.push(event.id);
        return event;
      }

      try {
        for (const profile of [stripe, goCardless]) {
          const event = await seedEvent(profile);
          const runtime = await profile.connect();
          try {
            const {
              rows: [stored],
            } = await runtime.query(
              'SELECT "occurredAt" FROM public.payment_webhook_events WHERE id = $1',
              [event.id],
            );
            const insert = (overrides, client = runtime) => {
              const values = {
                fact: event.eventType,
                resourceId: event.resourceId,
                resourceType: event.resourceType,
                amount: '100',
                currency: 'GBP',
                occurredAt: stored.occurredAt,
                recordedAt: null,
                ...overrides,
              };
              return client.query(
                `INSERT INTO public.payment_observations
                   (id, "eventId", provider, environment, "accountScope", fact, "resourceId",
                    "resourceType", "amountMinor", currency, "occurredAt", "recordedAt")
                 VALUES (gen_random_uuid()::text, $1, $2, 'test', $3, $4, $5, $6, $7, $8, $9,
                         coalesce($10::timestamptz, CURRENT_TIMESTAMP))`,
                [
                  event.id,
                  profile.provider,
                  profile.accountScope,
                  values.fact,
                  values.resourceId,
                  values.resourceType,
                  values.amount,
                  values.currency,
                  values.occurredAt,
                  values.recordedAt,
                ],
              );
            };
            for (const overrides of [
              { fact: 'fixture_wrong_fact' },
              { resourceId: randomUUID() },
              { resourceType: 'fixture_wrong_type' },
              { amount: '101' },
              { currency: 'USD' },
              { occurredAt: new Date(stored.occurredAt.getTime() + 1) },
              { recordedAt: new Date(0) },
            ]) {
              await assert.rejects(insert(overrides), badEvidence);
            }
            for (const update of [
              "status = 'ignored'",
              "status = 'quarantined', reason = 'unmatched_resource_no_business_rule', \"processedAt\" = now()",
              "status = 'review', reason = 'missing_resource', \"processedAt\" = now()",
              "status = 'review', reason = 'processing_exhausted'",
              'recoveries = recoveries + 2, "jobId" = gen_random_uuid()::text',
              'recoveries = recoveries + 1, "jobId" = gen_random_uuid()::text',
              '"jobId" = gen_random_uuid()::text',
            ]) {
              await assert.rejects(
                runtime.query(
                  'UPDATE public.payment_webhook_events SET ' +
                    update +
                    ' WHERE id = $1',
                  [event.id],
                ),
                badTransition,
              );
            }
            await assert.rejects(
              runtime.query(
                "UPDATE public.payment_webhook_events SET evidence = '{}' WHERE id = $1",
                [event.id],
              ),
              { code: '42501' },
            );
            const login = profile.binding.login;
            await fixture.psql(database, [
              '-c',
              `GRANT UPDATE ("eventHash") ON public.payment_webhook_events TO ${login}`,
            ]);
            try {
              await assert.rejects(
                runtime.query(
                  `UPDATE public.payment_webhook_events SET "eventHash" = repeat('d', 64) WHERE id = $1`,
                  [event.id],
                ),
                { code: '23514', constraint: 't28_t38_event_immutable' },
              );
            } finally {
              await fixture.psql(database, [
                '-c',
                `REVOKE UPDATE ("eventHash") ON public.payment_webhook_events FROM ${login}`,
              ]);
            }
            const complete = (
              reason = 'unmatched_resource_no_business_rule',
              useDatabaseTime = true,
              timestamp = null,
            ) =>
              runtime.query(
                `UPDATE public.payment_webhook_events
                  SET status = 'quarantined', reason = $2,
                      "processedAt" = CASE WHEN $3::boolean THEN CURRENT_TIMESTAMP ELSE $4::timestamptz END
                  WHERE id = $1`,
                [event.id, reason, useDatabaseTime, timestamp],
              );
            const unprocessed = async () => {
              const parent = await seed.paymentWebhookEvent.findUniqueOrThrow({
                where: { id: event.id },
              });
              assert.equal(parent.status, 'queued');
              assert.equal(parent.processedAt, null);
              assert.equal(
                await seed.paymentObservation.count({
                  where: { eventId: event.id },
                }),
                0,
              );
            };
            await assert.rejects(insert(), badCommit);
            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            assert.equal((await insert()).rowCount, 1);
            await assert.rejects(runtime.query('COMMIT'), badCommit);
            await unprocessed();

            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await assert.rejects(complete(), badTransition);
            await runtime.query('ROLLBACK');
            await unprocessed();

            for (const metadata of [
              ['unmatched_resource_conflicting_observations', true, null],
              ['unmatched_resource_no_business_rule', false, null],
              ['unmatched_resource_no_business_rule', false, new Date(0)],
            ]) {
              await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
              assert.equal((await insert()).rowCount, 1);
              await assert.rejects(complete(...metadata), badTransition);
              await runtime.query('ROLLBACK');
              await unprocessed();
            }

            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await insert();
            assert.equal((await complete()).rowCount, 1);
            await assert.rejects(insert(), { code: '23505' });
            await runtime.query('ROLLBACK');
            await unprocessed();

            const concurrent = await profile.connect();
            try {
              await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
              await concurrent.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
              await concurrent.query(
                'SELECT id FROM public.payment_webhook_events WHERE id = $1',
                [event.id],
              );
              assert.equal((await insert()).rowCount, 1);
              assert.equal((await complete()).rowCount, 1);
              const rejected = assert.rejects(
                insert(undefined, concurrent),
                (error) => ['23505', '40001'].includes(error.code),
              );
              await runtime.query('COMMIT');
              await rejected;
              await concurrent.query('ROLLBACK');
            } finally {
              await concurrent.end();
            }
            const observation = await seed.paymentObservation.findUniqueOrThrow(
              {
                where: { eventId: event.id },
              },
            );
            const parent = await seed.paymentWebhookEvent.findUniqueOrThrow({
              where: { id: event.id },
            });
            assert.equal(parent.status, 'quarantined');
            assert.deepEqual(parent.processedAt, observation.recordedAt);
            await assert.rejects(insert(), { code: '23505' });

            const adverse = await seedEvent(profile, {
              resourceId: event.resourceId,
              eventType:
                profile === stripe
                  ? 'payment_intent.payment_failed'
                  : 'payments.failed',
            });
            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await runtime.query(
              `INSERT INTO public.payment_observations
                 (id, "eventId", provider, environment, "accountScope", "resourceId", "resourceType",
                  fact, "occurredAt", "amountMinor", currency)
                SELECT gen_random_uuid()::text, id, provider, environment, "accountScope", "resourceId",
                       "resourceType", "eventType", "occurredAt", 100, 'GBP'
                FROM public.payment_webhook_events WHERE id = $1`,
              [adverse.id],
            );
            await runtime.query(
              `UPDATE public.payment_webhook_events SET reason = 'unmatched_resource_conflicting_observations'
                WHERE id = $1`,
              [event.id],
            );
            await runtime.query(
              `UPDATE public.payment_webhook_events SET status = 'quarantined',
                reason = 'unmatched_resource_conflicting_observations', "processedAt" = CURRENT_TIMESTAMP
                WHERE id = $1`,
              [adverse.id],
            );
            await runtime.query('COMMIT');
            const conflicts = await seed.paymentWebhookEvent.findMany({
              where: { id: { in: [event.id, adverse.id] } },
            });
            assert.equal(conflicts.length, 2);
            assert.ok(
              conflicts.every(
                ({ reason }) =>
                  reason === 'unmatched_resource_conflicting_observations',
              ),
            );
          } finally {
            await runtime.end();
          }
        }

        const mandate = await seedEvent(goCardless, {
          eventType: 'mandates.replaced',
          resourceType: 'mandates',
          evidence: { replacementId: randomUUID() },
        });
        const runtime = await goCardless.connect();
        try {
          const {
            rows: [stored],
          } = await runtime.query(
            'SELECT "occurredAt" FROM public.payment_webhook_events WHERE id = $1',
            [mandate.id],
          );
          await assert.rejects(
            runtime.query(
              `INSERT INTO public.mandate_observations
                 (id, "eventId", provider, environment, "accountScope", fact, "resourceId", "replacementId", "occurredAt")
               VALUES (gen_random_uuid()::text, $1, 'gocardless', 'test', $2, $3, $4, $5, $6)`,
              [
                mandate.id,
                goCardless.accountScope,
                mandate.eventType,
                mandate.resourceId,
                randomUUID(),
                stored.occurredAt,
              ],
            ),
            badEvidence,
          );
        } finally {
          await runtime.end();
        }
      } finally {
        await seed.paymentObservation.deleteMany({
          where: { eventId: { in: ids } },
        });
        await seed.paymentWebhookEvent.deleteMany({
          where: { id: { in: ids } },
        });
        await seed.$disconnect();
      }
    });

    it('requires all affected payment and mandate classifications to commit together', async () => {
      const { t38_stripe: stripe, t38_gocardless: goCardless } =
        fixture.profiles.development;
      const db = stripe.binding.database;
      const admin = new Client(fixture.adminOptions(db));
      const ordinary = 'unmatched_resource_no_business_rule';
      const conflicted = 'unmatched_resource_conflicting_observations';
      const fixtureIds = [];
      const staleClassification = {
        code: '23514',
        constraint: 't28_t38_conflict_commit',
      };
      const seed = async (
        profile,
        resource,
        fact,
        account = profile.accountScope,
      ) => {
        const id = randomUUID();
        await admin.query(
          `INSERT INTO public.payment_webhook_events
              (id, provider, environment, "accountScope", "providerEventId", "eventHash",
               "eventType", "resourceId", "resourceType", "occurredAt", evidence)
            VALUES ($1, $2, 'test', $3, $1, repeat('e', 64), $4, $5, $6, now(), '{}')`,
          [
            id,
            profile.provider,
            account,
            fact,
            resource,
            profile === stripe ? 'payment_intents' : 'mandates',
          ],
        );
        fixtureIds.push(id);
        return id;
      };
      const classify = (client, ids, reason) =>
        client.query(
          `UPDATE public.payment_webhook_events SET status = 'quarantined', reason = $2,
            "processedAt" = coalesce("processedAt", CURRENT_TIMESTAMP)
          WHERE id = ANY($1::text[])`,
          [ids, reason],
        );
      const append = (client, id, mandate) =>
        client.query(
          `INSERT INTO public.${mandate ? 'mandate_observations' : 'payment_observations'}
            (id, "eventId", provider, environment, "accountScope", "resourceId",
             ${mandate ? '' : '"resourceType",'} fact, "occurredAt")
          SELECT gen_random_uuid()::text, id, provider, environment, "accountScope", "resourceId",
                 ${mandate ? '' : '"resourceType",'} "eventType", "occurredAt"
          FROM public.payment_webhook_events WHERE id = $1`,
          [id],
        );
      const state = async (ids) =>
        (
          await admin.query(
            `SELECT event.id, event.status, event.reason, event."processedAt",
                (SELECT count(*)::int FROM public.payment_observations WHERE "eventId" = event.id)
                + (SELECT count(*)::int FROM public.mandate_observations WHERE "eventId" = event.id) AS observations
          FROM public.payment_webhook_events AS event WHERE id = ANY($1::text[]) ORDER BY id`,
            [ids],
          )
        ).rows;
      await admin.connect();
      try {
        for (const [profile, positive, adverse] of [
          [stripe, 'payment_intent.succeeded', 'payment_intent.payment_failed'],
          [goCardless, 'mandates.active', 'mandates.failed'],
        ]) {
          const mandate = profile === goCardless;
          const runtime = await profile.connect();
          const peer = await (mandate ? stripe : goCardless).connect();
          const concurrent = await profile.connect();
          try {
            const resource = randomUUID();
            const first = await seed(profile, resource, positive);
            const second = await seed(profile, resource, positive);
            const conflict = await seed(profile, resource, adverse);
            const isolated = await seed(
              profile,
              resource,
              adverse,
              mandate ? 'OROther' : 'acct_Other',
            );
            const other = await seed(
              mandate ? stripe : goCardless,
              resource,
              mandate ? 'payment_intent.payment_failed' : 'mandates.failed',
            );
            // Seed an existing observation for a different account through the
            // fixture administrator. All attack and same-scope writes use the login.
            await admin.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await append(admin, isolated, mandate);
            await classify(admin, [isolated], ordinary);
            await admin.query('COMMIT');
            await peer.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await append(peer, other, !mandate);
            await classify(peer, [other], ordinary);
            await peer.query('COMMIT');

            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            for (const id of [first, second]) {
              assert.equal((await append(runtime, id, mandate)).rowCount, 1);
              assert.equal(
                (await classify(runtime, [id], ordinary)).rowCount,
                1,
              );
            }
            await runtime.query('COMMIT');
            const ids = [first, second, conflict, isolated, other];
            const before = await state(ids);
            assert.deepEqual(
              before.find(({ id }) => id === first)?.reason,
              ordinary,
            );

            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            assert.equal(
              (await append(runtime, conflict, mandate)).rowCount,
              1,
            );
            assert.equal(
              (await classify(runtime, [conflict], conflicted)).rowCount,
              1,
            );
            await assert.rejects(runtime.query('COMMIT'), staleClassification);
            assert.deepEqual(await state(ids), before);

            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await append(runtime, conflict, mandate);
            await classify(runtime, [conflict], conflicted);
            await assert.rejects(
              runtime.query('SET CONSTRAINTS ALL IMMEDIATE'),
              staleClassification,
            );
            await runtime.query('ROLLBACK');
            assert.deepEqual(await state(ids), before);

            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await append(runtime, conflict, mandate);
            assert.equal(
              (await classify(runtime, ids, conflicted)).rowCount,
              3,
            );
            await runtime.query('ROLLBACK');
            assert.deepEqual(await state(ids), before);

            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await append(runtime, conflict, mandate);
            assert.equal(
              (await classify(runtime, ids, conflicted)).rowCount,
              3,
            );
            await runtime.query('COMMIT');
            const after = await state(ids);
            assert.ok(after.every((row) => row.observations === 1));
            assert.deepEqual(
              after.filter((row) => [isolated, other].includes(row.id)),
              before.filter((row) => [isolated, other].includes(row.id)),
            );
            assert.ok(
              after
                .filter((row) => [first, second, conflict].includes(row.id))
                .every((row) => row.reason === conflicted),
            );

            const concurrentResource = randomUUID();
            const p = await seed(profile, concurrentResource, positive);
            const n = await seed(profile, concurrentResource, adverse);
            const transact = async (client, id) => {
              await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
              // Pin both snapshots before either transaction inserts.
              await client.query(
                'SELECT id FROM public.payment_webhook_events WHERE id = $1',
                [id],
              );
            };
            await Promise.all([transact(runtime, p), transact(concurrent, n)]);
            const commit = async (client, id) => {
              try {
                await append(client, id, mandate);
                await classify(client, [id], ordinary);
                await client.query('COMMIT');
                return id;
              } catch (error) {
                await client.query('ROLLBACK');
                assert.equal(error.code, '40001');
                return null;
              }
            };
            const outcomes = await Promise.all([
              commit(runtime, p),
              commit(concurrent, n),
            ]);
            assert.equal(outcomes.filter(Boolean).length, 1);
            const retry = outcomes[0] ? n : p;
            await runtime.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await append(runtime, retry, mandate);
            assert.equal(
              (await classify(runtime, [p, n], conflicted)).rowCount,
              2,
            );
            await runtime.query('COMMIT');
            assert.ok(
              (await state([p, n])).every(
                (row) => row.observations === 1 && row.reason === conflicted,
              ),
            );

            const missing = await seed(profile, '', positive);
            const result = await runtime.query(
              `UPDATE public.payment_webhook_events SET status = 'review',
                reason = 'missing_resource', "processedAt" = CURRENT_TIMESTAMP WHERE id = $1`,
              [missing],
            );
            assert.equal(result.rowCount, 1);
            assert.equal((await state([missing]))[0].observations, 0);
          } finally {
            await Promise.all([runtime.end(), peer.end(), concurrent.end()]);
          }
        }
      } finally {
        try {
          await admin.query('ROLLBACK');
          for (const table of [
            'payment_observations',
            'mandate_observations',
          ]) {
            await admin.query(
              `DELETE FROM public.${table} WHERE "eventId" = ANY($1::text[])`,
              [fixtureIds],
            );
          }
          await admin.query(
            'DELETE FROM public.payment_webhook_events WHERE id = ANY($1::text[])',
            [fixtureIds],
          );
        } finally {
          await admin.end();
        }
      }
    });

    it('enforces T38 row scopes through both restricted logins and recovers only their own seeded evidence', async () => {
      const profiles = fixture.profiles.development;
      const { t38_stripe: stripe, t38_gocardless: goCardless } = profiles;
      const { database } = stripe.binding;
      const seed = new PrismaClient({
        adapter: new PrismaPg(fixture.adminOptions(database)),
      });
      try {
        const { stdout } = await fixture.psql(database, [
          '-Atc',
          `SELECT count(*) FROM pg_class AS relation
            JOIN pg_namespace AS ns ON ns.oid = relation.relnamespace
            WHERE ns.nspname = 'public'
              AND relname IN ('payment_webhook_events', 'payment_webhook_deliveries',
                              'payment_observations', 'mandate_observations')
              AND relrowsecurity AND relforcerowsecurity`,
        ]);
        assert.equal(stdout.trim(), '4');
        const scopes = [
          [stripe.provider, 'test', stripe.accountScope],
          [goCardless.provider, 'test', goCardless.accountScope],
          [stripe.provider, 'test', 'acct_other'],
          [goCardless.provider, 'test', 'ORother'],
          [stripe.provider, 'live', stripe.accountScope],
          [goCardless.provider, 'live', goCardless.accountScope],
        ];
        const ids = [];
        const evidenceValues = [];
        for (const [provider, environment, accountScope] of scopes) {
          const payments = provider === 'stripe';
          const scope = { provider, environment, accountScope };
          const fact = payments
            ? 'payment_intent.succeeded'
            : 'mandates.active';
          const resourceType = payments ? 'payment_intents' : 'mandates';
          const resourceId = randomUUID();
          const occurredAt = new Date();
          const evidence = payments
            ? { amountMinor: '100', currency: 'GBP' }
            : {};
          const { id } = await seed.paymentWebhookEvent.create({
            data: {
              ...scope,
              resourceType,
              resourceId,
              occurredAt,
              eventType: fact,
              evidence,
              providerEventId: randomUUID(),
              eventHash: 'a'.repeat(64),
            },
            select: { id: true },
          });
          ids.push(id);
          evidenceValues.push({
            resourceId,
            resourceType,
            fact,
            occurredAt,
            ...evidence,
          });
          await seed.paymentWebhookDelivery.create({
            data: {
              ...scope,
              bodyHash: 'b'.repeat(64),
              outcome: 'accepted',
              eventIds: [id],
            },
          });
          if (ids.length > 2) {
            // Keep the original event queued for recovery isolation and use
            // a separate processed event for the observation visibility check.
            await seed.$transaction(
              async (tx) => {
                const hidden = await tx.paymentWebhookEvent.create({
                  data: {
                    ...scope,
                    resourceType,
                    resourceId,
                    occurredAt,
                    eventType: fact,
                    evidence,
                    providerEventId: randomUUID(),
                    eventHash: 'a'.repeat(64),
                  },
                  select: { id: true },
                });
                if (payments) {
                  await tx.$executeRaw`
                INSERT INTO public.payment_observations
                    (id, "eventId", provider, environment, "accountScope", "resourceId",
                     "resourceType", fact, "occurredAt", "amountMinor", currency)
                SELECT gen_random_uuid()::text, id, provider, environment, "accountScope", "resourceId",
                       "resourceType", "eventType", "occurredAt", ${evidence.amountMinor}::numeric,
                       ${evidence.currency}
                FROM public.payment_webhook_events WHERE id = ${hidden.id}`;
                } else {
                  await tx.$executeRaw`
                INSERT INTO public.mandate_observations
                    (id, "eventId", provider, environment, "accountScope", "resourceId", fact, "occurredAt")
                SELECT gen_random_uuid()::text, id, provider, environment, "accountScope", "resourceId",
                       "eventType", "occurredAt"
                FROM public.payment_webhook_events WHERE id = ${hidden.id}`;
                }
                await tx.$executeRaw`
                UPDATE public.payment_webhook_events SET status = 'quarantined',
                  reason = 'unmatched_resource_no_business_rule', "processedAt" = CURRENT_TIMESTAMP
                WHERE id = ${hidden.id}`;
              },
              { isolationLevel: 'Serializable' },
            );
          }
        }
        const insertPayment = `INSERT INTO public.payment_observations
          (id, "eventId", provider, environment, "accountScope", "resourceId", "resourceType", fact, "occurredAt", "amountMinor", currency)
          VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          RETURNING "eventId"`;
        const insertMandate = `INSERT INTO public.mandate_observations
          (id, "eventId", provider, environment, "accountScope", "resourceId", fact, "occurredAt")
          VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7)
          RETURNING "eventId"`;
        const paymentValues = (index) => {
          const {
            resourceId,
            resourceType,
            fact,
            occurredAt,
            amountMinor,
            currency,
          } = evidenceValues[index];
          return [
            ids[index],
            ...scopes[index],
            resourceId,
            resourceType,
            fact,
            occurredAt,
            amountMinor,
            currency,
          ];
        };
        const mandateValues = (index) => {
          const { resourceId, fact, occurredAt } = evidenceValues[index];
          return [ids[index], ...scopes[index], resourceId, fact, occurredAt];
        };

        for (const [index, profile] of [stripe, goCardless].entries()) {
          const runtime = await profile.connect();
          const peer = index === 0 ? goCardless : stripe;
          const peerSchema = 't38_jobs_' + peer.provider;
          const schema = 't38_jobs_' + profile.provider;
          try {
            for (const query of [
              'SELECT * FROM public.members',
              'SELECT * FROM public.member_accounts',
              'UPDATE public.member_accounts SET current_balance = 0',
              'SELECT * FROM public.loans',
              'SELECT * FROM public.repayment_transactions',
              'SELECT * FROM public.savings_transactions',
              'SELECT * FROM public.withdrawal_transactions',
              'SELECT * FROM public.payment_webhook_deliveries',
              'INSERT INTO public.payment_webhook_deliveries DEFAULT VALUES',
              'INSERT INTO public.payment_webhook_events DEFAULT VALUES',
              "UPDATE public.payment_webhook_events SET evidence = '{}'",
              'UPDATE public.payment_webhook_events SET "accountScope" = \'acct_other\'',
              "UPDATE public.payment_observations SET fact = 'denied'",
              "UPDATE public.mandate_observations SET fact = 'denied'",
              'DELETE FROM public.payment_observations',
              'SELECT * FROM t36_jobs.queue',
              'SELECT * FROM ' + peerSchema + '.queue',
              'CREATE TABLE ' + schema + '.denied (id int)',
              'REINDEX INDEX ' + schema + '.queue_stats_i1',
            ]) {
              await assert.rejects(runtime.query(query), { code: '42501' });
            }

            const crossEnvironment = new Client({
              host: profile.binding.host,
              port: profile.binding.port,
              database: fixture.profiles.staging.api.binding.database,
              user: profile.binding.login,
              password: decodeURIComponent(new URL(profile.url).password),
              ssl: { ca: fixture.ca },
            });
            try {
              await assert.rejects(crossEnvironment.connect(), {
                code: '42501',
              });
            } finally {
              await crossEnvironment.end();
            }

            const visible = () =>
              runtime.query(
                'SELECT id FROM public.payment_webhook_events ORDER BY id',
              );
            assert.deepEqual((await visible()).rows, [{ id: ids[index] }]);
            await runtime.query(
              "SELECT set_config('t28.payment_account_scope', $1, false)",
              [peer.accountScope],
            );
            await runtime.query(
              "SELECT set_config('t28.payment_environment', 'live', false)",
            );
            assert.deepEqual((await visible()).rows, [{ id: ids[index] }]);
            await runtime.query('SET row_security = off');
            await assert.rejects(visible(), { code: '42501' });
            await runtime.query('RESET row_security');

            assert.equal(
              (
                await runtime.query(
                  'UPDATE public.payment_webhook_events SET reason = reason WHERE id = $1',
                  [ids[index]],
                )
              ).rowCount,
              1,
            );
            assert.equal(
              (
                await runtime.query(
                  'UPDATE public.payment_webhook_events SET reason = reason WHERE id <> $1',
                  [ids[index]],
                )
              ).rowCount,
              0,
            );
            for (const table of [
              'payment_observations',
              'mandate_observations',
            ]) {
              assert.equal(
                (await runtime.query('SELECT * FROM public.' + table)).rowCount,
                0,
              );
            }

            await runtime.query('BEGIN');
            try {
              const {
                rows: [stored],
              } = await runtime.query(
                'SELECT "occurredAt" FROM public.payment_webhook_events WHERE id = $1',
                [ids[index]],
              );
              evidenceValues[index].occurredAt = stored.occurredAt;
              const result =
                index === 0
                  ? await runtime.query(insertPayment, paymentValues(index))
                  : await runtime.query(insertMandate, mandateValues(index));
              assert.deepEqual(result.rows, [{ eventId: ids[index] }]);
            } finally {
              await runtime.query('ROLLBACK');
            }
            for (const [target, scope] of scopes.entries()) {
              if (target === index) continue;
              await assert.rejects(
                runtime.query(insertPayment, paymentValues(target)),
                {
                  code: '42501',
                },
              );
              if (scope[0] === 'gocardless') {
                await assert.rejects(
                  runtime.query(insertMandate, mandateValues(target)),
                  {
                    code: '42501',
                  },
                );
              }
            }
            const reparented =
              index === 0 ? paymentValues(index) : mandateValues(index);
            reparented[0] = ids[index === 0 ? 1 : 0];
            await assert.rejects(
              runtime.query(
                index === 0 ? insertPayment : insertMandate,
                reparented,
              ),
              { code: '23503' },
            );

            // Exercise WITH CHECK even if an owner accidentally widens the column ACL.
            await fixture.psql(database, [
              '-c',
              'GRANT UPDATE ("accountScope", environment, provider) ON public.payment_webhook_events TO ' +
                profile.binding.login,
              '-c',
              'GRANT SELECT ON public.payment_webhook_deliveries TO ' +
                profile.binding.login,
            ]);
            try {
              assert.equal(
                (
                  await runtime.query(
                    'SELECT * FROM public.payment_webhook_deliveries',
                  )
                ).rowCount,
                0,
              );
              for (const scope of scopes.filter(
                (_, target) => target !== index,
              )) {
                await assert.rejects(
                  runtime.query(
                    'UPDATE public.payment_webhook_events SET provider = $2, environment = $3, "accountScope" = $4 WHERE id = $1',
                    [ids[index], ...scope],
                  ),
                  { code: '42501' },
                );
              }
            } finally {
              await fixture.psql(database, [
                '-c',
                'REVOKE UPDATE ("accountScope", environment, provider) ON public.payment_webhook_events FROM ' +
                  profile.binding.login,
                '-c',
                'REVOKE SELECT ON public.payment_webhook_deliveries FROM ' +
                  profile.binding.login,
              ]);
            }
          } finally {
            await runtime.end();
          }
        }

        for (const [index, profile] of [stripe, goCardless].entries()) {
          const reversePeerId = index === 1 ? randomUUID() : undefined;
          if (reversePeerId) {
            await seed.$executeRaw`
              INSERT INTO public.payment_webhook_events
                (id, provider, environment, "accountScope", "providerEventId", "eventHash",
                 "eventType", "resourceId", "resourceType", "occurredAt", evidence)
              SELECT ${reversePeerId}, provider, environment, "accountScope", ${reversePeerId}, "eventHash",
                     "eventType", "resourceId", "resourceType", "occurredAt", evidence
              FROM public.payment_webhook_events WHERE id = ${ids[0]}`;
          }
          await runTask(profile, undefined, undefined, async (readOutput) => {
            await until(
              async () =>
                (
                  await seed.paymentWebhookEvent.findUnique({
                    where: { id: ids[index] },
                  })
                ).status === 'quarantined',
              'T38 did not process the authorized sandbox fixture',
            );
            const recovered = await seed.paymentWebhookEvent.findUniqueOrThrow({
              where: { id: ids[index] },
            });
            assert.equal(recovered.recoveries, 1);
            assert.ok(recovered.jobId);
            const runtime = await profile.connect();
            try {
              await assert.rejects(
                runtime.query(
                  "UPDATE public.payment_webhook_events SET status = 'queued' WHERE id = $1",
                  [recovered.id],
                ),
                { code: '23514', constraint: 't28_t38_event_transition' },
              );
              await assert.rejects(
                runtime.query(
                  'UPDATE public.payment_webhook_events SET recoveries = 0 WHERE id = $1',
                  [recovered.id],
                ),
                { code: '23514', constraint: 't28_t38_event_transition' },
              );
            } finally {
              await runtime.end();
            }
            assert.equal(
              await seed.paymentWebhookEvent.count({
                where: {
                  id: { in: ids.slice(index + 1) },
                  status: 'queued',
                  jobId: null,
                  recoveries: 0,
                },
              }),
              ids.length - index - 1,
            );
            if (reversePeerId) {
              const reversePeer =
                await seed.paymentWebhookEvent.findUniqueOrThrow({
                  where: { id: reversePeerId },
                });
              assert.equal(reversePeer.status, 'queued');
              assert.equal(reversePeer.recoveries, 0);
              assert.equal(reversePeer.jobId, null);
            }
            if (index === 0) {
              const owner = new Client(fixture.adminOptions(database));
              await owner.connect();
              try {
                const { rows } = await owner.query(
                  `SELECT pg_terminate_backend(pid) AS terminated
                   FROM pg_stat_activity WHERE datname = current_database()
                     AND usename = $1 AND application_name LIKE 'pgboss:%'`,
                  [profile.binding.login],
                );
                assert.ok(rows.some((row) => row.terminated));
                await until(
                  () =>
                    readOutput()
                      .split('\n')
                      .some(
                        (line) =>
                          line.includes('"event":"t28.queue_signal"') &&
                          line.includes('"provider":"stripe"') &&
                          line.includes('"severity":"error"'),
                      ),
                  'T38 did not emit a structured queue failure',
                );
              } finally {
                await owner.end();
              }
            }
          });
        }
        assert.equal(
          await seed.paymentObservation.count({ where: { eventId: ids[0] } }),
          1,
        );
        assert.equal(
          await seed.mandateObservation.count({ where: { eventId: ids[1] } }),
          1,
        );
      } finally {
        await seed.$disconnect();
      }
    });

    it('issues durable scoped recovery generations through both restricted logins', async () => {
      const { t38_stripe: stripe, t38_gocardless: goCardless } =
        fixture.profiles.development;
      const database = stripe.binding.database;
      const seed = new PrismaClient({
        adapter: new PrismaPg(fixture.adminOptions(database)),
      });
      const admin = new Client(fixture.adminOptions(database));
      const contexts = [];
      const badTransition = {
        code: '23514',
        constraint: 't28_t38_event_transition',
      };
      const history = (eventId) =>
        admin.query(
          'SELECT * FROM t28_recovery.attempts WHERE event_id = $1 ORDER BY generation',
          [eventId],
        );
      const reserve = async (client, eventId) => {
        const {
          rows: [event],
        } = await client.query(
          `UPDATE public.payment_webhook_events SET recoveries = recoveries + 1
            WHERE id = $1 RETURNING "jobId", recoveries`,
          [eventId],
        );
        return event;
      };
      const seedEvent = (profile, more = {}) =>
        seed.paymentWebhookEvent.create({
          data: {
            provider: profile.provider,
            environment: 'test',
            accountScope: profile.accountScope,
            resourceId: randomUUID(),
            resourceType: profile === stripe ? 'payment_intents' : 'payments',
            eventType:
              profile === stripe
                ? 'payment_intent.succeeded'
                : 'payments.confirmed',
            evidence: {},
            occurredAt: new Date(),
            providerEventId: randomUUID(),
            eventHash: 'e'.repeat(64),
            ...more,
          },
        });
      try {
        await admin.connect();
        for (const profile of [stripe, goCardless]) {
          const client = await profile.connect();
          const schema = 't38_jobs_' + profile.provider;
          const context = { profile, client, schema };
          contexts.push(context);
          await client.query(
            `SELECT ${schema}.create_queue('t38-dead', '{"policy":"standard"}')`,
          );
          await client.query(
            `SELECT ${schema}.create_queue('t38-evidence', '{"policy":"standard","deadLetter":"t38-dead"}')`,
          );
          const event = await seedEvent(profile);
          const another = await seedEvent(profile);
          context.id = event.id;
          context.anotherJob = (await reserve(client, another.id)).jobId;

          await client.query('BEGIN');
          const rolledBack = await reserve(client, event.id);
          assert.equal((await history(event.id)).rowCount, 0);
          await client.query('ROLLBACK');
          assert.equal(
            (
              await client.query(`SELECT id FROM ${schema}.job WHERE id = $1`, [
                rolledBack.jobId,
              ])
            ).rowCount,
            0,
          );
          assert.equal((await history(event.id)).rowCount, 0);
          const first = await reserve(client, event.id);
          assert.equal(first.recoveries, 1);
          assert.notEqual(first.jobId, rolledBack.jobId);
          context.firstJob = first.jobId;
        }

        for (const context of contexts) {
          const { profile, client, schema, id, firstJob, anotherJob } = context;
          const peer = contexts.find((other) => other !== context);
          // Match the queue association before cleanup and verify the durable
          // record with the test administrator, outside runtime privileges.
          const {
            rows: [first],
          } = await history(id);
          assert.deepEqual(
            [
              first.event_id,
              first.provider,
              first.environment,
              first.account_scope,
              first.generation,
              first.job_id,
            ],
            [id, profile.provider, 'test', profile.accountScope, 1, firstJob],
          );
          assert.ok(first.attempt_id && first.created_at instanceof Date);
          assert.deepEqual(
            (
              await client.query(
                `SELECT name, data, state FROM ${schema}.job WHERE id = $1`,
                [firstJob],
              )
            ).rows,
            [{ name: 't38-evidence', data: { eventId: id }, state: 'created' }],
          );
          for (const statement of [
            'SELECT * FROM t28_recovery.attempts',
            'INSERT INTO t28_recovery.attempts DEFAULT VALUES',
            'UPDATE t28_recovery.attempts SET generation = 0',
            'DELETE FROM t28_recovery.attempts',
          ]) {
            await assert.rejects(client.query(statement), { code: '42501' });
          }
          for (const hidden of [
            { id: peer.id },
            await seedEvent(profile, {
              accountScope: profile === stripe ? 'acct_hidden' : 'ORhidden',
            }),
            await seedEvent(profile, { environment: 'live' }),
          ]) {
            const before = (await history(hidden.id)).rows;
            assert.equal(await reserve(client, hidden.id), undefined);
            assert.deepEqual((await history(hidden.id)).rows, before);
          }

          const wrongQueue = randomUUID();
          await client.query(
            `INSERT INTO ${schema}.job (id, name, data) VALUES ($1, 't38-dead', $2)`,
            [wrongQueue, { eventId: id }],
          );
          for (const attemptedJob of [anotherJob, peer.firstJob, wrongQueue]) {
            await assert.rejects(
              client.query(
                'UPDATE public.payment_webhook_events SET recoveries = 2, "jobId" = $2 WHERE id = $1',
                [id, attemptedJob],
              ),
              badTransition,
            );
          }
          await assert.rejects(
            client.query(
              'UPDATE public.payment_webhook_events SET recoveries = 3 WHERE id = $1',
              [id],
            ),
            badTransition,
          );
          await assert.rejects(
            client.query(
              'UPDATE public.payment_webhook_events SET recoveries = 1, "jobId" = $2 WHERE id = $1',
              [id, randomUUID()],
            ),
            badTransition,
          );

          const exhaust = () =>
            client.query(
              "UPDATE public.payment_webhook_events SET status = 'review', reason = 'processing_exhausted' WHERE id = $1",
              [id],
            );
          for (const state of ['completed', 'cancelled', 'failed']) {
            await client.query(
              `UPDATE ${schema}.job_common SET state = $2 WHERE name = 't38-evidence' AND id = $1`,
              [firstJob, state],
            );
            await assert.rejects(reserve(client, id), badTransition);
            await assert.rejects(exhaust(), badTransition);
          }
          assert.equal((await history(id)).rowCount, 1);
          const cleanup = (job) =>
            client.query(
              `DELETE FROM ${schema}.job_common WHERE name = 't38-evidence' AND id = $1`,
              [job],
            );
          assert.equal((await cleanup(firstJob)).rowCount, 1);
          const attemptReinsertion = async (
            writer,
            table,
            name,
            data,
            job = firstJob,
          ) => {
            const result = await writer.query(
              `INSERT INTO ${table} (id, name, data) VALUES ($1, $2, $3) RETURNING id`,
              [job, name, data],
            );
            assert.equal(result.rowCount, 0);
          };
          for (const [writer, queue] of [
            [client, schema],
            [peer.client, peer.schema],
          ]) {
            for (const [name, data] of [
              ['t38-evidence', { eventId: id }],
              [
                't38-evidence',
                {
                  eventId: randomUUID(),
                  provider: peer.profile.provider,
                  accountScope: 'unbound',
                },
              ],
              ['t38-dead', { eventId: id }],
            ]) {
              await attemptReinsertion(writer, queue + '.job', name, data);
              await attemptReinsertion(
                writer,
                queue + '.job_common',
                name,
                data,
              );
            }
          }
          await assert.rejects(
            client.query(
              `CREATE OR REPLACE TRIGGER t28_recovery_job_insert BEFORE INSERT ON ${schema}.job_common
                FOR EACH ROW EXECUTE FUNCTION t28_recovery.check_queue_identity()`,
            ),
            { code: '42501' },
          );
          await assert.rejects(
            client.query('SELECT t28_recovery.check_queue_identity()'),
            { code: '42501' },
          );
          await assert.rejects(
            client.query(
              "UPDATE t28_recovery.queue_identities SET state = 'pending' WHERE job_id = $1",
              [firstJob],
            ),
            { code: '42501' },
          );
          await assert.rejects(
            client.query(
              `UPDATE ${schema}.job_common SET id = $1 WHERE id = $2`,
              [firstJob, wrongQueue],
            ),
            { code: '23514', constraint: 't28_t38_queue_identity' },
          );
          const second = await reserve(client, id);
          assert.equal(second.recoveries, 2);
          assert.notEqual(second.jobId, firstJob);
          await attemptReinsertion(client, schema + '.job', 't38-evidence', {
            eventId: id,
          });
          assert.equal((await cleanup(second.jobId)).rowCount, 1);
          // The historical ID must stay unusable after physical queue deletion.
          await assert.rejects(
            client.query(
              'UPDATE public.payment_webhook_events SET recoveries = 3, "jobId" = $2 WHERE id = $1',
              [id, firstJob],
            ),
            badTransition,
          );
          const third = await reserve(client, id);
          assert.equal(third.recoveries, 3);
          for (const state of ['completed', 'cancelled', 'failed']) {
            await client.query(
              `UPDATE ${schema}.job_common SET state = $2 WHERE id = $1`,
              [third.jobId, state],
            );
            await assert.rejects(exhaust(), badTransition);
          }
          assert.equal((await cleanup(third.jobId)).rowCount, 1);
          await assert.rejects(reserve(client, id), badTransition);
          assert.equal((await exhaust()).rowCount, 1);
          const { rows: attempts } = await history(id);
          assert.deepEqual(
            attempts.map(({ generation, job_id }) => [generation, job_id]),
            [
              [1, firstJob],
              [2, second.jobId],
              [3, third.jobId],
            ],
          );
          context.attempts = attempts;

          const concurrent = await profile.connect();
          try {
            const racing = await seedEvent(profile);
            await concurrent.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            await concurrent.query(
              'SELECT id FROM public.payment_webhook_events WHERE id = $1',
              [racing.id],
            );
            await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
            const issued = await reserve(client, racing.id);
            const rejected = assert.rejects(reserve(concurrent, racing.id), {
              code: '40001',
            });
            await client.query('COMMIT');
            await rejected;
            await concurrent.query('ROLLBACK');
            assert.equal((await history(racing.id)).rowCount, 1);

            // A unique-index conflict catches reuse even if a snapshot predates
            // the reservation and the BEFORE trigger cannot see it.
            await concurrent.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
            await concurrent.query(
              'SELECT id FROM public.payment_webhook_events WHERE id = $1',
              [racing.id],
            );
            const staleSnapshotEvent = await seedEvent(profile);
            const onlyJob = await reserve(client, staleSnapshotEvent.id);
            await cleanup(onlyJob.jobId);
            await assert.rejects(
              concurrent.query(
                `INSERT INTO ${schema}.job (id, name, data) VALUES ($1, 't38-evidence', $2)`,
                [onlyJob.jobId, { eventId: staleSnapshotEvent.id }],
              ),
              (error) =>
                error.code === '40001' ||
                error.constraint === 't28_t38_queue_identity',
            );
            await concurrent.query('ROLLBACK');
            assert.equal((await history(staleSnapshotEvent.id)).rowCount, 1);

            const failed = await seedEvent(profile);
            await admin.query(`
              CREATE FUNCTION public.fixture_reject_recovery() RETURNS trigger LANGUAGE plpgsql AS $fn$
              BEGIN
                IF NEW.data->>'eventId' = TG_ARGV[0] THEN
                  RAISE EXCEPTION 'fixture deferred queue failure' USING ERRCODE = '23514';
                END IF;
                RETURN NULL;
              END $fn$;
              CREATE CONSTRAINT TRIGGER fixture_reject_recovery AFTER INSERT ON ${schema}.job_common
                DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.fixture_reject_recovery('${failed.id}')
            `);
            try {
              await client.query('BEGIN');
              const doomed = await reserve(client, failed.id);
              await assert.rejects(
                client.query('COMMIT'),
                /fixture deferred queue failure/,
              );
              assert.equal((await history(failed.id)).rowCount, 0);
              assert.equal(
                (
                  await admin.query(
                    'SELECT job_id FROM t28_recovery.queue_identities WHERE job_id = $1',
                    [doomed.jobId],
                  )
                ).rowCount,
                0,
              );
              assert.equal(
                (
                  await client.query(
                    `SELECT id FROM ${schema}.job WHERE id = $1`,
                    [doomed.jobId],
                  )
                ).rowCount,
                0,
              );
              assert.deepEqual(
                (
                  await client.query(
                    'SELECT recoveries, "jobId" FROM public.payment_webhook_events WHERE id = $1',
                    [failed.id],
                  )
                ).rows,
                [{ recoveries: 0, jobId: null }],
              );
            } finally {
              await admin.query(`DROP TRIGGER fixture_reject_recovery ON ${schema}.job_common;
                DROP FUNCTION public.fixture_reject_recovery()`);
            }

            const options = await managedOptions(profile);
            const db = new PrismaService(options);
            const jobs = new PaymentJobsService(db, options);
            const service = new PaymentWebhooksService(db, jobs);
            try {
              await db.onModuleInit();
              await jobs.start();
              const queue = 't38-evidence';
              const ordinary = await jobs.boss.send(queue, { fixture: true });
              await jobs.boss.fail(queue, [issued.jobId, ordinary]);
              assert.equal(
                await jobs.boss.getJobById(queue, issued.jobId),
                null,
              );
              assert.equal(
                (await jobs.boss.getJobById(queue, ordinary)).state,
                'retry',
              );
              await jobs.boss.deleteJob(queue, ordinary);
              assert.equal(await jobs.boss.getJobById(queue, ordinary), null);

              const claim = async (target) => {
                await client.query(
                  `UPDATE ${schema}.job_common SET priority = 100000 WHERE id = $1`,
                  [target],
                );
                const [job] = await jobs.boss.fetch(queue, { batchSize: 1 });
                assert.equal(job.id, target);
                return job;
              };
              const staleAttempt = await reserve(client, racing.id);
              const stale = await claim(staleAttempt.jobId);
              await cleanup(stale.id);
              await attemptReinsertion(
                client,
                schema + '.job_common',
                queue,
                stale.data,
                stale.id,
              );
              await withEnvironment(taskEnvironment(profile), async () => {
                await service.process(racing.id, stale.id);
                assert.equal(
                  (
                    await client.query(
                      'SELECT status FROM public.payment_webhook_events WHERE id = $1',
                      [racing.id],
                    )
                  ).rows[0].status,
                  'queued',
                );
                const replacement = await reserve(client, racing.id);
                const current = await claim(replacement.jobId);
                await Promise.all([
                  service.process(stale.data.eventId, stale.id),
                  service.process(current.data.eventId, current.id),
                ]);
              });
              assert.equal(
                await seed.paymentObservation.count({
                  where: { eventId: racing.id },
                }),
                1,
              );
              assert.equal(
                (
                  await seed.paymentWebhookEvent.findUniqueOrThrow({
                    where: { id: racing.id },
                  })
                ).status,
                'quarantined',
              );
              await cleanup(staleAttempt.jobId); // The stale callback cannot recreate this job.
              const max = await seedEvent(profile);
              for (let generation = 1; generation < 3; generation++) {
                const job = await reserve(client, max.id);
                assert.equal((await cleanup(job.jobId)).rowCount, 1);
              }
              const final = await reserve(client, max.id);
              const finalClaim = await claim(final.jobId);
              await client.query('BEGIN');
              await client.query(
                'SELECT id FROM public.payment_webhook_events WHERE id = $1 FOR UPDATE',
                [max.id],
              );
              await withEnvironment(taskEnvironment(profile), async () => {
                const callback = service.process(max.id, finalClaim.id);
                await cleanup(finalClaim.id);
                await client.query(
                  `UPDATE public.payment_webhook_events
                  SET status = 'review', reason = 'processing_exhausted' WHERE id = $1`,
                  [max.id],
                );
                await client.query('COMMIT');
                await callback;
              });
              const reviewed = await seed.paymentWebhookEvent.findUniqueOrThrow(
                { where: { id: max.id } },
              );
              assert.equal(reviewed.reason, 'processing_exhausted');
              assert.equal(reviewed.status, 'review');
              assert.equal(reviewed.processedAt, null);
              assert.equal(
                await seed.paymentObservation.count({
                  where: { eventId: max.id },
                }),
                0,
              );
              assert.equal((await history(max.id)).rowCount, 3);
              await cleanup(finalClaim.id);
            } finally {
              await db.onModuleDestroy();
            }
          } finally {
            await concurrent.end();
          }
        }
        await fixture.install(database, fixture.installSettings.development);
        for (const { id, attempts } of contexts) {
          assert.deepEqual((await history(id)).rows, attempts);
        }
      } finally {
        await Promise.all(contexts.map(({ client }) => client.end()));
        await admin.end();
        await seed.$disconnect();
      }
    });

    it('preserves the complete installed catalog and evidence after a late failure or unauthorized reinstall', async () => {
      const stripe = fixture.profiles.development.t38_stripe;
      const database = stripe.binding.database;
      const variables = fixture.installSettings.development;
      const admin = new Client(fixture.adminOptions(database));
      const invalid = randomUUID();
      const snapshot = async () =>
        (
          await admin.query(`
        WITH schemas AS (
          SELECT * FROM pg_namespace WHERE nspname IN
            ('public', 't28_identity', 't28_recovery', 't36_jobs', 't38_jobs_stripe', 't38_jobs_gocardless')
        ), relations AS (
          SELECT oid, relnamespace, relname, relowner, relacl, relrowsecurity, relforcerowsecurity
          FROM pg_class WHERE relnamespace IN (SELECT oid FROM schemas)
        ), routines AS (
          SELECT oid, proowner, proacl, prosecdef, proconfig, pg_get_functiondef(oid) AS definition
          FROM pg_proc WHERE pronamespace IN (SELECT oid FROM schemas)
        )
        SELECT jsonb_build_object(
          'identity', (SELECT jsonb_agg(to_jsonb(b) ORDER BY singleton) FROM t28_identity.database_binding AS b),
          'bindings', (SELECT jsonb_agg(to_jsonb(b) ORDER BY login) FROM t28_identity.workload_binding AS b),
          'database_acl', (SELECT to_jsonb(datacl) FROM pg_database WHERE datname = current_database()),
          'schemas', (SELECT jsonb_agg(to_jsonb(s) ORDER BY oid) FROM schemas AS s),
          'relations', (SELECT jsonb_agg(to_jsonb(r) ORDER BY oid) FROM relations AS r),
          'column_acls', (SELECT jsonb_agg(jsonb_build_array(attrelid, attnum, attacl) ORDER BY attrelid, attnum)
                          FROM pg_attribute WHERE attrelid IN (SELECT oid FROM relations) AND attacl IS NOT NULL),
          'routines', (SELECT jsonb_agg(to_jsonb(p) ORDER BY oid) FROM routines AS p),
          'policies', (SELECT jsonb_agg(to_jsonb(p) ORDER BY oid) FROM pg_policy AS p
                       WHERE polrelid IN (SELECT oid FROM relations)),
          'triggers', (SELECT jsonb_agg(jsonb_build_array(to_jsonb(t), pg_get_triggerdef(t.oid)) ORDER BY t.oid)
                       FROM pg_trigger AS t WHERE tgrelid IN (SELECT oid FROM relations)),
          'constraints', (SELECT jsonb_agg(jsonb_build_array(to_jsonb(c), pg_get_constraintdef(c.oid)) ORDER BY c.oid)
                          FROM pg_constraint AS c WHERE conrelid IN (SELECT oid FROM relations)),
          'indexes', (SELECT jsonb_agg(jsonb_build_array(to_jsonb(i), pg_get_indexdef(indexrelid)) ORDER BY indexrelid)
                      FROM pg_index AS i WHERE indrelid IN (SELECT oid FROM relations)),
          'ledger', (SELECT jsonb_agg(to_jsonb(a) ORDER BY attempt_id) FROM t28_recovery.attempts AS a),
          'queue_identities', (SELECT jsonb_agg(to_jsonb(i) ORDER BY job_id) FROM t28_recovery.queue_identities AS i),
          'events', (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM public.payment_webhook_events AS e),
          'payments', (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM public.payment_observations AS o),
          'mandates', (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM public.mandate_observations AS o),
          'deliveries', (SELECT jsonb_agg(to_jsonb(d) ORDER BY id) FROM public.payment_webhook_deliveries AS d)
        ) AS captured
      `)
        ).rows[0].captured;
      await admin.connect();
      try {
        const installed = await snapshot();
        assert.ok(installed.ledger.length > 0);
        assert.ok(
          installed.payments.length > 0 && installed.mandates.length > 0,
        );
        await assert.rejects(
          fixture.install(database, variables, { user: stripe.binding.login }),
          /42501: T28 installation requires a PostgreSQL superuser/,
        );
        assert.deepEqual(await snapshot(), installed);
        await admin.query(
          `
          INSERT INTO public.payment_webhook_events
            (id, provider, environment, "accountScope", "providerEventId", "eventHash",
             "eventType", "resourceType", "occurredAt", evidence, "processedAt")
          VALUES ($1, 'stripe', 'test', $2, $1, repeat('e', 64),
                  'payment_intent.succeeded', 'payment_intents', now(), '{}', now())
        `,
          [invalid, stripe.accountScope],
        );
        try {
          const invalidBefore = await snapshot();
          await assert.rejects(
            fixture.install(database, variables),
            (error) =>
              /23514: T28 historical evidence or event state violates integrity/.test(
                error.stderr,
              ) && error.stderr.includes(invalid),
          );
          assert.deepEqual(await snapshot(), invalidBefore);
        } finally {
          await admin.query(
            'DELETE FROM public.payment_webhook_events WHERE id = $1',
            [invalid],
          );
        }
        assert.deepEqual(await snapshot(), installed);
        await fixture.install(database, variables);
        const reinstalled = await snapshot();
        for (const key of [
          'identity',
          'bindings',
          'ledger',
          'queue_identities',
          'events',
          'payments',
          'mandates',
          'deliveries',
        ]) {
          assert.deepEqual(reinstalled[key], installed[key]);
        }
      } finally {
        await admin.end();
      }
    });
  },
);
