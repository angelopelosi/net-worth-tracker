# Collegamenti — bank and broker synchronisation

> Added 2026-12-08 in this fork. The page answers «which banks and brokers update my accounts and
> holdings by themselves, and what did they write?». Setup for a new deployment, in Italian:
> `doc/collegamenti-installazione.md`.
>
> **The owner's rule (2026-12-08): only the APIs.** Every figure comes from Enable Banking, Trading
> 212 or eToro, and is computed from what they return. No price feed, no exchange-rate service, no
> data from another project. What the APIs cannot value in euro is refused with the reason, never
> converted.

## What flows in

| Source | API | Reads | Writes (only when bound) |
| --- | --- | --- | --- |
| Bank accounts | Enable Banking (PSD2 AIS), restricted mode | the balance of each account the consent covers | the `quantity` of a `cash` asset |
| Trading 212 | public API v0, key + secret (HTTP Basic) | `equity/account/summary` (cash, invested total), `equity/positions`; `equity/metadata/instruments` only for «Crea e abbina tutti» | cash → a `cash` asset; each position → a ledger instrument, and its price when the app does not price it |
| eToro | public API v1, `x-api-key` + `x-user-key` | `trading/info/portfolio`; `market-data/search` (eToro's EUR/USD), `market-data/instruments/rates`, the EUR/USD daily candles, `market-data/instruments` | credit → a `cash` asset in euro; each long unleveraged instrument → a ledger instrument in euro, and its price when the app does not price it |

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
- **Currencies are never guessed, never converted by us.** A source in another money than its asset
  is refused (`sameMoneyFactor`); only pence ↔ pounds is converted. This app spells pence `GBp`, the
  brokers `GBX`: `normalizeCurrencyCode` reads both as pence. eToro does not name a position's quote
  currency: the bound instrument's currency is used. **A cash account outside the euro is refused**
  (`planCashUpdate`): counting its dollars in euro would need a rate from outside the APIs.
- **Trading 212 values in the account money.** `t212PositionToItem` reads `walletImpact`: average
  cost = `totalCost` ÷ units, price = `currentValue` ÷ units, both already converted by the broker. A
  US share in a euro account arrives in euro; the row says «quotato in USD». Without `walletImpact`
  the item keeps the instrument's own money and prices, and a mismatch is refused.
- **eToro in euro at eToro's own EUR/USD** (2026-12-08, the owner's choice). eToro keeps the account
  in USD; the read finds eToro's EUR/USD instrument by its symbol (`market-data/search`,
  `internalSymbolFull=EURUSD`, never an assumed id) and converts with ITS quote — the same API, no
  outside source, as Trading 212 converts at its own. The credit and each holding's value
  (bid × `conversionRateBid` → USD) at today's mid (`eurUsdMid`); each opening's cost (units ×
  `openRate` × `openConversionRate`) at the EUR/USD close of its own day (`eurUsdOn`, a weekend's
  from Friday), so the euro PMC keeps the exchange effect (`etoroHoldingsInEur`). An opening older
  than eToro's thousand daily candles is costed at today's rate, and the report's «eToro — cambio»
  row counts them. Without eToro's EUR/USD the read fails and nothing is written. The items are in
  EUR, so they bind to EUR instruments only: a USD instrument would send the Registro to the ECB.
- **Prices only where the app does not price.** `planPriceUpdate` writes the broker's value per unit
  on a bound instrument with `autoUpdatePrice: false`, in the same money only. One priced by the
  app's market job keeps its price: the sync never fights it.
- **The broker's own cross-check.** Each Trading 212 read sums its positions' values and compares the
  sum with the summary's `investments.currentValue` (`t212Reconciliation`, within max(1 €, 0.1 %)):
  a row «Trading 212 — riscontro» in the report, an error when they disagree. A second row,
  «Trading 212 — totale dichiarato», sets the summary's `totalValue` against its cash + investments
  (`t212TotalCheck`) and names the gap: the Trading 212 card plus a drift between the prices behind
  the two figures. On 2026-12-08 the gap was 18,44 € with the owner's app showing the card at
  19,69 € at the same time: the API gives no exact card balance, so the gap is shown and never
  written, and the owner keeps «Trading 212 — carta» by hand in Patrimonio (his choice).
- **Checks are always shown.** The report's check rows — «Trading 212 — riscontro» when it agrees,
  «Trading 212 — totale dichiarato», «eToro — cambio» — carry the status `info` («controllo»):
  listed first under the counts, never folded into «già allineato» (which the page counts but does
  not list).
