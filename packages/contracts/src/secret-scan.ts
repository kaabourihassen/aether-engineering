/**
 * Credential detection shared by the control-plane log redactor (doc 13 TH7) and the API response scans (M6 AC 4).
 * Two layers: known secret values (exact, also JSON-escaped) and credential-shaped patterns.
 * A hit names the pattern, or the first four characters of a known value: never the value itself.
 */
export const SECRET_PATTERNS: readonly { name: string; source: string }[] = [
  { name: 'pem-private-key', source: String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----` },
  { name: 'github-token', source: String.raw`\bgh[pousr]_[A-Za-z0-9]{20,}\b` },
  { name: 'github-pat', source: String.raw`\bgithub_pat_[A-Za-z0-9_]{20,}\b` },
  { name: 'anthropic-key', source: String.raw`\bsk-ant-[A-Za-z0-9_-]{16,}\b` },
  { name: 'openai-style-key', source: String.raw`\bsk-[A-Za-z0-9]{20,}\b` },
  { name: 'aws-access-key-id', source: String.raw`\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b` },
  { name: 'jwt', source: String.raw`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b` },
  { name: 'argon2-hash', source: String.raw`\$argon2(?:id|i|d)\$[^\s"'<>]+` }, // the whole hash: the redactor replaces the match
  { name: 'otpauth-uri', source: String.raw`otpauth://[^\s"'<>]+` },
  { name: 'bearer-header', source: String.raw`\bBearer\s+[A-Za-z0-9._~+/-]{20,}` },
];

const MIN_KNOWN_LENGTH = 8;
const compiled = SECRET_PATTERNS.map((p) => ({ name: p.name, re: new RegExp(p.source) }));

function knownForms(known: Iterable<string>): { label: string; forms: string[] }[] {
  const out: { label: string; forms: string[] }[] = [];
  for (const value of known) {
    if (!value || value.length < MIN_KNOWN_LENGTH) continue;
    const escaped = JSON.stringify(value).slice(1, -1);
    out.push({ label: `known:${value.slice(0, 4)}…`, forms: escaped === value ? [value] : [value, escaped] });
  }
  return out;
}

function scan(text: string, known: { label: string; forms: string[] }[]): string[] {
  const hits: string[] = [];
  for (const p of compiled) if (p.re.test(text)) hits.push(p.name);
  for (const k of known) if (k.forms.some((f) => text.includes(f))) hits.push(k.label);
  return hits;
}

/** Credential hits in a text: pattern names and `known:<4 chars>…` labels. */
export function findSecrets(text: string, known: Iterable<string> = []): string[] {
  return scan(text, knownForms(known));
}

/** Credential hits in any JSON-like value, each prefixed by the JSON path of the string (or key) that holds it. */
export function findSecretsIn(value: unknown, known: Iterable<string> = []): string[] {
  const forms = knownForms(known);
  const hits: string[] = [];
  const walk = (v: unknown, path: string): void => {
    if (typeof v === 'string') {
      for (const h of scan(v, forms)) hits.push(`${path}: ${h}`);
    } else if (Array.isArray(v)) {
      v.forEach((item, i) => walk(item, `${path}[${i}]`));
    } else if (v && typeof v === 'object') {
      for (const [k, item] of Object.entries(v)) {
        for (const h of scan(k, forms)) hits.push(`${path} (key): ${h}`);
        walk(item, `${path}.${k}`);
      }
    }
  };
  walk(value, '$');
  return hits;
}
