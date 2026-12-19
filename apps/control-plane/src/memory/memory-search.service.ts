import { Inject, Injectable } from '@nestjs/common';
import { assertContract, type MemorySearchRequest, type MemorySearchResponse } from '@aether/contracts';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import type { VerifiedCapability } from '../auth/capability-tokens.service.js';
import { problems } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { agentRuns, tasks } from '../database/schema.js';
import { isActive } from '../runs/run-state.js';

/** IN-27: reciprocal-rank fusion over the top 50 of each ranking. */
const RRF_K = 60;
const CANDIDATES = 50;
const MAX_PINNED = 20;

/**
 * Scoped hybrid memory search (doc 08 §4, AC 6). The scope comes only from the capability token's claims — never from
 * the request — so a run can read organization memory, its own project's, and its own task's (and the parent story's).
 */
@Injectable()
export class MemorySearchService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async search(cap: VerifiedCapability, req: MemorySearchRequest): Promise<MemorySearchResponse> {
    if (!cap.tools.includes('memory.search')) throw problems.forbidden('This run may not use memory.search');
    const [run] = await this.db.select({ status: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, cap.runId));
    if (!run || !isActive(run.status)) throw problems.conflict('RUN_NOT_ACTIVE', `Run is ${run?.status ?? 'unknown'}`);
    if (req.embeddingModel !== this.config.EMBEDDING_MODEL) {
      throw problems.conflict('VERSION_CONFLICT', `Query embedded with ${req.embeddingModel}; memory is indexed with ${this.config.EMBEDDING_MODEL}`, {
        reason: 'EMBEDDING_MODEL_MISMATCH',
      });
    }
    const scope = await this.scopePredicate(cap);
    const kinds = req.kinds?.length ? sql`AND d.kind = ANY(${sql.param(req.kinds)}::text[])` : sql``;
    const k = req.k ?? 10;
    const vector = `[${req.queryEmbedding.join(',')}]`;

    return this.db.transaction(async (tx) => {
      // pgvector ≥ 0.8: keep scanning the HNSW graph until enough rows pass the scope filter.
      await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
      const hits = await tx.execute<{ chunk_id: string; document_id: string; scope: 'organization' | 'project' | 'task'; kind: string; title: string; content: string; score: number }>(sql`
        WITH vec AS (
          SELECT c.id, row_number() OVER (ORDER BY c.embedding <=> ${vector}::vector) AS rank
          FROM memory_chunks c JOIN memory_documents d ON d.id = c.document_id
          WHERE d.status = 'active' AND c.embedding_model = ${this.config.EMBEDDING_MODEL} AND (${scope}) ${kinds}
          ORDER BY c.embedding <=> ${vector}::vector
          LIMIT ${CANDIDATES}
        ), txt AS (
          SELECT c.id, row_number() OVER (ORDER BY ts_rank_cd(c.tsv, q) DESC) AS rank
          FROM memory_chunks c JOIN memory_documents d ON d.id = c.document_id,
               websearch_to_tsquery('english', ${req.query}) q
          WHERE c.tsv @@ q AND d.status = 'active' AND c.embedding_model = ${this.config.EMBEDDING_MODEL} AND (${scope}) ${kinds}
          ORDER BY ts_rank_cd(c.tsv, q) DESC
          LIMIT ${CANDIDATES}
        )
        SELECT c.id AS chunk_id, c.document_id, d.scope, d.kind, d.title, c.content,
               (COALESCE(1.0 / (${RRF_K} + vec.rank), 0) + COALESCE(1.0 / (${RRF_K} + txt.rank), 0))::float8 AS score
        FROM (SELECT id FROM vec UNION SELECT id FROM txt) u
        JOIN memory_chunks c ON c.id = u.id
        JOIN memory_documents d ON d.id = c.document_id
        LEFT JOIN vec ON vec.id = u.id
        LEFT JOIN txt ON txt.id = u.id
        ORDER BY score DESC, c.id
        LIMIT ${k}`);
      const pinned = await tx.execute<{ id: string; scope: 'organization' | 'project' | 'task'; kind: string; title: string; body_md: string }>(sql`
        SELECT d.id, d.scope, d.kind, d.title, d.body_md
        FROM memory_documents d
        WHERE d.pinned AND d.status = 'active' AND (${this.documentScope(scope)})
        ORDER BY CASE d.scope WHEN 'task' THEN 0 WHEN 'project' THEN 1 ELSE 2 END, d.created_at DESC
        LIMIT ${MAX_PINNED}`);
      // The response is checked against its own contract (the generated type of `pinned` is a tuple union).
      return assertContract('MemorySearchResponse', {
        hits: hits.rows.map((r) => ({ chunkId: r.chunk_id, documentId: r.document_id, scope: r.scope, kind: r.kind, title: r.title, content: r.content, score: Number(r.score) })),
        pinned: pinned.rows.map((r) => ({ documentId: r.id, scope: r.scope, kind: r.kind, title: r.title, bodyMd: r.body_md })),
      });
    });
  }

  /** Over alias `c` (chunks carry the document's scope columns). Organization ∪ project(prj) ∪ task ∈ {tsk, parent(tsk)}. */
  private async scopePredicate(cap: VerifiedCapability): Promise<SQL> {
    if (!cap.prj) return sql`c.scope = 'organization'`;
    const taskIds: string[] = [];
    if (cap.tsk) {
      const [task] = await this.db.select({ id: tasks.id, parentId: tasks.parentId }).from(tasks).where(and(eq(tasks.id, cap.tsk), eq(tasks.projectId, cap.prj)));
      if (task) taskIds.push(task.id, ...(task.parentId ? [task.parentId] : []));
    }
    const taskClause = taskIds.length ? sql` OR (c.scope = 'task' AND c.project_id = ${cap.prj} AND c.task_id = ANY(${sql.param(taskIds)}::uuid[]))` : sql``;
    return sql`c.scope = 'organization' OR (c.scope = 'project' AND c.project_id = ${cap.prj})${taskClause}`;
  }

  /** The same predicate over documents (alias `d`): the columns have the same names. */
  private documentScope(chunkScope: SQL): SQL {
    return sql`EXISTS (SELECT 1 FROM (SELECT d.scope, d.project_id, d.task_id) c WHERE ${chunkScope})`;
  }
}
