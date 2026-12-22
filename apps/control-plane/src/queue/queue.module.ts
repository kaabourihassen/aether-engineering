import { Global, Inject, Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

/** Queue names (blueprint 03 §4). */
export const QUEUES = {
  agentRuns: 'agent-runs',
  memoryIndex: 'memory-index',
  githubEvents: 'github-events',
  githubSync: 'github-sync',
} as const;

export const AGENT_RUNS_QUEUE = Symbol('AGENT_RUNS_QUEUE');
export const MEMORY_INDEX_QUEUE = Symbol('MEMORY_INDEX_QUEUE');
export const GITHUB_EVENTS_QUEUE = Symbol('GITHUB_EVENTS_QUEUE');
export const GITHUB_SYNC_QUEUE = Symbol('GITHUB_SYNC_QUEUE');
export const QUEUE_REDIS = Symbol('QUEUE_REDIS');

/**
 * BullMQ 6 under native ESM cannot construct its own client from connection options: it must be handed a client.
 * `maxRetriesPerRequest: null` is required by BullMQ for blocking commands.
 */
export function createRedis(config: AppConfig): Redis {
  return new Redis({
    host: config.REDIS_HOST,
    port: config.REDIS_PORT,
    password: config.redisPassword,
    maxRetriesPerRequest: null,
    lazyConnect: false,
  });
}

@Injectable()
class QueueCloser implements OnApplicationShutdown {
  constructor(
    @Inject(AGENT_RUNS_QUEUE) private readonly agentRuns: Queue,
    @Inject(MEMORY_INDEX_QUEUE) private readonly memoryIndex: Queue,
    @Inject(GITHUB_EVENTS_QUEUE) private readonly githubEvents: Queue,
    @Inject(GITHUB_SYNC_QUEUE) private readonly githubSync: Queue,
    @Inject(QUEUE_REDIS) private readonly redis: Redis,
  ) {}
  async onApplicationShutdown(): Promise<void> {
    await this.agentRuns.close();
    await this.memoryIndex.close();
    await this.githubEvents.close();
    await this.githubSync.close();
    this.redis.disconnect(); // BullMQ does not close a client it was given
  }
}

@Global()
@Module({
  providers: [
    { provide: QUEUE_REDIS, inject: [APP_CONFIG], useFactory: createRedis },
    {
      provide: AGENT_RUNS_QUEUE,
      inject: [QUEUE_REDIS],
      useFactory: (redis: Redis) => new Queue(QUEUES.agentRuns, { connection: redis }),
    },
    {
      provide: MEMORY_INDEX_QUEUE,
      inject: [QUEUE_REDIS],
      useFactory: (redis: Redis) => new Queue(QUEUES.memoryIndex, { connection: redis }),
    },
    {
      provide: GITHUB_EVENTS_QUEUE,
      inject: [QUEUE_REDIS],
      useFactory: (redis: Redis) => new Queue(QUEUES.githubEvents, { connection: redis }),
    },
    {
      provide: GITHUB_SYNC_QUEUE,
      inject: [QUEUE_REDIS],
      useFactory: (redis: Redis) => new Queue(QUEUES.githubSync, { connection: redis }),
    },
    QueueCloser,
  ],
  exports: [AGENT_RUNS_QUEUE, MEMORY_INDEX_QUEUE, GITHUB_EVENTS_QUEUE, GITHUB_SYNC_QUEUE],
})
export class QueueModule {}
