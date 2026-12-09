// Spending insights for the Dépenses page and the spending alerts (achats = deliveries, TTC unless said otherwise).
const { sql, getPool } = require('./db');
const { getAppPool } = require('./appDb');
const { notifyRoles } = require('./push');
const { MONEY_ROLES } = require('./roles');

const A = () => require('./routes/achats');            // loaded late: achats.js does not load this file
const iso = (d) => d.toISOString().slice(0, 10);
const r3 = (x) => Math.round(Number(x || 0) * 1000) / 1000;
const utc = (y, m, d) => new Date(Date.UTC(y, m, d));
const daysIn = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
const fr = (x) => Math.round(Number(x || 0)).toLocaleString('fr-FR');
const MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const R_SPEND = (process.env.SPEND_ALERT_ROLES || '').split(',').map((s) => s.trim()).filter(Boolean);
const LEVELS = (process.env.SPEND_ALERT_PCT || '80,100').split(',').map(Number).filter((n) => n > 0).sort((a, b) => a - b);
const FORECAST_PCT = Number(process.env.SPEND_FORECAST_PCT || 120), FORECAST_FROM_DAY = Number(process.env.SPEND_FORECAST_FROM_DAY || 10);

// Spending so far this month against last month (same day, and the whole month), the 3 previous months and a straight-line projection.
async function pace(pool, now = new Date(), source = 'livraisons') {
  const y = now.getUTCFullYear(), m = now.getUTCMonth(), day = now.getUTCDate(), dim = daysIn(y, m);
  const today = utc(y, m, day), first3 = utc(y, m - 3, 1);
  const pm = utc(y, m - 1, 1), pdim = daysIn(pm.getUTCFullYear(), pm.getUTCMonth()), prevSameTo = utc(pm.getUTCFullYear(), pm.getUTCMonth(), Math.min(day, pdim));
  const [wide, same] = await Promise.all([
    A().depensesData(pool, { from: first3, to: today, source, niveau: 'general' }, false),
    A().depensesData(pool, { from: pm, to: prevSameTo, source, niveau: 'general' }, false)]);
  const n = wide.months.length;                       // 4: three full months then this month so far
  const scope = (key, label, w, s) => {
    const at = (arr, i) => ({ ht: r3(arr.ht[i]), ttc: r3(arr.ttc[i]) });
    const avg = (k) => r3([n - 4, n - 3, n - 2].reduce((t, i) => t + w[k][i], 0) / 3);
    const mtd = at(w, n - 1);
    return { key, label, mtd, prev_same: { ht: r3(s.ht[0]), ttc: r3(s.ttc[0]) }, prev_full: at(w, n - 2), avg3: { ht: avg('ht'), ttc: avg('ttc') },
      projection: { ht: r3(mtd.ht / day * dim), ttc: r3(mtd.ttc / day * dim) } };
  };
  const row = (d, k) => d.rows.find((x) => x.key === `${k}:achat`);
  const scopes = [scope('total', 'TOTAL ACHATS', wide.totaux[0], same.totaux[0])];
  for (const [k, label] of A().insightsSql.CATS) scopes.push(scope(k, label, row(wide, k), row(same, k)));
  return { month: `${y}-${String(m + 1).padStart(2, '0')}`, month_name: MONTHS_FR[m], prev_month_name: MONTHS_FR[pm.getUTCMonth()], day, days_in_month: dim, source, scopes };
}

