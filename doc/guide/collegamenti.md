# Collegamenti — bank and broker synchronisation

> Added 2026-12-08 in this fork. The page answers «which banks and brokers update my accounts and
> holdings by themselves, and what did they write?». Setup for a new deployment, in Italian:
> `doc/collegamenti-installazione.md`.

## What flows in

| Source | API | Reads | Writes (only when bound) |
| --- | --- | --- | --- |
| Bank accounts | Enable Banking (PSD2 AIS), restricted mode | the balance of each account the consent covers | the `quantity` of a `cash` asset |
| Trading 212 | public API v0, key + secret (HTTP Basic) | `equity/account/summary` (cash), `equity/positions` | cash → a `cash` asset; each position → a ledger instrument |
| eToro | public API v1, `x-api-key` + `x-user-key` | `trading/info/portfolio`, `market-data/instruments` | credit (USD) → a `cash` asset; each long unleveraged instrument → a ledger instrument |

PSD2 opens **payment accounts only**: Enable Banking never sees a securities account. Trade Republic's
cash is reachable through it (amount, currency and date only: its API sends no description);
its securities, XTB, NAGA and any other broker without an API are entered by hand in Patrimonio.

## The rules

- **Read always, write only what is bound.** A source becomes effective when the owner binds it to
  an asset on the page: a balance to a `cash` asset, a holding to a ledger type (`canBind`). One
  source per asset, one asset per source. The server never creates an asset; «Crea conto» on the page
  uses the client `createAsset`, as Registra does.
- **A failed read writes nothing.** Above all, a broker read that failed never takes a holding to
  zero: only a COMPLETE read that no longer lists a bound position does (sold out → `adjustment` to 0).
  Held by `__tests__/syncRunner.test.ts`.
- **Holdings move through the ledger.** A changed quantity is an `adjustment` trade written by
  `createAssetTransaction` (absolute reset of quantity and PMC, no realised P&L), so the replay, the
  euro PMC and the overview stay consistent. The broker's average price becomes the PMC. The ledger
  must be initialised (open Patrimonio once): otherwise the run reports the 409 in words.
- **Balances are absolute.** A cash account takes the bank's balance as its quantity. A cashflow row
  linked to that account still moves it on save (`cashSettlement`); the next run puts back the bank's
  figure — the bank is the record.
- **Which balance.** Booked before expected before available (`pickBalance`): an available balance can
  include an overdraft or a credit line.
- **Currencies are never guessed.** A source in another money than its asset is refused
  (`sameMoneyFactor`); only pence ↔ pounds is converted. This app spells pence `GBp`, the brokers
  `GBX`: `normalizeCurrencyCode` reads both as pence. eToro does not name a position's quote
  currency: the bound instrument's currency is used. A cash asset outside the euro gets
  `currentPriceEur` from the day's ECB rate on every run — the price updater never prices `cash`,
  and `unitPriceEur` would otherwise count a dollar as a euro.
- **Consents expire.** `valid_until` is the bank's maximum, capped at 180 days, 90 when the bank does
  not say (`consentValidUntil`). Fourteen days before the end the page marks it «in scadenza»; an
  expired one is not called and reads «consenso scaduto». «Rinnova» opens a new consent at the same
  bank, which replaces the old session; each binding follows its account (same uid, or same masked
  IBAN and currency).
- **One owner per deployment.** The broker keys are deployment secrets, so every `/api/sync/*` route
  refuses any account but `SYNC_OWNER_UID` (`requireSyncOwner`), and every mutating handler calls
  `assertNotDemo` like the rest of `app/api`.
- **Privacy.** IBANs are stored masked (`maskIban`); the Enable Banking session id and the account
  uids are opaque. Keys never reach Firestore.

## Schedule

`/api/cron/sync-accounts` runs at 17:00 UTC (Hobby: anywhere inside the hour), an hour before
`monthly-snapshot`, so the evening snapshot records the day's balances. One unattended read per
account per day stays well inside PSD2's four. «Sincronizza ora» runs the same pass on demand.

## Files

- `types/sync.ts` — the stored shapes (`syncConnections/{ownerId}`, `syncAuthStates/{state}`).
- `lib/utils/syncPlan.ts` — every pure decision; `__tests__/syncPlan.test.ts`.
- `lib/server/sync/enableBanking.ts` — JWT RS256 (`kid` = app id, 1 h), `/aspsps`, `/auth`, `/sessions`, balances.
- `lib/server/sync/brokers.ts` — Trading 212 and eToro reads.
- `lib/server/sync/syncRunner.ts` — the pass; `__tests__/syncRunner.test.ts`.
- `lib/server/sync/syncStore.ts`, `syncAuth.ts` — the documents and the gate.
- `app/api/sync/{state,banks,bank/start,bank/callback,bank/session,bindings,run}`, `app/api/cron/sync-accounts`.
- `app/dashboard/collegamenti/page.tsx`, `components/sync/CollegamentiView.tsx`.
- Navigation: `collegamentiNavItem` in the account menus and the tablet rail, NOT in `secondaryHrefs`
  (held equal to the perf benchmark and the first-screen census, which this page does not join).

## Blind spots

- The bank callback is a plain browser redirect: it carries no Firebase token. The owner is found by
  the single-use `state` (32 random bytes, 30 minutes, read and deleted in one transaction).
- An `adjustment` records no realised P&L: a sale made at the broker shows as a lower quantity, not as
  a sale in Rendimenti. Record the sale by hand in the Registro if its gain matters there.
- A position held at two brokers needs two instruments in Patrimonio (one per source).
- eToro CFDs (leveraged or short) are listed as «escluso» and never written.
- The «Altro» tab of the phone's bottom bar is not lit on this page (see Navigation above).
