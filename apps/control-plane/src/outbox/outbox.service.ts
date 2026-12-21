import { Injectable } from '@nestjs/common';
import { context, propagation } from '@opentelemetry/api';
import { newId } from '../common/ids.js';
import type { DbOrTx } from '../database/database.module.js';
import { outboxEvents } from '../database/schema.js';

/** `workflow:<effect>` carries task-workflow effects; their consumers arrive in M2b+. */
export type OutboxDestination = 'queue:agent-runs' | 'queue:memory-index' | `workflow:${string}`;

export interface OutboxMessage {
  type: string;
  destination: OutboxDestination;
  payload: Record<string, unknown>;
  /** Delay dispatch (e.g. retry backoff). */
  availableAt?: Date;
}

/** Captures the active trace context as a W3C traceparent so the async hop stays in the same trace. */
export function currentTraceparent(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent;
}

@Injectable()
export class OutboxService {
  /** Writes an outbox row in the caller's transaction (blueprint D-03): commit ⇔ eventual dispatch. */
  async enqueue(tx: DbOrTx, msg: OutboxMessage): Promise<string> {
    const id = newId();
    const traceparent = currentTraceparent();
    await tx.insert(outboxEvents).values({
      id,
      type: msg.type,
      destination: msg.destination,
      payload: traceparent ? { ...msg.payload, traceparent } : msg.payload,
      // Due now = the database's now(), the clock the relay compares with: an app clock running ahead of the
      // database's would otherwise hold an immediate effect back until the clocks meet.
      ...(msg.availableAt ? { availableAt: msg.availableAt } : {}),
    });
    return id;
  }
}
