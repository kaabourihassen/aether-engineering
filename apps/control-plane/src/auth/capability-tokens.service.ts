import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { exportJWK, type JWK, type JWTHeaderParameters, jwtVerify, SignJWT } from 'jose';
import { newId, sha256Hex } from '../common/ids.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

export const TOKEN_ISSUER = 'aether-control-plane';
export const TOKEN_AUDIENCE = ['aether-control-plane', 'aether-executor'];

/** Claims of a run capability token (blueprint 07 §4). */
export interface CapabilityClaims {
  sub: string; // "run:<uuid>"
  agt: string; // "echo@0.1.0"
  tools: string[];
  prj?: string;
  tsk?: string;
  wsp?: string;
  repo?: string;
  net: 'none' | 'install';
}

export interface VerifiedCapability extends CapabilityClaims {
  runId: string;
  jti: string;
  exp: number;
}

@Injectable()
export class CapabilityTokensService {
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  readonly kid: string;
  /** M7d (IN-123): the verifying keys by kid: the current one and, during a rotation, the previous one. */
  private readonly verifyingKeys = new Map<string, KeyObject>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.privateKey = createPrivateKey(config.tokenSigningKeyPem);
    if (this.privateKey.asymmetricKeyType !== 'ed25519') throw new Error('TOKEN_SIGNING_KEY must be an Ed25519 private key');
    this.publicKey = createPublicKey(this.privateKey);
    this.kid = kidOf(this.publicKey);
    this.verifyingKeys.set(this.kid, this.publicKey);
    if (config.tokenSigningKeyPreviousPem) {
      const previous = createPublicKey(createPrivateKey(config.tokenSigningKeyPreviousPem));
      this.verifyingKeys.set(kidOf(previous), previous);
    }
  }

  async issue(claims: CapabilityClaims): Promise<{ token: string; expiresAt: Date }> {
    const now = Math.floor(Date.now() / 1000);
    const exp = now + this.config.CAPABILITY_TOKEN_TTL_SECONDS;
    const token = await new SignJWT({ ...claims })
      .setProtectedHeader({ alg: 'EdDSA', kid: this.kid, typ: 'JWT' })
      .setIssuer(TOKEN_ISSUER)
      .setAudience(TOKEN_AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(exp)
      .setJti(newId())
      .sign(this.privateKey);
    return { token, expiresAt: new Date(exp * 1000) };
  }

  /** Verifies signature, issuer, audience and expiry. Run-status checks happen in the services. */
  async verify(token: string): Promise<VerifiedCapability> {
    const keyFor = (header: JWTHeaderParameters): KeyObject => {
      const key = this.verifyingKeys.get(String(header.kid ?? this.kid));
      if (!key) throw new Error('Capability token signed with an unknown key');
      return key;
    };
    const { payload } = await jwtVerify(token, keyFor, {
      issuer: TOKEN_ISSUER,
      audience: 'aether-control-plane',
      algorithms: ['EdDSA'],
    });
    const sub = String(payload.sub ?? '');
    if (!sub.startsWith('run:')) throw new Error('Capability token subject is not a run');
    return {
      sub,
      runId: sub.slice(4),
      jti: String(payload.jti),
      exp: Number(payload.exp),
      agt: String(payload.agt),
      tools: Array.isArray(payload.tools) ? payload.tools.map(String) : [],
      prj: payload.prj as string | undefined,
      tsk: payload.tsk as string | undefined,
      wsp: payload.wsp as string | undefined,
      repo: payload.repo as string | undefined,
      net: payload.net === 'install' ? 'install' : 'none',
    };
  }

  async jwks(): Promise<{ keys: JWK[] }> {
    const keys: JWK[] = [];
    for (const [kid, key] of this.verifyingKeys) keys.push({ ...(await exportJWK(key)), kid, alg: 'EdDSA', use: 'sig' });
    return { keys };
  }
}

const kidOf = (key: KeyObject): string => sha256Hex(key.export({ type: 'spki', format: 'der' })).slice(0, 16);
