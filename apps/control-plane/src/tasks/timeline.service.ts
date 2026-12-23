import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { problems } from '../common/problem.js';
import { DB, type Db } from '../database/database.module.js';
import {
  agentRuns, type AgentRunRow, approvals, prCommits, projects, pullRequests, qaReports, reviews, tasks, taskTransitions,
} from '../database/schema.js';

export const TIMELINE_KINDS = [
  'transition', 'run', 'handoff', 'escalation', 'pull_request', 'commit', 'review', 'qa_report', 'approval_requested', 'approval_decided',
] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];
export interface TimelineItem {
  id: string;
  at: string;
  kind: TimelineKind;
  actor: Record<string, unknown> | null;
  summary: string;
  details: Record<string, unknown>;
}
export interface CommunicationItem {
  id: string;
  at: string;
  kind: 'handoff' | 'escalation';
  runId: string;
  agentKey: string;
  taskId: string | null;
  taskKey: string | null;
  details: Record<string, unknown>;
}

const COMMUNICATIONS_LIMIT = 200;
const RANK = new Map<string, number>(TIMELINE_KINDS.map((k, i) => [k, i]));
const iso = (d: Date) => d.toISOString();
const str = (v: unknown): v is string => typeof v === 'string';
const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Contract `Handoff` (runs.schema.json): toRole, summary, details strings; taskId optional. Other entries are skipped. */
function handoffDetails(e: unknown): Record<string, unknown> | null {
  if (!obj(e) || !str(e.toRole) || !str(e.summary) || !str(e.details)) return null;
  return { toRole: e.toRole, ...(str(e.taskId) ? { taskId: e.taskId } : {}), summary: e.summary, details: e.details };
}
/** Contract `Escalation`: severity, audience, question, context strings; options optional strings. */
function escalationDetails(e: unknown): Record<string, unknown> | null {
  if (!obj(e) || !str(e.severity) || !str(e.audience) || !str(e.question) || !str(e.context)) return null;
  const options = Array.isArray(e.options) ? e.options.filter(str) : [];
  return { severity: e.severity, audience: e.audience, question: e.question, context: e.context, options };
}

type RunMessages = Pick<AgentRunRow, 'id' | 'agentKey' | 'handoffs' | 'escalations' | 'finishedAt' | 'updatedAt'>;
/** The valid handoffs and escalations of a run, each stamped with the run's end. */
function messagesOf(run: RunMessages): { id: string; at: string; kind: 'handoff' | 'escalation'; details: Record<string, unknown>; summary: string }[] {
  const at = iso(run.finishedAt ?? run.updatedAt);
  const out: { id: string; at: string; kind: 'handoff' | 'escalation'; details: Record<string, unknown>; summary: string }[] = [];
  (Array.isArray(run.handoffs) ? run.handoffs : []).forEach((e, n) => {
    const d = handoffDetails(e);
    if (d) out.push({ id: `handoff:${run.id}:${n}`, at, kind: 'handoff', details: { runId: run.id, ...d }, summary: d.summary as string });
  });
  (Array.isArray(run.escalations) ? run.escalations : []).forEach((e, n) => {
    const d = escalationDetails(e);
    if (d) out.push({ id: `escalation:${run.id}:${n}`, at, kind: 'escalation', details: { runId: run.id, ...d }, summary: d.question as string });
  });
  return out;
}

const byTime = (a: { at: string; kind: string; id: string }, b: { at: string; kind: string; id: string }) =>
  a.at < b.at ? -1 : a.at > b.at ? 1 : (RANK.get(a.kind)! - RANK.get(b.kind)!) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * M6b (IN-117): a task's merged history (transitions, runs, handoffs and escalations, PR events, reviews, QA reports,
 * approvals), read from the records, oldest first; and a project's agent communication history.
 */
