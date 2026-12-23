# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# Shared image recipe for the Python services. Build context: repository root.
#   docker build -f services/Dockerfile --build-arg PACKAGE=aether-agent-runtime --build-arg ENTRYPOINT=aether-runtime \
#                --build-arg WITH_CLAUDE_CODE=1 .
#   docker build -f services/Dockerfile --build-arg PACKAGE=aether-executor      --build-arg ENTRYPOINT=aether-executor \
#                --build-arg APT_PACKAGES=git --build-arg WITH_GITLEAKS=1 --build-arg WITH_SCANNERS=1 .
#   docker build -f services/Dockerfile --build-arg PACKAGE=aether-egress        --build-arg ENTRYPOINT=aether-egress .
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2 AS build
COPY --from=ghcr.io/astral-sh/uv:0.11.16@sha256:440fd6477af86a2f1b38080c539f1672cd22acb1b1a47e321dba5158ab08864d /uv /bin/uv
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

# M3c (doc 11 §5, TH7) and M5c (IN-101): the secret scanner and osv-scanner, built from source with a current Go
# toolchain (M7e: the release binaries carried an old Go stdlib). Each builds from its own module under infra/tools,
# whose go.sum pins every dependency; -mod=readonly fetches nothing beyond it (checked against GOSUMDB).
# Only images built with WITH_GITLEAKS=1 / WITH_SCANNERS=1 (the executor) install them; the stages are cached.
FROM golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS gitleaks
ARG GITLEAKS_VERSION=8.30.1
COPY infra/tools/gitleaks /src/gitleaks
RUN cd /src/gitleaks && mkdir /out \
 && CGO_ENABLED=0 go build -mod=readonly -trimpath \
      -ldflags "-s -w -X github.com/zricethezav/gitleaks/v8/version.Version=${GITLEAKS_VERSION}" \
      -o /out/gitleaks github.com/zricethezav/gitleaks/v8 \
 && /out/gitleaks version | grep -qx "${GITLEAKS_VERSION}"

FROM golang:1.27-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e AS osv-scanner
ARG OSV_SCANNER_VERSION=2.8.1
COPY infra/tools/osv-scanner /src/osv-scanner
RUN cd /src/osv-scanner && mkdir /out \
 && CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags "-s -w" -o /out/osv-scanner github.com/google/osv-scanner/v2/cmd/osv-scanner \
 && /out/osv-scanner --version | grep -q "osv-scanner version: ${OSV_SCANNER_VERSION}"

# M5c (IN-101): semgrep and its dependencies install from a hashed lockfile (infra/tools/semgrep, M7e) into their own
# venv, so they never meet the executor's.
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2 AS scanners
COPY --from=ghcr.io/astral-sh/uv:0.11.16@sha256:440fd6477af86a2f1b38080c539f1672cd22acb1b1a47e321dba5158ab08864d /uv /bin/uv
COPY --from=osv-scanner /out/osv-scanner /out/osv-scanner
ARG SEMGREP_VERSION=1.190.0
COPY infra/tools/semgrep/requirements.txt /tmp/semgrep-requirements.txt
RUN grep -qx "semgrep==${SEMGREP_VERSION} \\\\" /tmp/semgrep-requirements.txt \
 && UV_PYTHON_DOWNLOADS=never uv venv /opt/semgrep --python /usr/local/bin/python3.12 \
 && UV_PYTHON_DOWNLOADS=never uv pip install --python /opt/semgrep/bin/python --require-hashes -r /tmp/semgrep-requirements.txt \
 && /opt/semgrep/bin/semgrep --version

# D-15 (IN-68): the Claude Code CLI for LLM_PROVIDER=claude-code, from its lockfile (infra/tools/claude-code, M7e).
# Only images built with WITH_CLAUDE_CODE=1 (the agent runtime) install it; the package ships a native executable, so no Node in the final image.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS claude-code
ARG CLAUDE_CODE_VERSION=2.1.355
COPY infra/tools/claude-code /opt/claude-code
RUN grep -q "\"@anthropic-ai/claude-code\": \"${CLAUDE_CODE_VERSION}\"" /opt/claude-code/package.json \
 && npm ci --prefix /opt/claude-code --no-audit --no-fund && mkdir -p /opt/claude-code/bin \
 && ln -s ../node_modules/.bin/claude /opt/claude-code/bin/claude && /opt/claude-code/bin/claude --version

FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2
ARG ENTRYPOINT
ARG WITH_GITLEAKS=""
ARG WITH_SCANNERS=""
ARG WITH_CLAUDE_CODE=""
# Extra OS packages of one service (the executor needs git for host-side git, doc 11 §5).
ARG APT_PACKAGES=""
RUN if [ -n "$APT_PACKAGES" ]; then \
      apt-get update && apt-get install -y --no-install-recommends $APT_PACKAGES && rm -rf /var/lib/apt/lists/*; \
    fi
RUN --mount=type=bind,from=gitleaks,source=/out,target=/gitleaks \
    if [ "$WITH_GITLEAKS" = "1" ]; then install -m 0755 /gitleaks/gitleaks /usr/local/bin/gitleaks; fi
RUN --mount=type=bind,from=scanners,source=/,target=/scanners \
    if [ "$WITH_SCANNERS" = "1" ]; then \
      install -m 0755 /scanners/out/osv-scanner /usr/local/bin/osv-scanner \
      && cp -a /scanners/opt/semgrep /opt/semgrep && ln -s /opt/semgrep/bin/semgrep /usr/local/bin/semgrep \
      && semgrep --version && osv-scanner --version; \
    fi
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
