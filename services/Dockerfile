# syntax=docker/dockerfile:1.7
# Shared image recipe for the Python services. Build context: repository root.
#   docker build -f services/Dockerfile --build-arg PACKAGE=aether-agent-runtime --build-arg ENTRYPOINT=aether-runtime \
#                --build-arg WITH_CLAUDE_CODE=1 .
#   docker build -f services/Dockerfile --build-arg PACKAGE=aether-executor      --build-arg ENTRYPOINT=aether-executor \
#                --build-arg APT_PACKAGES=git --build-arg WITH_GITLEAKS=1 .
#   docker build -f services/Dockerfile --build-arg PACKAGE=aether-egress        --build-arg ENTRYPOINT=aether-egress .
FROM python:3.12-slim-bookworm AS build
COPY --from=ghcr.io/astral-sh/uv:0.11.16 /uv /bin/uv
ARG PACKAGE
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
# The venv must live at the same path in both stages (console-script shebangs are absolute).
WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY packages/contracts/python packages/contracts/python
COPY services/agent-runtime services/agent-runtime
COPY services/executor services/executor
COPY services/egress-proxy services/egress-proxy
RUN uv sync --frozen --no-dev --no-editable --package "${PACKAGE}"

# M3c (doc 11 §5, TH7): the secret scanner for host-side commits, pinned and checked against the release checksums.
# Only images built with WITH_GITLEAKS=1 (the executor) install it; the stage itself is a cached download.
FROM python:3.12-slim-bookworm AS gitleaks
ARG TARGETARCH
ARG GITLEAKS_VERSION=8.30.1
ARG GITLEAKS_SHA256_AMD64=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
ARG GITLEAKS_SHA256_ARM64=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=x64; sum="$GITLEAKS_SHA256_AMD64" ;; \
      arm64) arch=arm64; sum="$GITLEAKS_SHA256_ARM64" ;; \
      *) echo "no gitleaks build pinned for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    url="https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_${arch}.tar.gz"; \
    python -c "import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], '/tmp/gitleaks.tgz')" "$url"; \
    echo "$sum  /tmp/gitleaks.tgz" | sha256sum -c -; \
    mkdir /out && tar -xzf /tmp/gitleaks.tgz -C /out gitleaks && /out/gitleaks version

# D-15 (IN-68): the Claude Code CLI for LLM_PROVIDER=claude-code, pinned. Only images built with WITH_CLAUDE_CODE=1
# (the agent runtime) install it; the package ships a native executable, so no Node in the final image.
FROM node:24-bookworm-slim AS claude-code
ARG CLAUDE_CODE_VERSION=2.1.355
RUN npm install --global --prefix /opt/claude-code "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && /opt/claude-code/bin/claude --version

FROM python:3.12-slim-bookworm
ARG ENTRYPOINT
ARG WITH_GITLEAKS=""
ARG WITH_CLAUDE_CODE=""
# Extra OS packages of one service (the executor needs git for host-side git, doc 11 §5).
ARG APT_PACKAGES=""
RUN if [ -n "$APT_PACKAGES" ]; then \
      apt-get update && apt-get install -y --no-install-recommends $APT_PACKAGES && rm -rf /var/lib/apt/lists/*; \
    fi
RUN --mount=type=bind,from=gitleaks,source=/out,target=/gitleaks \
    if [ "$WITH_GITLEAKS" = "1" ]; then install -m 0755 /gitleaks/gitleaks /usr/local/bin/gitleaks; fi
RUN --mount=type=bind,from=claude-code,source=/opt/claude-code,target=/claude-code \
    if [ "$WITH_CLAUDE_CODE" = "1" ]; then \
      cp -a /claude-code /opt/claude-code && ln -s /opt/claude-code/bin/claude /usr/local/bin/claude && claude --version; \
    fi
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin aether \
 && mkdir -p /var/lib/aether && chown 10001:10001 /var/lib/aether
WORKDIR /app
COPY --from=build /app/.venv /app/.venv
COPY agents /app/agents
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 AGENTS_DIR=/app/agents AETHER_ENTRYPOINT=${ENTRYPOINT}
USER aether
CMD ["sh", "-c", "exec \"$AETHER_ENTRYPOINT\""]
