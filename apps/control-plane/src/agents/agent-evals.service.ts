import { Inject, Injectable } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { newId } from '../common/ids.js';
import { DB, type Db } from '../database/database.module.js';
import { agentEvalResults, agents } from '../database/schema.js';

export class AgentEvalImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentEvalImportError';
  }
}

/** An eval runner's `--out` file (e.g. aether_runtime.evals.reviewer_eval): what was evaluated, the summary, each item. */
const EvalOutput = z.object({
  provenance: z.object({
    agent: z.string().min(1),
    version: z.string().min(1),
    promptSha256: z.string().regex(/^[0-9a-f]{64}$/),
    provider: z.string().min(1),
    suite: z.string().min(1).optional(),
  }),
  summary: z.object({ passed: z.boolean() }).passthrough(),
  results: z.array(z.unknown()),
});

const CLI_ACTOR = { type: 'system', component: 'cli' } as const;
const LIST_LIMIT = 20;

@Injectable()
export class AgentEvalsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  /** Records one eval run (M6a, IN-114). Evidence comes only from a runner's output, never typed in by hand. */
  async import(file: unknown, ranAt: Date): Promise<{ id: string }> {
    const parsed = EvalOutput.safeParse(file);
    if (!parsed.success) {
      const where = parsed.error.issues.map((i) => i.path.join('.') || '(root)').join(', ');
      throw new AgentEvalImportError(`not an eval runner output: ${where}`);
    }
    const { provenance: p, summary, results } = parsed.data;
    const id = newId();
    await this.db.transaction(async (tx) => {
      const [agent] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.key, p.agent));
      if (!agent) throw new AgentEvalImportError(`unknown agent ${p.agent}`);
      await tx.insert(agentEvalResults).values({
        id, agentKey: p.agent, agentVersion: p.version, promptSha256: p.promptSha256, provider: p.provider,
        suite: p.suite ?? p.agent, passed: summary.passed, summary, results, ranAt,
      });
      await this.audit.append(tx, {
        actor: CLI_ACTOR, action: 'agent_eval.imported', subject: { type: 'agent_eval', id },
        data: { agent: p.agent, version: p.version, passed: summary.passed },
      });
    });
    return { id };
  }

  async list(agentKey: string) {
    const rows = await this.db
      .select()
      .from(agentEvalResults)
      .where(eq(agentEvalResults.agentKey, agentKey))
      .orderBy(desc(agentEvalResults.ranAt))
      .limit(LIST_LIMIT);
    return rows.map((r) => ({
      id: r.id, suite: r.suite, version: r.agentVersion, promptSha256: r.promptSha256, provider: r.provider, passed: r.passed,
      summary: r.summary, ranAt: r.ranAt,
    }));
  }
}
