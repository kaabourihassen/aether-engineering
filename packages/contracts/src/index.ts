import Ajv2020Module, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { contractsBundle } from './generated/bundle.js';
import type * as T from './generated/types.js';

export * from './generated/types.js';
export { contractsBundle };

export type ContractName = keyof typeof contractsBundle.$defs;

/** Maps a contract name to its generated TypeScript type. */
export interface ContractTypes {
  AgentRunJob: T.AgentRunJob;
  ClaimRequest: T.ClaimRequest;
  ClaimResponse: T.ClaimResponse;
  RunSpec: T.RunSpec;
  HeartbeatRequest: T.HeartbeatRequest;
  HeartbeatResponse: T.HeartbeatResponse;
  RunEvent: T.RunEvent;
  RunEventBatch: T.RunEventBatch;
  AgentRunResult: T.AgentRunResult;
  RunFailureReport: T.RunFailureReport;
  WorkerHeartbeat: T.WorkerHeartbeat;
  Usage: T.Usage;
  AgentDefinition: T.AgentDefinition;
  MemorySearchRequest: T.MemorySearchRequest;
  MemorySearchResponse: T.MemorySearchResponse;
  ProjectPlan: T.ProjectPlan;
  ArchitectureProposal: T.ArchitectureProposal;
  TaskBreakdown: T.TaskBreakdown;
  AdrRevision: T.AdrRevision;
  ImplementationReport: T.ImplementationReport;
  ReviewReport: T.ReviewReport;
  QAReport: T.QAReport;
  BugReport: T.BugReport;
  BugReproductionReport: T.BugReproductionReport;
  SecurityReport: T.SecurityReport;
  Finding: T.Finding;
  MemoryChunksUpsert: T.MemoryChunksUpsert;
  MemoryIndexJob: T.MemoryIndexJob;
  MemoryDocumentBody: T.MemoryDocumentBody;
  ExecutionProfile: T.ExecutionProfile;
  WorkspaceProvisionRequest: T.WorkspaceProvisionRequest;
  WorkspaceProvisionResult: T.WorkspaceProvisionResult;
  WorkspaceStateList: T.WorkspaceStateList;
  ReconciliationReport: T.ReconciliationReport;
  ExecRequest: T.ExecRequest;
  ExecResult: T.ExecResult;
  GitPushRequest: T.GitPushRequest;
  GitPushResult: T.GitPushResult;
  WorkflowChangesResult: T.WorkflowChangesResult;
  GitStatusResult: T.GitStatusResult;
  GitDiffRequest: T.GitDiffRequest;
  GitDiffResult: T.GitDiffResult;
  GitCommitRequest: T.GitCommitRequest;
  GitCommitResult: T.GitCommitResult;
  RunSuiteRequest: T.RunSuiteRequest;
  TestRunRecord: T.TestRunRecord;
  ScannerRunRecord: T.ScannerRunRecord;
}

export class ContractViolationError extends Error {
  constructor(
    readonly contract: string,
    readonly errors: ErrorObject[],
  ) {
    super(`Payload violates contract ${contract}: ${errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')}`);
    this.name = 'ContractViolationError';
  }
}

// ajv / ajv-formats are CommonJS: under ESM the default import is module.exports; `.default` is the class.
const Ajv2020 = Ajv2020Module.default;
const addFormats = addFormatsModule.default;

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
addFormats(ajv);
ajv.addSchema(contractsBundle, 'bundle');

const cache = new Map<string, ValidateFunction>();

export function validatorFor(name: ContractName): ValidateFunction {
  let fn = cache.get(name);
  if (!fn) {
    fn = ajv.getSchema(`aether://contracts/bundle#/$defs/${name}`);
    if (!fn) throw new Error(`Unknown contract ${name}`);
    cache.set(name, fn);
  }
  return fn;
}

/** Validates `payload` against a named contract; throws ContractViolationError on mismatch. */
export function assertContract<K extends keyof ContractTypes>(name: K, payload: unknown): ContractTypes[K] {
  const validate = validatorFor(name);
  if (!validate(payload)) throw new ContractViolationError(name, validate.errors ?? []);
  return payload as ContractTypes[K];
}
export { canonicalJson } from './canonical-json.js';
export { findSecrets, findSecretsIn, SECRET_PATTERNS } from './secret-scan.js';
