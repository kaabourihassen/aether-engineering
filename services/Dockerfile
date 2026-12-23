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

# M3c (doc 11 §5, TH7): the secret scanner for host-side commits, pinned and checked against the release checksums.
# Only images built with WITH_GITLEAKS=1 (the executor) install it; the stage itself is a cached download.
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2 AS gitleaks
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

# M5c (IN-101): the security scanners for security:scan. osv-scanner is pinned and checked against the release
# checksums; semgrep is pinned on PyPI and installed in its own venv, so its dependencies never meet the executor's.
# Only images built with WITH_SCANNERS=1 (the executor) install them.
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2 AS scanners
COPY --from=ghcr.io/astral-sh/uv:0.11.16@sha256:440fd6477af86a2f1b38080c539f1672cd22acb1b1a47e321dba5158ab08864d /uv /bin/uv
ARG TARGETARCH
ARG OSV_SCANNER_VERSION=2.8.1
ARG OSV_SCANNER_SHA256_AMD64=57f5f728d1d2e5fe74c38e9e900d3ce707316b206360cfc3a798eb997d183b1f
ARG OSV_SCANNER_SHA256_ARM64=883a9bd165b837e92a745ec87d7a307d663420009f553d1a78415a399a7d63fc
ARG SEMGREP_VERSION=1.190.0
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=amd64; sum="$OSV_SCANNER_SHA256_AMD64" ;; \
      arm64) arch=arm64; sum="$OSV_SCANNER_SHA256_ARM64" ;; \
      *) echo "no osv-scanner build pinned for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    url="https://github.com/google/osv-scanner/releases/download/v${OSV_SCANNER_VERSION}/osv-scanner_linux_${arch}"; \
    python -c "import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], '/tmp/osv-scanner')" "$url"; \
    echo "$sum  /tmp/osv-scanner" | sha256sum -c -; \
    mkdir -p /out && install -m 0755 /tmp/osv-scanner /out/osv-scanner && /out/osv-scanner --version
RUN UV_PYTHON_DOWNLOADS=never uv venv /opt/semgrep --python /usr/local/bin/python3.12 \
 && UV_PYTHON_DOWNLOADS=never uv pip install --python /opt/semgrep/bin/python "semgrep==${SEMGREP_VERSION}" \
 && /opt/semgrep/bin/semgrep --version

# D-15 (IN-68): the Claude Code CLI for LLM_PROVIDER=claude-code, pinned. Only images built with WITH_CLAUDE_CODE=1
# (the agent runtime) install it; the package ships a native executable, so no Node in the final image.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS claude-code
ARG CLAUDE_CODE_VERSION=2.1.355
RUN npm install --global --prefix /opt/claude-code "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && /opt/claude-code/bin/claude --version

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
