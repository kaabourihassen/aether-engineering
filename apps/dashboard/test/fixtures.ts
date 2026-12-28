/** Typed fixtures: built from the generated API types, so a contract change breaks them at typecheck. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectPlan } from '@aether/contracts';
import type {
  AgentDetail, AgentEval, AgentMetrics, QualityMetrics, AgentSummary, Approval, ApprovalDetail, BoardItem, CommunicationItem, CostMetrics, Overview, PlanSummary, Project,
  ProjectSecurityFinding, PullRequest, PullRequestDetail, PullRequestListItem, QaReportDetail, QaReportSummary, RequirementDocument, ReviewWithFindings, Run,
  RunDetail, TaskDetail, TestRunDetail, TimelineItem, Transition, DeadLetter, ModelPrice, Repository, Settings } from '../src/api/types';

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
    blockedReason: null, reviewCycles: 0, qaCycles: 0, commentRounds: 0, spec: {}, planApprovalId: null, createdByActor: { type: 'system', component: 'planning' },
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

export const qualityMetrics = (over: Partial<QualityMetrics> = {}): QualityMetrics => ({
  from: '2026-11-24', to: '2026-12-24',
  tasks: { finished: 8, done: 6, completionRate: 0.75 },
  codeReviews: { total: 10, rejected: 3, rejectionRate: 0.3 },
  securityReviews: { total: 4, blocked: 1, blockRate: 0.25 },
  qa: { total: 5, failed: 1, failureRate: 0.2 },
  runs: { finished: 12, avgDurationMs: 95_000 },
  tokens: { input: 1_234_567, output: 89_012 },
  blockedTasks: 2,
  ...over,
});

export const agentMetrics = (over: Partial<AgentMetrics> = {}): AgentMetrics => ({
  from: '2026-11-24', to: '2026-12-24',
  items: [{ agentKey: 'code-reviewer', runs: 4, succeeded: 3, failed: 1, successRate: 0.75, avgDurationMs: 61_000, costUsd: 0.2 }], ...over,
});

// ---- M6b: timeline, pull requests, reviews, QA, test runs, security, communication ----
export const T1 = '00000000-0000-4000-8000-000000000101';
export const PR1 = '00000000-0000-4000-8000-000000000201';
export const RV1 = '00000000-0000-4000-8000-000000000301';
export const QA1 = '00000000-0000-4000-8000-000000000401';
export const TR1 = '00000000-0000-4000-8000-000000000501';
export const AP1 = '00000000-0000-4000-8000-000000000601';
export const REPO1 = '00000000-0000-4000-8000-000000000701';
export const HEAD = 'c'.repeat(40);

export const timelineItem = (over: Partial<TimelineItem> = {}): TimelineItem => ({
  id: `transition:${T1}`, at: AT, kind: 'transition', actor: { type: 'system', component: 'planning' }, summary: 'CREATED → PLANNING',
  details: { from: 'CREATED', to: 'PLANNING', reason: null, evidence: [], runId: null }, ...over,
});

export const pullRequest = (over: Partial<PullRequest> = {}): PullRequest => ({
  id: PR1, taskId: T1, repositoryId: REPO1, number: 7, url: 'https://github.com/acme/shop/pull/7', title: 'SHOP-1 Add invoice CSV export',
  headBranch: 'aether/shop-1', baseBranch: 'main', headSha: HEAD, baseSha: 'b'.repeat(40), state: 'open', draft: false,
  authorAgentId: '00000000-0000-4000-8000-000000000801', mergedSha: null, mergedByLogin: null, mergedAt: null, lastSyncedAt: AT, createdAt: AT,
  updatedAt: AT, ...over,
});

export const pullRequestDetail = (over: Partial<PullRequestDetail> = {}): PullRequestDetail => ({
  ...pullRequest(),
  task: { id: T1, key: 'SHOP-1', title: 'Add invoice CSV export', status: 'AWAITING_HUMAN_APPROVAL' }, securityRequired: false, securityReasons: [],
  evidence: {
    headSha: HEAD,
    review: { id: RV1, outcome: 'APPROVED', summary: 'Looks right', createdAt: AT, blockingFindings: 0 },
    security: null,
    qa: { id: QA1, verdict: 'PASSED', allCriteriaVerified: true, createdAt: AT },
    testRuns: [{ id: TR1, suite: 'unit', exitCode: 0, passed: 12, failed: 0, startedAt: AT }],
    checks: [],
    approval: { id: AP1, status: 'pending', decidedAt: null, mfaVerified: false },
    missing: ['approval'],
  },
  ...over,
});

export const pullRequestListItem = (over: Partial<PullRequestListItem> = {}): PullRequestListItem => ({
  ...pullRequest(), task: { id: T1, key: 'SHOP-1', title: 'Add invoice CSV export', status: 'PR_OPEN' },
  status: { review: 'APPROVED', security: 'not_required', qa: null }, ...over,
});

export const review = (over: Partial<ReviewWithFindings> = {}): ReviewWithFindings => ({
  id: RV1, pullRequestId: PR1, runId: R1, kind: 'code', headSha: HEAD, outcome: 'APPROVED_WITH_COMMENTS', summary: 'Fine, one nit', report: {}, stale: false,
  createdAt: AT, findings: [], securityFindings: [], ...over,
});

export const securityFinding = (over: Partial<ProjectSecurityFinding> = {}): ProjectSecurityFinding => ({
  id: '00000000-0000-4000-8000-000000000901', reviewId: null, repositoryId: REPO1, headSha: HEAD, source: 'scanner', scanner: 'semgrep', cwe: 'CWE-89',
  severity: 'HIGH', file: 'src/db.ts', line: 12, title: 'SQL injection', details: {}, status: 'open', createdAt: AT, repositoryFullName: 'acme/shop', ...over,
});

export const qaReportSummary = (over: Partial<QaReportSummary> = {}): QaReportSummary => ({
  id: QA1, taskId: T1, pullRequestId: PR1, runId: R1, headSha: HEAD, verdict: 'PASSED', allCriteriaVerified: true, stale: false, createdAt: AT, bugs: 0, ...over,
});

export const qaReportDetail = (over: Partial<QaReportDetail> = {}): QaReportDetail => ({
  ...qaReportSummary(), report: { scenarios: [{ name: 'header row', status: 'pass', expected: 'a header', actual: 'a header', testRunId: TR1 }] },
  bugReports: [], ...over,
});

export const testRunDetail = (over: Partial<TestRunDetail> = {}): TestRunDetail => ({
  id: TR1, workspaceId: '00000000-0000-4000-8000-000000000a01', runId: R1, taskId: T1, headSha: HEAD, suite: 'unit', argv: ['npm', 'test'],
  sandboxImage: 'aether/sandbox-node:0.1.0', exitCode: 0, passed: 12, failed: 0, skipped: 1, durationMs: 4200, startedAt: AT, timedOut: false, dirty: false,
  scriptsChanged: false, freshInstall: true, createdAt: AT,
  artifacts: [{ id: '00000000-0000-4000-8000-000000000b01', role: 'stdout', kind: 'log', mediaType: 'text/plain', sizeBytes: 2048, sha256: 'e'.repeat(64), redacted: true }],
  ...over,
});

export const communication = (over: Partial<CommunicationItem> = {}): CommunicationItem => ({
  id: `handoff:${R1}:0`, at: AT, kind: 'handoff', runId: R1, agentKey: 'backend-developer', taskId: T1, taskKey: 'SHOP-1',
  details: { runId: R1, toRole: 'qa', summary: 'Ready for QA', details: 'Run npm test' }, ...over,
});

// ---- M6c: repositories, dead letters, settings ----
export const DL1 = '00000000-0000-4000-8000-000000000d01';
export const repository = (over: Partial<Repository> = {}): Repository => ({
  id: REPO1, projectId: P1, installationId: null, githubRepoId: 9001, fullName: 'acme/shop', defaultBranch: 'main', enabled: false, protectedBranches: ['main'],
  branchProtectionVerifiedAt: null, executionProfile: {}, sensitivePaths: [], cloneUrl: null, createdAt: AT, updatedAt: AT, version: 1, source: 'github',
  protection: { protected: false, findings: ['main is not protected'], checkedAt: AT }, protectionOverrideApprovalId: null, ...over,
});
export const deadLetter = (over: Partial<DeadLetter> = {}): DeadLetter => ({
  id: DL1, queue: 'agent-runs', jobId: R1, error: 'LLM_DOWN: llm 503', attempts: 3, createdAt: AT, resolvedAt: null, resolution: null,
  run: { id: R1, agentKey: 'backend-developer', projectId: P1, taskId: null, status: 'FAILED' }, ...over,
});
export const settings = (over: Partial<Settings> = {}): Settings => ({
  modelAliases: { coding: { provider: 'anthropic', model: 'claude-sonnet-5-5' } },
  runLimits: { leaseSeconds: 60, heartbeatIntervalSeconds: 20, maxAttempts: 3, maxInfraFailures: 3, planMaxAttempts: 3 },
  securityScanners: ['gitleaks', 'semgrep', 'osv-scanner'], embeddingModel: 'BAAI/bge-large-en-v1.5',
  github: { configured: true, appSlug: 'aether-dev' },
  secrets: { githubAppPrivateKey: true, githubWebhookSecret: true, evidenceSigningKey: true, tokenSigningKey: false },
  modelPricesPath: '/api/v1/settings/model-prices', ...over,
});
export const modelPrice = (over: Partial<ModelPrice> = {}): ModelPrice => ({
  provider: 'anthropic', model: 'claude-opus-5-5', effectiveFrom: '2026-12-01', inputPerMtok: 4, outputPerMtok: 20, cachedInputPerMtok: 0.2, cachedInputPerMtokSet: true, ...over,
});
