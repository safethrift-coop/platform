import { readFile } from 'node:fs/promises';
import { PgBoss, getConstructionPlans } from 'pg-boss';
import pg from 'pg';
const connectionString = process.env.DATABASE_URL;
if (!connectionString)
  throw new Error('Explicit DATABASE_URL is required; no development fallback');
const provider = process.env.T38_WORKER_PROVIDER;
if (provider && provider !== 'stripe' && provider !== 'gocardless')
  throw new Error('Expected a supported T38 queue provider');
const schema = provider ? `t38_jobs_${provider}` : 't38_jobs';
const artifact = (
  await readFile(
    new URL(
      '../../../packages/prisma/pgboss/12.38.0-payment-install.sql',
      import.meta.url,
    ),
    'utf8',
  )
).replaceAll('t38_jobs', schema);
if (artifact !== getConstructionPlans(schema))
  throw new Error('Pinned pg-boss SQL artifact differs from installed package');
const client = new pg.Client({ connectionString });
await client.connect();
try {
  const { rows } = await client.query('SELECT to_regclass($1) AS installed', [
    `${schema}.version`,
  ]);
  if (!rows[0].installed) await client.query(artifact);
} finally {
  await client.end();
}
const boss = new PgBoss({
  connectionString,
  schema,
  migrate: false,
  createSchema: false,
  supervise: false,
  schedule: false,
});
boss.on('error', () => {});
try {
  await boss.start();
  console.log(
    `Verified pg-boss 12.38.0 schema version ${await boss.schemaVersion()}; no automatic upgrades.`,
  );
} finally {
  await boss.stop();
}
