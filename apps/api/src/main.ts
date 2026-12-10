import { configureRegistrationBody } from './modules/membership/registration/registration-body';
import { configurePaymentWebhookBody } from './modules/payment-webhooks/payment-webhook-body';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import helmet from 'helmet';
import { WinstonModule } from 'nest-winston';
import cookieParser from 'cookie-parser';
import { GlobalExceptionFilter } from './core/filters/global-exception.filter';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import {
  loadStartupEnvironment,
  reportStartupFailure,
  StartupConfigurationError,
} from './core/config/runtime-secrets';
import { resolveDatabaseConnection } from './core/database/database-connection';

async function bootstrap() {
  loadStartupEnvironment();
  if (
    process.env.T38_WORKER_ENABLED === 'true' ||
    (process.env.T28_SECRET_SOURCE === 'aws' &&
      (process.env.T36_JOBS_ENABLED === 'true' ||
        process.env.T38_WEBHOOKS_ENABLED === 'true' ||
        process.env.SAVINGS_SIMULATION_ENABLED === 'true'))
  )
    throw new StartupConfigurationError('api_workload_configuration_invalid');

  const database = await resolveDatabaseConnection('api');
  const { AppModule } = await import('./app.module.js');
  const { winstonConfig } = await import('./core/logger/logger.config.js');
  const app = await NestFactory.create(AppModule.withConnection(database), {
    rawBody: true,
    abortOnError: false,
    logger: WinstonModule.createLogger(winstonConfig),
  });

  configurePaymentWebhookBody(app);
  configureRegistrationBody(app);
  app.enableShutdownHooks();

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameSrc: ["'none'"],
        },
      },
      frameguard: { action: 'deny' },
      noSniff: true,
      hidePoweredBy: true,
    }),
  );

  app.use(cookieParser());

  app.useGlobalFilters(new GlobalExceptionFilter());

  app.enableCors({
    origin:
      process.env.NODE_ENV === 'production'
        ? ['https://safethrift.coop', 'https://app.safethrift.coop']
        : ['http://localhost:3001', 'http://localhost:2025'],
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.setGlobalPrefix('api/v1', {
    exclude: ['health'],
  });

  // Only enable Swagger in development
  // In production, API docs should not be publicly accessible
  if (process.env['NODE_ENV'] !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Safethrift API')
      .setDescription(
        'Safethrift cooperative finance platform — REST API documentation. ' +
          'All financial endpoints require a valid JWT access token.',
      )
      .setVersion('1.0')
      .setContact(
        'Safethrift Engineering',
        'https://safethrift.coop',
        'engineering@safethrift.coop',
      )
      .setLicense('Private', '')
      // This adds the Authorize button in the UI
      // so you can paste a JWT token and test protected endpoints
      .addBearerAuth(
        {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Paste your access token here',
        },
        'access-token', // this name is referenced in @ApiBearerAuth() decorators
      )
      .addTag('auth', 'Registration, login, password reset')
      .addTag('members', 'Member profile and GDPR controls')
      .addTag('membership', 'Membership applications and admin approval')
      .addTag('accounts', 'Savings accounts, deposits, and withdrawals')
      .addTag('points', 'Savings points balance and history')
      .build();

    const document = SwaggerModule.createDocument(app, swaggerConfig);

    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: {
        persistAuthorization: true, // token stays after page refresh
        tagsSorter: 'alpha',
        operationsSorter: 'alpha',
      },
    });
  }

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  console.log(`Safethrift API running on port ${port}`);
}

void bootstrap().catch((error: unknown) => reportStartupFailure('api', error));
