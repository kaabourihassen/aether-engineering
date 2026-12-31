/* eslint-disable */
// GENERATED FILE: do not edit. Source: packages/contracts/schemas. Run `pnpm codegen`.

/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Uuid".
 */
export type Uuid = string;
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "IsoDateTime".
 */
export type IsoDateTime = string;
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "GitSha".
 */
export type GitSha = string;
/**
 * A path relative to the worktree root, POSIX separators. The executor resolves it and refuses anything outside the worktree.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkspacePath".
 */
export type WorkspacePath = string;
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "SandboxImageName".
 */
export type SandboxImageName = 'node' | 'python' | 'polyglot';
/**
 * @minItems 1
 * @maxItems 100
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Argv".
 */
export type Argv = [string, ...string[]];
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkspaceMode".
 */
export type WorkspaceMode = 'write' | 'read_only';
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkspaceStatus".
 */
export type WorkspaceStatus = 'PROVISIONING' | 'READY' | 'IN_USE' | 'SUSPENDED' | 'TEARING_DOWN' | 'DELETED' | 'ERROR';
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Sha256".
 */
export type Sha256 = string;
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ExecPhase".
 */
export type ExecPhase = 'build' | 'test' | 'install' | 'lock' | 'tool';
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ScannerName".
 */
export type ScannerName = 'gitleaks' | 'semgrep' | 'osv-scanner';
/**
 * One vector of the deployment's embedding model; the dimension is fixed per deployment (U-02, IN-24)
 *
 * @minItems 1024
 * @maxItems 1024
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Embedding".
 */
export type Embedding = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number
];
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MemoryScope".
 */
export type MemoryScope = 'organization' | 'project' | 'task';
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ContentSha256".
 */
export type ContentSha256 = string;
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunEvent".
 */
export type RunEvent =
  LlmCallEvent | ToolCallStartedEvent | ToolCallFinishedEvent | MessageEvent | NodeEvent | DiagnosticEvent;

export interface AetherContracts {}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "AgentDefinition".
 */
