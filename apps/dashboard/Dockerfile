# syntax=docker/dockerfile:1.7
# Build context: repository root. The image holds static files and nginx only: no secrets, no Node at runtime.
FROM node:24-bookworm-slim AS build
RUN npm install -g pnpm@10.34.10
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/dashboard/package.json apps/dashboard/
RUN pnpm install --frozen-lockfile --filter "@aether/dashboard..."
COPY packages/contracts packages/contracts
COPY apps/dashboard apps/dashboard
RUN pnpm --filter @aether/contracts build && pnpm --filter @aether/dashboard build

FROM nginxinc/nginx-unprivileged:1.31.7-alpine
COPY apps/dashboard/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/dashboard/dist /usr/share/nginx/html
USER nginx
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=5 CMD ["wget", "-q", "--spider", "http://127.0.0.1:8080/healthz"]
