"""Executor settings (environment)."""

from __future__ import annotations

import os
import socket
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


def read_secret(name: str) -> str | None:
    path = os.environ.get(f"{name}_FILE")
    return (Path(path).read_text(encoding="utf-8").strip() if path else os.environ.get(name)) or None


class Settings(BaseSettings):
    model_config = SettingsConfigDict(extra="ignore", populate_by_name=True)

    control_plane_url: str = Field(default="http://localhost:3000", alias="CONTROL_PLANE_URL")
    worker_id: str = Field(default_factory=lambda: f"executor-{socket.gethostname()}", alias="WORKER_ID")
    sandbox_capacity: int = Field(default=4, alias="SANDBOX_CAPACITY")
    heartbeat_seconds: float = Field(default=15.0, alias="WORKER_HEARTBEAT_SECONDS")
    otel_endpoint: str | None = Field(default=None, alias="OTEL_EXPORTER_OTLP_ENDPOINT")
    # M3a (doc 11 §2): the aether-data volume, mounted here.
    data_root: Path = Field(default=Path("/var/lib/aether"), alias="DATA_ROOT")
    # IN-46: sandbox profile name → pinned image reference; only these images are ever started.
    sandbox_images: dict[str, str] = Field(default_factory=dict, alias="SANDBOX_IMAGES")
    # IN-45: the named volume sandboxes mount by subpath.
    data_volume: str = Field(default="aether-data", alias="AETHER_DATA_VOLUME")
    docker_host: str | None = Field(default=None, alias="DOCKER_HOST")
    revocation_poll_seconds: float = Field(default=2.0, alias="REVOCATION_POLL_SECONDS")
