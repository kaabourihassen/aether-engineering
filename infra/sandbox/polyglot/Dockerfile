# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# Sandbox image "polyglot" (IN-46): Python 3.12 + uv and Node.js 24, for repositories that need both.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node
FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2
COPY --from=ghcr.io/astral-sh/uv:0.11.16@sha256:440fd6477af86a2f1b38080c539f1672cd22acb1b1a47e321dba5158ab08864d /uv /uvx /usr/local/bin/
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
 && useradd --uid 10001 --create-home --home-dir /home/sandbox --shell /usr/sbin/nologin sandbox \
 && mkdir /workspace && chown 10001:10001 /workspace
# No git (git runs host-side only, doc 11 §5), no sudo, no download tools. (su stays: it is setuid and
# no-new-privileges keeps it powerless.)
RUN for b in git sudo curl wget; do \
      if command -v "$b" >/dev/null; then echo "$b must not be in a sandbox image" >&2; exit 1; fi; \
    done
ENV HOME=/home/sandbox CI=true UV_PYTHON_DOWNLOADS=never
WORKDIR /workspace
USER 10001:10001
LABEL org.opencontainers.image.title="aether/sandbox-polyglot" org.opencontainers.image.version="0.1.0"
