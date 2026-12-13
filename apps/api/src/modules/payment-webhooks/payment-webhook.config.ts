export type PaymentProvider = 'stripe' | 'gocardless';
export const STRIPE_API_VERSION = '2026-09-30.endive' as const;
export const MAX_WEBHOOK_BYTES = 512 * 1024;

const providers = ['stripe', 'gocardless'] as const;

function paymentScope(name: PaymentProvider, env: NodeJS.ProcessEnv) {
  const prefix = name === 'stripe' ? 'T38_STRIPE_TEST' : 'T38_GOCARDLESS_TEST';
  const accountScope = env[`${prefix}_ACCOUNT_ID`];
  const accountFormat =
    name === 'stripe' ? /^acct_[A-Za-z0-9]+$/ : /^OR[A-Za-z0-9]+$/;
  if (!accountScope || !accountFormat.test(accountScope))
    throw new Error('Invalid T38 endpoint configuration');
  return { provider: name, environment: 'test' as const, accountScope };
}

export function managedPaymentScope(env: NodeJS.ProcessEnv = process.env) {
  const provider = env.T38_WORKER_PROVIDER;
  if (provider !== 'stripe' && provider !== 'gocardless')
    throw new Error('Invalid T38 managed worker provider');
  return paymentScope(provider, env);
}

export function paymentConfig(
  provider?: PaymentProvider,
  env: NodeJS.ProcessEnv = process.env,
) {
  const enabled = env.T38_WEBHOOKS_ENABLED ?? 'false';
  if (!['true', 'false'].includes(enabled))
    throw new Error('Invalid T38 enable flag');
  if (enabled === 'false') return undefined;
  if (!['development', 'test'].includes(env.NODE_ENV ?? 'development'))
    throw new Error('T38 intake is restricted to development/test');
  if (env.T38_ENVIRONMENT !== 'test')
    throw new Error('T38 live intake is disabled');
  const config = (name: PaymentProvider) => {
    const prefix =
      name === 'stripe' ? 'T38_STRIPE_TEST' : 'T38_GOCARDLESS_TEST';
    const secret = env[`${prefix}_WEBHOOK_SECRET`];
    if (
      !secret ||
      secret.trim() !== secret ||
      secret.length < 16 ||
      (name === 'stripe' && !secret.startsWith('whsec_'))
    )
      throw new Error('Invalid T38 endpoint configuration');
    return { ...paymentScope(name, env), secret };
  };
  // Validate both configured endpoints before starting any payment worker.
  const stripe = config('stripe');
  const gocardless = config('gocardless');
  return provider === 'gocardless' ? gocardless : stripe;
}

export function paymentWorkerConfig(
  provider?: PaymentProvider,
  env: NodeJS.ProcessEnv = process.env,
) {
  const scopes = paymentWorkerScopes(env);
  return provider
    ? scopes.find((scope) => scope.provider === provider)
    : scopes[0];
}

export function paymentWorkerScopes(env: NodeJS.ProcessEnv = process.env) {
  if (env.T38_WORKER_ENABLED !== 'true') {
    if (env.T28_SECRET_SOURCE === 'aws' || !paymentConfig(undefined, env))
      return [];
    return providers.map((provider) => paymentScope(provider, env));
  }
  if (
    (env.T38_WEBHOOKS_ENABLED ?? 'false') !== 'false' ||
    env.T38_ENVIRONMENT !== 'test' ||
    !['development', 'test', 'staging'].includes(env.NODE_ENV ?? 'development')
  )
    throw new Error('Invalid T38 standalone worker configuration');

  if (env.T28_SECRET_SOURCE === 'aws') return [managedPaymentScope(env)];
  return providers.map((provider) => paymentScope(provider, env));
}
