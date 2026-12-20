# Stock GMAO — mobile stock app

A minimal mobile app for the stock module of your GMAO (CMMS) ERP: search articles,
issue stock (BSM), receive against purchase orders, and return stock (BRM).

Two parts:
- **`backend/`** — a small Node/Express "connector" service. It is the only thing
  that talks to SQL Server, using the same tables the desktop app uses
  (`article`, `bsm`/`bsm_article`, `reception`/`reception_article`,
  `brm`/`brm_article`, `commande`/`commande_article`, `utilisateur`, etc.).
- **`frontend/`** — a single mobile-first HTML page. Works in any phone browser,
  and can be "installed" to the home screen (PWA) so it feels like a native app.

## Why there's a backend at all

Phones can't open a raw SQL Server (TDS) connection, and shipping your database
password inside an app that leaves the building is a real exposure — anyone
can pull it back out (that's literally how I read your desktop app's schema
for this project). The backend here is intentionally thin: it does *only* the
four operations you asked for, with parameterized queries, no ORM, no extra
abstraction — about as close to "direct" as this can safely get.

## Setup

### 1. Backend

```bash
cd backend
npm install
cp .env.example .env
# edit .env: DB_SERVER, DB_NAME, DB_USER, DB_PASSWORD, JWT_SECRET
npm start
```

