"""Runtime configuration. Secrets are read from ``*_FILE`` paths (Docker secrets) and registered for log redaction."""

from __future__ import annotations

import os
import socket
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from aether_runtime.redaction import register_secret


def read_secret(name: str) -> str | None:
    path = os.environ.get(f"{name}_FILE")
    value = Path(path).read_text(encoding="utf-8").strip() if path else os.environ.get(name)
    if value:
        register_secret(value)
    return value or None


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="", extra="ignore")

    control_plane_url: str = Field(default="http://localhost:3000", alias="CONTROL_PLANE_URL")
    # M3e (IN-65): the executor workspace API developer runs call with their capability token.
    executor_url: str = Field(default="http://executor:8000", alias="EXECUTOR_URL")
    redis_host: str = Field(default="localhost", alias="REDIS_HOST")
    redis_port: int = Field(default=6379, alias="REDIS_PORT")
    worker_id: str = Field(default_factory=lambda: f"runtime-{socket.gethostname()}-{os.getpid()}", alias="WORKER_ID")
    concurrency: int = Field(default=4, ge=1, le=64, alias="RUNTIME_CONCURRENCY")
    worker_heartbeat_seconds: float = Field(default=15.0, alias="WORKER_HEARTBEAT_SECONDS")
    event_flush_seconds: float = Field(default=1.0, alias="EVENT_FLUSH_SECONDS")
    log_level: str = Field(default="INFO", alias="LOG_LEVEL")
    otel_endpoint: str | None = Field(default=None, alias="OTEL_EXPORTER_OTLP_ENDPOINT")
    agents_dir: str | None = Field(default=None, alias="AGENTS_DIR")  # default: the source checkout's agents/
    health_file: str = Field(default="/tmp/aether-runtime-healthy", alias="HEALTH_FILE")  # noqa: S108
    # IN-24: local embeddings (TEI). Unset: no memory indexing; a run's memory search fails as MEMORY_UNAVAILABLE.
    embeddings_url: str | None = Field(default=None, alias="EMBEDDINGS_URL")
    embedding_model: str = Field(default="BAAI/bge-large-en-v1.5", alias="EMBEDDING_MODEL")
    embedding_query_prefix: str = Field(
        default="Represent this sentence for searching relevant passages: ", alias="EMBEDDING_QUERY_PREFIX"
    )
    memory_index_concurrency: int = Field(default=2, ge=1, le=16, alias="MEMORY_INDEX_CONCURRENCY")
    context_budget_tokens: int = Field(default=100_000, ge=1_000, alias="CONTEXT_BUDGET_TOKENS")  # IN-37
    # D-15 (IN-68): which model provider serves LLM agents: the Anthropic API (key) or Claude Code (subscription).
    llm_provider: str = Field(default="anthropic", pattern="^(anthropic|claude-code)$", alias="LLM_PROVIDER")
    claude_code_bin: str = Field(default="claude", alias="CLAUDE_CODE_BIN")

    # Secrets (not from plain env in production; see read_secret).
    redis_password: str | None = None
    service_token: str = ""
    # doc 13: the LLM key is an agent-runtime Docker secret (ANTHROPIC_API_KEY_FILE). Optional: without it, LLM agents
    # end needs_human / LLM_NOT_CONFIGURED while the echo agent keeps working.
    anthropic_api_key: str | None = None
    # IN-65: a ScriptedModelClient script (JSON). Test and eval use only: it replaces the Anthropic model entirely.
    llm_fake_script: str | None = None
    # D-15: the long-lived token from `claude setup-token` (CLAUDE_CODE_OAUTH_TOKEN_FILE); only the claude subprocess
    # gets it.
    claude_code_oauth_token: str | None = None

    @classmethod
    def load(cls) -> Settings:
        s = cls()
        s.redis_password = read_secret("REDIS_PASSWORD")
        token = read_secret("RUNTIME_SERVICE_TOKEN")
        if not token:
            raise RuntimeError("RUNTIME_SERVICE_TOKEN_FILE is required")
        s.service_token = token
        s.anthropic_api_key = read_secret("ANTHROPIC_API_KEY")
        s.claude_code_oauth_token = read_secret("CLAUDE_CODE_OAUTH_TOKEN")
        return s
