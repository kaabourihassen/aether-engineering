/** Typed fixtures: built from the generated API types, so a contract change breaks them at typecheck. */
import type { BoardItem, PlanSummary, Project, RequirementDocument, TaskDetail, Transition } from '../src/api/types';

export const P1 = '00000000-0000-4000-8000-0000000000a1';
export const P2 = '00000000-0000-4000-8000-0000000000a2';
export const PLAN1 = '00000000-0000-4000-8000-0000000000b1';
export const USER = '00000000-0000-4000-8000-000000000001';
const AT = '2026-12-20T10:00:00.000Z';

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
  return { task: row, criteria: [], dependsOn: [], dependents: [], ...over };
};

export const transition = (taskId: string, over: Partial<Transition> = {}): Transition => ({
  id: '00000000-0000-4000-8000-0000000000f1', taskId, fromStatus: 'CREATED', toStatus: 'PLANNING', actor: { type: 'system', component: 'planning' },
  reason: null, evidence: [], runId: null, taskVersion: 1, occurredAt: AT, ...over,
});
