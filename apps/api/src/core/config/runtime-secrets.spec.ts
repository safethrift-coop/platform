import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { fromHttp } from '@aws-sdk/credential-provider-http';
import { config as loadDotenv } from 'dotenv';
import { createHash } from 'node:crypto';
import { writeSync } from 'node:fs';
import {
  loadStartupEnvironment,
  resolveStartupDatabase,
  type Workload,
} from './runtime-secrets';

jest.mock('@aws-sdk/client-secrets-manager', () => ({
  ...jest.requireActual<typeof import('@aws-sdk/client-secrets-manager')>(
    '@aws-sdk/client-secrets-manager',
  ),
  SecretsManagerClient: jest.fn(),
}));
jest.mock('@aws-sdk/credential-provider-http', () => ({ fromHttp: jest.fn() }));
jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('node:fs', () => ({
  ...jest.requireActual<typeof import('node:fs')>('node:fs'),
  writeSync: jest.fn(),
}));

const send = jest.fn();
const destroy = jest.fn();
const credentials = jest.fn();
const dbUrl =
  'postgresql://worker:synthetic%40password@db.example:5432/safethrift?sslmode=verify-full';
const versionId = 'a9e8058a-4982-4843-b7e7-b0c2d170fb3d';
const environment = 'staging';
const workProfiles = [
  ['api', 'T28_API_DATABASE_SECRET_ARN'],
  ['t36', 'T28_T36_DATABASE_SECRET_ARN'],
  ['t38', 'T28_T38_DATABASE_SECRET_ARN'],
] as const satisfies readonly (readonly [Workload, string])[];

function awsConfig(workload: Workload, setting: string, stage = environment) {
  const path = workload === 't38' ? 't38/stripe' : workload;
  const arn = `arn:aws:secretsmanager:eu-west-2:111111111111:secret:safethrift/${stage}/${path}/postgresql-Ab12Cd`;
  return {
    arn,
    env: {
      NODE_ENV: stage,
      T28_SECRET_SOURCE: 'aws',
      AWS_REGION: 'eu-west-2',
      T28_AWS_ACCOUNT_ID: '111111111111',
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI:
        '/v2/credentials/synthetic-ecs-id',
      AWS_CONTAINER_CREDENTIALS_FULL_URI: 'https://example.invalid',
      AWS_CONTAINER_AUTHORIZATION_TOKEN: 'synthetic-container-token',
      AWS_SECRET_ACCESS_KEY: 'synthetic-ambient-key',
      DATABASE_URL: 'postgresql://localhost/ambient',
      T38_WORKER_PROVIDER: 'stripe',
      T38_STRIPE_TEST_ACCOUNT_ID: 'acct_fixture',
      [setting]: arn,
    } as NodeJS.ProcessEnv,
  };
}

function records() {
  return jest.mocked(writeSync).mock.calls.map(([fd, line]) => ({ fd, line }));
}

beforeEach(() => {
  jest.resetAllMocks();
  jest
    .mocked(SecretsManagerClient)
    .mockImplementation(
      () => ({ send, destroy }) as unknown as SecretsManagerClient,
    );
  jest.mocked(fromHttp).mockReturnValue(credentials);
});

