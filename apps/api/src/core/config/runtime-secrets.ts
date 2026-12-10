import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { fromHttp } from '@aws-sdk/credential-provider-http';
import { config as loadDotenv } from 'dotenv';
import { createHash } from 'node:crypto';
import { writeSync } from 'node:fs';
import { managedPaymentScope } from '../../modules/payment-webhooks/payment-webhook.config';

export type Workload = 'api' | 't36' | 't38';
type Environment = 'development' | 'test' | 'staging' | 'production';
type Outcome =
  | 'retrieved'
  | 'access_denied'
  | 'missing'
  | 'malformed'
  | 'unavailable';

const DATABASE_SECRET_SETTINGS = {
  api: 'T28_API_DATABASE_SECRET_ARN',
  t36: 'T28_T36_DATABASE_SECRET_ARN',
  t38: 'T28_T38_DATABASE_SECRET_ARN',
} as const;

export class StartupConfigurationError extends Error {
  constructor(readonly code: string) {
    super(`Startup configuration failed (${code})`);
  }
}

function environmentLabel(value: string | undefined): Environment | 'unknown' {
  switch (value) {
    case undefined:
    case 'development':
      return 'development';
    case 'test':
    case 'staging':
    case 'production':
      return value;
    default:
      return 'unknown';
  }
}

export function loadStartupEnvironment(env = process.env): void {
  if (
    (env.T28_SECRET_SOURCE ?? 'local') === 'local' &&
    ['development', 'test'].includes(environmentLabel(env.NODE_ENV))
  ) {
    loadDotenv({ path: ['.env.local', '.env'], quiet: true, processEnv: env });
    if ((env.T28_SECRET_SOURCE ?? 'local') !== 'local')
      throw new StartupConfigurationError(
        'aws_mode_requires_process_configuration',
      );
  }
}

export function reportStartupFailure(workload: Workload, error: unknown): void {
  writeSync(
    2,
    `${JSON.stringify({
      event: 't28.startup_failure',
      timestamp: new Date().toISOString(),
      workload,
      environment: environmentLabel(process.env.NODE_ENV),
      reason:
        error instanceof StartupConfigurationError
          ? error.code
          : 'initialization_failed',
    })}\n`,
  );
  process.exit(1);
}

function retrievalOutcome(
  error: unknown,
): Exclude<Outcome, 'retrieved' | 'malformed'> {
  const name = error instanceof Error ? error.name : undefined;
  if (name === 'AccessDeniedException' || name === 'AccessDenied')
    return 'access_denied';
  if (name === 'ResourceNotFoundException') return 'missing';
  return 'unavailable';
}

function parseManagedDatabase(secret: string | undefined): string | undefined {
  if (!secret) return;
  try {
    const payload: unknown = JSON.parse(secret);
    if (
      !payload ||
      typeof payload !== 'object' ||
      Object.keys(payload).length !== 1 ||
      !('connectionString' in payload) ||
      typeof payload.connectionString !== 'string'
    )
      return;

    const { connectionString } = payload;
    if (
      /[\s\\]/.test(connectionString) ||
      !/^postgres(?:ql)?:\/\//.test(connectionString)
    )
      return;
    const url = new URL(connectionString);
    const sslMode = url.searchParams.get('sslmode');
    if (
      !url.hostname ||
      !url.username ||
      !url.password ||
      !/^\/[^/]+$/.test(url.pathname) ||
      url.hash ||
      (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) ||
      [...url.searchParams.keys()].some((key) => key !== 'sslmode') ||
      url.searchParams.getAll('sslmode').length > 1 ||
      (sslMode !== null &&
        ![
          'disable',
          'allow',
          'prefer',
          'require',
          'verify-ca',
          'verify-full',
          'no-verify',
        ].includes(sslMode))
    )
      return;
    // pg decodes these fields when it opens the connection.
    for (const field of [url.username, url.password, url.pathname]) {
      if (decodeURIComponent(field).includes('\0')) return;
    }
    return connectionString;
  } catch {
    return undefined;
  }
}

