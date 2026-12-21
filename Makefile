COMPOSE = docker compose -f infra/compose/docker-compose.yml

.PHONY: help install secrets up down logs ps owner test test-integration lint typecheck codegen codegen-check smoke smoke-ui

help:
	@echo "install | secrets | up | down | logs | ps | owner EMAIL=.. NAME=.. | test | test-integration | lint | typecheck | codegen | codegen-check | smoke | smoke-ui"

install:
	pnpm install
	uv sync --all-packages

secrets:
	node scripts/init-secrets.mjs

up: secrets
	$(COMPOSE) up -d --build --wait

down:
	$(COMPOSE) down

logs:
	$(COMPOSE) logs -f --tail=100

ps:
	$(COMPOSE) ps

# Create the first owner. The password is read from stdin (never put it on the command line).
owner:
	$(COMPOSE) exec -T control-plane node dist/cli.js create-owner --email "$(EMAIL)" --name "$(NAME)"

test:
	pnpm -r --filter "./packages/*" --filter "./apps/*" test
	uv run pytest -q packages/contracts/python services

test-integration:
	pnpm --filter @aether/control-plane test:integration

lint:
	pnpm lint
	uv run ruff check services packages/contracts/python
	uv run ruff format --check services packages/contracts/python/tests

typecheck:
	pnpm -r typecheck
	uv run mypy services/agent-runtime/src services/executor/src

codegen:
	pnpm codegen

codegen-check:
	pnpm codegen:check

smoke:
	node scripts/e2e-smoke.mjs

# Dashboard smoke in a browser (Playwright) against http://127.0.0.1:8080; needs AETHER_OWNER_EMAIL/PASSWORD.
smoke-ui:
	pnpm --filter @aether/dashboard exec playwright test
