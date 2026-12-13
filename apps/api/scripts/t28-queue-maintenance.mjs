import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import pg from 'pg';
import { PgBoss } from 'pg-boss';

const schemas = ['t36_jobs', 't38_jobs_stripe', 't38_jobs_gocardless'];
const freshnessSeconds = 15 * 60;
const archiveSql = new URL(
  '../../../packages/prisma/t28/t36-queue-statistics.sql',
  import.meta.url,
);

class MaintenanceError extends Error {}

function configuration() {
  try {
    const binding = JSON.parse(process.env.T28_MAINTENANCE_BINDING);
    const url = new URL(process.env.T28_MAINTENANCE_DATABASE_URL);
    if (
      !['development', 'staging'].includes(binding.environment) ||
      typeof binding.host !== 'string' ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(binding.host) ||
      isIP(binding.host) !== 0 ||
      !Number.isInteger(binding.port) ||
      binding.port < 1 ||
      binding.port > 65535 ||
      !['database', 'login', 'owner'].every(
        (field) => typeof binding[field] === 'string' && binding[field].length,
      ) ||
      typeof binding.databaseId !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
        binding.databaseId,
      ) ||
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !url.password ||
      url.hash ||
      url.search !== '?sslmode=verify-full' ||
      process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0'
    )
      throw new MaintenanceError('invalid_configuration');

    if (
      url.hostname.toLowerCase() !== binding.host.toLowerCase() ||
      Number(url.port || 5432) !== binding.port ||
      decodeURIComponent(url.pathname.slice(1)) !== binding.database ||
      decodeURIComponent(url.username) !== binding.login
    )
      throw new MaintenanceError('connection_target_mismatch');

    return { binding, password: decodeURIComponent(url.password) };
  } catch (error) {
    if (error instanceof MaintenanceError) throw error;
    throw new MaintenanceError('invalid_configuration');
  }
}

async function verifyAuthenticatedSession(client, binding) {
  // pg_stat_ssl can mask the backend's TLS details after SET ROLE.
  const {
    rows: [session],
  } = await client.query(
    `SELECT current_database() AS database, session_user AS login, current_user AS role,
            NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication) AS safe_login,
            EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl) AS tls
     FROM pg_roles WHERE rolname = session_user`,
  );
  if (
    session?.database !== binding.database ||
    session.login !== binding.login ||
    session.role !== binding.login ||
    !session.safe_login ||
    session.tls !== true
  )
    throw new MaintenanceError('database_identity_mismatch');
}

async function verifyIdentity(client, schema, binding) {
  const { rows } = await client.query(
    `SELECT current_database() AS database, session_user AS login, current_user AS role,
            binding.environment, binding.database_id, owner.rolname AS schema_owner,
            NOT (owner.rolsuper OR owner.rolbypassrls OR owner.rolcreaterole OR
                 owner.rolcreatedb OR owner.rolreplication) AS safe_owner
     FROM t28_identity.maintenance_binding AS binding
     CROSS JOIN pg_namespace AS ns
     JOIN pg_roles AS owner ON owner.oid = ns.nspowner
     WHERE ns.nspname = $1`,
    [schema],
  );
  const [session] = rows;
  if (
    rows.length !== 1 ||
    session.database !== binding.database ||
    session.login !== binding.login ||
    session.role !== binding.owner ||
    session.schema_owner !== binding.owner ||
    !session.safe_owner ||
    session.environment !== binding.environment ||
    session.database_id !== binding.databaseId.toLowerCase()
  )
    throw new MaintenanceError('database_identity_mismatch');

  const version = await client.query(
    `SELECT version FROM ${pg.escapeIdentifier(schema)}.version`,
  );
  if (version.rows.length !== 1 || version.rows[0].version !== 46)
    throw new MaintenanceError('queue_schema_version_mismatch');
}

async function archiveStatus(client) {
  const { rows } = await client.query(
    `SELECT count(*)::int AS "queueCount",
            count(snapshot.captured_on)::int AS "archivedQueueCount",
            min(snapshot.captured_on) AS "oldestLatestSnapshot",
            coalesce(bool_and(
              coalesce(snapshot.captured_on BETWEEN t36_jobs.job_now() - make_interval(secs => $1)
                                                    AND t36_jobs.job_now(), false)
            ), false) AS fresh
     FROM t36_jobs.queue AS queue
     LEFT JOIN LATERAL (
       SELECT captured_on FROM t36_jobs.queue_stats
       WHERE name = queue.name ORDER BY captured_on DESC LIMIT 1
     ) AS snapshot ON true`,
    [freshnessSeconds],
  );
  return rows[0];
}

