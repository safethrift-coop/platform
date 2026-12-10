import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from 'pg';
import { getConstructionPlans } from 'pg-boss';

const exec = promisify(execFile);
const repository = fileURLToPath(new URL('../../../../', import.meta.url));
const prismaRoot = join(repository, 'packages/prisma');
export const sqlPath = (file) => join(prismaRoot, 't28', file);
const owner = 't28_fixture_owner';
const appOwner = 't28_fixture_app_owner';
const identityOwner = 't28_fixture_identity';
const lockOwner = 't28_fixture_lock';
const recoveryOwner = 't28_fixture_recovery';
const queueOwners = {
  t36_jobs: 't28_fixture_queue_owner',
  t38_jobs_stripe: 't28_fixture_stripe_queue',
  t38_jobs_gocardless: 't28_fixture_gc_queue',
};
const paymentScopes = { stripe: 'acct_fixture', gocardless: 'ORfixture' };
export const workloads = ['api', 't36', 't38_stripe', 't38_gocardless'];

export async function loopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function postgresFixture() {
  const directory = await mkdtemp(
    join(tmpdir(), 'safethrift-t28-integration-'),
  );
  const data = join(directory, 'data');
  const socket = join(directory, 'socket');
  const certificate = join(directory, 'server.crt');
  const key = join(directory, 'server.key');
  const port = await loopbackPort();
  const { stdout } = await exec('pg_config', ['--bindir']);
  const postgres = (command, args) => exec(join(stdout.trim(), command), args);
  let started = false;
  async function stop() {
    if (started)
      await postgres('pg_ctl', ['-D', data, '-w', '-m', 'fast', 'stop']);
    await rm(directory, { recursive: true, force: true });
  }
  const adminOptions = (database) => ({
    host: socket,
    port,
    database,
    user: owner,
    ssl: false,
  });
  const psql = (database, args, user = owner) =>
    exec(
      'psql',
      [
        '-X',
        '-v',
        'ON_ERROR_STOP=1',
        '-h',
        socket,
        '-p',
        String(port),
        '-U',
        user,
        '-d',
        database,
        ...args,
      ],
      { env: { PATH: process.env.PATH } },
    );
  const createDatabase = async (database, source = 'template1') => {
    await psql('postgres', [
      '-c',
      'CREATE DATABASE ' +
        database +
        ' TEMPLATE ' +
        source +
        ' ALLOW_CONNECTIONS false',
      '-c',
      'REVOKE CONNECT ON DATABASE ' + database + ' FROM PUBLIC',
      '-c',
      'ALTER DATABASE ' + database + ' ALLOW_CONNECTIONS true',
    ]);
  };

  try {
    await mkdir(socket);
    await postgres('initdb', [
      '-D',
      data,
      '-U',
      owner,
      '--auth-local=trust',
      '--auth-host=scram-sha-256',
      '--no-locale',
      '--encoding=UTF8',
    ]);
    await exec('openssl', [
      'req',
      '-new',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      key,
      '-out',
      certificate,
      '-days',
      '2',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
    ]);
    await chmod(key, 0o600);
    await postgres('pg_ctl', [
      '-D',
      data,
      '-l',
      join(directory, 'postgres.log'),
      '-o',
      '-h 127.0.0.1 -p ' +
        port +
        ' -k ' +
        socket +
        ' -c ssl=on -c ssl_cert_file=' +
        certificate +
        ' -c ssl_key_file=' +
        key,
      '-w',
      'start',
    ]);
    started = true;

    await psql('postgres', [
      '-c',
      'REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC',
    ]);
    const template = 'safethrift_t28_template_test';
    await createDatabase(template);
    for (const role of [
      appOwner,
      identityOwner,
      lockOwner,
      recoveryOwner,
      ...Object.values(queueOwners),
    ])
      await psql('postgres', ['-c', 'CREATE ROLE ' + role + ' NOLOGIN']);
    await psql(template, ['-c', 'ALTER SCHEMA public OWNER TO ' + appOwner]);
    const migrations = join(prismaRoot, 'prisma/migrations');
    for (const entry of (await readdir(migrations, { withFileTypes: true }))
      .filter((item) => item.isDirectory())
      .map((item) => item.name)
      .sort()) {
      await psql(template, [
        '-c',
        'SET ROLE ' + appOwner,
        '-f',
        join(migrations, entry, 'migration.sql'),
      ]);
    }
    for (const [schema, role] of Object.entries(queueOwners)) {
      const payment = schema !== 't36_jobs';
      const file = payment
        ? '12.38.0-payment-install.sql'
        : '12.38.0-install.sql';
      const artifact = (
        await readFile(join(prismaRoot, 'pgboss', file), 'utf8')
      ).replaceAll(payment ? 't38_jobs' : 't36_jobs', schema);
      if (getConstructionPlans(schema) !== artifact)
        throw new Error(
          'Fixture pg-boss schema differs from pinned install SQL',
        );
      await psql(template, [
        '-c',
        'GRANT CREATE ON DATABASE ' + template + ' TO ' + role,
        '-c',
        'SET ROLE ' + role,
        '-c',
        artifact,
      ]);
    }

    const ca = await readFile(certificate, 'utf8');
    const profiles = {};
    const installSettings = {};
    const maintenance = {};

    async function createLogin(login, database) {
      const password = randomUUID();
      // Identifiers and password are generated inside this disposable fixture.
      const admin = new Client(adminOptions('postgres'));
      await admin.connect();
      try {
        await admin.query(
          'CREATE ROLE ' + login + " LOGIN PASSWORD '" + password + "'",
        );
      } finally {
        await admin.end();
      }
      return {
        url: `postgresql://${login}:${password}@localhost:${port}/${database}?sslmode=verify-full`,
        async connect() {
          const client = new Client({
            host: 'localhost',
            port,
            database,
            user: login,
            password,
            ssl: { ca },
          });
          await client.connect();
          return client;
        },
      };
    }

    const install = (database, variables, { user = owner, before = [] } = {}) =>
      psql(
        database,
        [
          '-v',
          'VERBOSITY=verbose',
          ...Object.entries(variables).flatMap(([key, value]) => [
            '-v',
            key + '=' + value,
          ]),
          ...before.flatMap((statement) => ['-c', statement]),
          '-f',
          sqlPath('database-identity.sql'),
        ],
        user,
      );

    for (const environment of ['development', 'staging']) {
      const database = 'safethrift_t28_' + environment + '_test';
      const databaseId = randomUUID();
      await createDatabase(database, template);
      const variables = {
        t28_environment: environment,
        t28_database: database,
        t28_database_id: databaseId,
        t28_identity_owner: identityOwner,
        t28_lock_owner: lockOwner,
        t28_recovery_owner: recoveryOwner,
        t28_app_owner: appOwner,
        t28_t36_queue_owner: queueOwners.t36_jobs,
        t28_t38_stripe_queue_owner: queueOwners.t38_jobs_stripe,
        t28_t38_gocardless_queue_owner: queueOwners.t38_jobs_gocardless,
        t28_stripe_account: paymentScopes.stripe,
        t28_gocardless_account: paymentScopes.gocardless,
      };
      profiles[environment] = {};
      for (const identity of workloads) {
        const [workload, provider] = identity.split('_');
        const login = 't28_' + environment + '_' + identity;
        variables['t28_' + identity + '_role'] = login;
        const binding = {
          environment,
          workload,
          host: 'localhost',
          port,
          database,
          login,
          databaseId,
        };
        profiles[environment][identity] = {
          binding,
          provider,
          accountScope: paymentScopes[provider],
          ...(await createLogin(login, database)),
        };
      }
      await install(database, variables);
      installSettings[environment] = variables;

      const login = 't28_fixture_maintenance_' + environment;
      const credential = await createLogin(login, database);
      await psql(database, [
        '-c',
        'GRANT ' +
          queueOwners.t36_jobs +
          ' TO ' +
          login +
          ' WITH INHERIT FALSE',
        '-c',
        'GRANT CONNECT ON DATABASE ' + database + ' TO ' + login,
      ]);
      maintenance[environment] = {
        url: credential.url,
        binding: {
          environment,
          database,
          databaseId,
          host: 'localhost',
          port,
          login,
          owner: queueOwners.t36_jobs,
        },
      };
    }
    return {
      profiles,
      maintenance,
      createDatabase,
      createLogin,
      install,
      installSettings,
      template,
      ca,
      certificate,
      adminOptions,
      psql,
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
