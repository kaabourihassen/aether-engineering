/** Typed fixtures: built from the generated API types, so a contract change breaks them at typecheck. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectPlan } from '@aether/contracts';
import type {
  AgentDetail, AgentEval, AgentMetrics, AgentSummary, Approval, ApprovalDetail, BoardItem, CostMetrics, Overview, PlanSummary, Project, RequirementDocument, Run,
  RunDetail, TaskDetail, Transition,
} from '../src/api/types';

export const P1 = '00000000-0000-4000-8000-0000000000a1';
export const P2 = '00000000-0000-4000-8000-0000000000a2';
export const PLAN1 = '00000000-0000-4000-8000-0000000000b1';
export const USER = '00000000-0000-4000-8000-000000000001';
export const AT = '2026-12-20T10:00:00.000Z';

export const project = (over: Partial<Project> = {}): Project => ({
  id: P1, key: 'SHOP', name: 'Shop', description: null, status: 'active', taskSeq: 0, budgetUsdMonthly: null, budgetUsdPerTask: null,
  settings: {}, createdBy: USER, createdAt: AT, updatedAt: AT, version: 0, ...over,
});

export const requirementDoc = (over: Partial<RequirementDocument> = {}): RequirementDocument => ({
  id: '00000000-0000-4000-8000-0000000000c1', projectId: P1, revision: 1, title: 'Shop requirements', bodyMd: '# Shop\n\nREQ-1: a cart',
  status: 'draft', approvalId: null, requirementRefs: [], createdBy: USER, createdAt: AT, ...over,
});

export const planSummary = (over: Partial<PlanSummary> = {}): PlanSummary => ({
  id: PLAN1, requirementDocumentId: '00000000-0000-4000-8000-0000000000c1', status: 'approved', approvalId: '00000000-0000-4000-8000-0000000000d1',
  createdAt: AT, epics: 2, stories: 6, storiesBrokenDown: 0, architecture: 'running', tlRunning: true, pendingAdrs: 0, lastFailure: null,
  canResume: false, ...over,
});

let taskSeq = 0;
/** A board item; ids are generated unless given. */
export const boardItem = (over: Partial<BoardItem> = {}): BoardItem => {
  const n = ++taskSeq;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, projectId: P1, key: `SHOP-${n}`, kind: 'task', type: 'feature', parentId: null,
    title: `Task ${n}`, description: '', priority: 'P2', requiredRole: 'backend', repositoryId: null, status: 'READY', statusBeforeBlock: null,
    blockedReason: null, reviewCycles: 0, qaCycles: 0, spec: {}, planApprovalId: null, createdByActor: { type: 'system', component: 'planning' },
    createdAt: AT, updatedAt: AT, version: 0, derivedStatus: null, ...over,
  };
};

export const taskDetail = (task: BoardItem, over: Partial<TaskDetail> = {}): TaskDetail => {
  const { derivedStatus: _d, ...row } = task;
  return { task: row, criteria: [], dependsOn: [], dependents: [], workspace: null, ...over };
};

export const transition = (taskId: string, over: Partial<Transition> = {}): Transition => ({
  id: '00000000-0000-4000-8000-0000000000f1', taskId, fromStatus: 'CREATED', toStatus: 'PLANNING', actor: { type: 'system', component: 'planning' },
  reason: null, evidence: [], runId: null, taskVersion: 1, occurredAt: AT, ...over,
});

export const A1 = '00000000-0000-4000-8000-0000000000d1';
export const samplePlan = (): ProjectPlan =>
  JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'packages', 'contracts', 'fixtures', 'outputs', 'ProjectPlan.sample-shop.json'), 'utf8')) as ProjectPlan;

export const approval = (over: Partial<Approval> = {}): Approval => ({
  id: A1, projectId: P1, kind: 'plan', subjectType: 'project_plan', subjectId: PLAN1, boundSha: null, summary: 'Plan: 2 epics, 6 stories',
  details: {}, evidence: [], requestedBy: { type: 'system', component: 'planning' }, status: 'pending', decidedBy: null, decidedAt: null,
  decisionNote: null, mfaVerified: false, expiresAt: null, createdAt: AT, ...over,
});

export const planApproval = (over: Partial<ApprovalDetail> = {}): ApprovalDetail => ({
  ...approval(), subject: { type: 'project_plan', plan: samplePlan() as unknown as Record<string, unknown>, status: 'pending' }, ...over,
});

export const adrApproval = (bodyMd: string, over: Partial<ApprovalDetail> = {}): ApprovalDetail => ({
  ...approval({ kind: 'architecture', subjectType: 'memory_document', summary: 'ADR: Use Postgres' }),
  subject: { type: 'memory_document', kind: 'adr', title: 'ADR: Use Postgres', status: 'proposed', bodyMd },
  ...over,
});