async function main() {
  const [operation, queueSchema, flag, ...extra] = process.argv.slice(2);
  const reindex = operation === 'reindex' || operation === 'reindex-plan';
  const schema = reindex ? queueSchema : 't36_jobs';
  if (
    !['archive', 'freshness', 'reindex-plan', 'reindex'].includes(operation) ||
    !schemas.includes(schema) ||
    (!reindex && queueSchema !== undefined) ||
    (flag !== undefined && flag !== '--force') ||
    extra.length
  )
    throw new MaintenanceError('invalid_operation');

  const { binding, password } = configuration();
  const context = { operation, schema, environment: binding.environment };
  const client = new pg.Client({
    host: binding.host.toLowerCase(),
    port: binding.port,
    database: binding.database,
    user: binding.login,
    password,
    ssl: {
      rejectUnauthorized: true,
      servername: binding.host.toLowerCase(),
      minVersion: 'TLSv1.2',
    },
    application_name: 'safethrift-t28-queue-maintenance',
    options: '-c search_path=pg_catalog',
    connectionTimeoutMillis: 10000,
    lock_timeout: 5000,
    statement_timeout: operation === 'reindex' ? 600000 : 30000,
    query_timeout: operation === 'reindex' ? 610000 : 35000,
    idle_in_transaction_session_timeout: 10000,
  });
  let failed = false;
  const fail = (error) => {
    if (failed) return;
    failed = true;
    reportFailure(error, context);
  };
  client.on('error', fail);

  try {
    await client.connect();
    await verifyAuthenticatedSession(client, binding);
    if (binding.owner !== binding.login)
      await client.query(`SET ROLE ${pg.escapeIdentifier(binding.owner)}`);

    if (reindex) {
      // CONCURRENTLY commands must run outside transaction blocks.
      await verifyIdentity(client, schema, binding);
      if (operation === 'reindex') {
        const {
          rows: [{ locked }],
        } = await client.query(
          `SELECT pg_try_advisory_lock(
             hashtextextended(current_database() || ':t28:reindex:' || $1, 0)
           ) AS locked`,
          [schema],
        );
        if (!locked) throw new MaintenanceError('reindex_in_progress');
      }
      const boss = new PgBoss({
        schema,
        db: { executeSql: (text, values) => client.query(text, values) },
      });
      const commands = await boss.getReindexCommands({
        force: flag === '--force',
      });
      if (operation === 'reindex') {
        for (const command of commands) await client.query(command);
        if (failed) return;
        report({
          ...context,
          outcome: 'success',
          commandsExecuted: commands.length,
        });
      } else if (!failed) {
        report({ ...context, outcome: 'success', commands });
      }
      return;
    }

    await client.query(operation === 'archive' ? 'BEGIN' : 'BEGIN READ ONLY');
    await verifyIdentity(client, schema, binding);
    if (operation === 'archive')
      await client.query(await readFile(archiveSql, 'utf8'));
    const status = await archiveStatus(client);
    if (!status.fresh) {
      const reason =
        !status.queueCount || status.archivedQueueCount < status.queueCount
          ? 'archive_missing'
          : 'archive_stale';
      await client.query('ROLLBACK');
      if (failed) return;
      failed = true;
      report({ ...context, outcome: 'failure', reason, ...status });
      process.exitCode = 1;
      return;
    }
    await client.query('COMMIT');
    if (!failed) report({ ...context, outcome: 'success', ...status });
  } catch (error) {
    // Closing the session also rolls back any open archive transaction.
    fail(error);
  } finally {
    await client.end();
  }
}

function report(result) {
  const line = JSON.stringify({
    event: 't28.queue_maintenance',
    timestamp: new Date().toISOString(),
    ...result,
  });
  (result.outcome === 'success' ? console.log : console.error)(line);
}

function reportFailure(error, context) {
  const sqlState = /^[0-9A-Z]{5}$/.test(error?.code ?? '')
    ? error.code
    : undefined;
  report({
    ...context,
    outcome: 'failure',
    reason:
      error instanceof MaintenanceError ? error.message : 'database_error',
    sqlState,
  });
  process.exitCode = 1;
}

await main().catch((error) => reportFailure(error));