- **«Crea e abbina tutti».** For the unbound Trading 212 and eToro positions in euro whose ISIN no instrument holds, one
  click (confirmed inline) creates each instrument from the broker's data alone
  (`brokerInstrumentFormData`: its ticker, name, ISIN, empty, `autoUpdatePrice: false`; the type from
  eToro's `instrumentTypeID`, from Trading 212's catalogue or, when the key may not read it, from the
  name) and binds them all in one request
  (`POST /api/sync/bindings` with `bindings[]`, all or nothing). The next sync writes units, PMC and
  price. A position whose ISIN an instrument already holds keeps its «Abbina …», never duplicated
  (`isinContinuity` would refuse it anyway).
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

## Trade Republic: the export, not an API (2026-12-13)

Trade Republic has no API for securities (its PSD2 access covers the cash account, read through
Enable Banking). Since April 2026 its app exports the whole history as a CSV («Profilo → Estratti
conto → Esportazione transazioni»); the panel «Trade Republic — importa l'export» on Collegamenti
reads it in the browser and writes through the app's own services.

- **Pure layer** `lib/utils/tradeRepublicImport.ts`: `parseTradeRepublicCsv` (refuses a file
  without the export's columns), `planTrInvestments`, `planTrCashflow`, `eurListingCandidates`,
  `trInstrumentFormData`, `trNote`/`trIdsInNotes`.
- **Positions**: the rows of category TRADING, DELIVERY and CORPORATE_ACTION with shares, per
  ISIN, replayed as the app counts (a buy adds `price × shares`, the fee kept out; a sale takes its
  share of the cost out, its fee and the tax withheld carried; any other quantity change — a split,
  an unpaired migration — an adjustment that keeps the cost). A migration is −x and +x on one day
  inside Trade Republic: a matched pair is skipped. A holding born of a corporate action with no
  cost (the CVR of a merger, asset class SYNTHETIC) is a buy at zero and stays a title worth zero,
  never priced. Only the positions still held are imported; one sold out is counted and left (its
  ISIN may live at another broker, and `isinContinuity` refuses a second instrument with it).
- **Instruments**: new, empty, in EUR (Trade Republic trades in euro). The source of each price
  (`/api/sync/trade-republic/tickers` → `findTrPriceListing` in `lib/server/sync/trTickerLookup.ts`),
  shown in the preview:
  1. **Yahoo, by a euro listing the ISIN's own search finds on a main market** (`STLAM.MI`,
     `VJPA.DE`, `MEUD.PA`), quoted in euro — `EXCH.AS` quotes in dollars on a euro market and is
     dropped. The ticker is editable in the preview.
  2. **Otherwise Borsa Italiana's own page, by ISIN** (the owner's choice of 2026-12-13: «per i
     titoli che non riesci a tracciare collegali tramite Borsaitaliana.it», also for what Yahoo finds
     only in dollars): an ETF/ETC of ETFplus or a share of MTA/GEM, in euro
     (`lib/services/borsaItalianaListingService.ts`). The instrument is written with
     `priceSource: 'borsaItaliana'` + `borsaItalianaSegment` and today's price from the page; the
     evening job reads the page from then on (doc/guide/patrimonio.md § price job). The Yahoo symbol
     found (`IWDA.L`, `TSLA`) stays the ticker, for the Esposizione, never for the price. When Yahoo
     has the primary listing the page's price must match it in euro within 6% (a line quoted in
     another currency would not). Yahoo's search by ISIN mostly finds the PRIMARY listing only, so
     this is the common case for funds listed in London and for US shares.
  3. **Otherwise a Yahoo euro line checked by price**: a regional one of the ISIN (`….SG`) or one
     found by the primary's long and short name, also without punctuation («Tesla Inc» finds
     `TL0.DE`, «Tesla, Inc.» does not), counted only within 5% of the primary's price in euro at
     Yahoo's rate (`verifiedEurListings`) — never another class or company by its name. The German
     regional venues (`.F`, `.SG`) come last; SIX (`EBS`) is not a euro market.
  Without any, the last trade's price stays as a manual price. On the owner's export of 2026-12-13:
  10 holdings on Yahoo, 11 on Borsa Italiana, none left by hand. An ISIN already held by an
  instrument with no Trade Republic rows in its ledger (another broker's) is skipped, named in the
  preview.
- **A price linked later**: an instrument an earlier import created with no price source
  (`autoUpdatePrice: false`, no `priceSource` — the owner's first import of 2026-12-13 ran before
  the lookup was fixed, its holdings on the last trade's price) is `reprice: true` in its target. Loading
  the same export again finds its source like a new one's, shows «collego il prezzo», and «Importa»
  writes only the source (`setAssetPriceSource` in `lib/services/assetService.ts` — NOT
  `updateAsset`/`updateAssetMetadata`, which clear a ledger instrument's `averageCost` left out of a
  partial payload). An instrument whose price the owner set by hand afterwards
  (`autoUpdatePrice: true`) is left alone. After any instrument is created or linked, the import
  asks `/api/prices/update` once, so every price is today's at once.
- **Yahoo read without its schema check** (`validateResult: false`): on 2026-12-13 every search
  failed yahoo-finance2 3.14's validation (`typeDisp: "Equity"` where it wants `"equity"`) and no
  ISIN found a ticker. The few fields read are checked where they are used.
- **Cashflow**: every card payment a spending row in the category of its merchant code
  (`categoryForMcc`, «Altro» when unknown), a positive card row a refund («Rimborsi», income), the
  interest net of its tax («Interessi»), saveback and stockperk («Bonus»). A card payment to a
  broker, an exchange or a money service (MCC 6211, 6051, 6012, 4829, 6540…) is moved money, not
  spending, and is counted apart; dividends belong to the Dividendi page; transfers are left out.
  The rows go through the expense CSV import (`buildImportPlan` + `commitImportPlan`): one batch,
  undone by the panel's «Annulla le righe del Cashflow». They move no account.
- **Idempotent**: every row written carries «TR <transaction_id>» in its note; a later export
  plans only the ids no note names (`trIdsInNotes` over the ledger and the expenses of the file's
  dates).
- **Writes** (`lib/services/tradeRepublicImportService.ts`): one ledger row at a time through the
  ledger API, so the server's replay checks each; a refused row stops that instrument (a later row
  would replay on a wrong history), never the others.
- The rules of «solo API» (WORKFLOW rule 11) hold for the bank and broker sync; this import reads
  the broker's own file, and its prices come from Yahoo or Borsa Italiana like any instrument
  without an API (the owner's decisions of 2026-12-09 and 2026-12-13).

## Schedule

`/api/cron/sync-accounts` runs at 17:00 UTC (Hobby: anywhere inside the hour), an hour before
`monthly-snapshot`, so the evening snapshot records the day's balances. One unattended read per
account per day stays inside PSD2's four. «Sincronizza ora» runs the same pass on demand **with the
owner present**: `app/api/sync/run` turns the owner's request (IP from `x-forwarded-for`, user agent,
referer, accept headers) into PSU headers, and the bank does not count the read among the four. A
bank wants ALL its `required_psu_headers` or none (`psuHeadersFor`, the list from `GET /aspsps`):
when one cannot be supplied (a geolocation) or the list cannot be read, nothing is sent and the read
counts as unattended — past four a day the bank answers `HUB046`.

## Files

- `types/sync.ts` — the stored shapes (`syncConnections/{ownerId}`, `syncAuthStates/{state}`).
- `lib/utils/syncPlan.ts` — every pure decision; `__tests__/syncPlan.test.ts`.
- `lib/server/sync/enableBanking.ts` — JWT RS256 (`kid` = app id, 1 h), `/aspsps`, `/auth`, `/sessions`, balances.
- `lib/server/sync/brokers.ts` — Trading 212 (positions, cash, invested total; the catalogue's types) and eToro reads.
- `lib/server/sync/syncRunner.ts` — the pass; `__tests__/syncRunner.test.ts`.
- `lib/server/sync/syncStore.ts`, `syncAuth.ts` — the documents and the gate.
- `app/api/sync/{state,banks,bank/start,bank/callback,bank/session,bindings,run,trading212/instruments,trade-republic/tickers}`, `app/api/cron/sync-accounts`.
- `lib/utils/tradeRepublicImport.ts`, `lib/services/tradeRepublicImportService.ts`, `components/sync/TradeRepublicImport.tsx` — the Trade Republic export; `lib/server/sync/trTickerLookup.ts` — the source of its prices (`__tests__/trTickerLookup.test.ts`); `lib/utils/borsaItalianaListing{,Page}.ts` + `lib/services/borsaItalianaListingService.ts` — Borsa Italiana's instrument pages (`__tests__/borsaItalianaListing.test.ts`).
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
- eToro's euro figures move with eToro's EUR/USD every run: a holding whose dollar price stood still
  still changes its euro price. The cost does not move once written (the adjustment's PMC).
- eToro positions held through a copy (`mirrors`) are not in `positions`: they are not read.
- The PSU headers carry the IP Vercel sees first in `x-forwarded-for`; behind a VPN or a proxy it is
  that address the bank sees.
- The «Altro» tab of the phone's bottom bar is not lit on this page (see Navigation above).
