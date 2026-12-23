import { createHash } from 'node:crypto';
import { Controller, Get, Inject, Param, ParseUUIDPipe, Res } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import type { Response } from 'express';
import { Auth } from '../auth/auth.types.js';
import { ProblemException, problems } from '../common/problem.js';
import { DB, type Db } from '../database/database.module.js';
import { artifacts } from '../database/schema.js';
import { ApiContract } from '../openapi/api-contract.decorator.js';
import * as R from '../openapi/responses.js';
import { ExecutorClient, ExecutorUnavailable } from '../workspaces/executor.client.js';

const uuid = new ParseUUIDPipe();

/**
 * Doc 09 `/artifacts/{id}` and `/content` (M6c). Artifacts are redacted when the executor stores them; the bytes come
 * from the executor's content-addressed store and must hash to the recorded sha256. Content is always a download
 * whose type cannot render in the dashboard's origin (text stays text, anything else is opaque bytes).
 */
@Auth('session')
@Controller('api/v1/artifacts')
export class ArtifactsController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly executor: ExecutorClient,
  ) {}

  @Get(':id')
  @ApiContract({ summary: 'Artifact metadata', response: R.ArtifactResponse })
  async get(@Param('id', uuid) id: string) {
    const { storagePath: _sp, retentionUntil: _ru, purgedAt: _pa, contentDeletedAt: _cd, ...row } = await this.row(id);
    return row;
  }

  @Get(':id/content')
  @ApiContract({ summary: 'Download the (redacted) artifact content as an attachment', response: null, stream: 'application/octet-stream' })
  async content(@Param('id', uuid) id: string, @Res() res: Response) {
    const row = await this.row(id);
    if (row.purgedAt) throw new ProblemException(410, 'ARTIFACT_EXPIRED', 'Gone', 'The artifact content was removed by the retention policy (U-16)');
    let bytes: Buffer | null;
    try {
      bytes = await this.executor.artifact(row.sha256);
    } catch (err) {
      if (err instanceof ExecutorUnavailable) throw problems.upstreamExecutor(err.message);
      throw err;
    }
    if (!bytes) throw problems.notFound('Artifact content');
    if (createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
      throw new ProblemException(502, 'ARTIFACT_INTEGRITY', 'Bad gateway', 'The stored bytes do not match the recorded sha256');
    }
    const text = row.mediaType.startsWith('text/');
    res.status(200).set({
      'Content-Type': text ? 'text/plain; charset=utf-8' : 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${row.kind.replace(/[^A-Za-z0-9_-]/g, '_')}-${row.id}.${text ? 'txt' : 'bin'}"`,
      'Content-Length': String(bytes.length),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    res.end(bytes);
  }

  private async row(id: string) {
    const [row] = await this.db.select().from(artifacts).where(eq(artifacts.id, id));
    if (!row) throw problems.notFound('Artifact');
    return row;
  }
}
