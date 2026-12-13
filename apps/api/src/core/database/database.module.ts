import { Global, Module } from '@nestjs/common';
import type { DynamicModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DATABASE_CONNECTION } from './database-connection';
import type { DatabaseConnection } from './database-connection';
import { PrismaService } from './prisma.service';

@Global()
@Module({})
class DatabaseConnectionModule {}

@Global()
@Module({
  imports: [ConfigModule],
  providers: [PrismaService],
  exports: [PrismaService],
})
export class DatabaseModule {
  static withConnection(connection: DatabaseConnection): DynamicModule {
    return {
      module: DatabaseConnectionModule,
      providers: [
        { provide: DATABASE_CONNECTION, useFactory: () => connection },
      ],
      exports: [DATABASE_CONNECTION],
    };
  }
}
