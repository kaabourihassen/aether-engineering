"""Problem+json errors of the executor API (doc 09 conventions)."""

from __future__ import annotations

from typing import ClassVar


class ProblemError(Exception):
    status = 500
    code = "INTERNAL"
    title = "Internal error"

    headers: ClassVar[dict[str, str] | None] = None  # sent with the problem response (e.g. Retry-After)

    def __init__(self, detail: str) -> None:
        super().__init__(detail)
        self.detail = detail

    def body(self) -> dict[str, object]:
        return {
            "type": "about:blank",
            "title": self.title,
            "status": self.status,
            "code": self.code,
            "detail": self.detail,
        }


class InvalidInput(ProblemError):
    status, code, title = 400, "INVALID_INPUT", "Invalid input"


class Unauthenticated(ProblemError):
    status, code, title = 401, "UNAUTHENTICATED", "Authentication required"


class Forbidden(ProblemError):
    status, code, title = 403, "FORBIDDEN", "Forbidden"


class PolicyDenied(ProblemError):
    status, code, title = 403, "POLICY_DENIED", "Denied by policy"

    def __init__(self, detail: str, reason: str | None = None) -> None:
        super().__init__(detail)
        self.reason = reason

    def body(self) -> dict[str, object]:
        body = super().body()
        if self.reason:
            body["reason"] = self.reason
        return body


class NotFound(ProblemError):
    status, code, title = 404, "NOT_FOUND", "Not found"


class Conflict(ProblemError):
    status, code, title = 409, "CONFLICT", "Conflict"


class ArtifactRecent(ProblemError):
    """M7b (U-16): the artifact was stored or stored again recently; a new reference may be on its way."""

    status, code, title = 409, "ARTIFACT_RECENT", "Conflict"


class RunNotActive(ProblemError):
    status, code, title = 409, "RUN_NOT_ACTIVE", "Run not active"


class Upstream(ProblemError):
    status, code, title = 502, "UPSTREAM_ERROR", "Upstream error"


class InstallFailed(ProblemError):
    """M3d (I3): the profile's install, run before a fresh suite, did not exit 0; no evidence is recorded."""

    status, code, title = 409, "INSTALL_FAILED", "Install failed"


class DiskWatermark(ProblemError):
    """doc 11 §9: the data volume is above the watermark; provisioning waits (the control plane retries 5xx)."""

    status, code, title = 507, "DISK_WATERMARK", "Insufficient storage"


class SandboxBusy(ProblemError):
    """doc 11 §9: no sandbox slot (global, per-project, memory or CPU) even after evicting idle containers."""

    status, code, title = 429, "SANDBOX_BUSY", "Sandbox capacity reached"
    headers: ClassVar[dict[str, str] | None] = {"Retry-After": "10"}


class PushRefused(ProblemError):
    """IN-78: a push the branch policy refuses (409); `code` names the rule: BRANCH_POLICY, HEAD_MOVED,
    WORKFLOWS_CHANGED or CONFLICT."""

    status, title = 409, "Push refused"

    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code
