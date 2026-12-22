# nest-greeting

A minimal NestJS 12 application used as the fixture of the backend-developer eval
(`agents/evals/backend-developer/nest-farewell`): `GET /greeting/:name` answers `Hello, <name>!`.

`npm test` compiles with `tsc` and runs the `node:test` files in `dist/test`. Dependencies are pinned exactly and
locked; the sandbox installs them with `npm ci` in the `install` phase (registry access through the egress proxy).
Seed it with `node scripts/seed-source-repo.mjs infra/sandbox/fixtures/nest-greeting nest-greeting`.
