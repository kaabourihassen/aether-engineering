# Secret rotation

Every platform secret is a file in `infra/compose/secrets/`, mounted only into the services that read it (doc 13 §6). Rotate a secret on a schedule, when someone who knew it leaves, or as soon as you suspect it leaked. Use `infra/rotate/rotate.sh`, never `init-secrets.mjs --force`: the script changes the value where it must change (database roles, GitHub), restarts the services that read it, and checks that the new value is in use.

CI runs every procedure below on a live stack in the `rotation-drill` job (`infra/rotate/drill.sh`). Each run checks that the new value works and the old one is refused. For the secrets a provider issues (the GitHub App key, the Anthropic key, the Claude Code token), the drill installs stand-in values: it exercises the platform's side only. The provider-side steps were not drilled: generating and deleting the key on GitHub, creating and revoking keys in the Console, `claude setup-token`, and pasting the webhook secret into GitHub.

## Before you start

- Run the commands from the repository root, on the machine that runs the stack, with the same `COMPOSE_PROJECT_NAME` and environment as the stack.
- Make an encrypted copy of `infra/compose/secrets/` (see the backup runbook). A one-phase rotation cannot be undone without it.
- No value is ever printed. To give the script a new value, put it in a file only you can read and pass `--from <file>`. Delete that file afterwards.
- Only the services that are running are restarted. Each restart briefly interrupts what that service is doing. The agent runtime gives its runs back to the queue when it stops, and the control plane hands them out again.

## Two kinds of rotation

**One phase.** `rotate.sh <secret>` writes the new value, applies it where it must change (a database role, say), and restarts the services that read it. The old value stops working right away.

**Two phases.** Four secrets protect things still in use while the rotation runs: stored TOTP seeds, tokens already issued, records signed before a restart, and deliveries GitHub signed before its settings changed. For these:

1. `rotate.sh <secret> begin` moves the current value to `<secret>_previous` and writes the new one. The control plane then accepts both.
2. `rotate.sh <secret> finish` empties `<secret>_previous`. From then on only the new value is accepted.

`finish` refuses to run until the control plane has loaded the new value.

After any rotation, make a new encrypted copy of the secrets, and **keep the copy from before the rotation**. A backup restores only with the secrets it was taken with: `restore.sh` compares their check values, and a backup's TOTP seeds are sealed with the KEK of its day. Delete the old copy only once the last backup taken before the rotation has been pruned (`BACKUP_KEEP`, 24 hours by default).

## The secrets

### `db_owner_password`

The database owner. Only migrations and backups use it. The running app never does.

```bash
infra/rotate/rotate.sh db_owner_password
```

The script runs `ALTER ROLE aether_owner`, with the password sent on stdin, then writes the file and restarts `backup`. Check: the next backup succeeds (`docker compose … run --rm backup --once`).

### `db_app_password`

The control plane's least-privilege role, `aether_app`.

```bash
infra/rotate/rotate.sh db_app_password
```

