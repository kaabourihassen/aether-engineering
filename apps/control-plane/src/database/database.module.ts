import { Global, Inject, Injectable, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { schema } from './schema.js';

export type Db = NodePgDatabase<typeof schema>;
/** A transaction handle; same query API as Db. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
/** Either the root DB handle or an open transaction. */
export type DbOrTx = Db | Tx;

export const PG_POOL = Symbol('PG_POOL');
export const DB = Symbol('DB');

const poolLogger = new Logger('DatabasePool');

export function createPool(config: AppConfig): Pool {
  const pool = new Pool({
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password: config.dbPassword,
    max: config.DB_POOL_MAX,
    connectionTimeoutMillis: config.DB_CONNECT_TIMEOUT_MS,
    application_name: 'aether-control-plane',
  });
  // An idle client can be terminated by the server (restart, failover: 57P01). pg reports it as a Pool 'error' event,
  // which crashes the process if nobody listens. The pool drops the client and connects a new one on demand.
  pool.on('error', (err: Error & { code?: string }) => {
    poolLogger.warn(`idle database connection error (${err.code ?? 'no code'}): ${err.message}`);
  });
  // M7c resilience: a client that is checked out (inside a transaction, between two queries) when the server goes away
  // emits 'error' on itself, and the pool listens only to idle clients: with no listener that error ends the process.
  // The query in progress, if any, still fails (and its transaction rolls back); the pool discards the client.
  pool.on('connect', (client) => {
    client.on('error', (err: Error & { code?: string }) => {
      poolLogger.warn(`database connection error (${err.code ?? 'no code'}): ${err.message}`);
    });
  });
  return pool;
}

export function createDb(pool: Pool): Db {
  return drizzle(pool, { schema });
}

@Injectable()
class PoolCloser implements OnApplicationShutdown {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

@Global()
@Module({
  providers: [
    { provide: PG_POOL, inject: [APP_CONFIG], useFactory: createPool },
    { provide: DB, inject: [PG_POOL], useFactory: createDb },
    PoolCloser,
  ],
  exports: [PG_POOL, DB],
})
export class DatabaseModule {}
