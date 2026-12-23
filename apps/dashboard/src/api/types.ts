import type { paths } from './schema';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Json<R> = R extends { content: { 'application/json': infer T } } ? T : never;
type Ok<Rs> = Rs extends { 200: infer R } ? Json<R> : Rs extends { 201: infer R } ? Json<R> : never;

/** The JSON body a route answers with on success, from the generated OpenAPI types. */
export type ApiResponse<P extends keyof paths, M extends Method = 'get'> = paths[P][M] extends { responses: infer Rs } ? Ok<Rs> : never;
/** One element of a `{ items: [...] }` answer. */
export type ApiItem<P extends keyof paths> = ApiResponse<P> extends { items: Array<infer I> } ? I : never;

export type Project = ApiResponse<'/api/v1/projects/{id}'>;
export type RequirementDocument = ApiItem<'/api/v1/projects/{id}/requirements'>;
export type PlanSummary = ApiItem<'/api/v1/projects/{id}/plans'>;
export type BoardItem = ApiItem<'/api/v1/projects/{id}/tasks'>;
export type TaskDetail = ApiResponse<'/api/v1/tasks/{id}'>;
export type Transition = ApiItem<'/api/v1/tasks/{id}/transitions'>;
export type Approval = ApiItem<'/api/v1/approvals'>;
export type ApprovalDetail = ApiResponse<'/api/v1/approvals/{id}'>;
export type Run = ApiItem<'/api/v1/runs'>;
export type RunDetail = ApiResponse<'/api/v1/runs/{id}'>;
export type Me = ApiResponse<'/api/v1/auth/me'>;
export type Overview = ApiResponse<'/api/v1/overview'>;
export type AgentSummary = ApiItem<'/api/v1/agents'>;
export type AgentDetail = ApiResponse<'/api/v1/agents/{key}'>;
export type AgentEval = AgentDetail['evals'][number];
export type CostMetrics = ApiResponse<'/api/v1/metrics/costs'>;
export type AgentMetrics = ApiResponse<'/api/v1/metrics/agents'>;