describe('T28 startup database resolution', () => {
  it.each(['t38', 't38/gocardless'])(
    'rejects the %s database secret for a managed Stripe worker',
    async (path) => {
      const setting = 'T28_T38_DATABASE_SECRET_ARN';
      const { arn, env } = awsConfig('t38', setting);
      env[setting] = arn.replace('t38/stripe', path);
      await expect(resolveStartupDatabase('t38', env)).rejects.toMatchObject({
        code: 'database_secret_arn_invalid',
      });
      expect(SecretsManagerClient).not.toHaveBeenCalled();
    },
  );

  it.each(workProfiles)(
    'reads only the %s database secret',
    async (workload, setting) => {
      const { arn, env } = awsConfig(workload, setting);
      send.mockResolvedValue({
        ARN: arn,
        SecretString: JSON.stringify({ connectionString: dbUrl }),
        VersionId: versionId,
      });

      await expect(resolveStartupDatabase(workload, env)).resolves.toBe(dbUrl);
      expect(env.DATABASE_URL).toBe('postgresql://localhost/ambient');
      expect(SecretsManagerClient).toHaveBeenCalledWith({
        region: 'eu-west-2',
        credentials,
        ignoreConfiguredEndpointUrls: true,
        maxAttempts: 2,
      });
      expect(fromHttp).toHaveBeenCalledWith({
        awsContainerCredentialsRelativeUri: '/v2/credentials/synthetic-ecs-id',
        awsContainerCredentialsFullUri: '',
        awsContainerAuthorizationToken: '',
        awsContainerAuthorizationTokenFile: '',
        maxRetries: 0,
        timeout: 1000,
      });
      expect(send).toHaveBeenCalledTimes(1);
      const [command, options] = send.mock.calls[0] as [
        GetSecretValueCommand,
        { abortSignal: AbortSignal },
      ];
      expect(command).toBeInstanceOf(GetSecretValueCommand);
      expect(command.input).toEqual({
        SecretId: arn,
        VersionStage: 'AWSCURRENT',
      });
      expect(options.abortSignal).toBeInstanceOf(AbortSignal);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(records()).toHaveLength(1);
      const [{ fd, line: output }] = records();
      expect(fd).toBe(1);
      const line = String(output);
      const { timestamp, ...audit } = JSON.parse(line) as Record<
        string,
        string
      >;
      expect(new Date(timestamp).toISOString()).toBe(timestamp);
      expect(audit).toEqual({
        event: 't28.secret_retrieval',
        environment,
        workload,
        purpose: 'postgresql',
        outcome: 'retrieved',
        versionRef: createHash('sha256').update(versionId).digest('hex'),
      });
      for (const value of [dbUrl, 'synthetic', arn, versionId])
        expect(line).not.toContain(value);
    },
  );

  it.each([
    ['AccessDeniedException', 'access_denied'],
    ['ResourceNotFoundException', 'missing'],
    ['TimeoutError', 'unavailable'],
  ])(
    'redacts %s and never falls back to the environment',
    async (name, outcome) => {
      const { arn, env } = awsConfig('api', 'T28_API_DATABASE_SECRET_ARN');
      send.mockRejectedValue(
        Object.assign(new Error(`${dbUrl}: ${arn}`), { name }),
      );

      const startup = resolveStartupDatabase('api', env);
      await expect(startup).rejects.toThrow(
        `Startup configuration failed (database_secret_${outcome})`,
      );
      await expect(startup).rejects.toHaveProperty(
        'code',
        `database_secret_${outcome}`,
      );
      await expect(startup).rejects.not.toHaveProperty('cause');
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(records()).toHaveLength(1);
      expect(records()[0].fd).toBe(2);
      const line = String(records()[0].line);
      expect(JSON.parse(line)).toMatchObject({
        outcome,
        workload: 'api',
        environment,
      });
      expect(line).not.toContain(dbUrl);
      expect(line).not.toContain(arn);
      expect(line).not.toContain(name);
    },
  );

  it.each([
    ['absent string', {}],
    ['binary', { SecretBinary: Buffer.from(dbUrl) }],
    ['invalid JSON', { SecretString: dbUrl }],
    [
      'bundled JSON',
      {
        SecretString: JSON.stringify({
          connectionString: dbUrl,
          other: 'synthetic',
        }),
      },
    ],
    [
      'wrong scheme',
      {
        SecretString: JSON.stringify({
          connectionString: 'https://name:pass@db.example/db',
        }),
      },
    ],
    [
      'incomplete PostgreSQL URL',
      {
        SecretString: JSON.stringify({
          connectionString: 'postgresql://name@db.example/db',
        }),
      },
    ],
    [
      'malformed percent encoding',
      {
        SecretString: JSON.stringify({
          connectionString: 'postgresql://name:%zz@db.example/db',
        }),
      },
    ],
    [
      'identity override',
      {
        SecretString: JSON.stringify({
          connectionString: `${dbUrl}&user=other`,
        }),
      },
    ],
    [
      'missing version',
      {
        SecretString: JSON.stringify({ connectionString: dbUrl }),
        VersionId: undefined,
      },
    ],
    [
      'wrong response ARN',
      {
        SecretString: JSON.stringify({ connectionString: dbUrl }),
        ARN: 'different',
      },
    ],
  ])('fails closed for a %s secret', async (_label, response) => {
    const { arn, env } = awsConfig('t36', 'T28_T36_DATABASE_SECRET_ARN');
    send.mockResolvedValue({ ARN: arn, VersionId: versionId, ...response });
    await expect(resolveStartupDatabase('t36', env)).rejects.toMatchObject({
      code: 'database_secret_malformed',
    });
    expect(JSON.parse(String(records()[0].line))).toMatchObject({
      outcome: 'malformed',
    });
    expect(records()[0].line).not.toContain(dbUrl);
  });

  it.each([
    [
      'missing ARN',
      { T28_API_DATABASE_SECRET_ARN: undefined },
      'database_secret_arn_invalid',
    ],
    [
      'cross-account ARN',
      { T28_AWS_ACCOUNT_ID: '222222222222' },
      'database_secret_arn_invalid',
    ],
    [
      'cross-region ARN',
      { AWS_REGION: 'eu-west-1' },
      'database_secret_arn_invalid',
    ],
    [
      'cross-environment ARN',
      { NODE_ENV: 'development' },
      'database_secret_arn_invalid',
    ],
    [
      'cross-workload ARN',
      { T28_API_DATABASE_SECRET_ARN: awsConfig('t36', '').arn },
      'database_secret_arn_invalid',
    ],
    [
      'multiple ARNs',
      { T28_T36_DATABASE_SECRET_ARN: awsConfig('t36', '').arn },
      'unexpected_database_secret_arn',
    ],
    [
      'missing ECS credentials',
      { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined },
      'ecs_task_credentials_required',
    ],
    [
      'non-ECS credentials',
      { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '//example.invalid' },
      'ecs_task_credentials_required',
    ],
    [
      'production access',
      { NODE_ENV: 'production' },
      'secret_source_not_allowed',
    ],
    [
      'staging local fallback',
      { T28_SECRET_SOURCE: undefined },
      'secret_source_not_allowed',
    ],
  ])('rejects %s before making a request', async (_label, changes, code) => {
    const { env } = awsConfig('api', 'T28_API_DATABASE_SECRET_ARN');
    await expect(
      resolveStartupDatabase('api', { ...env, ...changes }),
    ).rejects.toMatchObject({ code });
    expect(fromHttp).not.toHaveBeenCalled();
    expect(SecretsManagerClient).not.toHaveBeenCalled();
  });

  it('supports local configuration without calling AWS', async () => {
    const env = {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://localhost/example',
    };
    loadStartupEnvironment(env);
    expect(loadDotenv).toHaveBeenCalledWith({
      path: ['.env.local', '.env'],
      quiet: true,
      processEnv: env,
    });
    await expect(resolveStartupDatabase('t38', env)).resolves.toBe(
      env.DATABASE_URL,
    );
    expect(SecretsManagerClient).not.toHaveBeenCalled();
    expect(fromHttp).not.toHaveBeenCalled();
  });

  it('fails closed for missing local configuration', async () => {
    await expect(
      resolveStartupDatabase('api', {
        NODE_ENV: 'development',
        DATABASE_URL: ' ',
      }),
    ).rejects.toMatchObject({
      code: 'database_url_required',
    });
    expect(SecretsManagerClient).not.toHaveBeenCalled();
  });

  it('does not load dotenv in AWS mode or allow dotenv to enable AWS', () => {
    loadStartupEnvironment({
      NODE_ENV: 'development',
      T28_SECRET_SOURCE: 'aws',
    });
    expect(loadDotenv).not.toHaveBeenCalled();

    const env: NodeJS.ProcessEnv = { NODE_ENV: 'development' };
    jest.mocked(loadDotenv).mockImplementation(() => {
      env.T28_SECRET_SOURCE = 'aws';
      return {};
    });
    expect(() => loadStartupEnvironment(env)).toThrow(
      'aws_mode_requires_process_configuration',
    );
  });
});
