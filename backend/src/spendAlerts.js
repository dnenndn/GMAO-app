// Alerts for the PC page bell (nothing is pushed or stored): computed on the fly from the desktop data.
// Each check is independent: one that fails (log line) does not hide the others.
const { sql } = require('./db');
const spend = require('./spend');

const A = () => require('./routes/achats');
const num = (n, d) => { const v = Number(process.env[n]); return Number.isFinite(v) && process.env[n] !== '' && process.env[n] != null ? v : d; };
const LOOKBACK = () => num('ALERT_LOOKBACK_DAYS', 14);            // price rises / big purchases: deliveries of the last N days
const PRICE_PCT = () => num('ALERT_PRICE_PCT', 10);
const BIG_X = () => num('ALERT_BIG_X', 3);
const UNBILLED_DAYS = () => num('ALERT_UNBILLED_DAYS', 30);
const LATE_DAYS = () => num('ALERT_LATE_ORDER_DAYS', 15);
const UNUSED_MIN = () => num('ALERT_UNUSED_DAYS', 30);
const UNUSED_MAX = () => num('ALERT_UNUSED_MAX_DAYS', 120);
const SUPPLIER_PCT = () => num('ALERT_SUPPLIER_PCT', 60);
const SUPPLIER_MIN = () => num('ALERT_SUPPLIER_MIN_TTC', 1000);
const BUILDUP_X = () => num('ALERT_BUILDUP_X', 2);
const FROM_DAY = () => num('SPEND_FORECAST_FROM_DAY', 10);
const FORECAST = () => num('SPEND_FORECAST_PCT', 120);

const iso = (d) => d.toISOString().slice(0, 10);
const utc = (y, m, d) => new Date(Date.UTC(y, m, d));
const fr = (x) => Math.round(Number(x || 0)).toLocaleString('fr-FR');
const dfr = (d) => iso(new Date(d)).split('-').reverse().join('/');
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const weekKey = (d) => { const t = new Date(d); t.setUTCHours(0, 0, 0, 0); t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7)); const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1)); return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - y0) / 86400000 + 1) / 7)).padStart(2, '0')}`; };
// which tab of the page an alert belongs to (shown as a tag in the bell): D = Dépenses, E/S = Entrées / sorties, G = Gaz
const SRC = { budget: 'D', price: 'D', big: 'D', ytd: 'D', supplier: 'D', fuel: 'D', unbilled: 'E/S', late: 'E/S', unused: 'E/S', stock: 'E/S', gaz: 'G' };
const al = (cat, key, severity, title, body) => ({ cat, key, severity, title, body });

// 1 + 2: same article bought dearer than last time, and deliveries far above the usual size (last N days)
async function priceAndBig(pool, now) {
  const to = utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()), from = addDays(to, -LOOKBACK());
  const w = await spend.priceWatch(pool, from, to, PRICE_PCT(), BIG_X());
  const out = [];
  w.rises.slice(0, 5).forEach((r) => out.push(al('price', `price|${r.id}`, r.pct >= 25 ? 'high' : 'warn', `Prix en hausse : ${r.article}`,
    `${r.code} · ${r.article} acheté ${r.prix.toLocaleString('fr-FR')} HT le ${dfr(r.date)} contre ${r.prev_prix.toLocaleString('fr-FR')} le ${dfr(r.prev_date)} (+${Math.round(r.pct)} %), surcoût ${fr(r.extra_ht)} HT${r.fournisseur ? ' · ' + r.fournisseur : ''}.`)));
  if (w.rises.length > 5) out.push(al('price', `price|more|${iso(to)}|${w.rises.length}`, 'warn', `${w.rises.length - 5} autre(s) hausse(s) de prix`, `Voir l'onglet « Hausses de prix et gros achats » (${LOOKBACK()} derniers jours).`));
  w.big.slice(0, 5).forEach((r) => out.push(al('big', `big|${r.id}`, r.times >= 6 ? 'high' : 'warn', `Gros achat : ${r.article}`,
    `${r.code} · ${r.article} le ${dfr(r.date)} : ${fr(r.ht)} HT, soit ${r.times.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} fois l'achat habituel de la famille ${r.famille}${r.fournisseur ? ' · ' + r.fournisseur : ''}.`)));
  return out;
}

