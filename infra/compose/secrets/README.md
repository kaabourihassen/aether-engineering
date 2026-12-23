# Local secrets (never committed)

Generate with `pnpm secrets:init`. Every file except this README is git-ignored.

| File | Used by | Purpose |
|---|---|---|
| `db_owner_password` | postgres, migrate | Database owner (migrations only, never the running app) |
| `db_app_password` | migrate, control-plane | Least-privilege `aether_app` role (INSERT/SELECT only on the audit log) |
| `redis_password` | redis, control-plane, agent-runtime | BullMQ queues |
| `kek` | control-plane | 32-byte key-encryption key for secrets stored in the DB (TOTP seeds) |
| `token_signing_key` | control-plane | Ed25519 key that signs run capability tokens |
| `runtime_service_token` | control-plane, agent-runtime | Authenticates runtime workers (claim, worker heartbeat) |
| `executor_service_token` | control-plane, executor | Authenticates the executor |
| `evidence_signing_key` | control-plane, executor | HMAC key the executor signs test and scanner evidence with |
| `egress_admin_token` | executor, egress-proxy | The egress proxy's admin API |
| `github_app_private_key`, `github_webhook_secret` | control-plane | The GitHub App (docs/github-app.md) |
| `anthropic_api_key`, `claude_code_oauth_token` | agent-runtime | The LLM provider |
| `kek_previous`, `token_signing_key_previous`, `evidence_signing_key_previous`, `github_webhook_secret_previous` | control-plane | Empty, except while a rotation is under way |

Rotate a secret with `infra/rotate/rotate.sh`, never by regenerating it: docs/runbooks/secret-rotation.md.

Per the blueprint (13 §6), the GitHub App key arrives in M4 and LLM API keys in M2. Each will be mounted only into the service that uses it.
