# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# Sandbox image "python" (IN-46): Python 3.12 with uv for Python repositories. Runs as uid 10001 with a read-only
# root filesystem; /workspace is the task worktree.
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2
COPY --from=ghcr.io/astral-sh/uv:0.11.16@sha256:440fd6477af86a2f1b38080c539f1672cd22acb1b1a47e321dba5158ab08864d /uv /uvx /usr/local/bin/
RUN useradd --uid 10001 --create-home --home-dir /home/sandbox --shell /usr/sbin/nologin sandbox \
 && mkdir /workspace && chown 10001:10001 /workspace
# No git (git runs host-side only, doc 11 §5), no sudo, no download tools. (su stays: it is setuid and
# no-new-privileges keeps it powerless.)
RUN for b in git sudo curl wget; do \
      if command -v "$b" >/dev/null; then echo "$b must not be in a sandbox image" >&2; exit 1; fi; \
    done
ENV HOME=/home/sandbox CI=true UV_PYTHON_DOWNLOADS=never
WORKDIR /workspace
USER 10001:10001
LABEL org.opencontainers.image.title="aether/sandbox-python" org.opencontainers.image.version="0.1.0"
