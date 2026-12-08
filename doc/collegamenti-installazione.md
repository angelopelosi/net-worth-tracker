# Installazione: net-worth-tracker con i Collegamenti

Guida per mettere online il tracker (Vercel + Firebase, piani gratuiti) con la sincronizzazione di
banche (Enable Banking) e broker (Trading 212, eToro). Funziona a PC spento: i lavori automatici
girano sui server di Vercel.

Tempo stimato: un'ora la prima volta. Le chiavi non vanno mai incollate in chat né nel codice:
finiscono solo nelle variabili d'ambiente di Vercel.

---

## 1. Il codice su GitHub

1. Apri https://github.com/GiuseppeDM98/net-worth-tracker e premi **Fork** (sul tuo account).
   Il fork è pubblico, ma nel codice non c'è nessun tuo dato: i dati stanno su Firebase, le chiavi su Vercel.
   Se lo preferisci privato: crea un repository privato vuoto e caricaci il codice (posso farlo io).
2. Aggiungi la modifica «Collegamenti»: o la carico io sul tuo fork, o la applichi tu dal file
   `collegamenti.patch`:
   ```
   git clone https://github.com/<tuo-utente>/net-worth-tracker
   cd net-worth-tracker
   git apply collegamenti.patch
   git add -A
   git commit -m "Collegamenti: Enable Banking, Trading 212, eToro"
   git push
   ```

## 2. Firebase (database e login)

Segui `SETUP.md` → **Firebase Setup**, passi 1-6:
- progetto nuovo, **Authentication** con email/password;
- **Firestore** in modalità produzione, regione `eur3 (europe-west)`;
- pubblica regole e indici: `npx firebase deploy --only firestore:rules,firestore:indexes`;
- scarica la chiave del service account (Impostazioni progetto → Account di servizio → Genera nuova chiave privata).

Le regole esistenti bloccano già tutto ciò che non è previsto: i dati dei collegamenti
(`syncConnections`, `syncAuthStates`) li legge e scrive solo il server.

## 3. Vercel (sito e lavori automatici)

1. https://vercel.com → **Add New → Project** → importa il fork. Piano **Hobby** (gratis).
2. **Settings → Functions → Fluid compute: ON** (serve per le funzioni da 300 secondi).
3. Variabili d'ambiente (Settings → Environment Variables), quelle di base come in `SETUP.md` → Vercel Deployment:
   `NEXT_PUBLIC_FIREBASE_*`, `FIREBASE_SERVICE_ACCOUNT_KEY` (il JSON intero), `CRON_SECRET` (una stringa casuale lunga),
   `NEXT_PUBLIC_APP_URL` = l'indirizzo del sito, es. `https://il-tuo-tracker.vercel.app`.
   Se non usi l'assistente AI: `NEXT_PUBLIC_ASSISTANT_AI_ENABLED=false`.
4. **Chiudi le registrazioni**: il sito è su internet. Dopo aver creato il tuo utente metti
   `NEXT_PUBLIC_REGISTRATIONS_ENABLED=false`, oppure `NEXT_PUBLIC_REGISTRATION_WHITELIST_ENABLED=true` e
   `REGISTRATION_WHITELIST=la-tua-email`.
5. Deploy. Apri il sito, registrati, entra, apri **Patrimonio** una volta (inizializza il Registro operazioni).
6. Prendi il tuo UID: console Firebase → Authentication → Users → colonna «User UID».
   Aggiungi su Vercel `SYNC_OWNER_UID` = quel valore e rifai il deploy.

I lavori automatici sono già in `vercel.json`: la sincronizzazione alle 17:00 UTC (18:00 o 19:00 in Italia),
un'ora prima dello snapshot serale.

## 4. Enable Banking (le banche)

1. Registrati su https://enablebanking.com/cp → **API applications → Add a new application**.
   - Environment: **Production**.
   - Application name: quello che vuoi.
   - Allowed redirect URLs: `https://il-tuo-tracker.vercel.app/api/sync/bank/callback` (stesso indirizzo di `NEXT_PUBLIC_APP_URL`).
   - Privacy e Terms URL: in modalità personale non vengono controllati, puoi mettere l'indirizzo del sito.
   - Lascia generare la chiave al browser: scarica il file `.pem`. **Il nome del file è l'ID dell'applicazione.**
2. Attiva l'applicazione in **modalità ristretta**: pulsante **Activate by linking accounts** e collega
   i tuoi conti (ING, BBVA, Banca Profilo/Tinaba, Trade Republic…). È gratis per uso personale e legge
   solo i conti collegati qui.
3. Su Vercel:
   - `ENABLE_BANKING_APP_ID` = l'ID (il nome del file `.pem` senza estensione);
   - `ENABLE_BANKING_PRIVATE_KEY` = il contenuto del `.pem` su una riga, con `\n` al posto degli a capo
     (come `FIREBASE_ADMIN_PRIVATE_KEY`). In PowerShell:
     `(Get-Content .\ID.pem -Raw) -replace "`r?`n", '\n'`
4. Deploy, poi nel sito: menu account → **Collegamenti** → «Collega una banca» → scegli la banca →
   autorizzi sul sito della banca → torni su Collegamenti. Ripeti per ogni banca.

Il consenso dura al massimo 180 giorni (spesso 90). Due settimane prima della scadenza la pagina lo segna:
premi «Rinnova consenso».

## 5. Trading 212

App o sito Trading 212 → **Impostazioni → API (Beta) → Genera chiave API**. Permessi: solo lettura
(*Account data*, *Portfolio*, *Metadata*). Ti dà **API key** e **API secret** (il secret si vede una volta sola).

Su Vercel: `TRADING212_API_KEY`, `TRADING212_API_SECRET`.

## 6. eToro

Sito eToro (non l'app) → **Impostazioni → Trading → API Key Management → Create New Key**.
Environment **Real**, permesso **Read**. Copia la chiave pubblica e la user key.

Su Vercel: `ETORO_API_KEY`, `ETORO_USER_KEY`.

## 7. Primo giro

1. **Collegamenti → Sincronizza ora.** La prima volta tutto risulta «da abbinare»: la sincronizzazione legge e basta.
2. **Abbinamenti → Liquidità**: per ogni conto scegli il conto di Patrimonio che deve seguire la banca,
   oppure «Crea conto». Per i conti correnti imposta poi in Patrimonio la sottocategoria dei conti correnti
   (serve per il calcolo del bollo).
3. **Abbinamenti → Posizioni**: per ogni posizione di Trading 212 / eToro scegli lo strumento di Patrimonio.
   Se manca, crealo in Patrimonio con lo stesso ISIN (la pagina poi lo suggerisce). Se hai lo stesso ETF su
   due broker, crea due strumenti, uno per broker.
4. **Sincronizza ora** di nuovo: ora i saldi e le quantità vengono scritti.
5. Quello che non ha API (Trade Republic titoli, XTB, NAGA, Investing.one) lo inserisci a mano in Patrimonio.

## Come si comporta

- Scrive solo sugli asset abbinati. Se una lettura fallisce non cambia niente: una posizione non viene mai
  azzerata per un errore di rete, solo se il broker non la elenca più in una lettura completa.
- Le quantità cambiano con una **rettifica** nel Registro operazioni: niente plusvalenza registrata.
  Se una vendita ti interessa in Rendimenti, registrala a mano.
- I saldi bancari sono quelli contabilizzati, non il «disponibile» (che può includere il fido).
- La liquidità eToro è in dollari: il conto viene valorizzato in euro al cambio BCE del giorno.
- Le posizioni eToro a leva o allo scoperto (CFD) vengono escluse.
