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
export type QualityMetrics = ApiResponse<'/api/v1/metrics/quality'>;
// M6b: task timeline, communication history, pull request evidence, reviews, QA, test runs, security findings.
export type TimelineItem = ApiItem<'/api/v1/tasks/{id}/timeline'>;
export type CommunicationItem = ApiItem<'/api/v1/projects/{id}/communications'>;
export type PullRequest = ApiResponse<'/api/v1/tasks/{id}/pull-request'>;
export type PullRequestListItem = ApiItem<'/api/v1/projects/{id}/pull-requests'>;
export type PullRequestDetail = ApiResponse<'/api/v1/pull-requests/{id}'>;
export type ReviewWithFindings = ApiItem<'/api/v1/pull-requests/{id}/reviews'>;
export type QaReportSummary = ApiItem<'/api/v1/tasks/{id}/qa-reports'>;
export type QaReportDetail = ApiResponse<'/api/v1/qa-reports/{id}'>;
export type TestRunDetail = ApiResponse<'/api/v1/test-runs/{id}'>;
export type ProjectSecurityFinding = ApiItem<'/api/v1/projects/{id}/security-findings'>;
// M6c: repositories, dead letters, settings, model prices, tool calls.
export type Repository = ApiResponse<'/api/v1/repositories/{id}'>;
export type DeadLetter = ApiItem<'/api/v1/dead-letters'>;
export type Settings = ApiResponse<'/api/v1/settings'>;
export type ModelPrice = ApiItem<'/api/v1/settings/model-prices'>;
