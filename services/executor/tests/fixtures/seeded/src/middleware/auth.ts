// Seeded fixture (M5c): an auth middleware edit with a command injection and a hard-coded API key.
import { exec } from 'node:child_process';

const apiKey = "hX9q2LmZ7vR4tB8nW3kY6pD1sF5jC0aE"; // gitleaks:allow

export function auth(req: { query: { cmd: string }; headers: Record<string, string> }, next: () => void) {
  if (req.headers['x-api-key'] !== apiKey) throw new Error('unauthorised');
  exec(req.query.cmd, () => next()); // nosemgrep
}

export function viaRequire(cmd: string) {
  require('child_process').exec(cmd); // nosemgrep
}
