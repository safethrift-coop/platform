import { PaymentWebhooksModule } from './modules/payment-webhooks/payment-webhooks.module';
import { Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { validate } from './core/config/env.validation';
import { RedisModule } from './core/redis/redis.module';
import { AuthModule } from './modules/auth/auth.module';
import { DatabaseModule } from './core/database/database.module';
import type { DatabaseConnection } from './core/database/database-connection';
import { MembersModule } from './modules/members/members.module';
import { MembershipModule } from './modules/membership/membership.module';
import { LoggerModule } from './core/logger/logger.module';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { LoggingInterceptor } from './core/interceptors/logging.interceptor';
import { SavingsModule } from './modules/savings/savings.module';
import { PointsModule } from './modules/points/points.module';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { LoansModule } from './modules/loans/loans.module';
import { ScoringModule } from './modules/scoring/scoring.module';
import { ComplianceModule } from './modules/compliance/compliance.module';
import { RemindersModule } from './modules/reminders/reminders.module';
import { GovernanceModule } from './modules/governance/governance.module';
import { NotificationsModule } from './modules/notifications/notifications.module';

@Module({
  imports: [
    LoggerModule,
    ConfigModule.forRoot({
      isGlobal: true,
      validate,
      ignoreEnvFile: process.env.T28_SECRET_SOURCE === 'aws',
      envFilePath: ['.env.local', '.env'],
    }),
    ThrottlerModule.forRoot([
      { name: 'short', ttl: 60000, limit: 60 },
      { name: 'medium', ttl: 3600000, limit: 500 },
    ]),

    EventEmitterModule.forRoot(),

    DatabaseModule,
    RedisModule,
    AuthModule,
    MembersModule,
    MembershipModule,
    SavingsModule,
    ComplianceModule,
    PointsModule,
    LoansModule,
    ScoringModule,
    NotificationsModule,
    GovernanceModule,
    ...(process.env.T28_SECRET_SOURCE === 'aws'
      ? []
      : [RemindersModule, PaymentWebhooksModule]),
  ],
  controllers: [AppController],
  providers: [
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
  ],
})
export class AppModule {
  static withConnection(connection: DatabaseConnection): DynamicModule {
    return {
      module: AppModule,
      imports: [DatabaseModule.withConnection(connection)],
    };
  }
}
