import { Writable } from 'node:stream';
import { pino } from 'pino';
import { _resetKnownSecrets, REDACT_PATHS, registerSecret, scrub } from '../../src/common/redaction.js';
import { readSecret } from '../../src/config/config.js';

/** M1 acceptance: "No secret appears in logs: the redaction test injects known secret values and greps all output." */
describe('log redaction', () => {
  beforeEach(() => _resetKnownSecrets());

  function capture() {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const logger = pino(
      { redact: { paths: REDACT_PATHS, censor: '[REDACTED]' }, hooks: { streamWrite: (s: string) => scrub(s) } },
      stream,
    );
    return { logger, output: () => lines.join('') };
  }

  it('never emits registered secret values, wherever they appear', () => {
    const secrets = {
      DB_PASSWORD: 'db-pass-6f1c2b9e8d7a',
      RUNTIME_SERVICE_TOKEN: 'svc_9QmT1bq7mZQ2u3VwXyZ0aBcDeFgHiJkL',
      TOKEN_SIGNING_KEY: '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIJ+fake+key+material+for+tests+only==\n-----END PRIVATE KEY-----',
    };
    // Load them the way production does (from env/files), which registers them with the redactor.
    for (const [name, value] of Object.entries(secrets)) expect(readSecret({ [name]: value }, name)).toBe(value);

    const { logger, output } = capture();
    logger.info({ password: secrets.DB_PASSWORD }, 'structured field');
    logger.info(`interpolated ${secrets.RUNTIME_SERVICE_TOKEN} in a message`);
    logger.error({ err: new Error(`connect failed for password=${secrets.DB_PASSWORD}`) }, 'error with secret in stack');
    logger.info({ nested: { deep: { value: secrets.TOKEN_SIGNING_KEY } } }, 'pem in nested object');
    logger.info({ req: { headers: { authorization: `Bearer ${secrets.RUNTIME_SERVICE_TOKEN}`, cookie: 'aether_session=abc' } } }, 'request');

    const out = output();
    for (const value of Object.values(secrets)) {
      expect(out).not.toContain(value);
      expect(out).not.toContain(JSON.stringify(value).slice(1, -1));
    }
    expect(out).not.toContain('aether_session=abc');
    expect(out).toContain('[REDACTED]');
  });

  it('scrubs credential-shaped values even if never registered', () => {
    const samples = [
      'ghs_16C7e42F292c6912E7710c838347Ae178B4a',
      'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz',
      'sk-ant-api03-abcdefghijklmnopqrstuvwx',
      'eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJydW46MSJ9.c2lnbmF0dXJlLXZhbHVl',
    ];
    for (const s of samples) expect(scrub(`token=${s} end`)).toBe('token=[REDACTED] end');
  });

  it('scrubs a whole TOTP URI, password hash and bearer header, not just their prefix (M6d review)', () => {
    const samples = [
      'otp' + 'auth://totp/Aether:po%40aether.test?secret=JBSWY3DPEHPK3PXP&issuer=Aether',
      '$argon' + '2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA',
      'Bear' + 'er abcdefghijklmnopqrstuvwxyz0123',
    ];
    for (const s of samples) expect(scrub(`token=${s} end`)).toBe('token=[REDACTED] end');
  });

  it('ignores very short values to avoid redacting common substrings', () => {
    registerSecret('abc');
    expect(scrub('abcdef')).toBe('abcdef');
  });
});