export const R1 = '00000000-0000-4000-8000-0000000000e1';
export const run = (over: Partial<Run> = {}): Run => ({
  id: R1, rootRunId: R1, parentRunId: null, projectId: P1, taskId: null, agentKey: 'product-manager', agentVersion: '1.0.0', agentVersionId: null,
  promptSha256: 'ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12', outputSchema: 'ProjectPlan@1', modelPolicy: {}, purpose: 'plan',
  attempt: 1, maxAttempts: 3, resumeFromCheckpoint: false, status: 'RUNNING', directive: 'continue', input: {}, output: null, error: null, handoffs: [],
  escalations: [], limits: { maxSteps: 50, maxCostUsd: 5, wallClockSec: 1800, maxOutputTokens: 64000 }, allowedTools: [], workerId: null,
  leaseExpiresAt: null, heartbeatCount: 0, lastStep: 0, infraFailures: 0, inputTokens: 12345, outputTokens: 678, cachedTokens: 9000, costUsd: 0.0123,
  llmCalls: 1, toolCalls: 0, durationMs: 65000, traceparent: null, createdBy: { type: 'user' }, queuedAt: AT, claimedAt: AT, startedAt: AT,
  finishedAt: null, updatedAt: AT, version: 3, ...over,
});

export const runDetail = (over: Partial<RunDetail> = {}): RunDetail => {
  const r = run(over);
  return {
    ...r,
    promptVersion: { agentVersion: r.agentVersion, promptSha256: r.promptSha256 },
    llmCallDetails: [{ model: 'claude-opus-5-5', inputTokens: 12345, outputTokens: 678, cachedTokens: 9000, costUsd: 0.0123, latencyMs: 4200, stopReason: 'end_turn', occurredAt: AT }],
    ...over,
  };
};

// ---- M6a: overview, agents, costs ----
export const overview = (over: Partial<Overview> = {}): Overview => ({
  activeTasksByStatus: { READY: 3, IN_PROGRESS: 2, BLOCKED: 1 }, blockedTasks: { count: 1, items: [] }, runningAgents: [{ agentKey: 'backend-developer', runs: 2 }],
  pendingApprovals: 4, spendMonthToDateUsd: 12.3456, projects: 2, ...over,
});

export const agentSummary = (over: Partial<AgentSummary> = {}): AgentSummary => ({
  key: 'code-reviewer', displayName: 'Code Reviewer', roleClass: 'quality', enabled: true, activeVersion: '1.1.0', promptSha256: 'a'.repeat(64),
  outputSchema: 'outputs/ReviewReport@1', modelPolicy: {}, runs7d: 12, successRate7d: 0.9167, ...over,
});

export const agentEval = (over: Partial<AgentEval> = {}): AgentEval => ({
  id: '00000000-0000-4000-8000-0000000000e1', suite: 'code-reviewer', version: '1.1.0', promptSha256: 'a'.repeat(64), provider: 'claude-code', passed: true,
  summary: { items: 25, seeded: 20, detected: 19, recall: 0.95, seeded_approvals: 0, clean_block_rate: 0.4, errors: 0 }, ranAt: AT, ...over,
});

export const agentDetail = (over: Partial<AgentDetail> = {}): AgentDetail => ({
  key: 'code-reviewer', displayName: 'Code Reviewer', roleClass: 'quality', enabled: true, activeVersion: '1.1.0', promptSha256: 'a'.repeat(64),
  definition: { outputSchema: 'outputs/ReviewReport@1', tools: ['ws.read', 'review.submit'] }, prompt: '# Code Reviewer\n\nReview the diff.',
  versions: [
    { version: '1.1.0', publishedAt: AT, active: true },
    { version: '1.0.0', publishedAt: '2026-12-01T10:00:00.000Z', active: false },
  ],
  evals: [agentEval()], ...over,
});

export const costMetrics = (over: Partial<CostMetrics> = {}): CostMetrics => ({
  from: '2026-11-24', to: '2026-12-24', groupBy: 'day', totalUsd: 1.5, llmCalls: 30, inputTokens: 90_000, outputTokens: 9_000,
  groups: [
    { key: '2026-12-01', label: '2026-12-01', costUsd: 1, llmCalls: 20, inputTokens: 60_000, outputTokens: 6_000 },
    { key: '2026-12-02', label: '2026-12-02', costUsd: 0.5, llmCalls: 10, inputTokens: 30_000, outputTokens: 3_000 },
  ],
  ...over,
});

export const agentMetrics = (over: Partial<AgentMetrics> = {}): AgentMetrics => ({
  from: '2026-11-24', to: '2026-12-24',
  items: [{ agentKey: 'code-reviewer', runs: 4, succeeded: 3, failed: 1, successRate: 0.75, avgDurationMs: 61_000, costUsd: 0.2 }], ...over,
});