@Injectable()
export class TimelineService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async forTask(taskId: string): Promise<TimelineItem[]> {
    const [task] = await this.db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId));
    if (!task) throw problems.notFound('Task');
    const [transitions, runs, prs, approvalRows, qaRows] = await Promise.all([
      this.db.select().from(taskTransitions).where(eq(taskTransitions.taskId, taskId)),
      this.db.select().from(agentRuns).where(eq(agentRuns.taskId, taskId)),
      this.db.select().from(pullRequests).where(eq(pullRequests.taskId, taskId)),
      this.db.select().from(approvals).where(and(eq(approvals.subjectType, 'task'), eq(approvals.subjectId, taskId))),
      this.db.select().from(qaReports).where(eq(qaReports.taskId, taskId)),
    ]);
    const prIds = prs.map((p) => p.id);
    const [commits, reviewRows] = prIds.length
      ? await Promise.all([
        this.db.select().from(prCommits).where(inArray(prCommits.pullRequestId, prIds)),
        this.db.select().from(reviews).where(inArray(reviews.pullRequestId, prIds)),
      ])
      : [[], []];

    const items: TimelineItem[] = [];
    for (const t of transitions) {
      items.push({
        id: `transition:${t.id}`, at: iso(t.occurredAt), kind: 'transition', actor: t.actor, summary: `${t.fromStatus} → ${t.toStatus}`,
        details: { from: t.fromStatus, to: t.toStatus, reason: t.reason, evidence: t.evidence, runId: t.runId },
      });
    }
    for (const r of runs) {
      items.push({
        id: `run:${r.id}`, at: iso(r.queuedAt), kind: 'run', actor: r.createdBy, summary: `${r.agentKey} · ${r.purpose}`,
        details: {
          runId: r.id, agentKey: r.agentKey, purpose: r.purpose, status: r.status, attempt: r.attempt, costUsd: Number(r.costUsd),
          finishedAt: r.finishedAt ? iso(r.finishedAt) : null,
        },
      });
      for (const m of messagesOf(r)) items.push({ ...m, actor: { type: 'agent', agent: r.agentKey, runId: r.id } });
    }
    const numberOf = new Map(prs.map((p) => [p.id, p.number]));
    for (const p of prs) {
      const base = { pullRequestId: p.id, number: p.number, url: p.url, headSha: p.headSha, mergedSha: p.mergedSha };
      items.push({ id: `pull_request:${p.id}:opened`, at: iso(p.createdAt), kind: 'pull_request', actor: null, summary: `PR #${p.number} opened`, details: { ...base, event: 'opened' } });
      if (p.mergedAt) {
        items.push({
          id: `pull_request:${p.id}:merged`, at: iso(p.mergedAt), kind: 'pull_request', actor: p.mergedByLogin ? { type: 'github', login: p.mergedByLogin } : null,
          summary: `PR #${p.number} merged`, details: { ...base, event: 'merged' },
        });
      }
    }
    for (const c of commits) {
      items.push({
        id: `commit:${c.pullRequestId}:${c.sha}`, at: iso(c.pushedAt), kind: 'commit', actor: null, summary: `Pushed ${c.sha.slice(0, 7)}`,
        details: { pullRequestId: c.pullRequestId, number: numberOf.get(c.pullRequestId) ?? null, sha: c.sha, runId: c.runId },
      });
    }
    for (const r of reviewRows) {
      items.push({
        id: `review:${r.id}`, at: iso(r.createdAt), kind: 'review', actor: null, summary: `${r.kind} review: ${r.outcome}`,
        details: { reviewId: r.id, pullRequestId: r.pullRequestId, runId: r.runId, kind: r.kind, outcome: r.outcome, headSha: r.headSha, stale: r.stale, summary: r.summary },
      });
    }
    for (const r of qaRows) {
      items.push({
        id: `qa_report:${r.id}`, at: iso(r.createdAt), kind: 'qa_report', actor: null, summary: `QA ${r.verdict}`,
        details: { qaReportId: r.id, pullRequestId: r.pullRequestId, runId: r.runId, verdict: r.verdict, headSha: r.headSha, stale: r.stale, allCriteriaVerified: r.allCriteriaVerified },
      });
    }
    for (const a of approvalRows) {
      const details = { approvalId: a.id, kind: a.kind, status: a.status, boundSha: a.boundSha, decisionNote: a.decisionNote, mfaVerified: a.mfaVerified };
      items.push({ id: `approval_requested:${a.id}`, at: iso(a.createdAt), kind: 'approval_requested', actor: a.requestedBy, summary: a.summary, details });
      if (a.decidedAt) {
        items.push({
          id: `approval_decided:${a.id}`, at: iso(a.decidedAt), kind: 'approval_decided', actor: a.decidedBy ? { type: 'human', userId: a.decidedBy } : null,
          summary: `${a.kind} ${a.status}`, details,
        });
      }
    }
    return items.sort(byTime);
  }

  async communications(projectId: string, kind?: 'handoff' | 'escalation'): Promise<CommunicationItem[]> {
    const [project] = await this.db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId));
    if (!project) throw problems.notFound('Project');
    // jsonb_array_length raises on a non-array (a legacy {} or a string): such a value counts as empty.
    const has = (col: typeof agentRuns.handoffs | typeof agentRuns.escalations) =>
      sql`(CASE WHEN jsonb_typeof(${col}) = 'array' THEN jsonb_array_length(${col}) > 0 ELSE false END)`;
    const runs = await this.db
      .select({
        id: agentRuns.id, agentKey: agentRuns.agentKey, handoffs: agentRuns.handoffs, escalations: agentRuns.escalations,
        finishedAt: agentRuns.finishedAt, updatedAt: agentRuns.updatedAt, taskId: agentRuns.taskId, taskKey: tasks.key,
      })
      .from(agentRuns)
      .leftJoin(tasks, eq(tasks.id, agentRuns.taskId))
      .where(and(
        eq(agentRuns.projectId, projectId),
        kind === 'handoff' ? has(agentRuns.handoffs) : kind === 'escalation' ? has(agentRuns.escalations) : or(has(agentRuns.handoffs), has(agentRuns.escalations)),
      ))
      .orderBy(desc(sql`coalesce(${agentRuns.finishedAt}, ${agentRuns.updatedAt})`), desc(agentRuns.id))
      .limit(COMMUNICATIONS_LIMIT);
    const out: CommunicationItem[] = [];
    for (const r of runs) {
      for (const m of messagesOf(r)) {
        if (kind && m.kind !== kind) continue;
        out.push({ id: m.id, at: m.at, kind: m.kind, runId: r.id, agentKey: r.agentKey, taskId: r.taskId, taskKey: r.taskKey ?? null, details: m.details });
      }
    }
    return out.sort((a, b) => -byTime(a, b)).slice(0, COMMUNICATIONS_LIMIT);
  }
}
