import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PgBoss, Queue } from 'pg-boss';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import type { Logger } from 'winston';
import { PrismaService } from '../database/prisma.service';
import {
  DATABASE_CONNECTION,
  databaseConnection,
  type DatabaseConnection,
} from '../database/database-connection';

export const JOB_SCHEMA = 't36_jobs';
export const QUEUES = {
  scan: 't36-overdue-scan',
  renewalScan: 't36-renewal-scan',
  email: 't36-reminder-email',
  sms: 't36-reminder-sms',
  events: 't36-provider-event',
  reconcile: 't36-reconcile',
  dead: 't36-dead-letter',
} as const;
export const RETRY_OPTIONS = {
  retryLimit: 5,
  retryDelay: 60,
  retryBackoff: true,
  retryDelayMax: 3600,
  expireInSeconds: 300,
  heartbeatSeconds: 60,
  retentionSeconds: 86400,
  deleteAfterSeconds: 604800,
} satisfies Omit<Queue, 'name'>;

@Injectable()
export class JobsService implements OnModuleDestroy {
  boss?: PgBoss;
  private library?: typeof import('pg-boss');
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private closingBoss?: Promise<void>;
  private accepting = false;

  constructor(
    prisma: PrismaService,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly logger: Logger,
    @Optional()
    @Inject(DATABASE_CONNECTION)
    private readonly configuredConnection?: DatabaseConnection,
  ) {
    // Prisma may have multiple module providers; its disconnect must await all
    // active workers regardless of Nest's module destruction order.
    prisma.beforeDisconnect(() => this.stop());
  }

  start(): Promise<void> {
    if (this.stopping)
      return Promise.reject(new Error('T36 jobs shutting down'));
    return (this.starting ??= this.initialize());
  }

  private async initialize(): Promise<void> {
    this.library = await import('pg-boss');
    if (this.stopping) throw new Error('T36 startup interrupted by shutdown');
    const boss = new this.library.PgBoss({
      ...databaseConnection(this.configuredConnection),
      schema: JOB_SCHEMA,
      migrate: false,
      createSchema: false,
      reindex: false,
      persistQueueStats: false,
      max: 4,
      connectionTimeoutMillis: 10000,
      persistWarnings: true,
      warningRetentionDays: 30,
    });
    this.boss = boss;
    boss.on('error', () => this.logger.error('T36 jobs error'));
    boss.on('warning', () => this.logger.warn('T36 jobs warning'));
    try {
      await boss.start();
      await boss.createQueue(QUEUES.dead, {
        retentionSeconds: 604800,
        deleteAfterSeconds: 604800,
      });
      for (const name of [
        QUEUES.scan,
        QUEUES.renewalScan,
        QUEUES.email,
        QUEUES.sms,
        QUEUES.events,
        QUEUES.reconcile,
      ]) {
        const options = { ...RETRY_OPTIONS, deadLetter: QUEUES.dead };
        await boss.createQueue(name, options);
        await boss.updateQueue(name, options);
      }
      if (this.stopping) throw new Error('T36 startup interrupted by shutdown');
      this.accepting = true;
    } catch (error) {
      await this.closeBoss();
      throw error;
    }
  }

  async enqueue(
    tx: Prisma.TransactionClient,
    name: string,
    data: object,
    id?: string,
  ) {
    if (!this.accepting || !this.boss || !this.library)
      throw new Error('T36 jobs unavailable');
    const jobId = await this.boss.send(name, data, {
      id,
      db: this.library.fromPrisma(tx),
    });
    if (!jobId) throw new Error('T36 enqueue did not create a job');
    return jobId;
  }

  stop(): Promise<void> {
    this.accepting = false;
    return (this.stopping ??= (async () => {
      if (this.starting) await this.starting.catch(() => undefined);
      await this.closeBoss();
    })());
  }

  private closeBoss(): Promise<void> {
    return (this.closingBoss ??=
      this.boss?.stop({ graceful: true, timeout: 30000 }) ?? Promise.resolve());
  }

  async onModuleDestroy() {
    await this.stop();
  }
}
