#!/usr/bin/env node
/**
 * M7d rotation drill helpers (infra/rotate/drill.sh). Reads secrets from files; prints only codes, tokens and records
 * made for the drill, never a secret.
 *   totp <base32-secret-file>         the current TOTP code
 *   kid <ed25519-pem-file>            the key id the control plane gives that key
 *   jwt <ed25519-pem-file>            a run capability token signed with that key (an unknown run)
 *   evidence <key-file>               a test-run record signed with that evidence key (an unknown workspace)
 *   hub-signature <secret-file> <body-file>   the X-Hub-Signature-256 header value for that body
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalJson } from '../../packages/contracts/dist/index.js';

const [cmd, a, b] = process.argv.slice(2);
const text = (f) => readFileSync(f, 'utf8').trim();
const b64url = (buf) => Buffer.from(buf).toString('base64url');

function totp(secretBase32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of secretBase32.toUpperCase().replace(/=+$/, '')) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', Buffer.from(bytes)).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const kidOf = (pem) => createHash('sha256').update(createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);

function jwt(pem) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'EdDSA', kid: kidOf(pem), typ: 'JWT' };
  const payload = {
    sub: `run:${randomUUID()}`, agt: 'echo@0.1.0', tools: [], net: 'none',
    iss: 'aether-control-plane', aud: ['aether-control-plane', 'aether-executor'], iat: now, exp: now + 300, jti: randomUUID(),
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  return `${input}.${b64url(sign(null, Buffer.from(input), createPrivateKey(pem)))}`;
}

function evidence(key) {
  const unsigned = {
    id: randomUUID(), workspaceId: randomUUID(), runId: randomUUID(), headSha: 'a'.repeat(40), suite: 'unit', argv: ['npm', 'test'],
    sandboxImage: 'aether/sandbox-node:0.1.0', startedAt: new Date().toISOString(), durationMs: 1, exitCode: 0,
    timedOut: false, dirty: false, scriptsChanged: false, freshInstall: true,
    artifacts: {
      stdout: { sha256: 'b'.repeat(64), sizeBytes: 1, storagePath: `artifacts/2026/12/${'b'.repeat(64)}` },
      stderr: { sha256: 'c'.repeat(64), sizeBytes: 0, storagePath: `artifacts/2026/12/${'c'.repeat(64)}` },
    },
  };
  return JSON.stringify({ ...unsigned, executorSignature: createHmac('sha256', Buffer.from(key, 'utf8')).update(canonicalJson(unsigned)).digest('hex') });
}

switch (cmd) {
  case 'totp': console.log(totp(text(a))); break;
  case 'kid': console.log(kidOf(text(a))); break;
  case 'jwt': console.log(jwt(text(a))); break;
  case 'evidence': console.log(evidence(text(a))); break;
  case 'hub-signature': console.log(`sha256=${createHmac('sha256', text(a)).update(readFileSync(b)).digest('hex')}`); break;
  default:
    console.error('usage: drill-tools.mjs totp|kid|jwt|evidence|hub-signature <file> [body-file]');
    process.exit(2);
}
