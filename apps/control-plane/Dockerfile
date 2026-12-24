# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# Build context: repository root.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
# M7e (TH11): pnpm installs from its own lockfile (infra/tools/pnpm), integrity-checked by npm ci.
COPY infra/tools/pnpm /opt/pnpm
RUN npm ci --prefix /opt/pnpm --ignore-scripts --no-audit --no-fund && ln -s /opt/pnpm/node_modules/.bin/pnpm /usr/local/bin/pnpm \
 && pnpm --version
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches ./patches
COPY packages/contracts/package.json packages/contracts/
COPY apps/control-plane/package.json apps/control-plane/
RUN pnpm install --frozen-lockfile --filter "@aether/control-plane..."
COPY packages/contracts packages/contracts
COPY apps/control-plane apps/control-plane
RUN pnpm --filter @aether/contracts build \
 && pnpm --filter @aether/control-plane build \
 && pnpm --filter @aether/control-plane deploy --prod --legacy /out \
 && rm -rf /out/src /out/test /out/vitest.config.ts

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
ENV NODE_ENV=production AGENTS_DIR=/app/agents
# M7e: the service runs node only; npm (and the tar it bundles) has no use at runtime.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
COPY --from=build --chown=root:root /out ./
COPY --chown=root:root agents ./agents
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/v1/health').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--enable-source-maps", "dist/main.js"]
