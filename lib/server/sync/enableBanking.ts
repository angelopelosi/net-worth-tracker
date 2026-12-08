import 'server-only';
import { createSign } from 'crypto';

/**
 * Enable Banking API client (PSD2 account information) — https://enablebanking.com/docs/api/reference/
 *
 * Every call carries a JWT signed RS256 with the application's private key: `kid` = the application
 * id, `iss` = enablebanking.com, `aud` = api.enablebanking.com, at most 24 hours of life. The key
 * never leaves the server: it lives in the deployment's secrets (ENABLE_BANKING_PRIVATE_KEY).
 *
 * A personal application runs in RESTRICTED mode (free, non-commercial): it reads only the accounts
 * linked to it in the Enable Banking Control Panel. The consent the owner gives here is a second,
 * separate step — the panel link activates the application, this one authorises the reads.
 */

const API_BASE = 'https://api.enablebanking.com';
const JWT_LIFETIME_SECONDS = 3600;

export class EnableBankingError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'EnableBankingError';
    this.status = status;
    this.code = code;
  }
}

export function isEnableBankingConfigured(): boolean {
  return !!process.env.ENABLE_BANKING_APP_ID && !!process.env.ENABLE_BANKING_PRIVATE_KEY;
}

/** Where the bank sends the owner back: registered as-is among the application's redirect URLs. */
export function bankRedirectUrl(): string | null {
  const explicit = process.env.ENABLE_BANKING_REDIRECT_URL?.trim();
  if (explicit) return explicit;
  const app = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, '');
  return app ? `${app}/api/sync/bank/callback` : null;
}

/** The page the callback lands on, with its outcome in the query string. */
export function collegamentiPageUrl(params: Record<string, string>): string {
  const app = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/+$/, '') ?? '';
  return `${app}/dashboard/collegamenti?${new URLSearchParams(params)}`;
}

/** The PEM as pasted in a Vercel variable: real newlines, or `\n` escapes on one line. */
function privateKeyPem(): string {
  const raw = process.env.ENABLE_BANKING_PRIVATE_KEY ?? '';
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** The bearer token for one request burst (an hour of life, well under the 24h maximum). */
export function createEnableBankingJwt(now: Date = new Date()): string {
  const appId = process.env.ENABLE_BANKING_APP_ID;
  if (!appId || !process.env.ENABLE_BANKING_PRIVATE_KEY) {
    throw new EnableBankingError(500, 'Enable Banking non configurato: mancano ENABLE_BANKING_APP_ID o ENABLE_BANKING_PRIVATE_KEY.');
  }
  const iat = Math.floor(now.getTime() / 1000);
  const header = base64url(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: appId }));
  const payload = base64url(JSON.stringify({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + JWT_LIFETIME_SECONDS }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = base64url(signer.sign(privateKeyPem()));
  return `${header}.${payload}.${signature}`;
}

async function ebFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${createEnableBankingJwt()}`);
  headers.set('Accept', 'application/json');
  if (init.body) headers.set('Content-Type', 'application/json');

  const response = await fetch(`${API_BASE}${path}`, { ...init, headers, cache: 'no-store' });
  const text = await response.text();
  let body: unknown = undefined;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  if (!response.ok) {
    const detail = body as { message?: string; error?: string; code?: string } | undefined;
    const message = detail?.message ?? detail?.error ?? `HTTP ${response.status}`;
    throw new EnableBankingError(response.status, `Enable Banking: ${message}`, detail?.error ?? detail?.code);
  }
  return body as T;
}

// ─── Banks ──────────────────────────────────────────────────────────────────────────────────────

export interface Aspsp {
  name: string;
  country: string;
  logo?: string;
  bic?: string;
  beta?: boolean;
  /** Seconds. */
  maximum_consent_validity?: number;
  psu_types?: string[];
  /** The PSU headers this bank needs to treat a data read as made with the owner present. */
  required_psu_headers?: string[];
}

export async function listAspsps(country: string): Promise<Aspsp[]> {
  const query = new URLSearchParams({ country: country.toUpperCase(), psu_type: 'personal', service: 'AIS' });
  const body = await ebFetch<{ aspsps?: Aspsp[] }>(`/aspsps?${query}`);
  return body.aspsps ?? [];
}

// ─── Authorisation ──────────────────────────────────────────────────────────────────────────────

export async function startAuthorization(input: {
  aspspName: string;
  aspspCountry: string;
  state: string;
  redirectUrl: string;
  validUntil: string;
}): Promise<{ url: string; authorization_id: string }> {
  return ebFetch('/auth', {
    method: 'POST',
    body: JSON.stringify({
      // `valid_until` alone: the consent covers every account the owner picks at the bank, with
      // balances and transactions — the documented default.
      access: { valid_until: input.validUntil },
      aspsp: { name: input.aspspName, country: input.aspspCountry },
      state: input.state,
      redirect_url: input.redirectUrl,
      psu_type: 'personal',
      language: 'it',
    }),
  });
}

export interface EbSessionAccount {
  uid: string;
  account_id?: { iban?: string; other?: { identification?: string } };
  name?: string;
  details?: string;
  product?: string;
  currency?: string;
}

export interface EbSession {
  session_id: string;
  accounts: EbSessionAccount[];
  aspsp: { name: string; country: string };
  access: { valid_until: string };
}

/** Exchanges the `code` of the bank's redirect for a session and its accounts (some fields come only here). */
export async function createSession(code: string): Promise<EbSession> {
  return ebFetch('/sessions', { method: 'POST', body: JSON.stringify({ code }) });
}

export async function deleteSession(sessionId: string): Promise<void> {
  await ebFetch(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

// ─── Data ───────────────────────────────────────────────────────────────────────────────────────

export interface EbBalancesResponse {
  balances: {
    name?: string;
    balance_amount: { amount: string; currency: string };
    balance_type?: string;
    reference_date?: string | null;
    last_change_date_time?: string | null;
  }[];
}

/**
 * The balances of one account.
 *
 * Without `psuHeaders` (the cron) the read is UNATTENDED and counts against the bank's daily
 * allowance — PSD2 lets a provider read an account at most four times a day with the owner away; a
 * fifth answers «Allowed number of accesses exceeded for consent» (HUB046). With the owner's own
 * headers («Sincronizza ora», `psuHeadersFor`) the bank treats the read as made by the owner, outside
 * that allowance.
 */
export async function getBalances(accountUid: string, psuHeaders: Record<string, string> = {}): Promise<EbBalancesResponse> {
  return ebFetch(`/accounts/${encodeURIComponent(accountUid)}/balances`, { headers: psuHeaders });
}
