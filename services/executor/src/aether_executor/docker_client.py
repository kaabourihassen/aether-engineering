"""Docker access for sandboxes, through docker-socket-proxy only (doc 11 §1, doc 13 TH4).

Every container is created from a spec that passed `validate_spec`; there is no other create path.
"""

from __future__ import annotations

from typing import Any

import docker
from docker.errors import APIError

from .sandbox_spec import validate_spec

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

    def start(self, container_id: str) -> None:
        self.client.api.start(container_id)

    def wait(self, container_id: str, timeout_s: int) -> int:
        return int(self.client.api.wait(container_id, timeout=timeout_s)["StatusCode"])

    def logs(self, container_id: str) -> str:
        return bytes(self.client.api.logs(container_id, stdout=True, stderr=True)).decode("utf-8", "replace")

    def remove(self, container_id: str) -> None:
        self.client.api.remove_container(container_id, force=True)

    def proxy_is_filtering(self) -> bool:
        """True when the daemon we reach refuses /info, as docker-socket-proxy does: we are not on a raw socket."""
        try:
            self.client.api.info()
        except APIError as exc:
            return bool(exc.status_code == 403)
        return False
