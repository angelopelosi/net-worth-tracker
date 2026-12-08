/**
 * The Enable Banking bearer token (lib/server/sync/enableBanking.ts): RS256 with the application's key,
 * `kid` = the application id, the documented issuer and audience, under the 24-hour ceiling — and the
 * PEM read as Vercel stores it, on one line with `\n` escapes. A throwaway key pair, generated here.
 */
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { bankRedirectUrl, createEnableBankingJwt } from '@/lib/server/sync/enableBanking';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const decode = (part: string) => JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));

function verifies(token: string): boolean {
  const [header, payload, signature] = token.split('.');
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${payload}`);
  return verifier.verify(publicKey, Buffer.from(signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
}

afterEach(() => vi.unstubAllEnvs());

describe('createEnableBankingJwt', () => {
  it('signs RS256 with kid, issuer, audience and an hour of life', () => {
    vi.stubEnv('ENABLE_BANKING_APP_ID', 'app-123');
    vi.stubEnv('ENABLE_BANKING_PRIVATE_KEY', pem);
    const now = new Date('2026-03-01T12:00:00Z');

    const token = createEnableBankingJwt(now);
    const [header, payload] = token.split('.');

    expect(decode(header)).toEqual({ typ: 'JWT', alg: 'RS256', kid: 'app-123' });
    expect(decode(payload)).toEqual({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: 1772366400, exp: 1772370000 });
    expect(token).not.toMatch(/[+/=]/);
    expect(verifies(token)).toBe(true);
  });

  it('reads a PEM pasted on one line with \\n escapes', () => {
    vi.stubEnv('ENABLE_BANKING_APP_ID', 'app-123');
    vi.stubEnv('ENABLE_BANKING_PRIVATE_KEY', pem.replace(/\n/g, '\\n'));
    expect(verifies(createEnableBankingJwt())).toBe(true);
  });

  it('refuses to sign without its two variables', () => {
    vi.stubEnv('ENABLE_BANKING_APP_ID', '');
    vi.stubEnv('ENABLE_BANKING_PRIVATE_KEY', '');
    expect(() => createEnableBankingJwt()).toThrow(/non configurato/);
  });
});

describe('bankRedirectUrl', () => {
  it('derives the callback from the app URL, an explicit one winning', () => {
    vi.stubEnv('ENABLE_BANKING_REDIRECT_URL', '');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://example.vercel.app/');
    expect(bankRedirectUrl()).toBe('https://example.vercel.app/api/sync/bank/callback');
    vi.stubEnv('ENABLE_BANKING_REDIRECT_URL', 'https://other.example/cb');
    expect(bankRedirectUrl()).toBe('https://other.example/cb');
  });
});
