const { sql, getPool } = require('./db');
const { tonnageWagon } = require('./routes/production')._test;

// The same days as the hand-filled recap (recapProduction.js), read from the
// production reports of the GMAO desktop app (prod_rapport_*), for the
// "Comparaison avec la base GMAO" part of the /briqueterie PC page.
//
// A desktop report is one (date, poste); the shifts of a day are added up here.
// Quantities are wagons (the desktop's tonnage = weight x tonnageWagon x quantité,
// tonnageWagon being pieces per wagon / 1e6), so pieces = wagons x tonnageWagon x 1e6.
// Read only.

const MAX_SPAN_DAYS = 400;

const iso = (d) => d.toISOString().slice(0, 10);
function parseDate(v) {
  const s = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  return Number.isNaN(d.getTime()) || iso(d) !== s ? null : d;
}

const piecesPerWagon = (designation) => Math.round(tonnageWagon(designation) * 1e6);

// One query per section: wagons per day, unit and product, lines left at 0 skipped.
const perUnitSql = (table) => `
  select convert(varchar(10), r.date_rapport, 23) as jour, e.designation as unite, b.designation as produit,
         sum(x.quantite) as wagons
  from prod_rapport_general r
  join ${table} x on x.id_rapport = r.id
  join equipement e on e.id = x.id_unite
  join prod_type_brique b on b.id = x.id_produit
  where r.date_rapport between cast(@a as date) and cast(@b as date) and x.quantite <> 0
  group by r.date_rapport, e.designation, b.designation`;

const SQL = {
  postes: `
    select distinct convert(varchar(10), date_rapport, 23) as jour, poste
    from prod_rapport_general
    where date_rapport between cast(@a as date) and cast(@b as date)`,
  sortie: perUnitSql('prod_rapport_four_sortie'),
  entree: perUnitSql('prod_rapport_four_entre'),
  fab: perUnitSql('prod_rapport_fab_produit'),
  emb: `
    select convert(varchar(10), r.date_rapport, 23) as jour, b.designation as produit,
           sum(x.quantite) as quantite, sum(isnull(x.nbr_pallette, 0)) as palettes
    from prod_rapport_general r
    join prod_rapport_emb_produit x on x.id_rapport = r.id
    join prod_type_brique b on b.id = x.id_produit
    where r.date_rapport between cast(@a as date) and cast(@b as date) and (x.quantite <> 0 or isnull(x.nbr_pallette, 0) <> 0)
    group by r.date_rapport, b.designation`,
};

const r2 = (n) => Math.round(n * 100) / 100;

// Rows of the five queries -> one object per day.
function build(rs) {
  const days = new Map();
  const day = (jour) => {
    if (!days.has(jour)) {
      days.set(jour, { date: jour, postes: 0, postes_liste: [], fab_wg: 0, fab_produits: {}, sortie_wg: 0, sortie_pcs: 0, sortie_fours: {}, sortie_produits: {}, entree_wg: 0, entree_fours: {}, emb_quantite: 0, emb_palettes: 0 });
    }
    return days.get(jour);
  };
  const kilns = new Set();
  const ORDER = { Jour: 1, Soir: 2, Nuit: 3 };
  for (const x of rs.postes) {
    const d = day(x.jour), p = String(x.poste || '').trim();
    if (p && !d.postes_liste.includes(p)) d.postes_liste.push(p);
    d.postes_liste.sort((a, b) => (ORDER[a] || 9) - (ORDER[b] || 9));
    d.postes = d.postes_liste.length;
  }
  for (const x of rs.sortie) {
    const d = day(x.jour), w = Number(x.wagons) || 0, u = String(x.unite || '').trim(), p = String(x.produit || '').trim();
    kilns.add(u);
    d.sortie_wg += w;
    d.sortie_pcs += w * piecesPerWagon(p);
    d.sortie_fours[u] = (d.sortie_fours[u] || 0) + w;
    d.sortie_produits[p] = (d.sortie_produits[p] || 0) + w;
  }
  for (const x of rs.entree) {
    const d = day(x.jour), w = Number(x.wagons) || 0, u = String(x.unite || '').trim();
    kilns.add(u);
    d.entree_wg += w;
    d.entree_fours[u] = (d.entree_fours[u] || 0) + w;
  }
  for (const x of rs.fab) {
    const d = day(x.jour), w = Number(x.wagons) || 0, p = String(x.produit || '').trim();
    d.fab_wg += w;
    d.fab_produits[p] = (d.fab_produits[p] || 0) + w;
  }
  for (const x of rs.emb) {
    const d = day(x.jour);
    d.emb_quantite += Number(x.quantite) || 0;
    d.emb_palettes += Number(x.palettes) || 0;
  }
  const out = [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).map((d) => ({
    ...d,
    fab_wg: r2(d.fab_wg), sortie_wg: r2(d.sortie_wg), sortie_pcs: Math.round(d.sortie_pcs), entree_wg: r2(d.entree_wg),
    emb_quantite: r2(d.emb_quantite), emb_palettes: r2(d.emb_palettes),
  }));
  return { kilns: [...kilns].sort((a, b) => a.localeCompare(b, 'fr', { numeric: true })), days: out };
}

async function handler(req, res) {
  const today = new Date();
  const from = req.query.from ? parseDate(req.query.from) : new Date(Date.UTC(today.getUTCFullYear(), 0, 1));
  const to = req.query.to ? parseDate(req.query.to) : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  if (!from || !to) return res.status(400).json({ error: 'Dates invalides (format AAAA-MM-JJ).' });
  if (from > to) return res.status(400).json({ error: 'La date de début est après la date de fin.' });
  if ((to - from) / 86400000 > MAX_SPAN_DAYS) return res.status(400).json({ error: 'Période trop longue (400 jours maximum).' });
  try {
    const pool = await getPool();
    const q = (text) => pool.request().input('a', sql.VarChar, iso(from)).input('b', sql.VarChar, iso(to)).query(text).then((r) => r.recordset);
    const [postes, sortie, entree, fab, emb] = await Promise.all([q(SQL.postes), q(SQL.sortie), q(SQL.entree), q(SQL.fab), q(SQL.emb)]);
    res.json({ from: iso(from), to: iso(to), ...build({ postes, sortie, entree, fab, emb }) });
  } catch (err) {
    console.error('briqueterie gmao error:', err);
    res.status(500).json({ error: 'Base GMAO inaccessible ou erreur de lecture des rapports de production.' });
  }
}

module.exports = { handler, build, SQL };