// 3: year to date against the same period last year and against the whole of last year
async function yearToDate(pool, now) {
  const y = now.getUTCFullYear(), today = utc(y, now.getUTCMonth(), now.getUTCDate());
  if ((today - utc(y, 0, 1)) / 86400000 < 30) return [];
  const sameTo = utc(y - 1, now.getUTCMonth(), Math.min(now.getUTCDate(), new Date(Date.UTC(y - 1, now.getUTCMonth() + 1, 0)).getUTCDate()));
  const q = (from, to) => A().depensesData(pool, { from, to, source: 'livraisons', niveau: 'general' }, false).then((d) => d.totaux[0].ttc.reduce((a, b) => a + b, 0));
  const [cur, same, full] = await Promise.all([q(utc(y, 0, 1), today), q(utc(y - 1, 0, 1), sameTo), q(utc(y - 1, 0, 1), utc(y - 1, 11, 31))]);
  const out = [];
  if (full > 0 && cur >= full) out.push(al('ytd', `${y}|ytd|full`, 'high', `Achats ${y} : toute l'année ${y - 1} déjà dépassée`, `Achats TTC depuis le 1er janvier : ${fr(cur)}, contre ${fr(full)} sur toute l'année ${y - 1}.`));
  else if (same > 0 && cur >= same) out.push(al('ytd', `${y}|ytd|same`, 'warn', `Achats ${y} : au-dessus de ${y - 1} à la même date`, `Achats TTC depuis le 1er janvier : ${fr(cur)}, contre ${fr(same)} à la même date en ${y - 1} (+${Math.round((cur / same - 1) * 100)} %).`));
  return out;
}

// 4: delivery notes received long ago and still not invoiced
async function unbilled(pool, now) {
  const r = (await pool.request().input('n', sql.Int, UNBILLED_DAYS()).query(`
    select count(*) as n, sum(t.ht) as ht, min(t.date_reel) as oldest from (
      select bl.id, bl.date_reel, sum(la.qt * la.prix_ht * (1 - isnull(la.remise, 0) / 100.0)) as ht
      from bon_livraison bl inner join livraison_article la on la.id_livraison = bl.id
      where isnull(bl.statut, 0) <> 1 and bl.date_reel <= dateadd(day, -@n, cast(getdate() as date)) and bl.date_reel >= dateadd(day, -730, cast(getdate() as date))
      group by bl.id, bl.date_reel having sum(la.qt * la.prix_ht) > 0) t`)).recordset[0];
  if (!r || !r.n) return [];
  return [al('unbilled', `unbilled|${weekKey(now)}`, 'warn', `${r.n} bon(s) de livraison sans facture`, `${r.n} BL reçus depuis plus de ${UNBILLED_DAYS()} jours ne sont pas facturés : ${fr(r.ht)} HT au total, le plus ancien du ${dfr(r.oldest)}.`)];
}

// 5: orders signed long ago and not (fully) received
async function lateOrders(pool, now) {
  const rows = (await pool.request().input('n', sql.Int, LATE_DAYS()).query(`
    select top 50 c.id, c.n_commande, c.date_signature, fo.nom as fournisseur, sum(ca.qt_commande) as cmd,
           sum(case when isnull(rx.qt, 0) > ca.qt_commande then ca.qt_commande else isnull(rx.qt, 0) end) as recu
    from commande c inner join commande_article ca on ca.id_commande = c.id inner join da_article da on da.id = ca.id_da_article
    outer apply (select sum(ra.qt_bon_etat) as qt from reception_commande rc inner join reception_article ra on ra.id_reception = rc.id_reception
                 where rc.id_commande = c.id and ra.id_article = da.id_article) rx
    left join fournisseur fo on fo.id = c.id_fournisseur
    where c.statut = 1 and c.date_signature <= dateadd(day, -@n, cast(getdate() as date)) and c.date_signature >= dateadd(day, -365, cast(getdate() as date))
    group by c.id, c.n_commande, c.date_signature, fo.nom
    having sum(case when isnull(rx.qt, 0) > ca.qt_commande then ca.qt_commande else isnull(rx.qt, 0) end) < sum(ca.qt_commande)
    order by c.date_signature`)).recordset;
  if (!rows.length) return [];
  const none = rows.filter((x) => Number(x.recu) <= 0).length;
  const list = rows.slice(0, 3).map((x) => `${(x.n_commande || '#' + x.id).toString().trim()} (${x.fournisseur ? x.fournisseur.trim() + ', ' : ''}${dfr(x.date_signature)})`).join(' · ');
  return [al('late', `late|${weekKey(now)}`, none ? 'high' : 'warn', `${rows.length} commande(s) en retard de livraison`,
    `${rows.length} commande(s) en cours signées depuis plus de ${LATE_DAYS()} jours ne sont pas entièrement livrées (${none} sans aucune réception). Les plus anciennes : ${list}.`)];
}

