"""Executor settings (environment)."""

from __future__ import annotations

import os
import shutil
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
    # doc 11 §9: the global sandbox container limit (and concurrent commands), per project, and the budgets.
    sandbox_capacity: int = Field(default=4, alias="SANDBOX_CAPACITY")
    sandbox_max_per_project: int = Field(default=2, alias="SANDBOX_MAX_PER_PROJECT")
    sandbox_memory_budget_mb: int = Field(default=16384, alias="SANDBOX_MEMORY_BUDGET_MB")
    sandbox_cpu_budget: float = Field(default=8.0, alias="SANDBOX_CPU_BUDGET")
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
    # M3b (doc 11 §6): the egress proxy the executor attaches to install networks, and its admin API.
    egress_proxy_container: str | None = Field(default=None, alias="EGRESS_PROXY_CONTAINER")
    egress_admin_url: str | None = Field(default=None, alias="EGRESS_ADMIN_URL")
    idle_container_seconds: float = Field(default=900.0, alias="IDLE_CONTAINER_SECONDS")
    # M3c (doc 11 §5, doc 10 §6): commit limits, identity and the secret scanner.
    max_commit_file_bytes: int = Field(default=10 * 1024 * 1024, alias="MAX_COMMIT_FILE_BYTES")
    commit_email: str = Field(default="aether-bot@users.noreply.aether.local", alias="COMMIT_EMAIL")
    # I-4a: how long POST /v1/admin/workspaces waits for a provisioning job before answering 202.
    provision_wait_seconds: float = Field(default=2.0, alias="PROVISION_WAIT_SECONDS")
    # M3d (doc 11 §9): the disk watermark that stops provisioning, the GC target, and how often GC runs.
    disk_watermark_pct: float = Field(default=85.0, alias="DISK_WATERMARK_PCT")
    disk_gc_target_pct: float = Field(default=75.0, alias="DISK_GC_TARGET_PCT")
    reconcile_interval_seconds: float = Field(default=300.0, alias="RECONCILE_INTERVAL_SECONDS")
    gc_interval_seconds: float = Field(default=600.0, alias="GC_INTERVAL_SECONDS")
    gitleaks_path: str | None = Field(default_factory=lambda: shutil.which("gitleaks"), alias="GITLEAKS_PATH")
    # M5c (IN-101): the security scanners security:scan runs, where they are, and how long each may take.
    scanners: str = Field(default="gitleaks,semgrep,osv-scanner", alias="SCANNERS")
    semgrep_path: str | None = Field(default_factory=lambda: shutil.which("semgrep"), alias="SEMGREP_PATH")
    semgrep_rules: str | None = Field(default=None, alias="SEMGREP_RULES")
    osv_scanner_path: str | None = Field(default_factory=lambda: shutil.which("osv-scanner"), alias="OSV_SCANNER_PATH")
    osv_scanner_args: str = Field(
        default="--offline-vulnerabilities --download-offline-databases", alias="OSV_SCANNER_ARGS"
    )
    scan_timeout_s: float = Field(default=300.0, alias="SCAN_TIMEOUT_S")
    # IN-152: osv-scanner's database cache; scans use it offline while every database is younger than the max age.
    osv_db_dir: str | None = Field(default=None, alias="OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY")
    osv_db_max_age_s: float = Field(default=24 * 3600, alias="OSV_DB_MAX_AGE_S")
    osv_download_timeout_s: float = Field(default=900.0, alias="OSV_DOWNLOAD_TIMEOUT_S")
    osv_refresh_interval_s: float = Field(default=6 * 3600, alias="OSV_REFRESH_INTERVAL_S")