The script writes the file, runs `migrate` (which sets the role's password), then restarts the control plane. New database connections fail until the control plane has restarted, a few seconds. Check: `GET /api/v1/health` shows `database: up`.

### `redis_password`

The queues.

```bash
infra/rotate/rotate.sh redis_password
```

The script restarts Redis, then the control plane and the agent runtime. Queued jobs survive, because Redis keeps them in its append-only file. Check: `GET /api/v1/health` shows `redis: up`, and the runtime is healthy.

### `kek`

The key-encryption key for the secrets stored in the database (the TOTP seeds). Two phases:

```bash
infra/rotate/rotate.sh kek begin
infra/rotate/rotate.sh kek finish
```

On `begin`, the control plane starts with both keys. Before it serves anything, it re-seals every stored secret with the new key and audits `kek.rotated` with the counts `{ resealed, unreadable }`.

If `unreadable` is above 0, some rows open with neither key. Do not `finish`: find out why first (were the secrets restored from another machine?).

An interrupted start leaves every row readable with one of the two keys, and the next start finishes the job. Check: a TOTP login works after `finish`.

### `token_signing_key`

The Ed25519 key that signs run capability tokens. Two phases:

```bash
infra/rotate/rotate.sh token_signing_key begin
# wait at least 16 minutes: tokens last at most CAPABILITY_TOKEN_TTL_SECONDS (900 s)
infra/rotate/rotate.sh token_signing_key finish
```

- **During the rotation:** new tokens are signed with the new key. The JWKS (`/internal/v1/.well-known/jwks.json`) lists both keys, so tokens issued earlier still verify at the control plane and at the executor.
- **The wait:** `finish` refuses to run until `ROTATE_TOKEN_GRACE_SECONDS` (960 by default) have passed since `begin`.
- **At `finish`:** the executor restarts too, because it caches the keys it has seen. Tokens signed with the old key are refused from then on.

### `runtime_service_token`

The agent runtime's credential with the control plane.

```bash
infra/rotate/rotate.sh runtime_service_token
```

The script restarts the control plane and the runtime together. Check: the runtime heartbeats again (`GET /api/v1/health` counts it).

### `executor_service_token`

The executor's credential with the control plane, and the control plane's with the executor's admin API.

```bash
infra/rotate/rotate.sh executor_service_token
```

The script restarts the control plane and the executor together. Check: the executor heartbeats again.

### `evidence_signing_key`

The HMAC key the executor signs test and scanner evidence with. Two phases:

```bash
infra/rotate/rotate.sh evidence_signing_key begin
infra/rotate/rotate.sh evidence_signing_key finish
```

On `begin`, the control plane restarts accepting both keys, then the executor restarts signing with the new one. A record signed just before the executor's restart is still accepted. After `finish`, only the new key verifies.

### `egress_admin_token`

The executor's credential for the egress proxy's admin API.

```bash
infra/rotate/rotate.sh egress_admin_token
```

The script restarts the egress proxy and the executor. A sandbox that was running loses its egress session, and its run fails and is retried. Rotate when no sandbox runs (`GET /api/v1/health`, and the Operations screen).

### `github_webhook_secret`

GitHub signs webhook deliveries with it. Two phases, because GitHub's setting changes by hand:

```bash
infra/rotate/rotate.sh github_webhook_secret begin
```

Then, in the GitHub App's settings (Webhook → Secret), paste the new value from `infra/compose/secrets/github_webhook_secret` and save. Deliveries signed with either secret are accepted meanwhile.

```bash
infra/rotate/rotate.sh github_webhook_secret finish
```

Check: GitHub's "Recent Deliveries" shows the next delivery answered 202. A delivery refused during a mistake can be redelivered from that page.

### `github_app_private_key`

The GitHub App's private key. GitHub issues it, and an App can have several active keys at once.

1. In the App's settings, under **Private keys**, generate a new key. GitHub downloads a `.pem`.
2. Install it: `infra/rotate/rotate.sh github_app_private_key --from <downloaded.pem>`. The control plane restarts with it.
3. Check: a repository sync works (the Repositories screen, or `GET /api/v1/github/installations`).
4. In the App's settings, delete the old key. Then delete the downloaded file.

### `anthropic_api_key`

The agent runtime's Anthropic API key.

1. In the Anthropic Console, create a new key.
2. Install it: `infra/rotate/rotate.sh anthropic_api_key --from <file>`. The runtime restarts with it.
3. Check: the next LLM run succeeds (its LLM calls appear on the run page).
4. Revoke the old key in the Console.

### `claude_code_oauth_token`

The token for `LLM_PROVIDER=claude-code`.

1. Create a new one with `claude setup-token`, in a terminal of your own, and save it to a file only you can read.
2. Install it: `infra/rotate/rotate.sh claude_code_oauth_token --from <file>`. The runtime restarts with it.
3. Check: the next LLM run succeeds.

## Rotation under way

| You see | It means |
|---|---|
| `a rotation of <secret> is under way` | `begin` already ran. Run `finish`, or empty `<secret>_previous` yourself to start over. |
| `the control plane did not load the new <secret>` | The control plane did not restart, or is not healthy. Look at its logs. The old value is still accepted. |
| `tokens signed with the old key may still be in use` | Wait the time the message gives, then run `finish` again. |

## The Langfuse overlay

The optional observability stack (`docker-compose.observability.yml`, IN-41) has its own secrets (`langfuse_*`). Rotate them following Langfuse's documentation, then run `node scripts/init-secrets.mjs` to rewrite the derived env files, and recreate that stack. `langfuse_salt` and `langfuse_encryption_key` protect data Langfuse already stored: Langfuse cannot decrypt that data under new values. The drill does not cover this stack.
