import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Actor } from '../audit/audit-hash.js';
import { sha256Hex } from '../common/ids.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DB, type Db } from '../database/database.module.js';
import { memoryDocuments } from '../database/schema.js';
import { MemoryService } from './memory.service.js';

const SYNC_LOCK = sql`SELECT pg_advisory_xact_lock(hashtext('aether.memory.policies_sync'))`;
const ACTOR: Actor = { type: 'system', component: 'policies-sync' };
const FrontMatter = z.object({ kind: z.string().min(1), title: z.string().min(1), pinned: z.boolean().default(false) }).strict();

export class PolicyFileError extends Error {}

/** Splits `---\n<yaml>\n---\n<body>`; files must use LF (like agents/**). */
export function parsePolicyFile(text: string, label: string): { kind: string; title: string; pinned: boolean; bodyMd: string } {
  if (text.includes('\r')) throw new PolicyFileError(`${label}: contains CR characters (files must use LF)`);
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) throw new PolicyFileError(`${label}: missing YAML front matter (--- kind, title, pinned ---)`);
  const fm = FrontMatter.safeParse(parse(m[1]!));
  if (!fm.success) throw new PolicyFileError(`${label}: ${fm.error.issues.map((i) => i.message).join('; ')}`);
  return { ...fm.data, bodyMd: m[2]! };
}

/** IN-28: organization memory seeded from agents/policies/*.md at boot; a changed file supersedes its document. */
@Injectable()
export class PoliciesSync implements OnApplicationBootstrap {
  private readonly logger = new Logger(PoliciesSync.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly memory: MemoryService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // Reconcile first: documents the sync creates below are queued once, by their creation.
    const requeued = await this.memory.reconcileIndex();
    if (requeued.length) this.logger.log(`memory: ${requeued.length} document(s) queued for (re-)indexing`);
    const r = await this.sync(this.config.AGENTS_DIR);
    if (r.created.length || r.archived.length) {
      this.logger.log(`organization memory: ${r.created.length} policy document(s) created, ${r.archived.length} archived`);
    }
  }

  async sync(agentsDir: string): Promise<{ created: string[]; superseded: string[]; archived: string[] }> {
    const dir = join(agentsDir, 'policies');
    const created: string[] = [];
    const superseded: string[] = [];
    const archived: string[] = [];
    // A missing directory is treated as misconfiguration, not as "every policy deleted": nothing is archived.
    if (!existsSync(dir)) return { created, superseded, archived };
    const files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
    const parsed = files.map((f) => ({ path: `policies/${f}`, ...parsePolicyFile(readFileSync(join(dir, f), 'utf8'), `policies/${f}`) }));
    await this.db.transaction(async (tx) => {
      await tx.execute(SYNC_LOCK);
      for (const p of parsed) {
        const [current] = await tx
          .select()
          .from(memoryDocuments)
          .where(and(sql`${memoryDocuments.source}->>'type' = 'policy_file'`, sql`${memoryDocuments.source}->>'path' = ${p.path}`, eq(memoryDocuments.status, 'active')));
        if (current && current.contentSha256 === sha256Hex(p.bodyMd) && current.title === p.title && current.kind === p.kind && current.pinned === p.pinned) continue;
        await this.memory.createDocument(
          { scope: 'organization', kind: p.kind, title: p.title, bodyMd: p.bodyMd, pinned: p.pinned, source: { type: 'policy_file', path: p.path }, ...(current ? { supersedesId: current.id } : {}) },
          ACTOR,
          tx,
        );
        created.push(p.path);
        if (current) superseded.push(p.path);
      }
      // A policy file removed from git is retired: it stops being served to runs.
      const onDisk = new Set(parsed.map((p) => p.path));
      const active = await tx
        .select({ id: memoryDocuments.id, source: memoryDocuments.source })
        .from(memoryDocuments)
        .where(and(sql`${memoryDocuments.source}->>'type' = 'policy_file'`, eq(memoryDocuments.status, 'active')));
      for (const doc of active) {
        const path = String(doc.source.path);
        if (onDisk.has(path)) continue;
        await this.memory.setStatus(doc.id, 'archived', ACTOR, tx);
        archived.push(path);
      }
    });
    return { created, superseded, archived: archived.sort() };
  }
}
