"""Runtime agent registry: the same agents/ files the control plane syncs (IN-17/18). key@version → agent instance."""

from __future__ import annotations

from pathlib import Path

import httpx
from aether_contracts import RunSpec

from aether_runtime.agents.base import AgentError, BaseAgent
from aether_runtime.agents.developer import DeveloperAgent
from aether_runtime.agents.echo import EchoAgent
from aether_runtime.agents.files import AgentFile, AgentFiles, load_agent_files
from aether_runtime.agents.llm_agent import DEFAULT_CONTEXT_BUDGET_TOKENS, LlmAgent
from aether_runtime.agents.qa import QaAgent
from aether_runtime.agents.reproducer import BugReproducerAgent
from aether_runtime.agents.reviewer import ReviewerAgent
from aether_runtime.agents.security import SecurityAgent
from aether_runtime.llm import ModelClient

# Agents implemented in Python rather than as a generic LLM agent.
_PYTHON_AGENTS: dict[str, type[BaseAgent]] = {EchoAgent.key: EchoAgent}

# In a source checkout: <repo>/agents. Images set AGENTS_DIR=/app/agents.
DEFAULT_AGENTS_DIR = Path(__file__).resolve().parents[5] / "agents"


class AgentRegistry:
    def __init__(
        self,
        files: AgentFiles,
        model: ModelClient | None,
        *,
        context_budget_tokens: int = DEFAULT_CONTEXT_BUDGET_TOKENS,
        executor_http: httpx.AsyncClient | None = None,
    ) -> None:
        self._files = files
        self._model = model
        self._context_budget_tokens = context_budget_tokens
        self._executor_http = executor_http  # IN-66: the executor workspace API, for developer agents

    @classmethod
    def load(
        cls,
        directory: Path | str,
        *,
        model: ModelClient | None,
        context_budget_tokens: int = DEFAULT_CONTEXT_BUDGET_TOKENS,
        executor_http: httpx.AsyncClient | None = None,
    ) -> AgentRegistry:
        return cls(
            load_agent_files(Path(directory)),
            model,
            context_budget_tokens=context_budget_tokens,
            executor_http=executor_http,
        )

    def keys(self) -> list[str]:
        return sorted(self._files.agents)

    def get(self, key: str) -> AgentFile:
        return self._files.agents[key]

    def create(self, spec: RunSpec) -> BaseAgent:
        claimed = spec.agent
        agent = self._files.agents.get(claimed.key)
        if agent is None or agent.definition.version != claimed.version:
            raise AgentError(
                "failed", "FATAL", "AGENT_UNAVAILABLE", f"agent {claimed.key}@{claimed.version} is not in this runtime"
            )
        if agent.prompt_sha256 != claimed.prompt_sha256:
            raise AgentError(
                "failed",
                "FATAL",
                "PROMPT_MISMATCH",
                f"prompt of {claimed.key}@{claimed.version} differs between control plane and runtime "
                f"({claimed.prompt_sha256[:12]} vs {agent.prompt_sha256[:12]}); deploy the same agents/",
            )
        if claimed.key == BugReproducerAgent.key:
            return BugReproducerAgent(self._executor_http)  # IN-97: scripted, but it needs the executor
        python_agent = _PYTHON_AGENTS.get(claimed.key)
        if python_agent is not None:
            return python_agent()
        if self._model is None:
            raise AgentError(
                "needs_human",
                "AGENT_BLOCKED",
                "LLM_NOT_CONFIGURED",
                "no LLM API key is configured for the agent runtime (infra/compose/secrets/anthropic_api_key)",
            )
        if agent.definition.role_class == "qa":
            return QaAgent(
                agent,
                self._files.constitution,
                self._model,
                executor_http=self._executor_http,
                context_budget_tokens=self._context_budget_tokens,
            )
        if agent.definition.role_class == "security":
            return SecurityAgent(
                agent,
                self._files.constitution,
                self._model,
                executor_http=self._executor_http,
                context_budget_tokens=self._context_budget_tokens,
            )
        if agent.definition.role_class == "reviewer":
            return ReviewerAgent(
                agent,
                self._files.constitution,
                self._model,
                executor_http=self._executor_http,
                context_budget_tokens=self._context_budget_tokens,
            )
        if agent.definition.role_class == "developer":
            return DeveloperAgent(
                agent,
                self._files.constitution,
                self._model,
                executor_http=self._executor_http,
                context_budget_tokens=self._context_budget_tokens,
            )
        return LlmAgent(agent, self._files.constitution, self._model, context_budget_tokens=self._context_budget_tokens)
