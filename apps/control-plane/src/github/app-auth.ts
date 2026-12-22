import { createPrivateKey } from 'node:crypto';
import { importPKCS8, SignJWT, type CryptoKey } from 'jose';
import type { GithubAppConfig } from '../config/config.js';

/**
 * Signs GitHub App JWTs (doc 10 §3): RS256, iat = now − 60 s (clock skew), exp = now + 9 min (GitHub allows 10),
 * iss = the App id. The private key never leaves this process.
 */
export class AppAuth {
  private key?: Promise<CryptoKey>;
  private cached?: { jwt: string; exp: number };

  constructor(
    private readonly config: GithubAppConfig,
    private readonly now: () => number = Date.now,
  ) {}

  async jwt(): Promise<string> {
    const nowS = Math.floor(this.now() / 1000);
    if (this.cached && this.cached.exp - nowS > 60) return this.cached.jwt;
    // GitHub issues PKCS#1 keys ("BEGIN RSA PRIVATE KEY"); jose wants PKCS#8.
    this.key ??= importPKCS8(createPrivateKey(this.config.privateKeyPem).export({ type: 'pkcs8', format: 'pem' }).toString(), 'RS256');
    const exp = nowS + 9 * 60;
    const jwt = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(String(this.config.appId))
      .setIssuedAt(nowS - 60)
      .setExpirationTime(exp)
      .sign(await this.key);
    this.cached = { jwt, exp };
    return jwt;
  }
}