export async function resolveStartupDatabase(
  workload: Workload,
  env = process.env,
): Promise<string> {
  const environment = environmentLabel(env.NODE_ENV);
  const source = env.T28_SECRET_SOURCE ?? 'local';
  if (source === 'local' && ['development', 'test'].includes(environment)) {
    if (Object.values(DATABASE_SECRET_SETTINGS).some((setting) => env[setting]))
      throw new StartupConfigurationError(
        'aws_mode_requires_process_configuration',
      );
    if (!env.DATABASE_URL?.trim())
      throw new StartupConfigurationError('database_url_required');
    return env.DATABASE_URL;
  }

  if (
    source !== 'aws' ||
    (environment !== 'development' && environment !== 'staging')
  ) {
    throw new StartupConfigurationError('secret_source_not_allowed');
  }

  const {
    AWS_REGION: region,
    T28_AWS_ACCOUNT_ID: account,
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: credentialsUri,
  } = env;
  if (
    !region ||
    !/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region) ||
    !account ||
    !/^\d{12}$/.test(account)
  ) {
    throw new StartupConfigurationError(
      'aws_environment_configuration_invalid',
    );
  }
  let secretPath: string = workload;
  if (workload === 't38') {
    try {
      secretPath += '/' + managedPaymentScope(env).provider;
    } catch {
      throw new StartupConfigurationError('t38_worker_configuration_invalid');
    }
  }
  const prefix = `arn:aws:secretsmanager:${region}:${account}:secret:safethrift/${environment}/${secretPath}/postgresql-`;
  const secretId = env[DATABASE_SECRET_SETTINGS[workload]];
  if (
    !secretId?.startsWith(prefix) ||
    !/^[A-Za-z0-9]{6}$/.test(secretId.slice(prefix.length))
  ) {
    throw new StartupConfigurationError('database_secret_arn_invalid');
  }
  if (
    Object.entries(DATABASE_SECRET_SETTINGS).some(
      ([consumer, setting]) => consumer !== workload && env[setting],
    )
  ) {
    throw new StartupConfigurationError('unexpected_database_secret_arn');
  }
  if (
    !credentialsUri ||
    !/^\/v2\/credentials\/[A-Za-z0-9-]+$/.test(credentialsUri)
  ) {
    throw new StartupConfigurationError('ecs_task_credentials_required');
  }

  function audit(outcome: Outcome, versionId?: string): void {
    const versionRef =
      versionId && createHash('sha256').update(versionId).digest('hex');
    const record = JSON.stringify({
      event: 't28.secret_retrieval',
      timestamp: new Date().toISOString(),
      environment,
      workload,
      purpose: 'postgresql',
      outcome,
      versionRef,
    });
    writeSync(outcome === 'retrieved' ? 1 : 2, `${record}\n`);
  }

  let response;
  let client: SecretsManagerClient | undefined;
  try {
    client = new SecretsManagerClient({
      region,
      ignoreConfiguredEndpointUrls: true,
      maxAttempts: 2,
      credentials: fromHttp({
        awsContainerCredentialsRelativeUri: credentialsUri,
        awsContainerCredentialsFullUri: '',
        awsContainerAuthorizationToken: '',
        awsContainerAuthorizationTokenFile: '',
        maxRetries: 0,
        timeout: 1000,
      }),
    });
    response = await client.send(
      new GetSecretValueCommand({
        SecretId: secretId,
        VersionStage: 'AWSCURRENT',
      }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
  } catch (error) {
    const outcome = retrievalOutcome(error);
    audit(outcome);
    throw new StartupConfigurationError(`database_secret_${outcome}`);
  } finally {
    client?.destroy();
  }

  const databaseUrl = parseManagedDatabase(response.SecretString);
  if (!databaseUrl || !response.VersionId || response.ARN !== secretId) {
    audit('malformed');
    throw new StartupConfigurationError('database_secret_malformed');
  }
  audit('retrieved', response.VersionId);
  return databaseUrl;
}
