import { SetMetadata } from '@nestjs/common';
import type { z } from 'zod';

export const API_CONTRACT = 'aether:api-contract';

/**
 * A public route's contract (IN-39): the zod schemas its request is validated with and the shape of its response.
 * The OpenAPI document is generated from these, and the response is checked against `response` when
 * API_VALIDATE_RESPONSES is on (the integration suite), so the dashboard's generated client cannot drift.
 */
export interface ApiContractSpec {
  summary: string;
  params?: z.ZodObject;
  query?: z.ZodType;
  body?: z.ZodType;
  /** null: no JSON body (204, or a stream). */
  response: z.ZodType | null;
  /** Defaults to the route's @HttpCode, else 201 for POST and 200 otherwise. */
  status?: number;
  /** A Server-Sent Events route (IN-40). */
  stream?: 'text/event-stream' | 'application/octet-stream';
}

export const ApiContract = (spec: ApiContractSpec): MethodDecorator => SetMetadata(API_CONTRACT, spec);
