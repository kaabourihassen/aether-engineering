# GENERATED FILE: do not edit. Source: packages/contracts/schemas. Run `pnpm codegen`.

from __future__ import annotations

from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    RootModel,
    StringConstraints,
)
from typing_extensions import TypeAliasType


class AetherContracts(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )


class Identity(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    git_author_name: str
    github_marker: str


class ModelPolicy(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    primary: Literal["reasoning-high", "coding", "fast", "none"]
    fallback: Literal["reasoning-high", "coding", "fast", "none"] | None = None


class Limits(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    max_steps: Annotated[int, Field(ge=1)]
    max_cost_usd: Annotated[float, Field(ge=0.0)]
    wall_clock_s: Annotated[int, Field(ge=1)]
    max_output_tokens: Annotated[int, Field(ge=1)]


PurposesAdditionalProperty = TypeAliasType(
    "PurposesAdditionalProperty", Annotated[str, Field(pattern="^outputs/[A-Za-z]+@1$")]
)


class ActivationItem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    on: str
    when: dict[str, str] | None = None


class Concurrency(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    max_per_project: Annotated[int, Field(ge=1)]


class AgentDefinition(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    key: Annotated[str, Field(pattern="^[a-z][a-z0-9-]{1,63}$")]
    version: Annotated[str, Field(pattern="^\\d+\\.\\d+\\.\\d+$")]
    display_name: Annotated[str, Field(min_length=1)]
    role_class: Literal[
        "management", "developer", "reviewer", "qa", "security", "release", "system"
    ]
    identity: Identity
    prompt: Annotated[str, Field(pattern="^prompts/[a-z0-9-]+\\.md$")]
    model_policy: ModelPolicy
    limits: Limits
    input_schema: str | None = None
    output_schema: Annotated[str, Field(pattern="^outputs/[A-Za-z]+@1$")]
    purposes: dict[str, PurposesAdditionalProperty] | None = None
    tools: list[str]
    activation: list[ActivationItem]
    concurrency: Concurrency


class AgentRef(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    key: Annotated[str, Field(pattern="^[a-z][a-z0-9-]{1,63}$")]
    version: Annotated[str, Field(pattern="^\\d+\\.\\d+\\.\\d+$")]


class Usage(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    input_tokens: Annotated[int, Field(alias="inputTokens", ge=0)]
    output_tokens: Annotated[int, Field(alias="outputTokens", ge=0)]
    cached_input_tokens: Annotated[int, Field(alias="cachedInputTokens", ge=0)]
    cache_write_tokens: Annotated[
        int | None,
        Field(
            alias="cacheWriteTokens",
            description="Input tokens written to the prompt cache (IN-19: charged at 1.25 x the input rate)",
            ge=0,
        ),
    ] = None
    cost_usd: Annotated[float, Field(alias="costUsd", ge=0.0)]
    llm_calls: Annotated[int, Field(alias="llmCalls", ge=0)]
    tool_calls: Annotated[int, Field(alias="toolCalls", ge=0)]
    duration_ms: Annotated[int, Field(alias="durationMs", ge=0)]


class Problem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    type: str
    title: str
    status: int
    code: str
    detail: str | None = None
    errors: list[dict[str, Any]] | None = None


class GitSha(RootModel[str]):
    root: Annotated[str, Field(pattern="^[0-9a-f]{40}$")]


class WorkspacePath(RootModel[str]):
    root: Annotated[
        str,
        Field(
            description="A path relative to the worktree root, POSIX separators. The executor resolves it and refuses anything outside the worktree.",
            max_length=4096,
            min_length=1,
        ),
    ]


class ArgvItem(RootModel[str]):
    root: Annotated[str, Field(max_length=4096, min_length=1)]


class ExecutionSuite(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
        regex_engine="python-re",
    )
    argv: Annotated[list[ArgvItem], Field(max_length=100, min_length=1)]
    timeout_sec: Annotated[int | None, Field(alias="timeoutSec", ge=1, le=3600)] = None
    requires: Annotated[
        str | None,
        Field(
            description="IN-148: a repository-relative file the suite applies to. At a head without it the executor runs the fresh tree and install but not the suite, and records a notApplicable run (a Python service's pyproject.toml before the task that creates it lands, say).",
            max_length=500,
            min_length=1,
            pattern="^(?!/)(?!(.*/)?\\.\\.(/|$))[A-Za-z0-9._/-]+$",
        ),
    ] = None


class EgressAllowlistItem(RootModel[str]):
    root: Annotated[
        str,
        Field(
            max_length=253,
            pattern="^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$",
        ),
    ]


class Limits1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    cpus: Annotated[float | None, Field(ge=0.5, le=8.0)] = None
    memory_mb: Annotated[int | None, Field(alias="memoryMb", ge=512, le=16384)] = None
    pids_limit: Annotated[int | None, Field(alias="pidsLimit", ge=64, le=4096)] = None


class WorkspaceProvisionResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    workspace_id: Annotated[UUID, Field(alias="workspaceId")]
    branch: str
    base_sha: Annotated[str, Field(alias="baseSha", pattern="^[0-9a-f]{40}$")]
    host_path: Annotated[str, Field(alias="hostPath", min_length=1)]


class Item(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    workspace_id: Annotated[UUID, Field(alias="workspaceId")]
    status: Literal[
        "PROVISIONING",
        "READY",
        "IN_USE",
        "SUSPENDED",
        "TEARING_DOWN",
        "DELETED",
        "ERROR",
    ]


class WorkspaceStateList(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    items: Annotated[list[Item], Field(max_length=10000)]


class Orphan(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    workspace_id: Annotated[UUID, Field(alias="workspaceId")]
    branch: Annotated[str | None, Field(max_length=255)] = None
    head_sha: Annotated[
        str | None, Field(alias="headSha", pattern="^[0-9a-f]{40}$")
    ] = None
    unpushed_commits: Annotated[int, Field(alias="unpushedCommits", ge=0)]
    dirty: bool
    action: Literal["removed", "kept"]


class ReconciliationReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    worker_id: Annotated[str, Field(alias="workerId", max_length=200, min_length=1)]
    startup: bool
    containers_removed: Annotated[int, Field(alias="containersRemoved", ge=0)]
    missing: Annotated[list[UUID], Field(max_length=10000)]
    orphans: Annotated[list[Orphan], Field(max_length=10000)]


class FilesReadRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: Annotated[
        str,
        Field(
            description="A path relative to the worktree root, POSIX separators. The executor resolves it and refuses anything outside the worktree.",
            max_length=4096,
            min_length=1,
        ),
    ]
    start_line: Annotated[int | None, Field(alias="startLine", ge=1)] = None
    end_line: Annotated[int | None, Field(alias="endLine", ge=1)] = None


class FilesReadResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    content: str
    sha256: Annotated[str, Field(pattern="^[0-9a-f]{64}$")]
    total_lines: Annotated[int, Field(alias="totalLines", ge=0)]


class FilesWriteRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: Annotated[
        str,
        Field(
            description="A path relative to the worktree root, POSIX separators. The executor resolves it and refuses anything outside the worktree.",
            max_length=4096,
            min_length=1,
        ),
    ]
    content: Annotated[str, Field(max_length=1048576)]
    expected_sha256: Annotated[
        str | None, Field(alias="expectedSha256", pattern="^[0-9a-f]{64}$")
    ] = None


class FilesWriteResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    sha256: Annotated[str, Field(pattern="^[0-9a-f]{64}$")]


class FilesPatchRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    unified_diff: Annotated[
        str, Field(alias="unifiedDiff", max_length=2097152, min_length=1)
    ]


class FilesPatchResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    files_changed: Annotated[list[str], Field(alias="filesChanged")]


class FilesListRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: Annotated[
        str | None,
        Field(
            description="A path relative to the worktree root, POSIX separators. The executor resolves it and refuses anything outside the worktree.",
            max_length=4096,
            min_length=1,
        ),
    ] = None
    recursive: bool | None = None


class FileEntry(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: str
    type: Literal["file", "dir", "symlink"]
    size: Annotated[int, Field(ge=0)]


class FilesListResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    entries: list[FileEntry]
    truncated: bool


class FilesSearchRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    pattern: Annotated[str, Field(max_length=500, min_length=1)]
    glob: Annotated[str | None, Field(max_length=500, min_length=1)] = None
    max_results: Annotated[int, Field(alias="maxResults", ge=1, le=500)]


class SearchMatch(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: str
    line: Annotated[int, Field(ge=1)]
    text: str


class FilesSearchResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    matches: list[SearchMatch]
    truncated: bool


class InstallCommand(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    argv: Annotated[list[ArgvItem], Field(max_length=100, min_length=1)]


class ExecRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    argv: Annotated[list[ArgvItem], Field(max_length=100, min_length=1)]
    phase: Literal["build", "test", "install", "lock", "tool"]
    cwd: Annotated[
        str | None,
        Field(
            description="A path relative to the worktree root, POSIX separators. The executor resolves it and refuses anything outside the worktree.",
            max_length=4096,
            min_length=1,
        ),
    ] = None
    timeout_sec: Annotated[int | None, Field(alias="timeoutSec", ge=1, le=3600)] = None


class Artifacts(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    stdout: Annotated[str, Field(pattern="^[0-9a-f]{64}$")]
    stderr: Annotated[str, Field(pattern="^[0-9a-f]{64}$")]
    egress: Annotated[str | None, Field(pattern="^[0-9a-f]{64}$")] = None


class Egress(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    allowed: list[str]
    denied: list[str]


class ExecResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    exit_code: Annotated[int, Field(alias="exitCode")]
    stdout: str
    stderr: str
    truncated: bool
    timed_out: Annotated[bool, Field(alias="timedOut")]
    duration_ms: Annotated[int, Field(alias="durationMs", ge=0)]
    command_run_id: Annotated[UUID, Field(alias="commandRunId")]
    artifacts: Artifacts
    egress: Annotated[
        Egress | None,
        Field(
            description="Install and lock phases only: hosts the egress proxy let through and refused."
        ),
    ] = None


class ProtectedBranch(RootModel[str]):
    root: Annotated[str, Field(max_length=200, min_length=1)]


class WorkflowFileRef(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: Annotated[str, Field(max_length=500, min_length=1)]
    blob_sha: Annotated[str | None, Field(alias="blobSha", pattern="^[0-9a-f]{40}$")]


class File(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: Annotated[str, Field(max_length=500, min_length=1)]
    change: Literal["added", "modified", "deleted"]
    blob_sha: Annotated[str | None, Field(alias="blobSha", pattern="^[0-9a-f]{40}$")]
    content: Annotated[str | None, Field(max_length=65536)]
    truncated: bool


class WorkflowChangesResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    base_sha: Annotated[str, Field(alias="baseSha", pattern="^[0-9a-f]{40}$")]
    head_sha: Annotated[str, Field(alias="headSha", pattern="^[0-9a-f]{40}$")]
    files: Annotated[list[File], Field(max_length=50)]
    diff: Annotated[str, Field(max_length=262144)]
    diff_truncated: Annotated[bool, Field(alias="diffTruncated")]


class GitPushResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    remote_sha: Annotated[str, Field(alias="remoteSha", pattern="^[0-9a-f]{40}$")]
    created: Annotated[
        bool, Field(description="false when the remote branch was already at remoteSha")
    ]


class File1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: Annotated[str, Field(max_length=4096, min_length=1)]
    status: Annotated[str, Field(pattern="^[ MADRCU?!T]{2}$")]


class MergeConflict(RootModel[str]):
    root: Annotated[str, Field(max_length=4096, min_length=1)]


class GitStatusResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    branch: Annotated[str, Field(max_length=255, min_length=1)]
    head_sha: Annotated[str, Field(alias="headSha", pattern="^[0-9a-f]{40}$")]
    base_sha: Annotated[str, Field(alias="baseSha", pattern="^[0-9a-f]{40}$")]
    ahead: Annotated[int, Field(ge=0)]
    dirty: bool
    files: Annotated[list[File1], Field(max_length=5000)]
    truncated: bool
    merge_conflicts: Annotated[
        list[MergeConflict] | None,
        Field(
            alias="mergeConflicts",
            description="IN-149: present while a merge of the default branch the platform started is in progress: the paths still unmerged in the index (resolve them, then commit; the commit is the merge commit).",
            max_length=50,
        ),
    ] = None


class GitDiffRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    against: Literal["base", "HEAD"] | GitSha


class Stats(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    files_changed: Annotated[int, Field(alias="filesChanged", ge=0)]
    insertions: Annotated[int, Field(ge=0)]
    deletions: Annotated[int, Field(ge=0)]


class GitDiffResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    diff: str
    truncated: bool
    stats: Stats


class GitCommitRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    message: Annotated[str, Field(max_length=10000, min_length=1)]
    paths: Annotated[
        list[WorkspacePath] | None, Field(max_length=1000, min_length=1)
    ] = None


class GitCommitResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    sha: Annotated[str, Field(pattern="^[0-9a-f]{40}$")]


class FileCheck(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: Annotated[
        str,
        Field(
            description="A path relative to the worktree root, POSIX separators. The executor resolves it and refuses anything outside the worktree.",
            max_length=4096,
            min_length=1,
        ),
    ]
    contains: Annotated[str, Field(max_length=500, min_length=1)]


class RunSuiteRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    suite: Annotated[str, Field(pattern="^[a-z][a-z0-9-]{0,31}$")]
    fresh: Annotated[
        bool | None,
        Field(
            description="Remove the gitignored files and run the profile's install before the suite (M3d, I3); absent means true. false skips both; the record then says freshInstall=false."
        ),
    ] = None
    file_check: Annotated[
        FileCheck | None,
        Field(
            alias="fileCheck",
            description="IN-160: only with suite `file-check`. The record exits 0 when a line of `path` in HEAD contains `contains` (exact text, not a pattern), else 1; its stdout lists the matching lines with tokens masked. An uncommitted file is not in HEAD.",
        ),
    ] = None


class ArtifactRef(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    sha256: Annotated[str, Field(pattern="^[0-9a-f]{64}$")]
    size_bytes: Annotated[int, Field(alias="sizeBytes", ge=0)]
    storage_path: Annotated[
        str,
        Field(
            alias="storagePath",
            description="Where the executor's store holds it, relative to the data volume (content-addressed, so possibly an earlier month than the run).",
            pattern="^artifacts/[0-9]{4}/[0-9]{2}/[0-9a-f]{64}$",
        ),
    ]


class Artifacts1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    stdout: ArtifactRef
    stderr: ArtifactRef


class TestRunRecord(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    id: UUID
    workspace_id: Annotated[UUID, Field(alias="workspaceId")]
    run_id: Annotated[UUID, Field(alias="runId")]
    head_sha: Annotated[str, Field(alias="headSha", pattern="^[0-9a-f]{40}$")]
    suite: Annotated[str, Field(pattern="^[a-z][a-z0-9-]{0,31}$")]
    argv: Annotated[list[ArgvItem], Field(max_length=100, min_length=1)]
    sandbox_image: Annotated[
        str, Field(alias="sandboxImage", max_length=255, min_length=1)
    ]
    started_at: Annotated[AwareDatetime, Field(alias="startedAt")]
    duration_ms: Annotated[int, Field(alias="durationMs", ge=0)]
    exit_code: Annotated[int, Field(alias="exitCode")]
    timed_out: Annotated[bool, Field(alias="timedOut")]
    dirty: Annotated[
        bool,
        Field(
            description="Uncommitted changes at start or end, or HEAD moved during the run."
        ),
    ]
    scripts_changed: Annotated[
        bool,
        Field(
            alias="scriptsChanged",
            description="package.json scripts differ from the workspace's base: the suite's command may not be what it was. False when the base has no package.json (IN-135: see scriptsCreated).",
        ),
    ]
    scripts_created: Annotated[
        bool | None,
        Field(
            alias="scriptsCreated",
            description="IN-135: the base has no package.json and HEAD's has scripts: this branch defines the suite's command, which reviewers must read. Absent on older records (false).",
        ),
    ] = None
    not_applicable: Annotated[
        bool | None,
        Field(
            alias="notApplicable",
            description="IN-148: the suite's `requires` file is not in this head, so its command was not run (the fresh tree and install were). It satisfies a green-suites check; it is never evidence that a criterion holds.",
        ),
    ] = None
    fresh_install: Annotated[
        bool,
        Field(
            alias="freshInstall",
            description="The gitignored files were removed and the profile's install exited 0 in this call, before the suite: a tampered node_modules (or any ignored file) cannot have shaped the result.",
        ),
    ]
    artifacts: Artifacts1
    executor_signature: Annotated[
        str, Field(alias="executorSignature", pattern="^[0-9a-f]{64}$")
    ]


class SecurityScanRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    scanners: Annotated[
        list[Literal["gitleaks", "semgrep", "osv-scanner"]] | None,
        Field(max_length=3, min_length=1),
    ] = None


class ScannerFinding(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    rule_id: Annotated[str, Field(alias="ruleId", max_length=200, min_length=1)]
    severity: Literal["CRITICAL", "HIGH", "MEDIUM", "LOW"]
    title: Annotated[str, Field(max_length=500, min_length=1)]
    file: Annotated[str | None, Field(max_length=1024)] = None
    line: Annotated[int | None, Field(ge=1)] = None
    cwe: Annotated[str | None, Field(pattern="^CWE-[0-9]{1,5}$")] = None


class Artifacts2(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    report: ArtifactRef


class ScannerRunRecord(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    id: UUID
    workspace_id: Annotated[UUID, Field(alias="workspaceId")]
    run_id: Annotated[UUID, Field(alias="runId")]
    head_sha: Annotated[str, Field(alias="headSha", pattern="^[0-9a-f]{40}$")]
    scanner: Literal["gitleaks", "semgrep", "osv-scanner"]
    version: Annotated[str, Field(max_length=64)]
    started_at: Annotated[AwareDatetime, Field(alias="startedAt")]
    duration_ms: Annotated[int, Field(alias="durationMs", ge=0)]
    exit_code: Annotated[int | None, Field(alias="exitCode")] = None
    status: Annotated[
        Literal["ok", "failed", "unavailable"],
        Field(
            description="ok: the scanner ran and its report was read; failed: it errored, timed out or wrote an unreadable report; unavailable: it is not installed."
        ),
    ]
    findings: Annotated[list[ScannerFinding], Field(max_length=5000)]
    artifacts: Artifacts2
    executor_signature: Annotated[
        str, Field(alias="executorSignature", pattern="^[0-9a-f]{64}$")
    ]


class SecurityScanResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    head_sha: Annotated[str, Field(alias="headSha", pattern="^[0-9a-f]{40}$")]
    records: list[ScannerRunRecord]


class Kind(RootModel[str]):
    root: Annotated[str, Field(max_length=50, min_length=1)]


class MemorySearchRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    query: Annotated[str, Field(max_length=2000, min_length=1)]
    query_embedding: Annotated[
        list[float],
        Field(
            alias="queryEmbedding",
            description="One vector of the deployment's embedding model; the dimension is fixed per deployment (U-02, IN-24)",
            max_length=1024,
            min_length=1024,
        ),
    ]
    embedding_model: Annotated[
        str, Field(alias="embeddingModel", max_length=200, min_length=1)
    ]
    kinds: Annotated[list[Kind] | None, Field(max_length=20)] = None
    k: Annotated[int | None, Field(ge=1, le=50)] = None


class MemoryHit(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    chunk_id: Annotated[UUID, Field(alias="chunkId")]
    document_id: Annotated[UUID, Field(alias="documentId")]
    scope: Literal["organization", "project", "task"]
    kind: str
    title: str
    content: str
    score: float


class MemoryPinned(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    document_id: Annotated[UUID, Field(alias="documentId")]
    scope: Literal["organization", "project", "task"]
    kind: str
    title: str
    body_md: Annotated[str, Field(alias="bodyMd")]


class MemorySearchResponse(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    hits: Annotated[list[MemoryHit], Field(max_length=50)]
    pinned: Annotated[list[MemoryPinned], Field(max_length=20)]


class MemoryChunk(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    ordinal: Annotated[int, Field(ge=0)]
    content: Annotated[str, Field(max_length=20000, min_length=1)]
    token_count: Annotated[int, Field(alias="tokenCount", ge=1)]
    embedding: Annotated[
        list[float],
        Field(
            description="One vector of the deployment's embedding model; the dimension is fixed per deployment (U-02, IN-24)",
            max_length=1024,
            min_length=1024,
        ),
    ]


class MemoryChunksUpsert(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    document_id: Annotated[UUID, Field(alias="documentId")]
    content_sha256: Annotated[
        str, Field(alias="contentSha256", pattern="^[0-9a-f]{64}$")
    ]
    embedding_model: Annotated[
        str, Field(alias="embeddingModel", max_length=200, min_length=1)
    ]
    chunks: Annotated[list[MemoryChunk], Field(max_length=500, min_length=1)]


class MemoryIndexJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    schema_version: Annotated[Literal["1"], Field(alias="schemaVersion")] = "1"
    document_id: Annotated[UUID, Field(alias="documentId")]
    content_sha256: Annotated[
        str, Field(alias="contentSha256", pattern="^[0-9a-f]{64}$")
    ]
    traceparent: str | None = None


class MemoryDocumentBody(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    id: UUID
    kind: str
    title: str
    body_md: Annotated[str, Field(alias="bodyMd")]
    content_sha256: Annotated[
        str, Field(alias="contentSha256", pattern="^[0-9a-f]{64}$")
    ]


class AcceptanceCriterion(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    ref: str
    text: str


class Story(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    ref: str
    title: str
    user_story: Annotated[str, Field(alias="userStory")]
    priority: Literal["P0", "P1", "P2", "P3"]
    acceptance_criteria: Annotated[
        list[AcceptanceCriterion], Field(alias="acceptanceCriteria")
    ]
    depends_on: Annotated[list[str], Field(alias="dependsOn")]


class Epic(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    ref: str
    title: str
    description: str
    priority: Literal["P0", "P1", "P2", "P3"]
    stories: list[Story]


class Milestone(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    name: str
    story_refs: Annotated[list[str], Field(alias="storyRefs")]
    goal: str


class TraceabilityItem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    requirement_ref: Annotated[str, Field(alias="requirementRef")]
    story_refs: Annotated[list[str], Field(alias="storyRefs")]


class ProjectPlan(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    summary: str
    epics: list[Epic]
    milestones: list[Milestone]
    traceability: list[TraceabilityItem]
    open_questions: Annotated[list[str], Field(alias="openQuestions")]
    proposed_scope_changes: Annotated[list[str], Field(alias="proposedScopeChanges")]
    risks: list[str]


class Component(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    name: str
    responsibility: str
    interfaces: list[str]


class ApiContract(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    name: str
    method: str | None = None
    path: str | None = None
    request: Annotated[
        str, Field(description="request shape (JSON Schema or example, as text)")
    ]
    response: Annotated[str, Field(description="response shape, as text")]
    errors: list[str]


class FieldModel(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    name: str
    type: str
    description: str


class DataModel(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    name: str
    fields: list[FieldModel]
    migrations_needed: Annotated[bool, Field(alias="migrationsNeeded")]


class AdrDraft(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    title: str
    context: str
    decision: str
    alternatives: list[str]
    consequences: list[str]


class ArchitectureProposal(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    overview: str
    components: list[Component]
    api_contracts: Annotated[list[ApiContract], Field(alias="apiContracts")]
    data_models: Annotated[list[DataModel], Field(alias="dataModels")]
    adr_drafts: Annotated[list[AdrDraft], Field(alias="adrDrafts")]
    risks: list[str]
    open_questions: Annotated[list[str], Field(alias="openQuestions")]


class Task(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    ref: str
    title: str
    type: Literal["feature", "bugfix", "infrastructure"]
    required_role: Annotated[
        Literal["backend", "frontend", "ai", "devops"], Field(alias="requiredRole")
    ]
    objective: str
    acceptance_criteria: Annotated[list[str], Field(alias="acceptanceCriteria")]
    likely_paths: Annotated[list[str], Field(alias="likelyPaths")]
    contract_refs: Annotated[list[str], Field(alias="contractRefs")]
    test_expectations: Annotated[list[str], Field(alias="testExpectations")]
    depends_on: Annotated[list[str], Field(alias="dependsOn")]
    estimated_size: Annotated[Literal["S", "M", "L"], Field(alias="estimatedSize")]


class TaskBreakdown(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    story_id: Annotated[str, Field(alias="storyId", description="UUID")]
    tasks: list[Task]


class FilesChangedItem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    path: str
    change_type: Annotated[
        Literal["added", "modified", "deleted"], Field(alias="changeType")
    ]
    purpose: str


class TechnicalDecision(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    decision: str
    rationale: str


class TestsExecutedItem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    test_run_id: Annotated[str, Field(alias="testRunId", description="UUID")]
    suite: str


class AcceptanceCriterion1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    criterion_id: Annotated[str, Field(alias="criterionId", description="UUID")]
    status: Literal["met", "partial", "not_met"]
    evidence: str


class AddressedFinding(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    finding_id: Annotated[str, Field(alias="findingId", description="UUID")]
    resolution: Literal["fixed", "disputed"]
    note: str


class NewDependency(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    name: str
    version: str
    licence: str
    reason: str


class ImplementationReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    task_id: Annotated[str, Field(alias="taskId", description="UUID")]
    branch: str
    head_sha: Annotated[
        str, Field(alias="headSha", description="git commit SHA (40 hex)")
    ]
    objective: str
    summary: str
    files_changed: Annotated[list[FilesChangedItem], Field(alias="filesChanged")]
    technical_decisions: Annotated[
        list[TechnicalDecision], Field(alias="technicalDecisions")
    ]
    tests_executed: Annotated[list[TestsExecutedItem], Field(alias="testsExecuted")]
    acceptance_criteria: Annotated[
        list[AcceptanceCriterion1], Field(alias="acceptanceCriteria")
    ]
    addressed_findings: Annotated[
        list[AddressedFinding], Field(alias="addressedFindings")
    ]
    known_limitations: Annotated[list[str], Field(alias="knownLimitations")]
    new_dependencies: Annotated[list[NewDependency], Field(alias="newDependencies")]


class Finding(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    id: Annotated[str | None, Field(description="UUID")] = None
    severity: Literal["CRITICAL", "HIGH", "MEDIUM", "LOW", "NIT"]
    category: Literal[
        "correctness",
        "architecture",
        "security",
        "maintainability",
        "performance",
        "error_handling",
        "tests",
        "dependencies",
    ]
    file: str | None = None
    line: int | None = None
    title: str
    rationale: str
    suggestion: str
    blocking: bool


class CriteriaAssessmentItem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    criterion_id: Annotated[str, Field(alias="criterionId", description="UUID")]
    status: Literal["met", "partial", "not_met"]
    evidence: str


class ReviewReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    pull_request_id: Annotated[str, Field(alias="pullRequestId", description="UUID")]
    head_sha: Annotated[
        str, Field(alias="headSha", description="git commit SHA (40 hex)")
    ]
    outcome: Literal[
        "APPROVED", "APPROVED_WITH_COMMENTS", "CHANGES_REQUESTED", "REJECTED"
    ]
    summary: str
    criteria_assessment: Annotated[
        list[CriteriaAssessmentItem], Field(alias="criteriaAssessment")
    ]
    findings: list[Finding]


class BugReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    title: str
    severity: Literal["CRITICAL", "HIGH", "MEDIUM", "LOW"]
    head_sha: Annotated[
        str, Field(alias="headSha", description="git commit SHA (40 hex)")
    ]
    sandbox_image: Annotated[str, Field(alias="sandboxImage")]
    steps_to_reproduce: Annotated[list[str], Field(alias="stepsToReproduce")]
    expected: str
    actual: str
    log_excerpt_artifact_id: Annotated[
        str | None, Field(alias="logExcerptArtifactId", description="UUID")
    ] = None
    suspected_area: Annotated[str | None, Field(alias="suspectedArea")] = None
    test_run_id: Annotated[str, Field(alias="testRunId", description="UUID")]


class Scenario(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    criterion_id: Annotated[str, Field(alias="criterionId", description="UUID")]
    name: str
    steps: list[str]
    expected: str
    actual: str
    status: Literal["pass", "fail", "blocked"]
    test_run_id: Annotated[str, Field(alias="testRunId", description="UUID")]


class QAReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    pull_request_id: Annotated[str, Field(alias="pullRequestId", description="UUID")]
    head_sha: Annotated[
        str, Field(alias="headSha", description="git commit SHA (40 hex)")
    ]
    verdict: Literal["PASSED", "FAILED"]
    scenarios: list[Scenario]
    regressions: list[str]
    flaky: list[str]
    bug_reports: Annotated[list[BugReport], Field(alias="bugReports")]


class ScannerRun(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    scanner: str
    version: str
    artifact_id: Annotated[str, Field(alias="artifactId", description="UUID")]
    exit_code: Annotated[int, Field(alias="exitCode")]


class FalsePositive(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    reason: str


class Finding1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    cwe: str | None = None
    severity: Literal["CRITICAL", "HIGH", "MEDIUM", "LOW"]
    file: str | None = None
    line: int | None = None
    title: str
    exploit_scenario: Annotated[str, Field(alias="exploitScenario")]
    remediation: str
    source: Literal["scanner", "manual"]
    false_positive: Annotated[FalsePositive | None, Field(alias="falsePositive")] = None


class SecurityReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    pull_request_id: Annotated[
        str | None, Field(alias="pullRequestId", description="UUID")
    ] = None
    head_sha: Annotated[
        str, Field(alias="headSha", description="git commit SHA (40 hex)")
    ]
    verdict: Literal["PASS", "PASS_WITH_FINDINGS", "BLOCK"]
    scanner_runs: Annotated[list[ScannerRun], Field(alias="scannerRuns")]
    findings: list[Finding1]


class EvidenceItem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    type: str
    id: str


class IncludedItem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    task_id: Annotated[str, Field(alias="taskId", description="UUID")]
    pr_number: Annotated[int, Field(alias="prNumber")]
    merged_sha: Annotated[
        str, Field(alias="mergedSha", description="git commit SHA (40 hex)")
    ]
    evidence: list[EvidenceItem]


class ExcludedItem(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    task_id: Annotated[str, Field(alias="taskId", description="UUID")]
    reason: str


class DeploymentPlan(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    steps: list[str]
    migrations: list[str]
    verification: list[str]
    rollback: list[str]


class ReleaseReadinessReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    version: str
    verdict: Literal["READY", "NOT_READY"]
    included: list[IncludedItem]
    excluded: list[ExcludedItem]
    release_notes: Annotated[str, Field(alias="releaseNotes")]
    deployment_plan: Annotated[DeploymentPlan, Field(alias="deploymentPlan")]
    blocking_reasons: Annotated[list[str], Field(alias="blockingReasons")]


class EchoOutput(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    echo: str
    steps: int


class Result(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    bug_id: Annotated[str, Field(alias="bugId", description="UUID")]
    test_run_id: Annotated[str, Field(alias="testRunId", description="UUID")]


class BugReproductionReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    qa_report_id: Annotated[str, Field(alias="qaReportId", description="UUID")]
    results: list[Result]


class Adr(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    title: str
    context: str
    decision: str
    alternatives: list[str]
    consequences: list[str]


class AcceptanceCriterion2(RootModel[str]):
    root: Annotated[str, Field(min_length=1)]


class TaskChange(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    task_id: Annotated[
        str, Field(alias="taskId", description="UUID: one of the run input's tasks")
    ]
    title: Annotated[str, Field(min_length=1)]
    objective: Annotated[str, Field(min_length=1)]
    acceptance_criteria: Annotated[
        list[AcceptanceCriterion2], Field(alias="acceptanceCriteria", min_length=1)
    ]
    likely_paths: Annotated[list[str], Field(alias="likelyPaths")]
    test_expectations: Annotated[list[str], Field(alias="testExpectations")]
    reason: Annotated[
        str, Field(description="why the revised ADR changes this task", min_length=1)
    ]


class AdrRevision(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    adr: Adr
    task_changes: Annotated[
        list[TaskChange], Field(alias="taskChanges", max_length=200)
    ]


class AgentRunJob(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    schema_version: Annotated[Literal["1"], Field(alias="schemaVersion")] = "1"
    run_id: Annotated[UUID, Field(alias="runId")]
    traceparent: str | None = None
    idempotency_key: Annotated[str, Field(alias="idempotencyKey", min_length=1)]


class ClaimRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    worker_id: Annotated[str, Field(alias="workerId", max_length=200, min_length=1)]
    runtime_version: Annotated[
        str, Field(alias="runtimeVersion", max_length=50, min_length=1)
    ]


class RunLimits(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    max_steps: Annotated[int, Field(alias="maxSteps", ge=1)]
    max_cost_usd: Annotated[float, Field(alias="maxCostUsd", ge=0.0)]
    wall_clock_sec: Annotated[int, Field(alias="wallClockSec", ge=1)]
    max_output_tokens: Annotated[int, Field(alias="maxOutputTokens", ge=1)]


class Models(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    primary: str
    fallback: str | None = None


class ModelPolicy1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    primary: str
    fallback: str | None = None
    models: Annotated[
        Models | None,
        Field(
            description="Provider model ids the aliases resolved to at run creation (U-01)"
        ),
    ] = None
    effort: Literal["low", "medium", "high"] | None = None


class RunAgent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    key: str
    version: str
    prompt_sha256: Annotated[str, Field(alias="promptSha256", pattern="^[a-f0-9]{64}$")]
    output_schema: Annotated[str, Field(alias="outputSchema")]
    model_policy: Annotated[ModelPolicy1, Field(alias="modelPolicy")]


class Spent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    cost_usd: Annotated[float, Field(alias="costUsd", ge=0.0)]
    output_tokens: Annotated[int, Field(alias="outputTokens", ge=0)]


class ModelPrice(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    input_per_mtok: Annotated[float, Field(alias="inputPerMtok", ge=0.0)]
    output_per_mtok: Annotated[float, Field(alias="outputPerMtok", ge=0.0)]
    cached_input_per_mtok: Annotated[float, Field(alias="cachedInputPerMtok", ge=0.0)]


class Lease(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    expires_at: Annotated[AwareDatetime, Field(alias="expiresAt")]
    heartbeat_interval_sec: Annotated[int, Field(alias="heartbeatIntervalSec", ge=1)]


class HeartbeatRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    step: Annotated[int, Field(ge=0)]
    usage_so_far: Annotated[Usage, Field(alias="usageSoFar")]
    status: Literal["running", "waiting_tool"]


class HeartbeatResponse(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    directive: Literal["continue", "pause", "cancel"]
    lease: Lease
    capability_token: Annotated[str | None, Field(alias="capabilityToken")] = None


class LlmCallEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["llm_call"] = "llm_call"
    model: str
    usage: Usage
    latency_ms: Annotated[int, Field(alias="latencyMs", ge=0)]
    stop_reason: Annotated[str, Field(alias="stopReason")]
    langfuse_observation_id: Annotated[
        str | None, Field(alias="langfuseObservationId")
    ] = None


class ToolCallStartedEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["tool_call_started"] = "tool_call_started"
    tool_call_id: Annotated[UUID, Field(alias="toolCallId")]
    tool: str
    input_digest: Annotated[str, Field(alias="inputDigest")]


class ToolCallFinishedEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["tool_call_finished"] = "tool_call_finished"
    tool_call_id: Annotated[UUID, Field(alias="toolCallId")]
    ok: bool
    error_code: Annotated[str | None, Field(alias="errorCode")] = None
    duration_ms: Annotated[int, Field(alias="durationMs", ge=0)]
    output_preview: Annotated[str, Field(alias="outputPreview", max_length=4000)]


class MessageEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["message"] = "message"
    role: Literal["assistant"] = "assistant"
    text: Annotated[str, Field(max_length=20000)]


class NodeEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["node"] = "node"
    node: str
    phase: Literal["enter", "exit"]


class DiagnosticEvent(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    event_id: Annotated[UUID, Field(alias="eventId")]
    at: AwareDatetime
    step: Annotated[int, Field(ge=0)]
    type: Literal["warning", "error"]
    code: str
    message: Annotated[str, Field(max_length=4000)]


class RunEventBatch(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    events: Annotated[
        list[
            LlmCallEvent
            | ToolCallStartedEvent
            | ToolCallFinishedEvent
            | MessageEvent
            | NodeEvent
            | DiagnosticEvent
        ],
        Field(max_length=500, min_length=1),
    ]


class Handoff(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    to_role: Annotated[str, Field(alias="toRole")]
    task_id: Annotated[UUID | None, Field(alias="taskId")] = None
    summary: Annotated[str, Field(max_length=500)]
    details: Annotated[str, Field(max_length=20000)]


class Escalation(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    severity: Literal["info", "blocking"]
    audience: Literal["project-manager", "product-owner", "tech-lead"]
    question: Annotated[str, Field(max_length=2000)]
    context: Annotated[str, Field(max_length=20000)]
    options: list[str] | None = None


class RunError(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    class_: Annotated[
        Literal[
            "TRANSIENT_INFRA",
            "LIMIT_EXCEEDED",
            "OUTPUT_SCHEMA_VIOLATION",
            "POLICY_DENIED",
            "AGENT_BLOCKED",
            "FATAL",
        ],
        Field(alias="class"),
    ]
    code: str
    message: Annotated[str, Field(max_length=4000)]


class AgentRunResult(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    schema_version: Annotated[Literal["1"], Field(alias="schemaVersion")] = "1"
    status: Literal[
        "succeeded", "failed", "needs_human", "blocked", "cancelled", "paused"
    ]
    output: dict[str, Any] | None = None
    output_schema: Annotated[str | None, Field(alias="outputSchema")] = None
    handoffs: list[Handoff]
    escalations: list[Escalation]
    usage: Usage
    error: RunError | None = None


class RunFailureReport(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    worker_id: Annotated[str, Field(alias="workerId")]
    error: RunError


class WorkerHeartbeat(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    worker_id: Annotated[str, Field(alias="workerId", max_length=200, min_length=1)]
    kind: Literal["agent_runtime", "executor"]
    version: str
    capacity: Annotated[int, Field(ge=0)]
    in_flight: Annotated[int, Field(alias="inFlight", ge=0)]
    meta: dict[str, Any] | None = None


class Install(RootModel[list[InstallCommand]]):
    root: Annotated[
        list[InstallCommand],
        Field(
            description="IN-126: one lockfile-respecting install command, or 1-5 of them run in order.",
            max_length=5,
            min_length=1,
        ),
    ]


class ExecutionProfile(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    sandbox_image: Annotated[
        Literal["node", "python", "polyglot"], Field(alias="sandboxImage")
    ]
    install: Annotated[
        InstallCommand | Install | None,
        Field(
            description="IN-126: one lockfile-respecting install command, or 1-5 of them run in order."
        ),
    ] = None
    suites: dict[
        Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9-]{0,31}$")],
        ExecutionSuite,
    ]
    egress_allowlist: Annotated[
        list[EgressAllowlistItem] | None, Field(alias="egressAllowlist", max_length=50)
    ] = None
    allow_shell: Annotated[bool | None, Field(alias="allowShell")] = None
    limits: Limits1 | None = None


class WorkspaceProvisionRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    workspace_id: Annotated[UUID, Field(alias="workspaceId")]
    repository_id: Annotated[UUID, Field(alias="repositoryId")]
    project_id: Annotated[UUID, Field(alias="projectId")]
    clone_url: Annotated[str, Field(alias="cloneUrl", max_length=2000, min_length=1)]
    base_ref: Annotated[str, Field(alias="baseRef", max_length=255, min_length=1)]
    branch: Annotated[
        str,
        Field(
            description="IN-77: the platform branch (doc 10 §5); workspaces provisioned before M4b keep the aether/ form.",
            max_length=100,
            pattern="^(aether/[a-z0-9][a-z0-9._-]{0,99}|(feature|bugfix|infrastructure)/[A-Z][A-Z0-9]{1,9}-[0-9]+-[a-z0-9]+(-[a-z0-9]+)*)$",
        ),
    ]
    token: Annotated[
        str | None,
        Field(
            description="IN-78: a short-lived contents:read installation token for fetching a private GitHub repository. Never stored or logged.",
            max_length=512,
            min_length=20,
        ),
    ] = None
    mode: Literal["write", "read_only"]
    execution_profile: Annotated[
        ExecutionProfile,
        Field(
            alias="executionProfile",
            description="Snapshot of the repository's profile at provisioning; the executor applies it to every exec of this workspace.",
        ),
    ]
    task_key: Annotated[
        str | None,
        Field(
            alias="taskKey",
            description="The task's key (e.g. AE-142), for the Aether-Task commit trailer (doc 10 §6).",
            pattern="^[A-Z][A-Z0-9]{1,9}-[0-9]{1,9}$",
        ),
    ] = None


class GitPushRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    branch: Annotated[str, Field(max_length=100, min_length=1)]
    expected_local_sha: Annotated[
        str, Field(alias="expectedLocalSha", pattern="^[0-9a-f]{40}$")
    ]
    token: Annotated[str, Field(max_length=512, min_length=20)]
    default_branch: Annotated[
        str, Field(alias="defaultBranch", max_length=255, min_length=1)
    ]
    protected_branches: Annotated[
        list[ProtectedBranch], Field(alias="protectedBranches", max_length=100)
    ]
    approved_workflow_files: Annotated[
        list[WorkflowFileRef] | None,
        Field(
            alias="approvedWorkflowFiles",
            description="IN-163: the workflow files the Product Owner approved (path and blob id, null for a deletion). With it the push is allowed only when the .github/workflows paths changed since the fork point, and their blobs at the head, are exactly these; the token then also carries workflows:write.",
            max_length=50,
        ),
    ] = None


class RunSpec(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    run_id: Annotated[UUID, Field(alias="runId")]
    attempt: Annotated[int, Field(ge=1)]
    resume_from_checkpoint: Annotated[bool, Field(alias="resumeFromCheckpoint")]
    agent: RunAgent
    project_id: Annotated[UUID | None, Field(alias="projectId")] = None
    task_id: Annotated[UUID | None, Field(alias="taskId")] = None
    workspace_id: Annotated[UUID | None, Field(alias="workspaceId")] = None
    purpose: Annotated[str, Field(min_length=1)]
    input: dict[str, Any]
    limits: RunLimits
    allowed_tools: Annotated[list[str], Field(alias="allowedTools")]
    pricing: Annotated[
        dict[str, ModelPrice] | None,
        Field(
            description="Prices per model for the runtime's own limit checks (IN-19); the control plane recomputes authoritative cost"
        ),
    ] = None
    spent: Annotated[
        Spent | None,
        Field(
            description="What earlier attempts of this run already used, from the control plane's llm_calls; the runtime counts it against the run's limits so a retry never gets a fresh budget"
        ),
    ] = None


class ClaimResponse(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        populate_by_name=True,
    )
    run: RunSpec
    capability_token: Annotated[str, Field(alias="capabilityToken")]
    lease: Lease
