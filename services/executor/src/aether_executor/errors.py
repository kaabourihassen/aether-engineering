"""Problem+json errors of the executor API (doc 09 conventions)."""

from __future__ import annotations


class ProblemError(Exception):
    status = 500
    code = "INTERNAL"
    title = "Internal error"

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


class RunNotActive(ProblemError):
    status, code, title = 409, "RUN_NOT_ACTIVE", "Run not active"


class Upstream(ProblemError):
    status, code, title = 502, "UPSTREAM_ERROR", "Upstream error"
