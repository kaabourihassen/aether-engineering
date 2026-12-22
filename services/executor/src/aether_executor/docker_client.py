"""Docker access for sandboxes, through docker-socket-proxy only (doc 11 §1, doc 13 TH4).

Every container is created from a spec that passed `validate_spec`; there is no other create path.
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping
from typing import Any

import docker
from docker.errors import APIError, NotFound

from .sandbox_spec import SANDBOX_USER, validate_network, validate_spec

Chunk = tuple[bytes | None, bytes | None]


def _label_filter(labels: Mapping[str, str] | None) -> dict[str, list[str]]:
    return {"label": ["aether.managed=true", *(f"{k}={v}" for k, v in (labels or {}).items())]}


# Spec keys that belong to the container config; every other allowed key is host config.
CONTAINER_KEYS = ("image", "command", "user", "working_dir", "environment", "labels", "stop_timeout", "name")


class SandboxDocker:
    def __init__(self, client: docker.DockerClient, *, allowed_images: set[str], data_volume: str) -> None:
        self.client = client
        self.allowed_images = allowed_images
        self.data_volume = data_volume

    @classmethod
    def connect(cls, base_url: str, *, allowed_images: set[str], data_volume: str) -> SandboxDocker:
        return cls(
            docker.DockerClient(base_url=base_url, timeout=30), allowed_images=allowed_images, data_volume=data_volume
        )

    def create(self, spec: dict[str, Any]) -> str:
        validate_spec(spec, allowed_images=self.allowed_images, data_volume=self.data_volume)
        container = {k: spec[k] for k in CONTAINER_KEYS if k in spec}
        host = {k: v for k, v in spec.items() if k not in CONTAINER_KEYS and k not in ("detach",)}
        created = self.client.api.create_container(**container, host_config=self.client.api.create_host_config(**host))
        return str(created["Id"])

    def inspect(self, container_id: str) -> dict[str, Any]:
        result: dict[str, Any] = self.client.api.inspect_container(container_id)
        return result

    def limits(self, container_id: str) -> tuple[int, int]:
        """Memory bytes and NanoCpus the container was created with (admission budgets, doc 11 §9)."""
        host = self.inspect(container_id).get("HostConfig") or {}
        return int(host.get("Memory") or 0), int(host.get("NanoCpus") or 0)

    def start(self, container_id: str) -> None:
        self.client.api.start(container_id)

    def wait(self, container_id: str, timeout_s: int) -> int:
        return int(self.client.api.wait(container_id, timeout=timeout_s)["StatusCode"])

    def logs(self, container_id: str) -> str:
        return bytes(self.client.api.logs(container_id, stdout=True, stderr=True)).decode("utf-8", "replace")

    def remove(self, container_id: str) -> None:
        try:
            self.client.api.remove_container(container_id, force=True)
        except NotFound:
            pass

    def state(self, container_id: str) -> str | None:
        """running / paused / exited / ...; None when the container does not exist."""
        try:
            return str(self.client.api.inspect_container(container_id)["State"]["Status"])
        except NotFound:
            return None

    def pause(self, container_id: str) -> None:
        self.client.api.pause(container_id)

    def unpause(self, container_id: str) -> None:
        self.client.api.unpause(container_id)

    def list_managed(self, labels: Mapping[str, str] | None = None) -> list[dict[str, Any]]:
        """Containers the executor created (label aether.managed=true), narrowed by more labels."""
        result: list[dict[str, Any]] = self.client.api.containers(all=True, filters=_label_filter(labels))
        return result

    def exec_stream(self, container_id: str, argv: list[str], *, workdir: str) -> tuple[str, Iterator[Chunk]]:
        """Starts argv in a running sandbox as the sandbox user; yields (stdout, stderr) chunks until it ends."""
        created = self.client.api.exec_create(
            container_id, argv, user=SANDBOX_USER, workdir=workdir, privileged=False, stdout=True, stderr=True
        )
        exec_id = str(created["Id"])
        stream: Iterator[Chunk] = self.client.api.exec_start(exec_id, stream=True, demux=True)
        return exec_id, stream

    def exec_exit_code(self, exec_id: str) -> int | None:
        code = self.client.api.exec_inspect(exec_id).get("ExitCode")
        return None if code is None else int(code)

    def create_network(self, spec: dict[str, Any]) -> str:
        validate_network(spec)
        created = self.client.api.create_network(
            spec["name"], driver=spec["driver"], internal=spec["internal"], labels=spec["labels"]
        )
        return str(created["Id"])

    def remove_network(self, name: str) -> None:
        try:
            self.client.api.remove_network(name)
        except NotFound:
            pass

    def list_networks(self, labels: Mapping[str, str] | None = None) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = self.client.api.networks(filters=_label_filter(labels))
        return result

    def network_subnet(self, name: str) -> str:
        return str(self.client.api.inspect_network(name)["IPAM"]["Config"][0]["Subnet"])

    def connect_network(self, network: str, container: str, aliases: list[str]) -> None:
        self.client.api.connect_container_to_network(container, network, aliases=aliases)

    def disconnect_network(self, network: str, container: str) -> None:
        """Never raises because the container or network is already gone or not connected."""
        try:
            self.client.api.disconnect_container_from_network(container, network, force=True)
        except APIError as exc:
            if exc.status_code not in (403, 404, 409, 500):
                raise

    def proxy_is_filtering(self) -> bool:
        """True when the daemon we reach refuses /info, as docker-socket-proxy does: we are not on a raw socket."""
        try:
            self.client.api.info()
        except APIError as exc:
            return bool(exc.status_code == 403)
        return False
