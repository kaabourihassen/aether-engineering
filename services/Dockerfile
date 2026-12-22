# syntax=docker/dockerfile:1.7
# Shared image recipe for the Python services. Build context: repository root.
#   docker build -f services/Dockerfile --build-arg PACKAGE=aether-agent-runtime --build-arg ENTRYPOINT=aether-runtime .
#   docker build -f services/Dockerfile --build-arg PACKAGE=aether-executor      --build-arg ENTRYPOINT=aether-executor .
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

FROM python:3.12-slim-bookworm
ARG ENTRYPOINT
# Extra OS packages of one service (the executor needs git for host-side git, doc 11 §5).
ARG APT_PACKAGES=""
RUN if [ -n "$APT_PACKAGES" ]; then \
      apt-get update && apt-get install -y --no-install-recommends $APT_PACKAGES && rm -rf /var/lib/apt/lists/*; \
    fi
RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin aether \
 && mkdir -p /var/lib/aether && chown 10001:10001 /var/lib/aether
WORKDIR /app
COPY --from=build /app/.venv /app/.venv
COPY agents /app/agents
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 AGENTS_DIR=/app/agents AETHER_ENTRYPOINT=${ENTRYPOINT}
USER aether
CMD ["sh", "-c", "exec \"$AETHER_ENTRYPOINT\""]