// Same article bought dearer than last time, and purchases far above the usual size for their famille.
async function priceWatch(pool, from, to, minPct = 5, bigX = 3) {
  const { FAM_OF } = A().insightsSql;
  const sup = `outer apply (select top 1 c.id_fournisseur from reception_commande rc inner join commande c on rc.id_commande = c.id where rc.id_reception = bl.id_reception) rcf
               left join fournisseur fo on fo.id = rcf.id_fournisseur`;
  const net = '(la.prix_ht * (1 - isnull(la.remise, 0) / 100.0))';
  const rq = () => pool.request().input('d1', sql.Date, from).input('d2', sql.Date, to).input('pct', sql.Float, minPct).input('k', sql.Float, bigX);
  const [up, big] = await Promise.all([rq().query(`
    select top 300 la.id_article, a.code_article, a.designation, f.designation as famille, fo.nom as fournisseur, bl.date_reel, la.qt, ${net} as prix, pv.prix as prev_prix, pv.date_reel as prev_date, isnull(a.tva, 0) as tva
    from bon_livraison bl inner join livraison_article la on la.id_livraison = bl.id inner join article a on a.id = la.id_article ${FAM_OF} ${sup}
    outer apply (select top 1 l2.prix_ht * (1 - isnull(l2.remise, 0) / 100.0) as prix, b2.date_reel from livraison_article l2 inner join bon_livraison b2 on b2.id = l2.id_livraison
                 where l2.id_article = la.id_article and l2.prix_ht > 0 and (b2.date_reel < bl.date_reel or (b2.date_reel = bl.date_reel and l2.id < la.id)) order by b2.date_reel desc, l2.id desc) pv
    where bl.date_reel between @d1 and @d2 and la.prix_ht > 0 and la.qt > 0 and pv.prix > 0 and ${net} >= pv.prix * (1 + @pct / 100.0)
    order by (${net} - pv.prix) * la.qt desc`),
  rq().query(`
    with L as (select la.id, a.code_article, a.designation, f.id as fid, f.designation as famille, fo.nom as fournisseur, bl.date_reel, la.qt, la.qt * ${net} as tot, isnull(a.tva, 0) as tva
               from bon_livraison bl inner join livraison_article la on la.id_livraison = bl.id inner join article a on a.id = la.id_article ${FAM_OF} ${sup}
               where bl.date_reel between dateadd(day, -365, @d1) and @d2 and la.qt > 0 and la.prix_ht > 0),
         B as (select fid, avg(tot) as moy from L where date_reel < @d1 group by fid having count(*) >= 5)
    select top 100 L.code_article, L.designation, L.famille, L.fournisseur, L.date_reel, L.qt, L.tot, L.tva, B.moy
    from L inner join B on B.fid = L.fid or (B.fid is null and L.fid is null) where L.date_reel >= @d1 and L.tot >= @k * B.moy order by L.tot / B.moy desc`)]);
  const d = (x) => (x ? iso(new Date(x)) : null);
  return {
    from: iso(from), to: iso(to), min_pct: minPct, big_x: bigX,
    rises: up.recordset.map((x) => ({ code: x.code_article, article: x.designation, famille: x.famille || '(Sans famille)', fournisseur: x.fournisseur || '', date: d(x.date_reel), prev_date: d(x.prev_date), qte: r3(x.qt),
      prix: r3(x.prix), prev_prix: r3(x.prev_prix), pct: r3((x.prix / x.prev_prix - 1) * 100), extra_ht: r3((x.prix - x.prev_prix) * x.qt), extra_ttc: r3((x.prix - x.prev_prix) * x.qt * (1 + x.tva / 100)) })),
    big: big.recordset.map((x) => ({ code: x.code_article, article: x.designation, famille: x.famille || '(Sans famille)', fournisseur: x.fournisseur || '', date: d(x.date_reel), qte: r3(x.qt),
      ht: r3(x.tot), ttc: r3(x.tot * (1 + x.tva / 100)), usual_ht: r3(x.moy), times: r3(x.tot / x.moy) })),
  };
}

async function alreadySent(type, key) {
  const p = await getAppPool();
  return (await p.request().input('t', sql.NVarChar, type).input('k', sql.Int, key).query('select 1 as x from app_notification_log where type = @t and id_ref = @k')).recordset.length > 0;
}

// Alerts: this month's spending reaches 80 % then 100 % of last month's (overall and per category), or the pace points well above it.
// One alert per month, scope and level (nothing is sent twice, and a level already passed is not announced after a higher one).
async function checkSpendAlerts(now = new Date(), pool = null) {
  pool = pool || await getPool();
  const p = await pace(pool, now);
  const roles = R_SPEND.length ? R_SPEND : MONEY_ROLES; const ym = Number(p.month.replace('-', ''));
  let sent = 0;
  for (const [i, sc] of p.scopes.entries()) {
    const prev = sc.prev_full.ttc; if (!(prev > 0)) continue;
    const ratio = sc.mtd.ttc / prev * 100;
    const reached = LEVELS.filter((l) => ratio >= l).pop();
    const where = sc.key === 'total' ? 'Achats' : `Achats ${sc.label.toLowerCase()}`;
    if (reached) {
      const key = ym * 100 + i * 10 + (LEVELS.indexOf(reached) + 1);
      if (!(await alreadySent('spend_alert', key))) {
        await notifyRoles(roles, { type: 'spend_alert', idRef: key, title: reached >= 100 ? `Dépenses : ${p.prev_month_name} déjà égalé` : `Dépenses : ${reached} % de ${p.prev_month_name}`,
          body: `${where} TTC de ${p.month_name} : ${fr(sc.mtd.ttc)} au jour ${p.day}/${p.days_in_month}, soit ${Math.round(ratio)} % de ${p.prev_month_name} (${fr(prev)}).` });
        sent++;
      }
    } else if (sc.key === 'total' && p.day >= FORECAST_FROM_DAY && sc.projection.ttc >= prev * FORECAST_PCT / 100) {
      const key = ym * 100 + i * 10 + 9;
      if (!(await alreadySent('spend_forecast', key))) {
        await notifyRoles(roles, { type: 'spend_forecast', idRef: key, title: 'Dépenses : rythme élevé',
          body: `Au rythme actuel, les achats TTC de ${p.month_name} atteindraient ${fr(sc.projection.ttc)} (${Math.round(sc.projection.ttc / prev * 100)} % de ${p.prev_month_name}, ${fr(prev)}). Déjà ${fr(sc.mtd.ttc)} au jour ${p.day}.` });
        sent++;
      }
    }
  }
  return sent;
}

module.exports = { pace, priceWatch, checkSpendAlerts };