export interface AgentDefinition {
  key: string;
  version: string;
  display_name: string;
  role_class: 'management' | 'developer' | 'reviewer' | 'qa' | 'security' | 'release' | 'system';
  identity: {
    git_author_name: string;
    github_marker: string;
  };
  prompt: string;
  model_policy: {
    primary: 'reasoning-high' | 'coding' | 'fast' | 'none';
    fallback?: 'reasoning-high' | 'coding' | 'fast' | 'none';
  };
  limits: {
    max_steps: number;
    max_cost_usd: number;
    wall_clock_s: number;
    max_output_tokens: number;
  };
  input_schema?: string;
  output_schema: string;
  purposes?: {
    [k: string]: string | undefined;
  };
  tools: string[];
  activation: {
    on: string;
    when?: {
      [k: string]: string | undefined;
    };
  }[];
  concurrency: {
    max_per_project: number;
  };
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "AgentRef".
 */
export interface AgentRef {
  key: string;
  version: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Usage".
 */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /**
   * Input tokens written to the prompt cache (IN-19: charged at 1.25 x the input rate)
   */
  cacheWriteTokens?: number;
  costUsd: number;
  llmCalls: number;
  toolCalls: number;
  durationMs: number;
}
/**
 * RFC 9457 problem details with a stable Aether error code.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Problem".
 */
export interface Problem {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  errors?: {
    [k: string]: unknown | undefined;
  }[];
  [k: string]: unknown | undefined;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ExecutionSuite".
 *
 * This interface was referenced by `undefined`'s JSON-Schema definition
 * via the `patternProperty` "^[a-z][a-z0-9-]{0,31}$".
 */
export interface ExecutionSuite {
  argv: Argv;
  timeoutSec?: number;
  /**
   * IN-148: a repository-relative file the suite applies to. At a head without it the executor runs the fresh tree and install but not the suite, and records a notApplicable run (a Python service's pyproject.toml before the task that creates it lands, say).
   */
  requires?: string;
}
/**
 * Per-repository execution profile (doc 08 repositories.execution_profile, doc 11 §4).
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ExecutionProfile".
 */
export interface ExecutionProfile {
  sandboxImage: SandboxImageName;
  /**
   * IN-126: one lockfile-respecting install command, or 1-5 of them run in order.
   */
  install?:
    | InstallCommand
    | [InstallCommand]
    | [InstallCommand, InstallCommand]
    | [InstallCommand, InstallCommand, InstallCommand]
    | [InstallCommand, InstallCommand, InstallCommand, InstallCommand]
    | [InstallCommand, InstallCommand, InstallCommand, InstallCommand, InstallCommand];
  suites: {
    [k: string]: ExecutionSuite | undefined;
  };
  /**
   * @maxItems 50
   */
  egressAllowlist?: string[];
  allowShell?: boolean;
  limits?: {
    cpus?: number;
    memoryMb?: number;
    pidsLimit?: number;
  };
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "InstallCommand".
 */
export interface InstallCommand {
  argv: Argv;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkspaceProvisionRequest".
 */
export interface WorkspaceProvisionRequest {
  workspaceId: Uuid;
  repositoryId: Uuid;
  projectId: Uuid;
  cloneUrl: string;
  baseRef: string;
  /**
   * IN-77: the platform branch (doc 10 §5); workspaces provisioned before M4b keep the aether/ form.
   */
  branch: string;
  /**
   * IN-78: a short-lived contents:read installation token for fetching a private GitHub repository. Never stored or logged.
   */
  token?: string;
  mode: WorkspaceMode;
  executionProfile: ExecutionProfile1;
  /**
   * The task's key (e.g. AE-142), for the Aether-Task commit trailer (doc 10 §6).
   */
  taskKey?: string;
}
/**
 * Snapshot of the repository's profile at provisioning; the executor applies it to every exec of this workspace.
 */
export interface ExecutionProfile1 {
  sandboxImage: SandboxImageName;
  /**
   * IN-126: one lockfile-respecting install command, or 1-5 of them run in order.
   */
  install?:
    | InstallCommand
    | [InstallCommand]
    | [InstallCommand, InstallCommand]
    | [InstallCommand, InstallCommand, InstallCommand]
    | [InstallCommand, InstallCommand, InstallCommand, InstallCommand]
    | [InstallCommand, InstallCommand, InstallCommand, InstallCommand, InstallCommand];
  suites: {
    [k: string]: ExecutionSuite | undefined;
  };
  /**
   * @maxItems 50
   */
  egressAllowlist?: string[];
  allowShell?: boolean;
  limits?: {
    cpus?: number;
    memoryMb?: number;
    pidsLimit?: number;
  };
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkspaceProvisionResult".
 */
export interface WorkspaceProvisionResult {
  workspaceId: Uuid;
  branch: string;
  baseSha: GitSha;
  hostPath: string;
}
/**
 * GET /internal/v1/workspaces (executor only): every workspace that is not DELETED, for reconciliation (doc 11 §9).
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkspaceStateList".
 */
export interface WorkspaceStateList {
  /**
   * @maxItems 10000
   */
  items: {
    workspaceId: Uuid;
    status: WorkspaceStatus;
  }[];
}
/**
 * POST /internal/v1/workspaces/reconciliation: what an executor pass found (doc 11 §9). Orphan worktrees with unpushed commits or uncommitted changes are kept.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ReconciliationReport".
 */
export interface ReconciliationReport {
  workerId: string;
  startup: boolean;
  containersRemoved: number;
  /**
   * @maxItems 10000
   */
  missing: Uuid[];
  /**
   * @maxItems 10000
   */
  orphans: {
    workspaceId: Uuid;
    branch?: string;
    headSha?: GitSha;
    unpushedCommits: number;
    dirty: boolean;
    action: 'removed' | 'kept';
  }[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesReadRequest".
 */
export interface FilesReadRequest {
  path: WorkspacePath;
  startLine?: number;
  endLine?: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesReadResult".
 */
export interface FilesReadResult {
  content: string;
  sha256: string;
  totalLines: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesWriteRequest".
 */
export interface FilesWriteRequest {
  path: WorkspacePath;
  content: string;
  expectedSha256?: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesWriteResult".
 */
export interface FilesWriteResult {
  sha256: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesPatchRequest".
 */
export interface FilesPatchRequest {
  unifiedDiff: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesPatchResult".
 */
export interface FilesPatchResult {
  filesChanged: string[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesListRequest".
 */
export interface FilesListRequest {
  path?: WorkspacePath;
  recursive?: boolean;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FileEntry".
 */
export interface FileEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesListResult".
 */
export interface FilesListResult {
  entries: FileEntry[];
  truncated: boolean;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesSearchRequest".
 */
export interface FilesSearchRequest {
  pattern: string;
  glob?: string;
  maxResults: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "SearchMatch".
 */
export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "FilesSearchResult".
 */
export interface FilesSearchResult {
  matches: SearchMatch[];
  truncated: boolean;
}
/**
 * POST /v1/workspaces/{id}/exec (doc 07 §6): argv only, never a shell string; the phase picks the command policy and the network.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ExecRequest".
 */
export interface ExecRequest {
  argv: Argv;
  phase: ExecPhase;
  cwd?: WorkspacePath;
  timeoutSec?: number;
}
/**
 * Each stream is truncated at 2 MiB here; the full (redacted) output is in the artifact store under artifacts.*.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ExecResult".
 */
export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
  commandRunId: Uuid;
  artifacts: {
    stdout: Sha256;
    stderr: Sha256;
    egress?: Sha256;
  };
  /**
   * Install and lock phases only: hosts the egress proxy let through and refused.
   */
  egress?: {
    allowed: string[];
    denied: string[];
  };
}
/**
 * IN-78: POST /v1/admin/workspaces/{id}/git:push (service token). The token is a contents:write installation token limited to the repository; it is used only in the push's own git process and never stored or logged.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "GitPushRequest".
 */
export interface GitPushRequest {
  branch: string;
  expectedLocalSha: string;
  token: string;
  defaultBranch: string;
  /**
   * @maxItems 100
   */
  protectedBranches: string[];
  /**
   * IN-163: the workflow files the Product Owner approved (path and blob id, null for a deletion). With it the push is allowed only when the .github/workflows paths changed since the fork point, and their blobs at the head, are exactly these; the token then also carries workflows:write.
   *
   * @maxItems 50
   */
  approvedWorkflowFiles?: WorkflowFileRef[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkflowFileRef".
 */
export interface WorkflowFileRef {
  path: string;
  blobSha: string | null;
}
/**
 * IN-163: GET /v1/admin/workspaces/{id}/workflow-changes (service token). The .github/workflows files changed between the workspace's fork point and its task branch head, read from the git object store: each file's content at the head (at most 64 KiB, null for a deletion) and the unified diff (at most 256 KiB).
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkflowChangesResult".
 */
export interface WorkflowChangesResult {
  baseSha: string;
  headSha: string;
  /**
   * @maxItems 50
   */
  files: {
    path: string;
    change: 'added' | 'modified' | 'deleted';
    blobSha: string | null;
    content: string | null;
    truncated: boolean;
  }[];
  diff: string;
  diffTruncated: boolean;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "GitPushResult".
 */
export interface GitPushResult {
  remoteSha: string;
  /**
   * false when the remote branch was already at remoteSha
   */
  created: boolean;
}
/**
 * POST /v1/workspaces/{id}/git:status (ws.git_status). files holds porcelain v1 codes, at most 5000 entries.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "GitStatusResult".
 */
export interface GitStatusResult {
  branch: string;
  headSha: GitSha;
  baseSha: GitSha;
  ahead: number;
  dirty: boolean;
  /**
   * @maxItems 5000
   */
  files: {
    path: string;
    status: string;
  }[];
  truncated: boolean;
  /**
   * IN-149: present while a merge of the default branch the platform started is in progress: the paths still unmerged in the index (resolve them, then commit; the commit is the merge commit).
   *
   * @maxItems 50
   */
  mergeConflicts?: string[];
}
/**
 * POST /v1/workspaces/{id}/git:diff (ws.git_diff): the worktree against the workspace's base, HEAD, or a commit.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "GitDiffRequest".
 */
export interface GitDiffRequest {
  against: ('base' | 'HEAD') | GitSha;
}
/**
 * The diff is cut at 1 MiB (truncated).
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "GitDiffResult".
 */
export interface GitDiffResult {
  diff: string;
  truncated: boolean;
  stats: {
    filesChanged: number;
    insertions: number;
    deletions: number;
  };
}
/**
 * POST /v1/workspaces/{id}/git:commit (ws.git_commit). The executor adds the Aether-* trailers; paths default to every change.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "GitCommitRequest".
 */
export interface GitCommitRequest {
  message: string;
  /**
   * @minItems 1
   * @maxItems 1000
   */
  paths?: [WorkspacePath, ...WorkspacePath[]];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "GitCommitResult".
 */
export interface GitCommitResult {
  sha: GitSha;
}
/**
 * POST /v1/workspaces/{id}/qa:run-suite (qa.run_suite): a suite name from the execution profile; the command line is the profile's. IN-160: suite `file-check` is built in: with fileCheck, it reads that file in the committed HEAD and passes when a line contains the text (for criteria about what a file says).
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunSuiteRequest".
 */
export interface RunSuiteRequest {
  suite: string;
  /**
   * Remove the gitignored files and run the profile's install before the suite (M3d, I3); absent means true. false skips both; the record then says freshInstall=false.
   */
  fresh?: boolean;
  /**
   * IN-160: only with suite `file-check`. The record exits 0 when a line of `path` in HEAD contains `contains` (exact text, not a pattern), else 1; its stdout lists the matching lines with tokens masked. An uncommitted file is not in HEAD.
   */
  fileCheck?: {
    path: WorkspacePath;
    contains: string;
  };
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ArtifactRef".
 */
export interface ArtifactRef {
  sha256: Sha256;
  sizeBytes: number;
  /**
   * Where the executor's store holds it, relative to the data volume (content-addressed, so possibly an earlier month than the run).
   */
  storagePath: string;
}
/**
 * Evidence (doc 07 §6, doc 11 §8): made by the executor from the real process result and HMAC-SHA256-signed over its canonical JSON without executorSignature. dirty=true is not acceptable as evidence.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "TestRunRecord".
 */
export interface TestRunRecord {
  id: Uuid;
  workspaceId: Uuid;
  runId: Uuid;
  headSha: GitSha;
  suite: string;
  argv: Argv;
  sandboxImage: string;
  startedAt: string;
  durationMs: number;
  exitCode: number;
  timedOut: boolean;
  /**
   * Uncommitted changes at start or end, or HEAD moved during the run.
   */
  dirty: boolean;
  /**
   * package.json scripts differ from the workspace's base: the suite's command may not be what it was. False when the base has no package.json (IN-135: see scriptsCreated).
   */
  scriptsChanged: boolean;
  /**
   * IN-135: the base has no package.json and HEAD's has scripts: this branch defines the suite's command, which reviewers must read. Absent on older records (false).
   */
  scriptsCreated?: boolean;
  /**
   * IN-148: the suite's `requires` file is not in this head, so its command was not run (the fresh tree and install were). It satisfies a green-suites check; it is never evidence that a criterion holds.
   */
  notApplicable?: boolean;
  /**
   * The gitignored files were removed and the profile's install exited 0 in this call, before the suite: a tampered node_modules (or any ignored file) cannot have shaped the result.
   */
  freshInstall: boolean;
  artifacts: {
    stdout: ArtifactRef;
    stderr: ArtifactRef;
  };
  executorSignature: string;
}
/**
 * POST /v1/workspaces/{id}/security:scan (security.scan, M5c IN-101): runs the named scanners (absent: every scanner this executor is configured with) on the committed HEAD tree.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "SecurityScanRequest".
 */
export interface SecurityScanRequest {
  /**
   * @minItems 1
   * @maxItems 3
   */
  scanners?: [ScannerName] | [ScannerName, ScannerName] | [ScannerName, ScannerName, ScannerName];
}
/**
 * One normalised scanner finding. It names the rule and the location, never a secret (gitleaks runs with --redact; semgrep's matched lines are dropped).
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ScannerFinding".
 */
export interface ScannerFinding {
  ruleId: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  title: string;
  file?: string;
  line?: number;
  cwe?: string;
}
/**
 * Evidence (M5c IN-102; doc 05 §5.9 scanner output is evidence): one scanner's run on the committed HEAD tree, made by the executor and HMAC-SHA256-signed like TestRunRecord. Only status ok is evidence of a clean or findings-bearing scan.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ScannerRunRecord".
 */
export interface ScannerRunRecord {
  id: Uuid;
  workspaceId: Uuid;
  runId: Uuid;
  headSha: GitSha;
  scanner: ScannerName;
  version: string;
  startedAt: string;
  durationMs: number;
  exitCode?: number;
  /**
   * ok: the scanner ran and its report was read; failed: it errored, timed out or wrote an unreadable report; unavailable: it is not installed.
   */
  status: 'ok' | 'failed' | 'unavailable';
  /**
   * @maxItems 5000
   */
  findings: ScannerFinding[];
  artifacts: {
    report: ArtifactRef;
  };
  executorSignature: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "SecurityScanResult".
 */
export interface SecurityScanResult {
  headSha: GitSha;
  records: ScannerRunRecord[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MemorySearchRequest".
 */
export interface MemorySearchRequest {
  query: string;
  queryEmbedding: Embedding;
  embeddingModel: string;
  /**
   * @maxItems 20
   */
  kinds?:
    | []
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string, string, string]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ];
  k?: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MemoryHit".
 */
export interface MemoryHit {
  chunkId: Uuid;
  documentId: Uuid;
  scope: MemoryScope;
  kind: string;
  title: string;
  content: string;
  score: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MemoryPinned".
 */
export interface MemoryPinned {
  documentId: Uuid;
  scope: MemoryScope;
  kind: string;
  title: string;
  bodyMd: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MemorySearchResponse".
 */
export interface MemorySearchResponse {
  /**
   * @maxItems 50
   */
  hits: MemoryHit[];
  /**
   * @maxItems 20
   */
  pinned:
    | []
    | [MemoryPinned]
    | [MemoryPinned, MemoryPinned]
    | [MemoryPinned, MemoryPinned, MemoryPinned]
    | [MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned]
    | [MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned]
    | [MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned]
    | [MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned]
    | [MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned, MemoryPinned]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ]
    | [
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned,
        MemoryPinned
      ];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MemoryChunk".
 */
export interface MemoryChunk {
  ordinal: number;
  content: string;
  tokenCount: number;
  embedding: Embedding;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MemoryChunksUpsert".
 */
export interface MemoryChunksUpsert {
  documentId: Uuid;
  contentSha256: ContentSha256;
  embeddingModel: string;
  /**
   * @minItems 1
   * @maxItems 500
   */
  chunks: [MemoryChunk, ...MemoryChunk[]];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MemoryIndexJob".
 */
export interface MemoryIndexJob {
  schemaVersion: '1';
  documentId: Uuid;
  contentSha256: ContentSha256;
  traceparent?: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MemoryDocumentBody".
 */
export interface MemoryDocumentBody {
  id: Uuid;
  kind: string;
  title: string;
  bodyMd: string;
  contentSha256: ContentSha256;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ProjectPlan".
 */
export interface ProjectPlan {
  summary: string;
  epics: {
    ref: string;
    title: string;
    description: string;
    priority: 'P0' | 'P1' | 'P2' | 'P3';
    stories: {
      ref: string;
      title: string;
      userStory: string;
      priority: 'P0' | 'P1' | 'P2' | 'P3';
      acceptanceCriteria: {
        ref: string;
        text: string;
      }[];
      dependsOn: string[];
    }[];
  }[];
  milestones: {
    name: string;
    storyRefs: string[];
    goal: string;
  }[];
  traceability: {
    requirementRef: string;
    storyRefs: string[];
  }[];
  openQuestions: string[];
  proposedScopeChanges: string[];
  risks: string[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ArchitectureProposal".
 */
export interface ArchitectureProposal {
  overview: string;
  components: {
    name: string;
    responsibility: string;
    interfaces: string[];
  }[];
  apiContracts: {
    name: string;
    method?: string;
    path?: string;
    /**
     * request shape (JSON Schema or example, as text)
     */
    request: string;
    /**
     * response shape, as text
     */
    response: string;
    errors: string[];
  }[];
  dataModels: {
    name: string;
    fields: {
      name: string;
      type: string;
      description: string;
    }[];
    migrationsNeeded: boolean;
  }[];
  adrDrafts: {
    title: string;
    context: string;
    decision: string;
    alternatives: string[];
    consequences: string[];
  }[];
  risks: string[];
  openQuestions: string[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "TaskBreakdown".
 */
export interface TaskBreakdown {
  /**
   * UUID
   */
  storyId: string;
  tasks: {
    ref: string;
    title: string;
    type: 'feature' | 'bugfix' | 'infrastructure';
    requiredRole: 'backend' | 'frontend' | 'ai' | 'devops';
    objective: string;
    acceptanceCriteria: string[];
    likelyPaths: string[];
    contractRefs: string[];
    testExpectations: string[];
    dependsOn: string[];
    estimatedSize: 'S' | 'M' | 'L';
  }[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ImplementationReport".
 */
export interface ImplementationReport {
  /**
   * UUID
   */
  taskId: string;
  branch: string;
  /**
   * git commit SHA (40 hex)
   */
  headSha: string;
  objective: string;
  summary: string;
  filesChanged: {
    path: string;
    changeType: 'added' | 'modified' | 'deleted';
    purpose: string;
  }[];
  technicalDecisions: {
    decision: string;
    rationale: string;
  }[];
  testsExecuted: {
    /**
     * UUID
     */
    testRunId: string;
    suite: string;
  }[];
  acceptanceCriteria: {
    /**
     * UUID
     */
    criterionId: string;
    status: 'met' | 'partial' | 'not_met';
    evidence: string;
  }[];
  addressedFindings: {
    /**
     * UUID
     */
    findingId: string;
    resolution: 'fixed' | 'disputed';
    note: string;
  }[];
  knownLimitations: string[];
  newDependencies: {
    name: string;
    version: string;
    licence: string;
    reason: string;
  }[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Finding".
 */
export interface Finding {
  /**
   * UUID
   */
  id?: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'NIT';
  category:
    | 'correctness'
    | 'architecture'
    | 'security'
    | 'maintainability'
    | 'performance'
    | 'error_handling'
    | 'tests'
    | 'dependencies';
  file?: string;
  line?: number;
  title: string;
  rationale: string;
  suggestion: string;
  blocking: boolean;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ReviewReport".
 */
export interface ReviewReport {
  /**
   * UUID
   */
  pullRequestId: string;
  /**
   * git commit SHA (40 hex)
   */
  headSha: string;
  outcome: 'APPROVED' | 'APPROVED_WITH_COMMENTS' | 'CHANGES_REQUESTED' | 'REJECTED';
  summary: string;
  criteriaAssessment: {
    /**
     * UUID
     */
    criterionId: string;
    status: 'met' | 'partial' | 'not_met';
    evidence: string;
  }[];
  findings: Finding[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "BugReport".
 */
export interface BugReport {
  title: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  /**
   * git commit SHA (40 hex)
   */
  headSha: string;
  sandboxImage: string;
  stepsToReproduce: string[];
  expected: string;
  actual: string;
  /**
   * UUID
   */
  logExcerptArtifactId?: string;
  suspectedArea?: string;
  /**
   * UUID
   */
  testRunId: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "QAReport".
 */
export interface QAReport {
  /**
   * UUID
   */
  pullRequestId: string;
  /**
   * git commit SHA (40 hex)
   */
  headSha: string;
  verdict: 'PASSED' | 'FAILED';
  scenarios: {
    /**
     * UUID
     */
    criterionId: string;
    name: string;
    steps: string[];
    expected: string;
    actual: string;
    status: 'pass' | 'fail' | 'blocked';
    /**
     * UUID
     */
    testRunId: string;
  }[];
  regressions: string[];
  flaky: string[];
  bugReports: BugReport[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "SecurityReport".
 */
export interface SecurityReport {
  /**
   * UUID
   */
  pullRequestId?: string;
  /**
   * git commit SHA (40 hex)
   */
  headSha: string;
  verdict: 'PASS' | 'PASS_WITH_FINDINGS' | 'BLOCK';
  scannerRuns: {
    scanner: string;
    version: string;
    /**
     * UUID
     */
    artifactId: string;
    exitCode: number;
  }[];
  findings: {
    cwe?: string;
    severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
    file?: string;
    line?: number;
    title: string;
    exploitScenario: string;
    remediation: string;
    source: 'scanner' | 'manual';
    falsePositive?: {
      reason: string;
    };
  }[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ReleaseReadinessReport".
 */
export interface ReleaseReadinessReport {
  version: string;
  verdict: 'READY' | 'NOT_READY';
  included: {
    /**
     * UUID
     */
    taskId: string;
    prNumber: number;
    /**
     * git commit SHA (40 hex)
     */
    mergedSha: string;
    evidence: {
      type: string;
      id: string;
    }[];
  }[];
  excluded: {
    /**
     * UUID
     */
    taskId: string;
    reason: string;
  }[];
  releaseNotes: string;
  deploymentPlan: {
    steps: string[];
    migrations: string[];
    verification: string[];
    rollback: string[];
  };
  blockingReasons: string[];
}
/**
 * Echo test agent output
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "EchoOutput".
 */
export interface EchoOutput {
  echo: string;
  steps: number;
}
/**
 * M5b (IN-97): the scripted re-run of each bug report's failing suite; the platform judges reproduction from the signed test runs
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "BugReproductionReport".
 */
export interface BugReproductionReport {
  /**
   * UUID
   */
  qaReportId: string;
  results: {
    /**
     * UUID
     */
    bugId: string;
    /**
     * UUID
     */
    testRunId: string;
  }[];
}
/**
 * IN-128: the TL's replacement for an approved ADR the PO asked to revise, and the text of the not-started tasks it changes.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "AdrRevision".
 */
export interface AdrRevision {
  adr: {
    title: string;
    context: string;
    decision: string;
    alternatives: string[];
    consequences: string[];
  };
  /**
   * @maxItems 200
   */
  taskChanges: {
    /**
     * UUID: one of the run input's tasks
     */
    taskId: string;
    title: string;
    objective: string;
    /**
     * @minItems 1
     */
    acceptanceCriteria: [string, ...string[]];
    likelyPaths: string[];
    testExpectations: string[];
    /**
     * why the revised ADR changes this task
     */
    reason: string;
  }[];
}
/**
 * BullMQ job payload on queue agent-runs. Identifiers only: no prompts, no secrets.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "AgentRunJob".
 */
export interface AgentRunJob {
  schemaVersion: '1';
  runId: Uuid;
  traceparent?: string;
  idempotencyKey: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ClaimRequest".
 */
export interface ClaimRequest {
  workerId: string;
  runtimeVersion: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunLimits".
 */
export interface RunLimits {
  maxSteps: number;
  maxCostUsd: number;
  wallClockSec: number;
  maxOutputTokens: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunAgent".
 */
export interface RunAgent {
  key: string;
  version: string;
  promptSha256: string;
  outputSchema: string;
  modelPolicy: {
    primary: string;
    fallback?: string;
    /**
     * Provider model ids the aliases resolved to at run creation (U-01)
     */
    models?: {
      primary: string;
      fallback?: string;
    };
    effort?: 'low' | 'medium' | 'high';
  };
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunSpec".
 */
export interface RunSpec {
  runId: Uuid;
  attempt: number;
  resumeFromCheckpoint: boolean;
  agent: RunAgent;
  projectId?: Uuid;
  taskId?: Uuid;
  workspaceId?: Uuid;
  purpose: string;
  input: {
    [k: string]: unknown | undefined;
  };
  limits: RunLimits;
  allowedTools: string[];
  /**
   * Prices per model for the runtime's own limit checks (IN-19); the control plane recomputes authoritative cost
   */
  pricing?: {
    [k: string]: ModelPrice | undefined;
  };
  /**
   * What earlier attempts of this run already used, from the control plane's llm_calls; the runtime counts it against the run's limits so a retry never gets a fresh budget
   */
  spent?: {
    costUsd: number;
    outputTokens: number;
  };
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ModelPrice".
 */
export interface ModelPrice {
  inputPerMtok: number;
  outputPerMtok: number;
  cachedInputPerMtok: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Lease".
 */
export interface Lease {
  expiresAt: IsoDateTime;
  heartbeatIntervalSec: number;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ClaimResponse".
 */
export interface ClaimResponse {
  run: RunSpec;
  capabilityToken: string;
  lease: Lease;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "HeartbeatRequest".
 */
export interface HeartbeatRequest {
  step: number;
  usageSoFar: Usage;
  status: 'running' | 'waiting_tool';
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "HeartbeatResponse".
 */
export interface HeartbeatResponse {
  directive: 'continue' | 'pause' | 'cancel';
  lease: Lease;
  capabilityToken?: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "LlmCallEvent".
 */
export interface LlmCallEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'llm_call';
  model: string;
  usage: Usage;
  latencyMs: number;
  stopReason: string;
  langfuseObservationId?: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ToolCallStartedEvent".
 */
export interface ToolCallStartedEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'tool_call_started';
  toolCallId: Uuid;
  tool: string;
  inputDigest: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "ToolCallFinishedEvent".
 */
export interface ToolCallFinishedEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'tool_call_finished';
  toolCallId: Uuid;
  ok: boolean;
  errorCode?: string;
  durationMs: number;
  outputPreview: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "MessageEvent".
 */
export interface MessageEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'message';
  role: 'assistant';
  text: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "NodeEvent".
 */
export interface NodeEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'node';
  node: string;
  phase: 'enter' | 'exit';
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "DiagnosticEvent".
 */
export interface DiagnosticEvent {
  eventId: Uuid;
  at: IsoDateTime;
  step: number;
  type: 'warning' | 'error';
  code: string;
  message: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunEventBatch".
 */
export interface RunEventBatch {
  /**
   * @minItems 1
   * @maxItems 500
   */
  events: [RunEvent, ...RunEvent[]];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Handoff".
 */
export interface Handoff {
  toRole: string;
  taskId?: Uuid;
  summary: string;
  details: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "Escalation".
 */
export interface Escalation {
  severity: 'info' | 'blocking';
  audience: 'project-manager' | 'product-owner' | 'tech-lead';
  question: string;
  context: string;
  options?: string[];
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunError".
 */
export interface RunError {
  class: 'TRANSIENT_INFRA' | 'LIMIT_EXCEEDED' | 'OUTPUT_SCHEMA_VIOLATION' | 'POLICY_DENIED' | 'AGENT_BLOCKED' | 'FATAL';
  code: string;
  message: string;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "AgentRunResult".
 */
export interface AgentRunResult {
  schemaVersion: '1';
  status: 'succeeded' | 'failed' | 'needs_human' | 'blocked' | 'cancelled' | 'paused';
  output?: {
    [k: string]: unknown | undefined;
  };
  outputSchema?: string;
  handoffs: Handoff[];
  escalations: Escalation[];
  usage: Usage;
  error?: RunError;
}
/**
 * Infrastructure failure reported by a worker; the run is re-queued or failed by the control plane.
 *
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "RunFailureReport".
 */
export interface RunFailureReport {
  workerId: string;
  error: RunError;
}
/**
 * This interface was referenced by `AetherContracts`'s JSON-Schema
 * via the `definition` "WorkerHeartbeat".
 */
export interface WorkerHeartbeat {
  workerId: string;
  kind: 'agent_runtime' | 'executor';
  version: string;
  capacity: number;
  inFlight: number;
  meta?: {
    [k: string]: unknown | undefined;
  };
}