// 6: fuel consumed this month above the usual, and engines flagged by the fuel analysis in the last days
async function fuel(pool, now, p) {
  const out = [];
  const g = (p.conso || []).find((x) => x.key === 'gasoil_conso');
  if (g && g.prev_full.ttc > 0) {
    const ratio = g.mtd.ttc / g.prev_full.ttc * 100;
    if (ratio >= 100) out.push(al('fuel', `${p.month}|fuelmonth|100`, 'high', `Gasoil consommé : ${p.prev_month_name} déjà égalé`, `Consommation gasoil TTC de ${p.month_name} : ${fr(g.mtd.ttc)} au jour ${p.day}/${p.days_in_month}, soit ${Math.round(ratio)} % de ${p.prev_month_name} (${fr(g.prev_full.ttc)}).`));
    else if (p.day >= FROM_DAY() && g.projection.ttc >= g.avg3.ttc * FORECAST() / 100 && g.avg3.ttc > 0) out.push(al('fuel', `${p.month}|fuelmonth|pace`, 'warn', 'Gasoil : consommation au-dessus de l\'habitude', `Au rythme actuel, le gasoil consommé en ${p.month_name} atteindrait ${fr(g.projection.ttc)} TTC, contre ${fr(g.avg3.ttc)} en moyenne sur les 3 mois précédents.`));
  }
  const { loadSorties } = require('./routes/carburant'); const { analyseAll, describe } = require('./fuelAnalysis'); const { loadFuelSettings } = require('./fuelSettings');
  const today = utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const rows = await loadSorties(pool, addDays(today, -180), today); const since = iso(addDays(today, -num('ALERT_FUEL_DAYS', 3)));
  const flagged = [...analyseAll(rows, { perEngine: await loadFuelSettings() }).values()].flatMap((l) => l.filter((x) => x.alertes.length && iso(new Date(x.date)) >= since)).sort((a, b) => b.id - a.id);
  flagged.slice(0, 5).forEach((x) => out.push(al('fuel', `fuelengine|${x.id}`, 'warn', 'Consommation gasoil anormale', `${`${(x.engin || '').trim()} ${(x.matricule || '').trim()}`.trim()} : ${describe(x)} le ${dfr(x.date)}.`)));
  if (flagged.length > 5) out.push(al('fuel', `fuelengine|more|${iso(today)}|${flagged.length}`, 'warn', `${flagged.length - 5} autre(s) plein(s) anormaux`, 'Voir l\'écran Carburant de l\'application pour la liste complète.'));
  return out;
}

// 7: bought a while ago and never issued from the magasin since
async function unused(pool, now) {
  const rows = (await pool.request().input('a', sql.Int, UNUSED_MIN()).input('b', sql.Int, UNUSED_MAX()).query(`
    select top 200 a.id, a.code_article, a.designation, sum(la.qt) as qt, sum(la.qt * la.prix_ht * (1 - isnull(la.remise, 0) / 100.0)) as ht, min(bl.date_reel) as first_date
    from bon_livraison bl inner join livraison_article la on la.id_livraison = bl.id inner join article a on a.id = la.id_article
    where a.deleted = 0 and la.qt > 0 and bl.date_reel between dateadd(day, -@b, cast(getdate() as date)) and dateadd(day, -@a, cast(getdate() as date))
      and not exists (select 1 from bsm_article ba inner join bsm b on b.id = ba.id_bsm where ba.id_article = a.id and b.date_bsm >= dateadd(day, -@b, cast(getdate() as date)))
    group by a.id, a.code_article, a.designation order by sum(la.qt * la.prix_ht) desc`)).recordset;
  if (!rows.length) return [];
  const total = rows.reduce((t, x) => t + Number(x.ht || 0), 0); const top = rows.slice(0, 3).map((x) => `${(x.code_article || '').trim()} ${(x.designation || '').trim()} (${fr(x.ht)} HT)`).join(' · ');
  return [al('unused', `unused|${weekKey(now)}`, 'warn', `${rows.length} article(s) achetés jamais sortis`, `${rows.length} article(s) livrés il y a plus de ${UNUSED_MIN()} jours n'ont eu aucune sortie du magasin depuis : ${fr(total)} HT immobilisés. Les plus chers : ${top}.`)];
}

// 8: the month's purchases far above what was consumed
function buildUp(p) {
  const a = p.scopes[0], c = p.conso && p.conso.find((x) => x.key === 'conso_total');
  if (!a || !c || p.day < FROM_DAY() || !(c.mtd.ttc > 0)) return [];
  const x = a.mtd.ttc / c.mtd.ttc;
  return x >= BUILDUP_X() ? [al('stock', `${p.month}|buildup`, 'warn', 'Le stock se remplit', `Achats TTC de ${p.month_name} : ${fr(a.mtd.ttc)}, pour ${fr(c.mtd.ttc)} consommés (× ${x.toLocaleString('fr-FR', { maximumFractionDigits: 1 })}). La valeur du stock augmente.`)] : [];
}

