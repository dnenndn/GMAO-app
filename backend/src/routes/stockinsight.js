const express = require('express');
const { sql, getPool } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { can } = require('../features');
const { likeEscape, period } = require('../lib');
const { suggestQty, openDaArticles } = require('../reorder');

// Stock insight - READ ONLY. Quantities for everyone, values (prix_ht) only
// for the roles that may see money.
const router = express.Router();
router.use(requireAuth);
const money = (x) => Math.round(Number(x || 0) * 1000) / 1000;

// Articles at or under their minimum (only where a minimum is defined).
router.get('/sous-minimum', async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().input('d', sql.Bit, false).query(`
      select top 300 a.id, a.code_article, a.designation, a.stock_neuf, a.stock_mini, a.stock_maxi
      from article a
      where a.deleted = @d and a.stock_mini > 0 and a.stock_neuf <= a.stock_mini
      order by (a.stock_neuf - a.stock_mini), a.designation`);
    const open = await openDaArticles(pool, r.recordset.map((a) => a.id));
    // average daily issues (BSM) over the last 90 days -> days of stock left
    const WIN = 90; const avg = new Map();
    if (r.recordset.length) {
      const c = await pool.request().input('days', sql.Int, WIN).query(`
        select ba.id_article, sum(ba.quantite) as qt from bsm_article ba inner join bsm b on ba.id_bsm = b.id
        where b.date_bsm >= dateadd(day, -@days, getdate()) and ba.id_article in (${r.recordset.map((a) => Number(a.id)).join(',')})
        group by ba.id_article`);
      c.recordset.forEach((x) => avg.set(x.id_article, Number(x.qt) / WIN));
    }
    const couverture = (a) => { const v = avg.get(a.id); if (!(v > 0)) return null; return Math.max(0, Math.round(Number(a.stock_neuf) / v)); };
    res.json({ articles: r.recordset.map((a) => ({ couverture_jours: couverture(a), conso_jour: avg.get(a.id) ? Math.round(avg.get(a.id) * 100) / 100 : null, id: a.id, code: (a.code_article || '').trim(), designation: (a.designation || '').trim(),
      stock: Number(a.stock_neuf), mini: Number(a.stock_mini), maxi: Number(a.stock_maxi || 0), rupture: Number(a.stock_neuf) <= 0,
      suggere: suggestQty(a.stock_neuf, a.stock_mini, a.stock_maxi), da_en_cours: open.has(a.id) })) });
  } catch (err) {
    console.error('stock sous-minimum error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Stock with no issue (BSM) for N days.
router.get('/dormant', async (req, res) => {
  const days = Math.min(730, Math.max(30, Number.parseInt(req.query.jours, 10) || 180));
  try {
    const pool = await getPool();
    const r = await pool.request().input('d', sql.Bit, false).input('days', sql.Int, days).query(`
      select top 300 a.id, a.code_article, a.designation, a.stock_neuf, a.prix_ht,
             (select max(b.date_bsm) from bsm_article ba inner join bsm b on ba.id_bsm = b.id where ba.id_article = a.id) as derniere_sortie
      from article a
      where a.deleted = @d and a.stock_neuf > 0
        and not exists (select 1 from bsm_article ba inner join bsm b on ba.id_bsm = b.id
                        where ba.id_article = a.id and b.date_bsm >= dateadd(day, -@days, getdate()))
      order by a.stock_neuf * isnull(a.prix_ht, 0) desc`);
    const money_ok = can(req, 'money.view');
    const articles = r.recordset.map((a) => ({ id: a.id, code: (a.code_article || '').trim(), designation: (a.designation || '').trim(),
      stock: Number(a.stock_neuf), derniere_sortie: a.derniere_sortie ? new Date(a.derniere_sortie).toISOString().slice(0, 10) : null,
      ...(money_ok ? { valeur: money(a.stock_neuf * (a.prix_ht || 0)) } : {}) }));
    res.json({ jours: days, articles, ...(money_ok ? { total: money(articles.reduce((s, a) => s + a.valeur, 0)) } : {}) });
  } catch (err) {
    console.error('stock dormant error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Stock value by family (money roles only).
router.get('/valorisation', async (req, res) => {
  if (!can(req, 'stock.valuation')) return res.status(403).json({ error: "Vous n'avez pas les droits pour cette action." });
  try {
    const pool = await getPool();
    const r = await pool.request().input('d', sql.Bit, false).query(`
      select f.designation as famille, count(*) as nb, sum(a.stock_neuf * isnull(a.prix_ht, 0)) as valeur
      from article a
      inner join tableau_article_sous_famille t on t.id_article = a.id
      inner join sous_famille sf on sf.id = t.id_sous_famille
      inner join famille f on f.id = sf.id_famille
      where a.deleted = @d and a.stock_neuf > 0
      group by f.designation order by valeur desc`);
    const familles = r.recordset.map((x) => ({ famille: (x.famille || '').trim(), articles: x.nb, valeur: money(x.valeur) }));
    res.json({ familles, total: money(familles.reduce((s, x) => s + x.valeur, 0)) });
  } catch (err) {
    console.error('stock valorisation error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Movement history of one article (entries RCP/BRM, issues BSM) - last 100.
// Entered vs issued, per article over a period (quantities only):
//   recu     = good-condition quantity received at the magasin (reception_article.qt_bon_etat) - what raised the stock
//   achete   = quantity on supplier delivery notes (livraison_article), shown beside it, not added to it
//   sorti    = BSM issues (bsm_article)          retourne = BRM returns (brm_article), a separate column
//   solde    = recu + retourne - sorti, worst (most negative) first. Manual stock entries are not counted.
async function comparaison(req, res) {
  const p = period(req, 30);
  if (p.error) return res.status(400).json({ error: p.error });
  const LIMIT = 500; const search = String(req.query.search || '').trim();
  // mode=non_utilises: bought / received in the period and NOT issued since (issues counted from the period start up to today)
  const unused = req.query.mode === 'non_utilises';
  try {
    const pool = await getPool();
    const r = await pool.request().input('from', sql.Date, p.from).input('to', sql.Date, p.to).input('until', sql.Date, unused ? new Date() : p.to).input('d', sql.Bit, false)
      .input('s', sql.NVarChar, search ? `%${likeEscape(search)}%` : null).query(`
      select top ${LIMIT + 1} a.id, a.code_article, a.designation, a.stock_neuf,
             isnull(rc.qt, 0) as recu, isnull(bl.qt, 0) as achete, isnull(so.qt, 0) as sorti, isnull(rt.qt, 0) as retourne
      from article a
      left join (select ra.id_article, sum(ra.qt_bon_etat) as qt from reception_article ra inner join reception r on ra.id_reception = r.id
                 where isnull(r.date_reel, r.date_reception) between @from and @to group by ra.id_article) rc on rc.id_article = a.id
      left join (select la.id_article, sum(la.qt) as qt from livraison_article la inner join bon_livraison b on la.id_livraison = b.id
                 where b.date_reel between @from and @to group by la.id_article) bl on bl.id_article = a.id
      left join (select ba.id_article, sum(ba.quantite) as qt from bsm_article ba inner join bsm b on ba.id_bsm = b.id
                 where b.date_bsm between @from and @until group by ba.id_article) so on so.id_article = a.id
      left join (select ba.id_article, sum(ba.quantite) as qt from brm_article ba inner join brm b on ba.id_brm = b.id
                 where b.date_retour between @from and @to group by ba.id_article) rt on rt.id_article = a.id
      where a.deleted = @d and ${unused ? '(rc.qt > 0 or bl.qt > 0) and isnull(so.qt, 0) = 0' : '(rc.qt is not null or bl.qt is not null or so.qt is not null or rt.qt is not null)'}
        and (@s is null or a.code_article like @s escape '\\' or a.designation like @s escape '\\')
      order by ${unused ? 'isnull(rc.qt, 0) + isnull(bl.qt, 0) desc' : '(isnull(rc.qt, 0) + isnull(rt.qt, 0) - isnull(so.qt, 0))'}, a.designation`);
    const n = (v) => Math.round(Number(v || 0) * 100) / 100;
    const tronque = r.recordset.length > LIMIT;
    const rows = r.recordset.slice(0, LIMIT).map((x) => ({ id: x.id, code: (x.code_article || '').trim(), designation: (x.designation || '').trim(), stock: n(x.stock_neuf),
      recu: n(x.recu), achete: n(x.achete), sorti: n(x.sorti), retourne: n(x.retourne), solde: n(Number(x.recu) + Number(x.retourne) - Number(x.sorti)) }));
    if (!unused) rows.sort((a, b) => a.solde - b.solde || a.designation.localeCompare(b.designation));
    const totaux = rows.reduce((t, x) => ({ recu: n(t.recu + x.recu), achete: n(t.achete + x.achete), sorti: n(t.sorti + x.sorti), retourne: n(t.retourne + x.retourne), solde: n(t.solde + x.solde) }), { recu: 0, achete: 0, sorti: 0, retourne: 0, solde: 0 });
    res.json({ from: p.from.toISOString().slice(0, 10), to: p.to.toISOString().slice(0, 10), rows, totaux, tronque, mode: unused ? 'non_utilises' : 'tous' });
  } catch (err) {
    console.error('stock comparaison error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
}
router.get('/comparaison', comparaison);

router.get('/mouvements/:id', async (req, res) => {
  const id = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Article invalide.' });
  try {
    const pool = await getPool();
    const r = await pool.request().input('i', sql.Int, id).query(`
      select top 100 * from (
        select b.date_bsm as date, 'Sortie' as type, ba.quantite as qt from bsm_article ba inner join bsm b on ba.id_bsm = b.id where ba.id_article = @i and ba.quantite <> 0
        union all
        select bl.date_reel, 'Entrée', la.qt from livraison_article la inner join bon_livraison bl on la.id_livraison = bl.id where la.id_article = @i and la.qt <> 0
      ) m order by date desc`);
    res.json({ mouvements: r.recordset.map((m) => ({ date: m.date ? new Date(m.date).toISOString().slice(0, 10) : null, type: m.type, quantite: Number(m.qt) })) });
  } catch (err) {
    console.error('stock mouvements error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

module.exports = router;
module.exports.comparaison = comparaison;   // also served without login on the office network (see server.js, /api/pc/comparaison)
