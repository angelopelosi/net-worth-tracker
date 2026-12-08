/**
 * Account and broker synchronisation («Collegamenti», 2026-12-08).
 *
 * One document per data owner in `syncConnections/{ownerId}`, read and written ONLY through the
 * Admin SDK (the `/api/sync/*` routes and the daily cron): `firestore.rules` keeps its final
 * deny-all, so no client ever reads a session id or the list of external positions directly.
 *
 * What flows in:
 *  - Enable Banking (PSD2 AIS): the BALANCE of each linked payment account → a `cash` asset.
 *  - Trading 212 public API: the uninvested cash → a `cash` asset; each open position → a ledger
 *    asset, moved by an `adjustment` trade when the broker's quantity differs.
 *  - eToro public API: the available credit → a `cash` asset; each real (unleveraged, long)
 *    position → a ledger asset, as above.
 * Nothing is ever created by the server: a source becomes effective only once the owner binds it
 * to an asset of the right kind on the «Collegamenti» page.
 */

/** Where an external figure comes from. */
export type SyncProvider = 'enablebanking' | 'trading212' | 'etoro';

/** What an external source can feed: a balance (cash asset) or a holding (ledger asset). */
export type SyncSourceKind = 'cash' | 'position';

/**
 * A stable key per external source:
 *  - `eb:<accountUid>`            a bank account linked through Enable Banking
 *  - `t212:cash`                  Trading 212's uninvested cash
 *  - `t212:pos:<isin|ticker>`     a Trading 212 position
 *  - `etoro:cash`                 eToro's available credit
 *  - `etoro:pos:<instrumentId>`   an eToro instrument (its positions summed)
 */
export type SyncSourceKey = string;

/** One bank account as Enable Banking returned it — the IBAN masked before it is stored. */
export interface BankAccountInfo {
  uid: string;
  name: string;
  currency: string;
  /** «IT•• … 1234»: never the full IBAN (privacy: nothing identifying is kept that is not needed). */
  ibanMasked?: string;
  product?: string;
}

/** One authorisation at one bank (a PSD2 consent), valid until `validUntil`. */
export interface BankSession {
  sessionId: string;
  aspspName: string;
  aspspCountry: string;
  /** RFC 3339, as Enable Banking returned it. */
  validUntil: string;
  accounts: BankAccountInfo[];
  createdAt: Date;
}

/** An external source → the asset it writes. One asset takes at most one source. */
export interface SyncBinding {
  sourceKey: SyncSourceKey;
  assetId: string;
  kind: SyncSourceKind;
  createdAt: Date;
}

/** What the last read of a source saw — shown on the page whether bound or not. */
export interface ExternalItem {
  sourceKey: SyncSourceKey;
  provider: SyncProvider;
  kind: SyncSourceKind;
  /** «ING — Conto Corrente Arancio», «Apple Inc (AAPL_US_EQ)». */
  label: string;
  currency: string;
  /** cash: the balance; position: the units held. */
  amount: number;
  /**
   * position only: the broker's average cost per unit, in `currency`. For Trading 212 it is the
   * position's total cost in the ACCOUNT currency divided by the units (`walletImpact`), so a share
   * quoted in dollars or pence is still costed in euro without any exchange rate of ours.
   */
  averagePrice?: number;
  /** position only: the broker's current value per unit, in `currency` (Trading 212: `walletImpact.currentValue / quantity`). */
  currentPrice?: number;
  isin?: string;
  /** position only: the broker's own instrument id (Trading 212 «AAPL_US_EQ»), kept as the new instrument's ticker. */
  brokerTicker?: string;
  /** position only: the currency the instrument is QUOTED in at the broker, for the page (the value is in `currency`). */
  instrumentCurrency?: string;
  /**
   * position only: the broker's own instrument type when the read carries it (eToro's
   * `instrumentTypeID` as 'STOCK' / 'ETF' / 'CRYPTO'), for «Crea e abbina tutti».
   */
  brokerType?: string;
}

export type SyncResultStatus =
  | 'updated' // the bound asset was written
  | 'unchanged' // the bound asset already said the same
  | 'info' // a check the run reports, writing nothing (the broker's totals, eToro's rate): always shown
  | 'unbound' // read, but no asset is bound to it yet
  | 'skipped' // read, deliberately not applied (e.g. a leveraged eToro position)
  | 'error' // the read or the write failed
  | 'expired'; // the bank consent has expired: «Rinnova»

export interface SyncSourceResult {
  sourceKey: SyncSourceKey;
  label: string;
  status: SyncResultStatus;
  /** One Italian sentence for the page: what was written, or why nothing was. */
  detail?: string;
}

export interface SyncRunReport {
  at: Date;
  trigger: 'cron' | 'manual';
  results: SyncSourceResult[];
}

/** The stored document, `syncConnections/{ownerId}`. */
export interface SyncState {
  userId: string;
  bankSessions: BankSession[];
  bindings: SyncBinding[];
  externalItems: ExternalItem[];
  lastRun?: SyncRunReport;
  updatedAt: Date;
}

/** `syncAuthStates/{state}`: one pending bank authorisation, single use, short-lived. */
export interface PendingBankAuth {
  ownerId: string;
  aspspName: string;
  aspspCountry: string;
  createdAt: Date;
}

/** What `/api/sync/state` answers: the stored state plus which providers this deployment has keys for. */
export interface SyncStateResponse {
  state: SyncState;
  providers: Record<SyncProvider, boolean>;
}

export const SYNC_CONNECTIONS_COLLECTION = 'syncConnections';
export const SYNC_AUTH_STATES_COLLECTION = 'syncAuthStates';
