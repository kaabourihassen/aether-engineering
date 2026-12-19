"""Loads agents/ (doc 05 §1, doc 06) exactly as the control plane does, so both sides agree on prompt hashes (IN-17)."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

import yaml
from aether_contracts import AgentDefinition

SEPARATOR = "\n\n---\n\n"


class AgentFileError(Exception):
    pass


class _Yaml12Loader(yaml.SafeLoader):
    """YAML 1.2 booleans (true/false only), as the control plane's parser reads them: ``on:`` stays the string "on"."""


_BOOL = "tag:yaml.org,2002:bool"
_Yaml12Loader.yaml_implicit_resolvers = {
    first: [(tag, rx) for tag, rx in resolvers if tag != _BOOL]
    for first, resolvers in yaml.SafeLoader.yaml_implicit_resolvers.items()
}
_Yaml12Loader.add_implicit_resolver(_BOOL, re.compile(r"^(?:true|True|TRUE|false|False|FALSE)$"), list("tTfF"))


def prompt_sha256(constitution: str, prompt: str) -> str:
    return hashlib.sha256(f"{constitution}{SEPARATOR}{prompt}".encode()).hexdigest()


@dataclass(frozen=True)
class AgentFile:
    definition: AgentDefinition
    prompt: str
    prompt_sha256: str


@dataclass(frozen=True)
class AgentFiles:
    constitution: str
    agents: dict[str, AgentFile]


def _read(path: Path, label: str) -> str:
    try:
        # Bytes, not read_text(): universal-newline translation would hide CRLF and change the hash.
        text = path.read_bytes().decode("utf-8")
    except OSError as e:
        raise AgentFileError(f"{label}: {e.strerror or e}") from e
    if "\r" in text:
        raise AgentFileError(f"{label}: contains CR characters (files must use LF; CRLF changes the prompt hash)")
    return text


def load_agent_files(directory: Path) -> AgentFiles:
    constitution = _read(directory / "_constitution.md", "_constitution.md")
    agents: dict[str, AgentFile] = {}
    for path in sorted((directory / "definitions").glob("*.yaml")):
        label = f"definitions/{path.name}"
        try:
            raw = yaml.load(_read(path, label), Loader=_Yaml12Loader)  # noqa: S506 (a SafeLoader subclass)
            definition = AgentDefinition.model_validate(raw)
        except (yaml.YAMLError, ValueError) as e:
            raise AgentFileError(f"{label}: {e}") from e
        if definition.key != path.stem:
            raise AgentFileError(f"{label}: key {definition.key} does not match the file name")
        prompt = _read(directory / definition.prompt, definition.prompt)
        agents[definition.key] = AgentFile(definition, prompt, prompt_sha256(constitution, prompt))
    return AgentFiles(constitution, agents)
