import { isIP } from 'node:net';
import type { PoolClient, PoolConfig } from 'pg';
import {
  managedPaymentScope,
  type PaymentProvider,
} from '../../modules/payment-webhooks/payment-webhook.config';
import {
  resolveStartupDatabase,
  StartupConfigurationError,
  type Workload,
} from '../config/runtime-secrets';

export const DATABASE_CONNECTION = Symbol('DATABASE_CONNECTION');

type ManagedDatabase = Pick<
  PoolConfig,
  'host' | 'port' | 'database' | 'user' | 'password' | 'ssl' | 'options'
> & {
  paymentProvider?: PaymentProvider;
  verify(client: PoolClient, done: (error?: Error) => void): void;
};

export type DatabaseConnection = string | ManagedDatabase;

type DatabaseBinding = {
  environment: 'development' | 'staging';
  workload: Workload;
  host: string;
  port: number;
  database: string;
  login: string;
  databaseId: string;
};

type DatabaseSession = {
  database: string;
  login: string;
  role: string;
  environment: string;
  workload: string;
  database_id: string;
  payment_provider: string | null;
  payment_environment: string | null;
  payment_account_scope: string | null;
  replication_role: string;
  tls: boolean;
};

const sessionQuery = {
  text: `
    SELECT pg_catalog.current_database() AS database,
           session_user AS login, current_user AS role,
           binding.environment, binding.workload, binding.database_id,
           binding.payment_provider, binding.payment_environment,
           binding.payment_account_scope,
           pg_catalog.current_setting('session_replication_role') AS replication_role,
           EXISTS (
             SELECT 1 FROM pg_catalog.pg_stat_ssl
             WHERE pid = pg_catalog.pg_backend_pid() AND ssl
           ) AS tls
    FROM t28_identity.current_binding AS binding`,
  query_timeout: 5000,
};

function expectedBinding(workload: Workload, env: NodeJS.ProcessEnv) {
  const { NODE_ENV: environment } = env;
  let binding: Partial<DatabaseBinding> | undefined;
  try {
    binding = JSON.parse(env.T28_DATABASE_BINDING ?? '') as
      | Partial<DatabaseBinding>
      | undefined;
  } catch {
    throw new StartupConfigurationError('database_binding_invalid');
  }
  if (
    (environment !== 'development' && environment !== 'staging') ||
    !binding ||
    binding.environment !== environment ||
    binding.workload !== workload ||
    typeof binding.host !== 'string' ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(binding.host) ||
    isIP(binding.host) !== 0 ||
    typeof binding.port !== 'number' ||
    !Number.isInteger(binding.port) ||
    binding.port < 1 ||
    binding.port > 65535 ||
    typeof binding.database !== 'string' ||
    !binding.database ||
    typeof binding.login !== 'string' ||
    !binding.login ||
    typeof binding.databaseId !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(binding.databaseId)
  )
    throw new StartupConfigurationError('database_binding_invalid');
  return {
    environment,
    workload,
    host: binding.host.toLowerCase(),
    port: binding.port,
    database: binding.database,
    login: binding.login,
    databaseId: binding.databaseId.toLowerCase(),
  } satisfies DatabaseBinding;
}

export async function resolveDatabaseConnection(
  workload: Workload,
  env = process.env,
): Promise<DatabaseConnection> {
  if (
    env.T28_SECRET_SOURCE !== 'aws' &&
    (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI ||
      env.AWS_CONTAINER_CREDENTIALS_FULL_URI ||
      env.T28_DATABASE_BINDING)
  )
    throw new StartupConfigurationError('secret_source_not_allowed');
  const url = await resolveStartupDatabase(workload, env);
  if (env.T28_SECRET_SOURCE !== 'aws') return url;

  const binding = expectedBinding(workload, env);
  const scope = workload === 't38' ? managedPaymentScope(env) : undefined;
  const parsed = new URL(url);
  if (
    parsed.searchParams.get('sslmode') !== 'verify-full' ||
    env.NODE_TLS_REJECT_UNAUTHORIZED === '0'
  )
    throw new StartupConfigurationError('database_tls_required');
  if (
    parsed.hostname.toLowerCase() !== binding.host ||
    Number(parsed.port || 5432) !== binding.port ||
    decodeURIComponent(parsed.pathname.slice(1)) !== binding.database ||
    decodeURIComponent(parsed.username) !== binding.login
  )
    throw new StartupConfigurationError('database_secret_target_mismatch');

  return {
    host: binding.host,
    port: binding.port,
    database: binding.database,
    user: binding.login,
    password: decodeURIComponent(parsed.password),
    paymentProvider: scope?.provider,
    ssl: {
      rejectUnauthorized: true,
      servername: binding.host,
      minVersion: 'TLSv1.2',
    },
    options: '-c search_path=public',
    // pg-pool calls verify before handing each new session to Prisma or pg-boss.
    verify(client, done) {
      void client.query<DatabaseSession>(sessionQuery).then(
        ({ rows: [session] }) => {
          if (
            session?.database === binding.database &&
            session.login === binding.login &&
            session.role === binding.login &&
            session.environment === binding.environment &&
            session.workload === binding.workload &&
            session.database_id === binding.databaseId &&
            session.payment_provider === (scope?.provider ?? null) &&
            session.payment_environment === (scope?.environment ?? null) &&
            session.payment_account_scope === (scope?.accountScope ?? null) &&
            session.replication_role === 'origin' &&
            session.tls === true
          ) {
            done();
          } else {
            done(new StartupConfigurationError('database_identity_mismatch'));
          }
        },
        () =>
          done(new StartupConfigurationError('database_identity_unavailable')),
      );
    },
  };
}

export function databaseConnection(configured?: DatabaseConnection) {
  if (typeof configured === 'object') return configured;
  if (process.env.T28_SECRET_SOURCE === 'aws')
    throw new Error('Managed database connection unavailable');
  return { connectionString: configured ?? process.env.DATABASE_URL };
}
