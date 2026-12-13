import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { PgBoss } from 'pg-boss';
import { writeSync } from 'node:fs';
import { PrismaService } from '../../core/database/prisma.service';
import {
  DATABASE_CONNECTION,
  databaseConnection,
  type DatabaseConnection,
} from '../../core/database/database-connection';
export const PAYMENT_SCHEMA = 't38_jobs';
export const PAYMENT_QUEUES = {
  events: 't38-evidence',
  recovery: 't38-recovery',
  dead: 't38-dead',
} as const;
@Injectable()
export class PaymentJobsService implements OnModuleDestroy {
  boss?: PgBoss;
  private library?: typeof import('pg-boss');
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private closed?: Promise<void>;
  private accepting = false;
  constructor(
    prisma: PrismaService,
    @Optional()
    @Inject(DATABASE_CONNECTION)
    private readonly configuredConnection?: DatabaseConnection,
  ) {
    prisma.beforeDisconnect(() => this.stop());
  }
  start(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error('T38 shutting down'));
    return (this.starting ??= this.initialize());
  }
  private async initialize() {
    this.library = await import('pg-boss');
    if (this.stopping) throw new Error('T38 startup interrupted');
    const connection = databaseConnection(this.configuredConnection);
    const provider =
      'paymentProvider' in connection ? connection.paymentProvider : undefined;
    this.boss = new this.library.PgBoss({
      ...connection,
      schema: provider ? `${PAYMENT_SCHEMA}_${provider}` : PAYMENT_SCHEMA,
      migrate: false,
      createSchema: false,
      reindex: false,
      persistQueueStats: false,
      max: 4,
      connectionTimeoutMillis: 10000,
    });
    // Raw queue errors and warnings can include queries and provider content.
    this.boss.on('error', () => this.reportQueueSignal('error', provider));
    this.boss.on('warning', () => this.reportQueueSignal('warning', provider));
    try {
      await this.boss.start();
      await this.boss.createQueue(PAYMENT_QUEUES.dead, {
        retentionSeconds: 604800,
        deleteAfterSeconds: 604800,
      });
      for (const name of [PAYMENT_QUEUES.events, PAYMENT_QUEUES.recovery]) {
        const options = {
          retryLimit: 5,
          retryDelay: 30,
          retryBackoff: true,
          retryDelayMax: 1800,
          expireInSeconds: 120,
          heartbeatSeconds: 30,
          retentionSeconds: 86400,
          deleteAfterSeconds: 604800,
          deadLetter: PAYMENT_QUEUES.dead,
        };
        await this.boss.createQueue(name, options);
        await this.boss.updateQueue(name, options);
      }
      if (this.stopping) throw new Error('T38 startup interrupted');
      this.accepting = true;
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  private reportQueueSignal(severity: 'error' | 'warning', provider?: string) {
    writeSync(
      2,
      `${JSON.stringify({
        event: 't28.queue_signal',
        timestamp: new Date().toISOString(),
        workload: 't38',
        provider,
        severity,
      })}\n`,
    );
  }
  async enqueue(tx: Prisma.TransactionClient, eventId: string, id: string) {
    if (!this.accepting || !this.boss || !this.library)
      throw new Error('T38 jobs unavailable');
    const job = await this.boss.send(
      PAYMENT_QUEUES.events,
      { eventId },
      { id, db: this.library.fromPrisma(tx) },
    );
    if (!job) throw new Error('T38 enqueue failed');
  }
  stop(): Promise<void> {
    this.accepting = false;
    return (this.stopping ??= (async () => {
      await this.starting?.catch(() => undefined);
      await this.close();
    })());
  }
  private close(): Promise<void> {
    return (this.closed ??=
      this.boss?.stop({ graceful: true, timeout: 30000 }) ?? Promise.resolve());
  }
  async onModuleDestroy() {
    await this.stop();
  }
}