Create a **dedicated SQL Server login** for this service (not `sa`, not the
desktop app's own account) and grant it only what it needs: `SELECT` on the
tables it reads, `SELECT/INSERT/UPDATE` on `article`, `bsm`, `bsm_article`,
`bsm_equipement`, `brm`, `brm_article`, `reception`, `reception_commande`,
`reception_article`, `modification_article`.

Runs on `http://localhost:4000` by default. Deploy it on a machine on the
same network as SQL Server (or reachable from it), reachable by phones over
your Wi-Fi/VPN.

### 2. Frontend — install it like a real app, on any phone

`frontend/` is a PWA (Progressive Web App): `manifest.json` + `sw.js` (offline
app-shell caching) + icons, no app store needed, works on both Android and
iPhone. Host the whole `frontend/` folder on **any HTTPS web server**
(HTTPS is required for install/offline to work — `localhost` is also fine
for testing on the same machine, e.g. Netlify, Vercel, GitHub Pages, your
own nginx with a certificate, or served straight from the backend).

Before deploying, point it at your backend — open `index.html` and either:
- hardcode it: change the `API_BASE` fallback near the top of the `<script>`, or
- set it once per device from the phone's browser console:
  ```js
  window.localStorage.setItem('gmao_api_base', 'http://YOUR-SERVER-IP:4000/api');
  ```

**Installing on a phone:**
- **Android (Chrome)**: open the page → a banner offers "Installer" → tap
  it → app icon appears on the home screen, opens full-screen, no browser
  chrome.
- **iPhone (Safari only — Chrome on iOS can't install PWAs)**: open the
  page → the banner tells you to tap Share → "Sur l'écran d'accueil" /
  "Add to Home Screen".

Once installed it behaves like a native app: its own icon, full-screen (no
address bar), and the app shell still opens with no connection — only live
stock actions need the network.

**If you need it in an app store** (company MDM, internal enterprise store,
or you want push notifications/barcode-scanner hardware access beyond what
a browser allows), the same `frontend/` code can be wrapped with
[Capacitor](https://capacitorjs.com/) into a real Android `.apk`/`.aab` and
iOS `.ipa` with minimal changes — ask if you want that scaffolded too.

## Known gaps / things to verify before going live

- **Passwords**: `utilisateur.mot_passe` is compared in plaintext in the
  original app. The backend supports bcrypt hashes but falls back to
  plaintext for un-migrated rows — plan to hash existing passwords.
- **`commande.statut` codes**: the exact status enum wasn't recoverable from
  the decompiled source, so "open purchase orders" is computed from
  ordered-vs-received quantities instead of the status field. Cross-check
  against your live data if you also want to exclude e.g. cancelled orders.
- **Concurrent stock writes**: BSM/BRM/reception use SQL transactions with
  row locks so two people can't oversell the same part at the same instant —
  worth a load test with your real DB before rollout.
- **No offline mode yet**: the app needs connectivity to your backend for
  every action. If warehouse Wi-Fi is patchy, offline queuing would be a
  good next addition.
- **Multi-warehouse (`magasin`) filtering** is wired into article search but
  not yet surfaced as a picker in the UI — easy to add once you confirm
  whether users work one warehouse at a time or need to switch.

## Extending

The three other stock features from your analysis — DA (purchase requests),
commande creation, and reporting/valorisation — aren't built yet; the route
structure (`backend/src/routes/`) is set up so each is a same-shaped addition
when you're ready.

## Run the backend automatically at boot (Windows)

Right-click `install-autostart.bat` > *Run as administrator*. It creates a scheduled task "GMAO Backend"
that starts the backend when the PC boots (no login needed) and restarts it 5 s after a crash.
Logs: `backend\logs\backend.log`. Remove it with `uninstall-autostart.bat`. Close `start-backend.bat` first
(only one copy can use port 4000).

## Security settings (backend/.env, all optional)

- `JWT_SECRET` - use a long random value (24+ characters); a warning is logged otherwise.
- `LOGIN_MAX_FAILS` (default 5) - wrong passwords per login and client before a 15-minute lock.
- `RATE_LIMIT_PER_MIN` (default 600) - API requests per minute per client.
- `CORS_ORIGIN` - comma separated list of allowed web origins. Default: the Android app only
  (`http://localhost`, `capacitor://localhost`...). Use `*` to allow everything (not recommended).

## Extra app tables (GMAO_APP, run once in SSMS)

`sql/05_di_photos.sql` (DI photos), `sql/06_engin_seuil.sql` (per-engine fuel alert threshold),
`sql/07_user_permissions.sql` (per-user feature permissions), `sql/08_ot_notes.sql` (OT notes and closing requests),
`sql/09_client_ref.sql` (protects against a BSM / DI sent twice by the offline queue),
`sql/10_cuve_controle.sql` (tank checks), `sql/11_app_users.sql` (the app's own users),
`sql/13_maint_log.sql` (who did what for tool check-outs and crew assignment; the app works without it but nothing is logged).

## The app's own users

Only people listed in `GMAO_APP.app_user` can log in to the app, each with his own password (hashed). The desktop
passwords are no longer used by the app.

1. Run `sql/11_app_users.sql`, then create the first administrator (from the `backend` folder):
   `node src/scripts/create-admin.js marwen <password>` (links to the desktop user `marwen` if it exists, else creates a placeholder).
2. Log in, open *Utilisateurs*: **Importer du logiciel** brings people from the desktop database (tick them, or *Tout sélectionner*);
   **Créer un nouveau** adds somebody who is not in the desktop software (a placeholder row with a random password is added to
   `utilisateur` so his id exists everywhere; it cannot be used to open the desktop application).
3. Imported / new users have no password: at the first connection they type their login, leave the password empty, tap
   *Se connecter* and choose their password. 🔑 removes a password (the person chooses a new one at next connection); ✕ deactivates the account
   (the session stops within 5 minutes).

## Strapping module (Feuillard)

A second desktop application ("Gestion de Feuillard", database `feuillard` on the same SQL Server) is integrated step by step.
The backend connects to it with `src/feuillardDb.js` (same login as GMAO unless `FEUILLARD_DB_*` is set in `.env`; the login needs
access to that database). Its structure is never changed: anything the app needs to add goes into `GMAO_APP`.
Step 1 (read only): *Feuillard* tab with Rendement, Déchet, Arrêts and Causes (`/api/feuillard/stats/*`), right `feuillard.stats`
(default: Administrateur, Responsable Méthode, DGA; marwen can grant it to others in 🔐). New roles available when creating users: Chef d'équipe, Qualité.
Step 2 (writing): `sql/12_feuillard_app.sql` (GMAO_APP only: link app user ↔ strapping user, log of who entered what). Receipts, issues, returns, supplier returns (right `feuillard.write`: Administrateur, Responsable Magasin, Magasinier) and production with waste causes and machine stoppages (right `feuillard.production`: Administrateur, Responsable Méthode, Chef d'équipe). Step 3: *Stock* screen (stored stock, metres, days of consumption, and a stock recalculated from the movements; `feuillard.stock_base` = Administrateur may "accept" an existing difference as opening stock; re-run `sql/12_feuillard_app.sql`). Each movement and its stock update are one transaction; only rows are added to the tables the desktop writes. The strapping user recorded on a movement is the one linked in Utilisateurs > 🧱, else the one with the same name as the login.

Step 4 (quality of incoming coils): *Qualité* screen, right `feuillard.qualite` (Administrateur, Responsable Méthode, Responsable Magasin, Magasinier, Qualité). Receipts of a period with their status, then per receipt: coil measurements (poids / épaisseur / largeur checked `min <= value <= max` against the article tolerances, fissure Oui and couleur Mauvais count as non-conform), the final decision (`qual_general`), photos (`photo_qualite`, JPEG shrunk by the phone, 10 maximum) and a PDF report generated by the backend (`src/feuillardPdf.js`, no extra dependency; only baseline JPEG photos are embedded). Unlike the desktop, which deletes and re-inserts the whole sheet at each save, every coil, decision and photo is added, edited or deleted on its own, so two people never overwrite each other. No new table or column; actions are logged in `app_feuillard_log`.

## Permissions per user

Only the owner (`OWNER_LOGINS` in `.env`, default `marwen`) has every right and manages users and rights: he opens *Utilisateurs* > 🔐 next to a user and ticks / unticks every feature. Everybody else, even with the role Administrateur, gets his role's rights plus the exceptions the owner set, and never the user management. Only the exceptions to the role's defaults are stored.

## Maintenance indicators, tools, crew assignment

Three screens that follow the desktop's rules; nothing is added to `GMAO_NGES`.
- **Indicateurs** (Maintenance, right `maintenance.kpi`): MTBF, MTTR, availability, TTR, TBF, λ, µ per equipment / sub-equipment / organe over a period, worst MTBF first. Same formulas as the desktop (`ot_kpi_tous.cs`): closed OT that are not preventive; TBF, MTBF, availability and λ are shown as "-" when the group has a single OT.
- **Outillage** (tab, right `outillage.use`: Administrateur, Responsable Méthode, Responsable Magasin, Magasinier, Technicien): check a tool out to an intervenant and return it, as `Outillage_utilisation_lancement.cs` does (`tab_lancement_affectation` + `outils.statut`). Both statements are one transaction and the tool is taken with a conditional update, so two people cannot take the same tool. Works offline (queued, then refused with the reason if someone else took the tool meanwhile). Dates: today or the last 7 days.
- **Équipe prévue** (in an OT sheet, right `ot.assign`: managers and maintenance roles): add or remove intervenants on the OT's planned lines (`ot_ressources_fonction` / `ot_ordo_intervenant`). Rules of `ot_ordonnancement_employe.cs`: same function and cost type, not deleted, line not full; stricter than the desktop on overlaps (any real overlap with another slot of the person is refused, an adjacent slot is fine). Refused on a closed or cancelled OT. Needs the network. The hourly cost stored is the intervenant's `taux_horaire`.
Run `sql/13_maint_log.sql` once to keep the log of who did what (`app_maint_log`).

## Comparison page for the PC

`http://<backend>:4000/comparaison` opens, in the PC browser, the magasin comparison between what came in (receptions, delivery notes), what was issued (BSM) and returned (BRM), with the "Achetés non utilisés" view, sortable columns, search, **CSV export for Excel** and printing. It is the plain file `backend/public/comparaison.html`, served by the backend.

**No login.** The page asks for no password. To keep the stock data safe it only answers on the **office network** (private addresses 192.168.x.x, 10.x.x.x, 172.16-31.x.x): a request that comes through the Cloudflare tunnel (`https://gmao.ibb.sarl/comparaison`) or from a public address gets "réservée au réseau de l'entreprise". To open it to the internet too (anybody who knows the address could then read these quantities), add `PC_OPEN_PUBLIC=1` to `backend/.env` and restart. The data behind it is quantities per article only, no prices. The phone app still needs its login (`stock.insight`).

### "Dépenses" tab (spendings, with VAT)

The second tab of `/comparaison` gives the magasin spendings month by month, **Général** (per category GASOIL / LUBRIFIANT / PIÈCES, achats and consommation) or **Par famille**, between two dates (quick buttons: this month, this year, last year; year list), on the base Livraisons (BL, default), Commandes or Factures. Amounts can be shown TTC, HT or both, month by month or as one total for the period, and exported to Excel (CSV, one file per choice). Like the quantities tab it needs **no login** and only answers on the **office network** (a request through the Cloudflare tunnel is refused unless `PC_OPEN_PUBLIC=1` is set in `backend/.env`; note that this would then expose spending amounts). Data: `GET /api/pc/depenses?from=&to=&source=&niveau=` (the phone uses `/api/achats/depenses`, which needs the login and the `achats.view` right).

**Feuillard** (strapping): the same tab ends with a FEUILLARD block of **quantities** per month (entrées, sorties production, retours, retours fournisseur; per article in "Par famille"). The strapping database holds no price or VAT, so no amount is given for it and it is not in the money totals. If that database is unreachable the money tables still show.

Speed: the page keeps every answer for 5 minutes, so coming back to a period or view already opened (Général / Par famille, an earlier month) is instant; the other view is fetched in the background. "Actualiser" always asks the server again. TTC / HT and month / total switches never ask the server.

**More on the Dépenses tab.**
- *Ce mois-ci* (top of the tab): spending since the 1st against last month on the same day, last month in full, the average of the 3 previous months and a straight-line projection to month end. The bar turns orange from 80 % and red from 100 % of last month.
- *Comparer deux mois*: any two months (quick buttons: previous month, same month last year), Général or Par famille, difference and %, CSV. For the current month, "à jour égal" compares it with the same first days of the other month.
- *Hausses de prix et gros achats*: articles bought dearer than at their previous delivery (net price, % and extra cost), and delivery lines far above the usual size for their famille (default 3 x the average line of the previous 12 months, at least 5 purchases). Routes: `GET /api/pc/depenses/pace`, `/api/pc/depenses/prix` (office network only; the same routes exist under `/api/achats/...` with login + `achats.view`).
- *Alerts* (the 🔔 bell at the top of the page, plus a pop-up when a new one appears; no push, nothing is stored on the server): the page asks the server every 5 minutes while it is open. Total and each category (GASOIL, LUBRIFIANT, PIÈCES) reaching 80 % then 100 % of last month's TTC purchases, and a "rythme élevé" alert when the projection exceeds 120 % of last month from day 10. An alert is shown as new once per browser (kept in the browser's local storage; clearing it shows them again), and stays in the bell list while the situation lasts. Tune with `SPEND_ALERT_PCT` (default `80,100`), `SPEND_FORECAST_PCT` (120), `SPEND_FORECAST_FROM_DAY` (10).
- *BL facturés / non facturés* (Dépenses tab, base Livraisons): like the desktop's Flux d'achat, every delivery note (BL) is **facturé** (`bon_livraison.statut = 1`, set when the invoice is created in the desktop) or **non facturé** (`statut = 0`), and **Total BL** is their sum. The table opens with a block of those three lines (per month, HT/TTC like the rest); the **BL** selector (Tous / Facturés / Non facturés) filters the purchases below it, the "Ce mois-ci" card and the two-month comparison (`bl=tous|facture|non_facture` on `/api/pc/depenses`, `/depenses/pace`). The invoices base is unchanged (it counts by invoice date).
- *Telegram bot* (`backend/src/telegramBot.js`): follow the OF (ordres de fabrication) and everything mechanical (BSM, sorties magasin, réceptions) from Telegram. Read-only, nothing added to the GMAO database. Create the bot with @BotFather, then in `backend/.env` set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_CHATS` (the chat ids allowed; anyone else only receives "accès non autorisé" and their own chat id, which is how you find yours: write to the bot, then copy the id into the list and restart). BSM mécanique, Sorties magasin and Réceptions have period buttons (aujourd'hui, hier, 7 jours, ce mois) and every new item also arrives as a notification; the OF button lists the OF with status buttons (en cours, en retard, partiellement soldés, soldés, autres états, tous). Everything is done with the menu buttons at the bottom of the chat (no command to type; any message brings the menu back): OF, Résumé du jour, BSM mécanique, Sorties magasin, Réceptions, Résumé du jour, Notifications, Filtre mécanique; each result has period buttons (aujourd'hui, hier, 7 jours, ce mois). Automatic messages every `TELEGRAM_POLL_SEC` (60 s): new mechanical BSM, new mechanical réception, new OF, réception on an OF (with its new état), and a daily summary at `TELEGRAM_DAILY_AT` (17:30, not Sundays); `/notifications` lets each conversation switch every type on or off (BSM, réceptions, BRM, new OF, OF réceptions, OF état changes, daily summary). "Mécanique" = the article has one of the sous-familles listed (exact names, one per line) in `backend/meca-sousfamilles.txt` (edit the file, no restart needed); the "Filtre mécanique" button shows how many articles each name matches and which names match nothing. **Profiles**: each allowed chat follows `meca` (mécanique) or `elec` (électrique & automatique), set with `TELEGRAM_PROFILES=chatId:meca,chatId2:elec` (other chats: `TELEGRAM_DEFAULT_PROFILE`, default meca). The électrique list is `backend/elec-sousfamilles.txt` (same format; empty until filled); an électrique chat sees the buttons worded "élec. & auto.", its own BSM / réceptions / BRM notifications, summaries and filter check; OF messages are the same for everybody. Optional extra rules: `TELEGRAM_MECA_CODES` (middle part of the article code) and `TELEGRAM_MECA_MATCH` (words in famille / sous-famille names). The ids already announced are kept in `backend/telegram-state.json` (git-ignored), so a restart does not repeat anything; on the very first start nothing old is announced. The backend must run under the account that can reach SQL Server (see the gas note) and needs Node 18+ and internet access to api.telegram.org.
- *Lubrifiant and Activités in Dépenses*: the category LUBRIFIANT now holds the articles of the sous-familles Fuel oil, GRAISSE, HUILE and Lubrifiants parc roulant (exact names, list in `ACHAT_LUBRIFIANT_NOMS`) plus the famille(s) of `ACHAT_FAMILLES_LUBRIFIANT`; PIÈCES DE RECHANGE is everything else except GASOIL (fuel linked to the engines). The tab also shows the desktop's "Activités" (sous-traitance, `ds_*` tables: one line per activité, HT only because no VAT is stored, so TTC = HT) and a TOTAL GÉNÉRAL = achats + activités; with the Livraisons base it follows the BL split (non facturés / facturés / total), so it reproduces the desktop's Total row.
- *Tags in the bell*: each alert carries the tab it belongs to: **D** Dépenses (budget, prices, big purchases, year to date, gasoil, supplier dependence), **E/S** Entrées / sorties (BL not invoiced, late orders, bought but never issued, stock build-up), **G** Gaz.
- *Gaz tab* (`/comparaison` → **Gaz**, LAN only, no login): dashboard of the gas counters read from the gas loggers (the `logger_<ip>_<name>.py` scripts that write the Excel files). The server does not parse the Excel files: each logger keeps the same figures in `gas_<PLC>_data.json` next to the Excel and serves them at `http://<logger PC>:8080/api/data`. List the sources in `backend/.env`, comma separated, then restart:
  ```
  GAZ_SOURCES=http://192.168.1.50:8080, http://192.168.1.51:8080, http://192.168.1.52:8080
  # or the logger's shared folder (reads gas_*_data.json in it; a path to the .xlsx or the .json also works):
  # GAZ_SOURCES=\\PC-GAZ\GasLogger\Gas_Four1
  # or the parent folder holding one sub-folder per logger (reads all of them):
  # GAZ_SOURCES=\\10.100.43.77\GasLogger
  ```
  (the account that runs the backend must be able to open that share; use a different `HTTP_PORT` in each logger if several loggers run on the same PC). The server reads every source **every hour at hh:12** (05:12, 06:12, ...; also once at start-up) and keeps the last good answer in memory, so a logger PC that is off shows its last data with an "Injoignable" label. The **Actualiser** button reads again at once (at most every 30 s). The tab shows, for each PLC: total today / this week / this month (from 05:00, like the bot), the shift in progress against the usual for that shift, per-counter figures, the last 48 h per 10 minutes, consumption per shift, last full days, the shift table and a CSV export, plus a total over all counters. The loggers keep 7 days of detail.
- *Gaz alerts* (tag **G**, same bell, nothing pushed): logger PC unreachable (`injoignable`, daily key), no successful PLC reading for `GAZ_STALE_MIN` (60) min, last PLC read failed, last complete shift above the usual of that shift by `GAZ_SHIFT_PCT` (25) % (≥ 3 earlier shifts; ×2 → red), last full day above the usual by `GAZ_DAY_PCT` (20) %, a counter with zero consumption for `GAZ_FLAT_HOURS` (3) h while its average is above zero, and a 10-minute value `GAZ_SPIKE_X` (4) × the usual one in the last 2 h. They are computed from the hourly data, so an alert can lag the event by up to an hour.
- *Other alerts in the bell* (all computed on the fly, same pop-up/seen logic, nothing pushed). Each has a category label in the panel:
  - **Hausse de prix / gros achat**: deliveries of the last `ALERT_LOOKBACK_DAYS` (14) days priced ≥ `ALERT_PRICE_PCT` (10) % above the previous purchase of the article, or a line ≥ `ALERT_BIG_X` (3) × the usual amount for its family (top 5 of each).
  - **Depuis janvier**: year to date above the same period last year (from 30 days into the year).
  - **BL non facturés**: delivery notes still not invoiced (`bon_livraison.statut ≠ 1`) after `ALERT_UNBILLED_DAYS` (30) days; raised again every week while it lasts.
  - **Commandes en retard**: signed orders (statut 1) not fully received after `ALERT_LATE_ORDER_DAYS` (15) days; weekly.
  - **Carburant**: month gasoil consumption above last month / the 3-month average, and engines flagged by the existing fuel analysis over the last `ALERT_FUEL_DAYS` (3) days (the phone push for fuel is unchanged).
  - **Achetés non utilisés**: articles bought `ALERT_UNUSED_DAYS` (30) to `ALERT_UNUSED_MAX_DAYS` (120) days ago and never issued since; weekly.
  - **Le stock se remplit**: purchases month-to-date ≥ `ALERT_BUILDUP_X` (2) × consumption (from day 10). There is no stock-value history in the desktop database, so this approximates stock growth.
  - **Un fournisseur concentre les achats**: one supplier ≥ `ALERT_SUPPLIER_PCT` (60) % of the month's purchases (total and per family, ≥ `ALERT_SUPPLIER_MIN_TTC` (1000) TTC, at least 2 suppliers, from day 10).
  A check that fails (SQL error) is logged and skipped; the others still show.

VAT rules (same as the desktop, `backend_achat.cs`): HT = quantity x unit price HT x (1 - discount/100); TTC = HT x (1 + TVA/100), with TVA from the article (Gestion de stock > Articles, "TVA (%)") for orders and delivery notes, and from the invoice for the Factures base. An article without TVA counts as 0 %. Fuel issues store only the TTC amount (`engin_sortie_carburant.prix_ttc`): HT is derived with the TVA of the fuel article. The phone "Synthèse" (Magasin > Achats) uses the same rules: one basis at a time (TTC by default, switch to HT).

In Chrome / Edge, menu > "Enregistrer et partager" > "Créer un raccourci" (tick "Ouvrir dans une fenêtre") gives it its own icon.

### PC page: brick plant production (`/briqueterie`)

`http://<backend>:4000/briqueterie` shows, in the PC browser, the daily production recap that is typed by hand into the Excel workbook (sheet `Feuil2`): the last day entered (in orange when days are missing since), the month's kiln output, average per day, sales and B12 breakage rate, wagons out per day and per kiln, output and sales month by month (click a month to open it), the breakage rate per half-month (B12 / H16), the month's day-by-day table, and a **Contrôle de saisie** list of what the reading had to correct (a date typed in the wrong month or twice, a column without a date, a kiln figure that cannot be a wagon count, a day not entered).

Set the file in `backend/.env` and restart:

```
RECAP_PRODUCTION_FILE=\\SERVEUR\Production\recap 2026.xlsx
RECAP_PRODUCTION_SHEET=Feuil2
```

The backend reads the workbook where it is and never writes to it; it can stay open in Excel. It is read again only when it has been saved (its date or size changed); the page asks every 2 minutes and on **Actualiser**. A CSV export of the sheet (`;` or `,`) works too. The layout expected is the one of `Feuil2`: one block per month with the dates in a "libellés / date" row from column E, the labelled rows under it (Nature du produit, Total Production wg, Sortie four 1 / 2 wg, Total Sortie fours Wg, Total sortie fours pieces with H16 on the next row, vente en pieces emb / vrac), and the "TOTAL SORTIE FOUR … / taux de casse = x %" lines under the block. Stocks are not read. Like the other PC pages it needs **no login** and only answers on the **office network** (`PC_OPEN_PUBLIC=1` opens it to the tunnel too). Data: `GET /api/pc/briqueterie`.

**Comparaison avec la base GMAO.** Under the month's table, the same days are read from the desktop app's production reports (`prod_rapport_general` with `prod_rapport_fab_produit`, `prod_rapport_four_sortie`, `prod_rapport_four_entre`, `prod_rapport_emb_produit`; the Jour / Soir / Nuit shifts of a day added up, quantities in wagons) and set beside the Excel: production wagons, wagons out of each kiln and in total, with each day marked *identique*, *écart* (half a wagon or more apart, in red), *pas de rapport GMAO* or *absent de l'Excel*. The GMAO kilns are matched to the Excel's "four 1" / "four 2" by the number at the end of their name in `equipement`. Kiln entries and packing (quantity / pallets) are shown from GMAO only, since the Excel has no such rows; sales and breakage rates exist only in the Excel. Read only. Data: `GET /api/pc/briqueterie/gmao?from=&to=` (400 days at most).

## Offline use on the phone

**Reading.** Every screen already opened keeps its last answer on the phone (IndexedDB, up to ~300 screens, wiped at logout)
and is shown again without network, with a bar giving the date of the data. The app also downloads, at login and then at
most every 12 hours (never on mobile data while the data saver is on), a compact **article catalogue**
(`GET /api/offline/catalog`, same rights as the article search) and the lists needed to fill the forms, so the storekeeper
can search articles and prepare documents with no network. The stock shown is the one of the last update.

**Writing.** These actions are kept on the phone when the server cannot be reached and sent automatically, in order, when
it answers again (every request carries a `client_ref`, so a document is never created twice - `sql/09_client_ref.sql`):
BSM, BRM, DA, DI (with photos), note or closing request on an OT, goods receipt, workshop (OF) receipt, tank check,
and the Feuillard entries / issues / returns / supplier returns / production / coil measurements, tool check-out / return (Outillage), and **production reports** (see below). If the server refuses the request
when it is finally sent (for example not enough stock any more) it stays in the queue with the reason (tap the bar).

**Needs the network:** assigning people to an OT's slots (it checks the other OTs), approvals (BSM, BRM, DA), users and rights, editing or deleting something already saved, the daily
PDF reports, server photos, live stock, deleting a report already sent. Home > "Mode hors ligne" lists this and updates the data on demand.

**Production reports offline.** The phone downloads a blank report (`GET /api/production/template`: units, products, measures, chefs, built
by the server in a transaction that is always rolled back) and the 3 latest reports. With no network you can create a report (date + poste;
a report already known for that date and poste is refused), fill the 5 sections, add stoppages (anomalies) and choose chefs. The report stays on the
phone ("Sur le téléphone, pas encore envoyé"); several saves of the same block count as one. When the network is back (or as soon as you leave the report), the app creates
the report, pairs its lines with the ones the server created, and sends each save in order through the normal routes, so tonnage and counters are
calculated by the server exactly as for an online save (tonnages show as "calculés à l'envoi" meanwhile). If the server refuses a value, the report stays in the
waiting list with the reason; correct it in the report and it is sent again. If someone else already created the same date + poste report, your values are
applied to it. A report waiting to be sent survives a logout.

## Know when the backend is down (external monitor)

A stopped backend cannot send a notification itself, so use a free external monitor:

1. Create an account on UptimeRobot (or Better Stack / Freshping) and add an **HTTP(s) monitor**.
2. URL: `https://gmao.ibb.sarl/api/health?deep=1` - answers 200 when the web server and both SQL databases work, 503 when the
   database cannot be reached. Interval: 5 minutes.
3. Add your phone as an alert contact (e-mail and/or the monitor's mobile app) so you are warned within minutes.

`run-backend-loop.bat` (installed by `install-autostart.bat`) already restarts the backend after a crash; this monitor
covers a stopped PC, a lost internet connection or a stopped Cloudflare tunnel.

## Xiaomi phones

See `docs/NOTIFICATIONS_XIAOMI.md` (autostart, battery and lock settings so that notifications arrive).

## Tester une modification avant la production (copie de TEST)

`scripts\test-env.bat` fait une copie du dossier (`...-TEST`, à côté de la production) et la lance sur le **port 4001** avec `STAGING=1` :
lecture seule (toute écriture sur `/api` est refusée sauf la connexion), pas de bot Telegram, pas d'alertes ni de notifications, bandeau rouge « ENVIRONNEMENT DE TEST » sur `/comparaison`.
Elle lit les vraies bases : on voit donc les vrais chiffres, sans rien risquer. La production (port 4000) continue de tourner, le tunnel ne pointe pas vers 4001.

1. Sans patch : `scripts\test-env.bat` (teste le dossier tel qu'il est). Avec un patch reçu : `scripts\test-env.bat C:\chemin\mon.patch` (appliqué seulement dans la copie).
2. Ouvrir `http://localhost:4001/comparaison` (ou `http://IP-DU-PC:4001/comparaison` depuis un autre PC du bureau), vérifier, puis Ctrl+C.
3. Si tout est bon : appliquer le même patch en production (`git am mon.patch`) et redémarrer le backend (port 4000).
