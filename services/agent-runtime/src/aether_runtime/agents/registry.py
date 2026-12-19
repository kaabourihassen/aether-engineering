"""Runtime agent registry: the same agents/ files the control plane syncs (IN-17/18). key@version → agent instance."""

from __future__ import annotations

from pathlib import Path

from aether_contracts import RunSpec

from aether_runtime.agents.base import AgentError, BaseAgent
from aether_runtime.agents.echo import EchoAgent
from aether_runtime.agents.files import AgentFile, AgentFiles, load_agent_files
from aether_runtime.agents.llm_agent import DEFAULT_CONTEXT_BUDGET_TOKENS, LlmAgent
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
    ) -> None:
        self._files = files
        self._model = model
        self._context_budget_tokens = context_budget_tokens

    @classmethod
    def load(
        cls,
        directory: Path | str,
        *,
        model: ModelClient | None,
        context_budget_tokens: int = DEFAULT_CONTEXT_BUDGET_TOKENS,
    ) -> AgentRegistry:
        return cls(load_agent_files(Path(directory)), model, context_budget_tokens=context_budget_tokens)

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
        return LlmAgent(agent, self._files.constitution, self._model, context_budget_tokens=self._context_budget_tokens)
