import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WinstonModule } from 'nest-winston';
import {
  loadStartupEnvironment,
  reportStartupFailure,
  StartupConfigurationError,
} from './core/config/runtime-secrets';
import { resolveDatabaseConnection } from './core/database/database-connection';
import { paymentWorkerConfig } from './modules/payment-webhooks/payment-webhook.config';

async function bootstrapWorker(workload: 't36' | 't38') {
  loadStartupEnvironment();
  if (workload === 't36') {
    if (
      process.env.T36_JOBS_ENABLED !== 'true' ||
      !['disabled', 'simulate'].includes(
        process.env.T36_EMAIL_MODE ?? 'disabled',
      ) ||
      !['disabled', 'simulate'].includes(process.env.T36_SMS_MODE ?? 'disabled')
    )
      throw new StartupConfigurationError('t36_worker_configuration_invalid');
  } else {
    try {
      if (process.env.T38_WORKER_ENABLED !== 'true' || !paymentWorkerConfig())
        throw new Error();
    } catch {
      throw new StartupConfigurationError('t38_worker_configuration_invalid');
    }
  }

  const database = await resolveDatabaseConnection(workload);
  const { DatabaseModule } = await import('./core/database/database.module.js');
  const { LoggerModule } = await import('./core/logger/logger.module.js');
  const { winstonConfig } = await import('./core/logger/logger.config.js');
  const workloadModule =
    workload === 't36'
      ? (await import('./modules/reminders/reminders.module.js'))
          .RemindersModule
      : (await import('./modules/payment-webhooks/payment-webhooks.module.js'))
          .PaymentWorkerModule;

  @Module({
    imports: [
      LoggerModule,
      DatabaseModule,
      DatabaseModule.withConnection(database),
      workloadModule,
    ],
  })
  class WorkerModule {}

  const worker = await NestFactory.createApplicationContext(WorkerModule, {
    abortOnError: false,
    logger: WinstonModule.createLogger(winstonConfig),
  });
  worker.enableShutdownHooks();
  console.log(`Safethrift ${workload} worker ready`);
}

const workload = process.argv[2];
if (workload !== 't36' && workload !== 't38') {
  console.error('Expected worker workload t36 or t38');
  process.exit(1);
}
void bootstrapWorker(workload).catch((error: unknown) =>
  reportStartupFailure(workload, error),
);
