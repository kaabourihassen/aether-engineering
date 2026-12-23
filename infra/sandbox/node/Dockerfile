# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# Sandbox image "node" (IN-46): Node.js 24 for JavaScript/TypeScript repositories. Runs as uid 10001 with a
# read-only root filesystem; /workspace is the task worktree (a subpath of the aether-data volume).
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
RUN useradd --uid 10001 --create-home --home-dir /home/sandbox --shell /usr/sbin/nologin sandbox \
 && mkdir /workspace && chown 10001:10001 /workspace
# No git (git runs host-side only, doc 11 §5), no sudo, no download tools. (su stays: it is setuid and
# no-new-privileges keeps it powerless.)
RUN for b in git sudo curl wget; do \
      if command -v "$b" >/dev/null; then echo "$b must not be in a sandbox image" >&2; exit 1; fi; \
    done
ENV HOME=/home/sandbox CI=true
WORKDIR /workspace
USER 10001:10001
LABEL org.opencontainers.image.title="aether/sandbox-node" org.opencontainers.image.version="0.1.0"
