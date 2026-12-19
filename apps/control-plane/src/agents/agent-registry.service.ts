import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { AgentDefinition } from '@aether/contracts';
import { and, asc, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import type { Actor } from '../audit/audit-hash.js';
import { AuditService } from '../audit/audit.service.js';
import { canonicalJson } from '../common/canonical-json.js';
import { newId, sha256Hex } from '../common/ids.js';
import { problems } from '../common/problem.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db, type Tx } from '../database/database.module.js';
import { type AgentRow, agentRuns, agents, type AgentVersionRow, agentVersions, promptVersions } from '../database/schema.js';
import { type AgentFileSet, loadAgentFiles } from './agent-files.js';

export class AgentVersionConflict extends Error {
  constructor(key: string, version: string, what: 'definition' | 'prompt') {
    super(
      `Agent ${key}@${version} is already published and its ${what} differs from agents/: published versions are ` +
        `immutable (doc 05 §1). Bump "version" in definitions/${key}.yaml.`,
    );
    this.name = 'AgentVersionConflict';
  }
}

export interface ResolvedAgent {
  agent: AgentRow;
  enabled: boolean;
  version: AgentVersionRow;
  definition: AgentDefinition;
  promptSha256: string;
}

const SYNC_LOCK = sql`SELECT pg_advisory_xact_lock(hashtext('aether.agents.sync'))`;
const SYNC_ACTOR = { type: 'system', component: 'agent-registry' } as const;

@Injectable()
export class AgentRegistryService implements OnApplicationBootstrap {
  private readonly logger = new Logger(AgentRegistryService.name);
  /** key → the version in this deployment's agents/ (what the runtime image ships). Only it can be active. */
  private readonly deployed = new Map<string, string>();

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  /** IN-18: agents/ is synced at boot; a published version that changed aborts boot. */
  async onApplicationBootstrap(): Promise<void> {
    const result = await this.sync(loadAgentFiles(this.config.AGENTS_DIR));
    this.logger.log(`agent registry synced from ${this.config.AGENTS_DIR}: ${result.inserted.length} published, ${result.unchanged.length} unchanged`);
  }

  async sync(files: AgentFileSet): Promise<{ inserted: string[]; unchanged: string[] }> {
    const inserted: string[] = [];
    const unchanged: string[] = [];
    await this.db.transaction(async (tx) => {
      await tx.execute(SYNC_LOCK);
      const constitutionSha = sha256Hex(files.constitution);
      const constitutionVersion = constitutionSha.slice(0, 12);
      const [c] = await tx
        .select({ id: promptVersions.id })
        .from(promptVersions)
        .where(and(isNull(promptVersions.agentId), eq(promptVersions.version, constitutionVersion)));
      if (!c) {
        await tx.insert(promptVersions).values({ id: newId(), agentId: null, version: constitutionVersion, sha256: constitutionSha, body: files.constitution });
      }

      for (const file of files.agents) {
        const def = file.definition;
        let [agent] = await tx.select().from(agents).where(eq(agents.key, def.key));
        if (!agent) {
          [agent] = await tx
            .insert(agents)
            .values({ id: newId(), key: def.key, displayName: def.display_name, roleClass: def.role_class })
            .returning();
        }
        const [existing] = await tx
          .select({ v: agentVersions, sha: promptVersions.sha256 })
          .from(agentVersions)
          .innerJoin(promptVersions, eq(promptVersions.id, agentVersions.promptVersionId))
          .where(and(eq(agentVersions.agentId, agent!.id), eq(agentVersions.version, def.version)));
        if (existing) {
          if (canonicalJson(existing.v.definition) !== canonicalJson(def)) throw new AgentVersionConflict(def.key, def.version, 'definition');
          if (existing.sha !== file.promptSha256) throw new AgentVersionConflict(def.key, def.version, 'prompt');
          unchanged.push(`${def.key}@${def.version}`);
          await this.activateDeployed(tx, agent!, existing.v.id, def.version);
          continue;
        }
        const promptVersionId = newId();
        await tx.insert(promptVersions).values({ id: promptVersionId, agentId: agent!.id, version: def.version, sha256: file.promptSha256, body: file.prompt });
        const versionId = newId();
        await tx.insert(agentVersions).values({
          id: versionId,
          agentId: agent!.id,
          version: def.version,
          definition: def as unknown as Record<string, unknown>,
          promptVersionId,
        });
        await this.audit.append(tx, {
          actor: SYNC_ACTOR,
          action: 'agent.version_published',
          subject: { type: 'agent', id: agent!.id },
          data: { key: def.key, version: def.version, promptSha256: file.promptSha256, activated: true },
        });
        await this.activateDeployed(tx, agent!, versionId, def.version);
        inserted.push(`${def.key}@${def.version}`);
      }
    });
    for (const file of files.agents) this.deployed.set(file.definition.key, file.definition.version);
    return { inserted, unchanged };
  }

  /**
   * The deployed version is the active one: the runtime only has the files of this deployment, so any other active
   * version would make every run fail. Rolling back means deploying the old files again (their stored version is
   * reactivated; published versions are immutable).
   */
  private async activateDeployed(tx: Tx, agent: AgentRow, versionId: string, version: string): Promise<void> {
    if (agent.activeVersionId === versionId) return;
    await tx.update(agents).set({ activeVersionId: versionId, updatedAt: new Date() }).where(eq(agents.id, agent.id));
    if (agent.activeVersionId) {
      await this.audit.append(tx, {
        actor: SYNC_ACTOR,
        action: 'agent.version_activated',
        subject: { type: 'agent', id: agent.id },
        data: { key: agent.key, version, reason: 'deployed' },
      });
    }
  }

  async resolve(key: string): Promise<ResolvedAgent> {
    const [row] = await this.db
      .select({ agent: agents, version: agentVersions, sha: promptVersions.sha256 })
      .from(agents)
      .innerJoin(agentVersions, eq(agentVersions.id, agents.activeVersionId))
      .innerJoin(promptVersions, eq(promptVersions.id, agentVersions.promptVersionId))
      .where(eq(agents.key, key));
    if (!row) throw problems.notFound(`Agent ${key}`);
    return {
      agent: row.agent,
      enabled: row.agent.enabled,
      version: row.version,
      definition: row.version.definition as unknown as AgentDefinition,
      promptSha256: row.sha,
    };
  }

  /** GET /agents: one row per agent with its active version and 7-day run stats. */
  async list() {
    const rows = await this.db
      .select({ agent: agents, version: agentVersions, sha: promptVersions.sha256 })
      .from(agents)
      .innerJoin(agentVersions, eq(agentVersions.id, agents.activeVersionId))
      .innerJoin(promptVersions, eq(promptVersions.id, agentVersions.promptVersionId))
      .orderBy(asc(agents.key));
    const since = new Date(Date.now() - 7 * 24 * 3600 * 1000);
    const stats = await this.db
      .select({
        key: agentRuns.agentKey,
        runs: sql<number>`count(*)::int`,
        succeeded: sql<number>`count(*) FILTER (WHERE ${agentRuns.status} = 'SUCCEEDED')::int`,
        finished: sql<number>`count(*) FILTER (WHERE ${agentRuns.status} IN ('SUCCEEDED','FAILED','NEEDS_HUMAN','BLOCKED','LOST'))::int`,
      })
      .from(agentRuns)
      .where(gte(agentRuns.queuedAt, since))
      .groupBy(agentRuns.agentKey);
    const byKey = new Map(stats.map((s) => [s.key, s]));
    return rows.map((r) => {
      const def = r.version.definition as unknown as AgentDefinition;
      const st = byKey.get(r.agent.key);
      return {
        key: r.agent.key,
        displayName: r.agent.displayName,
        roleClass: r.agent.roleClass,
        enabled: r.agent.enabled,
        activeVersion: r.version.version,
        promptSha256: r.sha,
        outputSchema: def.output_schema,
        modelPolicy: def.model_policy,
        runs7d: st?.runs ?? 0,
        successRate7d: st && st.finished > 0 ? st.succeeded / st.finished : null,
      };
    });
  }

  /** GET /agents/{key}: definition, prompt text and version history. Never secrets (there are none here). */
  async detail(key: string) {
    const r = await this.resolve(key);
    const [prompt] = await this.db.select({ body: promptVersions.body }).from(promptVersions).where(eq(promptVersions.id, r.version.promptVersionId));
    const versions = await this.db
      .select({ id: agentVersions.id, version: agentVersions.version, publishedAt: agentVersions.publishedAt })
      .from(agentVersions)
      .where(eq(agentVersions.agentId, r.agent.id))
      .orderBy(desc(agentVersions.publishedAt));
    return {
      key: r.agent.key,
      displayName: r.agent.displayName,
      roleClass: r.agent.roleClass,
      enabled: r.enabled,
      activeVersion: r.version.version,
      promptSha256: r.promptSha256,
      definition: r.definition,
      prompt: prompt?.body ?? '',
      versions: versions.map((v) => ({ version: v.version, publishedAt: v.publishedAt, active: v.id === r.version.id })),
    };
  }

  async setEnabled(key: string, enabled: boolean, actor: Actor) {
    await this.db.transaction(async (tx) => {
      const [agent] = await tx.select().from(agents).where(eq(agents.key, key)).for('update');
      if (!agent) throw problems.notFound(`Agent ${key}`);
      if (agent.enabled === enabled) return;
      await tx.update(agents).set({ enabled, updatedAt: new Date() }).where(eq(agents.id, agent.id));
      await this.audit.append(tx, { actor, action: enabled ? 'agent.enabled' : 'agent.disabled', subject: { type: 'agent', id: agent.id }, data: { key } });
    });
    return this.detail(key);
  }

  async activate(key: string, version: string, actor: Actor) {
    await this.db.transaction(async (tx) => {
      const [agent] = await tx.select().from(agents).where(eq(agents.key, key)).for('update');
      if (!agent) throw problems.notFound(`Agent ${key}`);
      const [v] = await tx
        .select({ id: agentVersions.id })
        .from(agentVersions)
        .where(and(eq(agentVersions.agentId, agent.id), eq(agentVersions.version, version)));
      if (!v) throw problems.notFound(`Agent version ${key}@${version}`);
      if (this.deployed.get(key) !== version) {
        throw problems.conflict(
          'POLICY_DENIED',
          `${key}@${version} is not in this deployment's agents/ (deployed: ${this.deployed.get(key) ?? 'none'}); deploy its files to activate it`,
          { reason: 'VERSION_NOT_DEPLOYED' },
        );
      }
      if (agent.activeVersionId === v.id) return;
      await tx.update(agents).set({ activeVersionId: v.id, updatedAt: new Date() }).where(eq(agents.id, agent.id));
      await this.audit.append(tx, { actor, action: 'agent.version_activated', subject: { type: 'agent', id: agent.id }, data: { key, version } });
    });
    return this.detail(key);
  }
}