// 9: one supplier takes most of the month's purchases (overall or in a category)
async function supplierShare(pool, now, p) {
  if (p.day < FROM_DAY()) return [];
  const { categoryOf, CATS } = A().synth; const { FAM_OF } = A().insightsSql;
  const from = utc(now.getUTCFullYear(), now.getUTCMonth(), 1), to = utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const rows = (await pool.request().input('d1', sql.Date, from).input('d2', sql.Date, to).query(`
    select isnull(fo.nom, '(Fournisseur inconnu)') as fournisseur, f.designation as famille, case when fu.id_carburant is null then 0 else 1 end as fuel,
           sum(la.qt * la.prix_ht * (1 - isnull(la.remise, 0) / 100.0) * (1 + isnull(a.tva, 0) / 100.0)) as ttc
    from bon_livraison bl inner join livraison_article la on la.id_livraison = bl.id inner join article a on a.id = la.id_article ${FAM_OF}
    outer apply (select top 1 c.id_fournisseur from reception_commande rc inner join commande c on rc.id_commande = c.id where rc.id_reception = bl.id_reception) rcf
    left join fournisseur fo on fo.id = rcf.id_fournisseur
    where bl.date_reel between @d1 and @d2 group by fo.nom, f.designation, case when fu.id_carburant is null then 0 else 1 end`)).recordset;
  const scopes = new Map([['total', new Map()]]); for (const [k] of CATS) scopes.set(k, new Map());
  for (const r of rows) { const c = categoryOf({ famille: r.famille, fuel: r.fuel }); const v = Number(r.ttc || 0); const add = (m) => m.set(r.fournisseur.trim(), (m.get(r.fournisseur.trim()) || 0) + v); add(scopes.get('total')); if (c) add(scopes.get(c)); }
  const out = [];
  for (const [k, m] of scopes) {
    const total = [...m.values()].reduce((a, b) => a + b, 0); if (m.size < 2 || total < SUPPLIER_MIN()) continue;
    const [name, v] = [...m.entries()].sort((a, b) => b[1] - a[1])[0]; const share = v / total * 100; if (share < SUPPLIER_PCT()) continue;
    const label = k === 'total' ? 'des achats' : `des achats ${(CATS.find((c) => c[0] === k) || [0, k])[1].toLowerCase()}`;
    out.push(al('supplier', `${p.month}|supplier|${k}|${name}`, 'warn', `Un fournisseur concentre les achats`, `${name} représente ${Math.round(share)} % ${label} de ${p.month_name} (${fr(v)} TTC sur ${fr(total)}, ${m.size} fournisseurs).`));
  }
  return out;
}

async function allAlerts(pool, now = new Date()) {
  let pErr = null; const p = await spend.pace(pool, now, 'livraisons').catch((e) => { pErr = e; return null; });   // the gas check needs no database
  const needP = (f) => async () => { if (!p) throw pErr; return f(); };
  const checks = [['budget', needP(() => p.alerts)], ['price', () => priceAndBig(pool, now)], ['ytd', () => yearToDate(pool, now)], ['unbilled', () => unbilled(pool, now)], ['late', () => lateOrders(pool, now)],
    ['fuel', needP(() => fuel(pool, now, p))], ['unused', () => unused(pool, now)], ['stock', needP(() => buildUp(p))], ['supplier', needP(() => supplierShare(pool, now, p))], ['gaz', () => require('./gaz').alerts(new Date())]];
  const done = await Promise.allSettled(checks.map(([, f]) => Promise.resolve().then(f)));
  const alerts = []; const failed = [];
  done.forEach((r, i) => { if (r.status === 'fulfilled') alerts.push(...r.value.map((x) => ({ cat: checks[i][0], src: SRC[checks[i][0]] || 'D', ...x }))); else { failed.push(checks[i][0]); console.error(`alerts ${checks[i][0]} check failed:`, r.reason && r.reason.message); } });
  const rank = { high: 0, warn: 1 };
  alerts.sort((a, b) => rank[a.severity] - rank[b.severity]);
  const mn = p ? p.month_name : now.toLocaleDateString('fr-FR', { month: 'long', timeZone: 'UTC' });
  return { month: p ? p.month : iso(now).slice(0, 7), month_name: mn, alerts, failed };
}

module.exports = { allAlerts, buildUp };
