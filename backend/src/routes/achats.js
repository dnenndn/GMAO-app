const express = require('express');
const { sql, getPool } = require('../db');
const { getFeuillardPool } = require('../feuillardDb');
const { requireAuth } = require('../middleware/auth');
const { can } = require('../features');
const { iso, period, likeEscape, intParam, parseDate, todayUtc } = require('../lib');

// Purchasing follow-up - READ ONLY (orders, delivery notes, invoices).
// Same tables and status codes as the desktop:
//   commande.statut        0 En attente, 1 En cours, 5 Annulée, 10 Clôturée
//   bon_livraison.statut   0 Non facturé, 1 Facturé
// Amounts are HT, remise applied: qt * prix_ht * (1 - remise / 100).
// Only the roles that may see money get these screens.
const router = express.Router();
router.use(requireAuth);
router.use((req, res, next) => {
  if (!can(req, 'achats.view')) return res.status(403).json({ error: "Vous n'avez pas les droits pour cette action." });
  next();
});

const CMD_STATUS = { 0: 'En attente', 1: 'En cours', 5: 'Annulée', 10: 'Clôturée' };
const CMD_FILTER = { attente: 0, encours: 1, annulee: 5, cloturee: 10 };
const dateText = (v) => (v instanceof Date ? iso(v) : v ? String(v).slice(0, 10) : null);
const str = (v) => (v == null ? '' : String(v)).trim();   // some desktop columns are numeric
const money = (x) => Math.round(Number(x || 0) * 1000) / 1000;

router.get('/commandes', async (req, res) => {
  const p = period(req, 90);
  if (p.error) return res.status(400).json({ error: p.error });
  const st = req.query.statut && req.query.statut !== 'all' ? CMD_FILTER[req.query.statut] : null;
  if (req.query.statut && req.query.statut !== 'all' && st == null) return res.status(400).json({ error: 'Statut invalide.' });
  try {
    const pool = await getPool();
    const rq = pool.request().input('d1', sql.Date, p.from).input('d2', sql.Date, p.to);
    let where = 'where c.date_commande between @d1 and @d2';
    if (st != null) { rq.input('s', sql.Int, st); where += ' and c.statut = @s'; }
    const q = String(req.query.search || '').trim().slice(0, 60);
    if (q) { rq.input('q', sql.NVarChar, `%${likeEscape(q)}%`); where += " and (f.nom like @q escape '\\' or c.n_commande like @q escape '\\')"; }
    const r = await rq.query(`
      select top 200 c.id, c.n_commande, c.date_commande, c.statut, c.urgence, f.nom as fournisseur,
             sum(ca.qt_commande * ca.prix_ht * (1 - isnull(ca.remise, 0) / 100.0)) as montant
      from commande c
      inner join fournisseur f on c.id_fournisseur = f.id
      left join commande_article ca on ca.id_commande = c.id
      ${where}
      group by c.id, c.n_commande, c.date_commande, c.statut, c.urgence, f.nom
      order by c.date_commande desc, c.id desc`);
    res.json({
      from: iso(p.from), to: iso(p.to),
      commandes: r.recordset.map((c) => ({ id: c.id, numero: str(c.n_commande), date: dateText(c.date_commande), statut: c.statut,
        statut_label: CMD_STATUS[c.statut] || String(c.statut), urgence: str(c.urgence), fournisseur: str(c.fournisseur), montant: money(c.montant) }))
    });
  } catch (err) {
    console.error('achats commandes error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

router.get('/commandes/:id', async (req, res) => {
  const id = intParam(req.params.id);
  if (id == null) return res.status(400).json({ error: 'Commande invalide.' });
  try {
    const pool = await getPool();
    const r = await pool.request().input('id', sql.Int, id).query(`
      select a.code_article, a.designation, ca.qt_commande, ca.prix_ht, ca.remise
      from commande_article ca
      inner join da_article da on ca.id_da_article = da.id
      inner join article a on da.id_article = a.id
      where ca.id_commande = @id order by a.designation`);
    res.json({ lignes: r.recordset.map((l) => ({ code: str(l.code_article), designation: str(l.designation),
      quantite: Number(l.qt_commande), prix_ht: money(l.prix_ht), remise: Number(l.remise || 0),
      total: money(l.qt_commande * l.prix_ht * (1 - Number(l.remise || 0) / 100)) })) });
  } catch (err) {
    console.error('achats commande lines error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

router.get('/bl', async (req, res) => {
  const p = period(req, 90);
  if (p.error) return res.status(400).json({ error: p.error });
  const f = req.query.facture === '0' ? 0 : req.query.facture === '1' ? 1 : null;
  try {
    const pool = await getPool();
    const rq = pool.request().input('d1', sql.Date, p.from).input('d2', sql.Date, p.to);
    let where = 'where bl.date_reel between @d1 and @d2';
    if (f != null) { rq.input('f', sql.Int, f); where += ' and bl.statut = @f'; }
    const r = await rq.query(`
      select top 200 bl.id, bl.date_reel, bl.bl_fournisseur, bl.statut, fo.nom as fournisseur,
             sum(la.qt * la.prix_ht * (1 - isnull(la.remise, 0) / 100.0)) as montant
      from bon_livraison bl
      outer apply (select top 1 c.id_fournisseur from reception_commande rc inner join commande c on rc.id_commande = c.id
                   where rc.id_reception = bl.id_reception) rcf
      inner join fournisseur fo on rcf.id_fournisseur = fo.id
      left join livraison_article la on la.id_livraison = bl.id
      ${where}
      group by bl.id, bl.date_reel, bl.bl_fournisseur, bl.statut, fo.nom
      order by bl.date_reel desc, bl.id desc`);
    res.json({
      from: iso(p.from), to: iso(p.to),
      bl: r.recordset.map((b) => ({ id: b.id, date: dateText(b.date_reel), numero: str(b.bl_fournisseur), facture: b.statut === 1,
        fournisseur: str(b.fournisseur), montant: money(b.montant) }))
    });
  } catch (err) {
    console.error('achats bl error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

router.get('/factures', async (req, res) => {
  const p = period(req, 90);
  if (p.error) return res.status(400).json({ error: p.error });
  try {
    const pool = await getPool();
    const r = await pool.request().input('d1', sql.Date, p.from).input('d2', sql.Date, p.to).query(`
      select top 200 fa.id, fa.n_facture, fa.date_reel, fo.nom as fournisseur,
             sum(la.qt * la.prix_ht * (1 - isnull(la.remise, 0) / 100.0)) as montant
      from facture fa
      inner join fournisseur fo on fa.id_fournisseur = fo.id
      inner join facture_livraison fl on fl.id_facture = fa.id
      inner join livraison_article la on la.id_livraison = fl.id_livraison
      where fa.date_reel between @d1 and @d2
      group by fa.id, fa.n_facture, fa.date_reel, fo.nom
      order by fa.date_reel desc, fa.id desc`);
    res.json({
      from: iso(p.from), to: iso(p.to),
      factures: r.recordset.map((x) => ({ id: x.id, numero: str(x.n_facture), date: dateText(x.date_reel),
        fournisseur: str(x.fournisseur), montant_ht: money(x.montant) })),
      total_ht: money(r.recordset.reduce((s, x) => s + Number(x.montant || 0), 0))
    });
  } catch (err) {
    console.error('achats factures error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// ---- Synthèse des achats (état par famille / achats vs consommation) -------------
// Same tables and amounts as the desktop purchasing reports (backend_achat.cs):
//   commandes : commande.date_signature, commande_article via da_article -> article
//   livraisons: bon_livraison.date_reel, livraison_article
//   factures  : facture.date_reel, livraison_article of the invoiced BL, TVA of the invoice
// HT = qt x prix_ht x (1 - remise/100); TTC = HT x (1 + tva/100), tva = article.tva
// (facture.tva for invoices). Each article is counted once (first sous-famille),
// unlike the desktop joins which repeat an article with several units/sous-familles.
// Consommation = BSM lines (qt x prix_ht); gasoil consumption = engin_sortie_carburant.
const SOURCES = ['commandes', 'livraisons', 'factures'];
// Delivery notes (BL) as the desktop's Flux d'achat shows them: invoiced (bon_livraison.statut = 1), not invoiced (0), or both (their sum = Total BL).
const BL_MODES = ['tous', 'facture', 'non_facture'];
const FAMILLE_LUBRIFIANT = (process.env.ACHAT_FAMILLES_LUBRIFIANT || 'LUBRIFIANT').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
const FAMILLES_HORS_PR = (process.env.ACHAT_FAMILLES_HORS_PR || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
// LUBRIFIANT = the articles of these sous-familles (or familles), by exact name (case / accents / spaces ignored), plus the famille(s) of ACHAT_FAMILLES_LUBRIFIANT.
// Default: Fuel oil + GRAISSE + HUILE + Lubrifiants parc roulant (they are taken out of PIÈCES DE RECHANGE). Fuel linked to the engines stays in GASOIL.
const LUB_NAMES = (process.env.ACHAT_LUBRIFIANT_NOMS || 'FUEL OIL,GRAISSE,HUILE,LUBRIFIANTS PARC ROULANT,LUBRIFIANT PARC ROULANT').split(',').map((x) => x.trim()).filter(Boolean);
const LUB_LIST = (LUB_NAMES.length ? LUB_NAMES : ['']).map((n) => "N'" + n.replace(/'/g, "''") + "'").join(', ');
const LUB_APPLY = `left join (select distinct tl.id_article, 1 as lub from tableau_article_sous_famille tl inner join sous_famille sl on sl.id = tl.id_sous_famille left join famille fl on fl.id = sl.id_famille
                 where ltrim(rtrim(sl.designation)) collate Latin1_General_CI_AI in (${LUB_LIST}) or ltrim(rtrim(fl.designation)) collate Latin1_General_CI_AI in (${LUB_LIST})) lu on lu.id_article = a.id`;
const FUEL_JOIN = 'left join (select distinct id_carburant from engin_parc_liaison_carburant where id_carburant is not null) fu on fu.id_carburant = a.id';
const FUEL_FLAG = 'case when fu.id_carburant is null then 0 else 1 end';
const FAM_OF = `outer apply (select top 1 sf.id_famille from tableau_article_sous_famille t
                 inner join sous_famille sf on sf.id = t.id_sous_famille where t.id_article = a.id order by sf.id) fx
                 left join famille f on f.id = fx.id_famille ${FUEL_JOIN}`;
const r3 = (x) => Math.round(Number(x || 0) * 1000) / 1000;

function monthRange(m) {
  const k = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(m || ''));
  if (!k) return null;
  const y = +k[1], mo = +k[2];
  return { from: new Date(Date.UTC(y, mo - 1, 1)), to: new Date(Date.UTC(y, mo, 0)), label: `${k[2]}/${k[1]}` };
}

// One row per (famille, fuel?) for the chosen purchasing stage.
function achatSql(source, byMonth = false) {
  const M = (col) => (byMonth ? `, convert(char(7), ${col}, 126) as mois` : '');
  const MS = byMonth ? ', x.mois' : '';
  const net = '(x.qt * x.prix_ht * (1 - isnull(x.remise, 0) / 100.0))';
  if (source === 'commandes') return `
    select f.id as id_famille, f.designation as famille, ${FUEL_FLAG} as fuel, lu.lub as lub${MS},
           sum(x.qt) as qte, sum(${net}) as ht, sum(${net} * (1 + isnull(a.tva, 0) / 100.0)) as ttc
    from (select c.id as id_cmd, ca.qt_commande as qt, ca.prix_ht, ca.remise, da.id_article${M('c.date_signature')}
          from commande c inner join commande_article ca on ca.id_commande = c.id inner join da_article da on ca.id_da_article = da.id
          where c.statut <> 5 and c.date_signature between @d1 and @d2) x
    inner join article a on a.id = x.id_article ${FAM_OF} ${LUB_APPLY}
    group by f.id, f.designation, ${FUEL_FLAG}, lu.lub${MS}`;
  if (source === 'livraisons') return `
    select f.id as id_famille, f.designation as famille, ${FUEL_FLAG} as fuel, lu.lub as lub${MS}, x.facture,
           sum(x.qt) as qte, sum(${net}) as ht, sum(${net} * (1 + isnull(a.tva, 0) / 100.0)) as ttc
    from (select la.qt, la.prix_ht, la.remise, la.id_article, case when bl.statut = 1 then 1 else 0 end as facture${M('bl.date_reel')}
          from bon_livraison bl inner join livraison_article la on la.id_livraison = bl.id
          where bl.date_reel between @d1 and @d2) x
    inner join article a on a.id = x.id_article ${FAM_OF} ${LUB_APPLY}
    group by f.id, f.designation, ${FUEL_FLAG}, lu.lub${MS}, x.facture`;
  return `
    select f.id as id_famille, f.designation as famille, ${FUEL_FLAG} as fuel, lu.lub as lub${MS},
           sum(x.qt) as qte, sum(${net}) as ht, sum(${net} * (1 + isnull(x.tva, 0) / 100.0)) as ttc
    from (select la.qt, la.prix_ht, la.remise, la.id_article, fa.tva${M('fa.date_reel')}
          from facture fa inner join facture_livraison fl on fl.id_facture = fa.id inner join livraison_article la on la.id_livraison = fl.id_livraison
          where fa.date_reel between @d1 and @d2) x
    inner join article a on a.id = x.id_article ${FAM_OF} ${LUB_APPLY}
    group by f.id, f.designation, ${FUEL_FLAG}, lu.lub${MS}`;
}

// Consumption = BSM lines. The BSM price is the article's HT price; TTC uses the article VAT (a.tva, in %).
const consoSql = (byMonth = false) => `
  select f.id as id_famille, f.designation as famille, lu.lub as lub${byMonth ? ', convert(char(7), b.date_bsm, 126) as mois' : ''},
         sum(ba.quantite * ba.prix_ht) as ht, sum(ba.quantite * ba.prix_ht * (1 + isnull(a.tva, 0) / 100.0)) as ttc
  from bsm b inner join bsm_article ba on ba.id_bsm = b.id
  inner join article a on a.id = ba.id_article ${FAM_OF} ${LUB_APPLY}
  where b.date_bsm between @d1 and @d2 and ba.quantite <> 0 and fu.id_carburant is null
  group by f.id, f.designation, lu.lub${byMonth ? ', convert(char(7), b.date_bsm, 126)' : ''}`;
// Activités = sous-traitance, as in the desktop's Flux d'achat ("Activités" block): ds_* tables, HT only (no VAT is stored), one line per activité.
// Commandes: statut not 0 / 5 on date_commande; BL: date_reel and ds_bon_livraison.statut (0 non facturé, 1 facturé); factures: ds_facture.date_reel.
function activitesSql(source) {
  const act = "isnull(nullif(ltrim(rtrim(ac.designation)), ''), '(Sans activité)')";
  const ht = 'sum(ca.qt * ca.prix_ht * (1 - isnull(ca.remise, 0) / 100.0))';
  const lh = 'sum(la.qt * la.prix_ht * (1 - isnull(la.remise, 0) / 100.0))';
  if (source === 'commandes') return `select ${act} as activite, convert(char(7), c.date_commande, 126) as mois, 0 as facture, ${ht} as ht
    from ds_commande c inner join ds_commande_article ca on ca.id_commande = c.id left join activite ac on ac.id = ca.id_activite
    where c.statut <> 5 and c.statut <> 0 and c.date_commande between @d1 and @d2 group by ${act}, convert(char(7), c.date_commande, 126)`;
  if (source === 'livraisons') return `select ${act} as activite, convert(char(7), bl.date_reel, 126) as mois, case when bl.statut = 1 then 1 else 0 end as facture, ${lh} as ht
    from ds_bon_livraison bl inner join ds_livraison_article la on la.id_livraison = bl.id inner join ds_commande_article ca on la.id_ds_commande_article = ca.id left join activite ac on ac.id = ca.id_activite
    where bl.date_reel between @d1 and @d2 group by ${act}, convert(char(7), bl.date_reel, 126), case when bl.statut = 1 then 1 else 0 end`;
  return `select ${act} as activite, convert(char(7), fa.date_reel, 126) as mois, 0 as facture, ${lh} as ht
    from ds_facture fa inner join ds_facture_livraison fl on fl.id_facture = fa.id inner join ds_livraison_article la on la.id_livraison = fl.id_livraison
    inner join ds_commande_article ca on la.id_ds_commande_article = ca.id left join activite ac on ac.id = ca.id_activite
    where fa.date_reel between @d1 and @d2 group by ${act}, convert(char(7), fa.date_reel, 126)`;
}

// Fuel taken by the engines: the desktop stores only the TTC amount (quantite x prix_u); HT = TTC / (1 + VAT of the fuel article).
const FUEL_SORTIE_FROM = `engin_sortie_carburant s left join engin_parc_liaison_carburant l on l.id = s.id_carbu left join article a on a.id = l.id_carburant`;
const FUEL_HT = '(s.prix_ttc / (1 + isnull(a.tva, 0) / 100.0))';
const fuelSql = (byMonth = false) => `
  select ${byMonth ? "convert(char(7), s.date, 126) as mois, " : ''}sum(s.quantite) as qte, sum(s.prix_ttc) as ttc, sum(${FUEL_HT}) as ht
  from ${FUEL_SORTIE_FROM} where s.date between @d1 and @d2 and s.deleted = 0${byMonth ? " group by convert(char(7), s.date, 126)" : ''}`;

const rq2 = (pool, r) => pool.request().input('d1', sql.Date, r.from).input('d2', sql.Date, r.to);
const famName = (x) => (x.famille || '(Sans famille)').trim();
const upper = (x) => famName(x).toUpperCase();
function categoryOf(x) {
  if (x.fuel) return 'gasoil';
  if (Number(x.lub) === 1) return 'lubrifiant';
  if (FAMILLE_LUBRIFIANT.includes(upper(x))) return 'lubrifiant';
  if (FAMILLES_HORS_PR.includes(upper(x))) return null;
  return 'pieces';
}
const CATS = [['gasoil', 'GASOIL'], ['lubrifiant', 'LUBRIFIANT'], ['pieces', 'PIÈCES DE RECHANGE']];

function parseSynth(req, res) {
  const r = monthRange(req.query.month);
  const source = req.query.source || 'livraisons';
  if (!r) { res.status(400).json({ error: 'Mois invalide (format AAAA-MM).' }); return null; }
  if (!SOURCES.includes(source)) { res.status(400).json({ error: 'Source invalide.' }); return null; }
  return { r, source };
}

// Activités (sous-traitance) of the month for the mobile summary: one line per activité, HT only (TTC = HT, no VAT is stored). Only when ?act=1.
async function loadActivites(pool, q, req) {
  const none = { rows: [], total_ht: 0, total_ttc: 0 };
  if (String(req.query.act || '') !== '1') return { activites: null, activites_error: null };
  try {
    const rs = (await rq2(pool, q.r).query(activitesSql(q.source))).recordset; const m = new Map();
    for (const x of rs) m.set(x.activite, (m.get(x.activite) || 0) + Number(x.ht || 0));
    const rows = [...m.entries()].map(([activite, ht]) => ({ activite, ht: r3(ht), ttc: r3(ht) })).sort((a, b) => b.ht - a.ht || a.activite.localeCompare(b.activite));
    const total = r3(rows.reduce((t, x) => t + x.ht, 0));
    return { activites: { rows, total_ht: total, total_ttc: total }, activites_error: null };
  } catch (e) { console.error('achats synthese activités error:', e.message); return { activites: none, activites_error: 'Activités (sous-traitance) inaccessibles.' }; }
}

// Picture 1: purchases per famille (TTC) + general status of the month.
router.get('/synthese/general', async (req, res) => {
  const q = parseSynth(req, res); if (!q) return;
  try {
    const pool = await getPool();
    const [act, ach, cmd, bl, da] = await Promise.all([
      loadActivites(pool, q, req),
      rq2(pool, q.r).query(achatSql(q.source)),
      rq2(pool, q.r).query(`
        select x.statut, count(distinct x.id) as nb, sum(x.ht) as ht, sum(x.ht * (1 + isnull(x.tva, 0) / 100.0)) as ttc from (
          select c.id, c.statut, a.tva, ca.qt_commande * ca.prix_ht * (1 - isnull(ca.remise, 0) / 100.0) as ht
          from commande c inner join commande_article ca on ca.id_commande = c.id inner join da_article da on ca.id_da_article = da.id
          inner join article a on a.id = da.id_article where c.date_signature between @d1 and @d2) x group by x.statut`),
      rq2(pool, q.r).query(`
        select count(distinct x.id) as nb, sum(x.ht) as ht, sum(x.ht * (1 + isnull(x.tva, 0) / 100.0)) as ttc from (
          select bl.id, a.tva, la.qt * la.prix_ht * (1 - isnull(la.remise, 0) / 100.0) as ht
          from bon_livraison bl inner join livraison_article la on la.id_livraison = bl.id inner join article a on a.id = la.id_article
          where bl.statut = 0 and bl.date_reel between @d1 and @d2) x`),
      rq2(pool, q.r).query('select statut, count(*) as nb from demande_achat where date_da between @d1 and @d2 group by statut')
    ]);
    // one line per famille; fuel articles get their own GASOIL line so Général matches Par famille
    const byFam = new Map();
    for (const x of ach.recordset) {
      const k = x.fuel ? 'GASOIL' : famName(x); const cur = byFam.get(k) || { famille: k, total_ttc: 0, total_ht: 0 };
      cur.total_ttc += Number(x.ttc || 0); cur.total_ht += Number(x.ht || 0); byFam.set(k, cur);
    }
    const familles = [...byFam.values()].map((f) => ({ ...f, total_ttc: r3(f.total_ttc), total_ht: r3(f.total_ht) })).sort((a, b) => b.total_ttc - a.total_ttc);
    const CMD = { 0: 'En attente', 1: 'En cours', 5: 'Annulée', 10: 'Clôturée' };
    const DA = { 0: 'En cours', 1: 'Confirmées', 2: 'Refusées', 3: 'Chez l\'administrateur', 4: 'Reportées', 10: 'Clôturées' };
    res.json({
      month: req.query.month, label: q.r.label, source: q.source, familles, activites: act.activites, activites_error: act.activites_error,
      total_ttc: r3(familles.reduce((s, f) => s + f.total_ttc, 0)), total_ht: r3(familles.reduce((s, f) => s + f.total_ht, 0)),
      statuts: {
        commandes: cmd.recordset.map((x) => ({ statut: x.statut, label: CMD[x.statut] || String(x.statut), nb: x.nb, ttc: r3(x.ttc), ht: r3(x.ht) })),
        bl_non_factures: { nb: (bl.recordset[0] || {}).nb || 0, ttc: r3((bl.recordset[0] || {}).ttc), ht: r3((bl.recordset[0] || {}).ht) },
        da: da.recordset.map((x) => ({ statut: x.statut, label: DA[x.statut] || String(x.statut), nb: x.nb }))
      }
    });
  } catch (err) {
    console.error('achats synthese general error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Picture 2: purchases vs consumption per category. Every amount comes as ht and ttc; "montant" is the TTC
// (kept so that phones that were not updated yet still show a coherent figure: purchases and consumption both TTC).
async function loadCategories(pool, q) {
  const [ach, conso, fuel] = await Promise.all([
    rq2(pool, q.r).query(achatSql(q.source)),
    rq2(pool, q.r).query(consoSql()),
    rq2(pool, q.r).query(fuelSql())
  ]);
  const z = () => ({ qte: 0, ht: 0, ttc: 0 });
  const cats = new Map(CATS.map(([k, l]) => [k, { code: k, label: l, achat: z(), consommation: z() }]));
  for (const x of ach.recordset) {
    const c = cats.get(categoryOf(x)); if (!c) continue;
    c.achat.ht += Number(x.ht || 0); c.achat.ttc += Number(x.ttc || 0);
    if (c.code === 'gasoil') c.achat.qte += Number(x.qte || 0);
  }
  for (const x of conso.recordset) {
    const k = categoryOf({ ...x, fuel: 0 }); const c = cats.get(k); if (!c) continue;
    c.consommation.ht += Number(x.ht || 0); c.consommation.ttc += Number(x.ttc || 0);
  }
  const f = fuel.recordset[0] || {};
  const g = cats.get('gasoil').consommation;
  g.qte = Number(f.qte || 0); g.ht = Number(f.ht || 0); g.ttc = Number(f.ttc || 0);
  return { cats, ach: ach.recordset, conso: conso.recordset };
}
const amount = (a) => ({ qte: r3(a.qte), montant: r3(a.ttc), ht: r3(a.ht), ttc: r3(a.ttc) });

router.get('/synthese/categories', async (req, res) => {
  const q = parseSynth(req, res); if (!q) return;
  try {
    const pool = await getPool();
    const [{ cats }, act] = await Promise.all([loadCategories(pool, q), loadActivites(pool, q, req)]);
    const categories = [...cats.values()].map((c) => ({ code: c.code, label: c.label, achat: amount(c.achat), consommation: amount(c.consommation) }));
    const sum = (f) => r3(categories.reduce((s, c) => s + f(c), 0));
    res.json({ month: req.query.month, label: q.r.label, source: q.source, categories, activites: act.activites, activites_error: act.activites_error,
      total_achats: sum((c) => c.achat.ttc), total_achats_ht: sum((c) => c.achat.ht),
      total_consommation: sum((c) => c.consommation.ttc), total_consommation_ht: sum((c) => c.consommation.ht) });
  } catch (err) {
    console.error('achats synthese categories error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Detail of one category: per famille (gasoil: per engine).
router.get('/synthese/categories/:code', async (req, res) => {
  const q = parseSynth(req, res); if (!q) return;
  const code = req.params.code;
  if (!CATS.some(([k]) => k === code)) return res.status(400).json({ error: 'Catégorie invalide.' });
  try {
    const pool = await getPool();
    if (code === 'gasoil') {
      const r = await rq2(pool, q.r).query(`
        select e.designation as engin, e.matricule, sum(s.quantite) as qte, sum(s.prix_ttc) as ttc, sum(${FUEL_HT}) as ht
        from engin_sortie_carburant s inner join engins e on e.id = s.id_engin
        left join engin_parc_liaison_carburant l on l.id = s.id_carbu left join article a on a.id = l.id_carburant
        where s.date between @d1 and @d2 and s.deleted = 0 group by e.id, e.designation, e.matricule order by sum(s.quantite) desc`);
      return res.json({ code, label: 'GASOIL', lignes: r.recordset.map((x) => ({ nom: `${(x.engin || '').trim()} ${(x.matricule || '').trim()}`.trim(), qte: r3(x.qte), consommation: r3(x.ttc), consommation_ht: r3(x.ht) })) });
    }
    const { ach, conso } = await loadCategories(pool, q);
    const rows = new Map();
    const row = (k) => { if (!rows.has(k)) rows.set(k, { nom: k, achat: 0, achat_ht: 0, consommation: 0, consommation_ht: 0 }); return rows.get(k); };
    ach.filter((x) => categoryOf(x) === code).forEach((x) => { const r = row(famName(x)); r.achat += Number(x.ttc || 0); r.achat_ht += Number(x.ht || 0); });
    conso.filter((x) => categoryOf({ ...x, fuel: 0 }) === code).forEach((x) => { const r = row(famName(x)); r.consommation += Number(x.ttc || 0); r.consommation_ht += Number(x.ht || 0); });
    res.json({ code, label: CATS.find(([k]) => k === code)[1],
      lignes: [...rows.values()].map((x) => ({ nom: x.nom, achat: r3(x.achat), achat_ht: r3(x.achat_ht), consommation: r3(x.consommation), consommation_ht: r3(x.consommation_ht) })).sort((a, b) => b.achat - a.achat) });
  } catch (err) {
    console.error('achats synthese detail error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});


// ---- Spendings month by month (PC page /comparaison, tab "Dépenses") ------------------------------
// Same SQL as the phone synthesis (achatSql / consoSql / fuelSql with the month column), over any date range
// (5 years at most). niveau=general: per category (gasoil, lubrifiant, pièces), purchases and consumption;
// niveau=famille: purchases per famille. Every line carries ht[] and ttc[] (one value per month) and their totals.
const MAX_SPAN_DAYS = 1830;
function monthsBetween(from, to) {
  const out = []; let y = from.getUTCFullYear(), m = from.getUTCMonth();
  while (y < to.getUTCFullYear() || (y === to.getUTCFullYear() && m <= to.getUTCMonth())) { out.push(`${y}-${String(m + 1).padStart(2, '0')}`); m += 1; if (m > 11) { m = 0; y += 1; } }
  return out;
}
// Strapping (feuillard): the strapping database holds no price, so only quantities are given (per month).
const FEU = [['entree', 'Entrées (réceptions)', 'entre_magasin', 'date_entre'], ['sortie', 'Sorties (production)', 'sortie_feuillard', 'date_sortie'],
  ['retour', 'Retours en magasin', 'retour_feuillard', 'date_retour'], ['retour_f', 'Retours fournisseur', 'sortie_fournisseur', 'date_sortie']];
const feuillardSql = () => FEU.map(([k, , t, c]) => `select '${k}' as k, convert(char(7), m.${c}, 126) as mois, isnull(a.designation, '(Article inconnu)') as article, sum(m.qt) as qte
  from ${t} m left join article_feuillard a on a.id = m.id_article where m.${c} >= @d1 and m.${c} < dateadd(day, 1, @d2) group by convert(char(7), m.${c}, 126), a.designation`).join(' union all ');
async function feuillardQty(r, months, niveau) {
  const idx = new Map(months.map((m, i) => [m, i]));
  const pool = await getFeuillardPool();
  const rec = (await rq2(pool, r).query(feuillardSql())).recordset;
  const rows = new Map();
  const add = (key, label, mois, q) => { const i = idx.get(String(mois || '').trim()); if (i == null) return; if (!rows.has(key)) rows.set(key, { key, label, qte: months.map(() => 0) }); rows.get(key).qte[i] += Number(q || 0); };
  if (niveau === 'general') { for (const [k, label] of FEU) rows.set(k, { key: k, label, qte: months.map(() => 0) }); for (const x of rec) add(x.k, null, x.mois, x.qte); }
  else {
    const names = [...new Set(rec.map((x) => String(x.article).trim()))].sort((a, b) => a.localeCompare(b));
    for (const n of names) for (const [k, label] of FEU.slice(0, 2)) rows.set(`${n}|${k}`, { key: `${n}|${k}`, label: `${n} · ${label.split(' ')[0]}`, qte: months.map(() => 0) });
    for (const x of rec) if (x.k === 'entree' || x.k === 'sortie') add(`${String(x.article).trim()}|${x.k}`, null, x.mois, x.qte);
  }
  return [...rows.values()].map((x) => ({ ...x, qte: x.qte.map(r3), total: r3(x.qte.reduce((a, b) => a + b, 0)) }));
}
// Spendings month by month (used by the PC page and by the spending alerts). from / to are Dates.
async function depensesData(pool, { from, to, source, niveau, bl = 'tous', activites: withAct = false }, withFeuillard = true) {
  const r = { from, to };
    const months = monthsBetween(from, to); const idx = new Map(months.map((m, i) => [m, i]));
    const [ach, conso, fuel] = await Promise.all([rq2(pool, r).query(achatSql(source, true)), niveau === 'general' ? rq2(pool, r).query(consoSql(true)) : { recordset: [] },
      niveau === 'general' ? rq2(pool, r).query(fuelSql(true)) : { recordset: [] }]);
    const line = (key, label, kind) => ({ key, label, kind, ht: months.map(() => 0), ttc: months.map(() => 0) });
    const put = (ln, mois, ht, ttc) => { const i = idx.get(String(mois || '').trim()); if (!ln || i == null) return; ln.ht[i] += Number(ht || 0); ln.ttc[i] += Number(ttc || 0); };
    const rows = new Map();
    // BL split (only for the deliveries base): the same purchase lines as TOTAL ACHATS, split on bon_livraison.statut
    const split = source === 'livraisons' ? { non_facture: line('bl:non_facture', 'BL non facturés', 'bl'), facture: line('bl:facture', 'BL facturés', 'bl') } : null;
    const keep = (x) => bl === 'tous' || source !== 'livraisons' || (bl === 'facture') === (Number(x.facture) === 1);
    const toSplit = (x) => { if (split) put(split[Number(x.facture) === 1 ? 'facture' : 'non_facture'], x.mois, x.ht, x.ttc); };
    if (niveau === 'general') {
      for (const [k, label] of CATS) { rows.set(`${k}:achat`, line(`${k}:achat`, label, 'achat')); rows.set(`${k}:conso`, line(`${k}:conso`, label, 'conso')); }
      for (const x of ach.recordset) { const c = categoryOf(x); if (c) { toSplit(x); if (keep(x)) put(rows.get(`${c}:achat`), x.mois, x.ht, x.ttc); } }
      for (const x of conso.recordset) { const c = categoryOf({ ...x, fuel: 0 }); if (c) put(rows.get(`${c}:conso`), x.mois, x.ht, x.ttc); }
      for (const x of fuel.recordset) put(rows.get('gasoil:conso'), x.mois, x.ht, x.ttc);
    } else {
      for (const x of ach.recordset) { toSplit(x); if (!keep(x)) continue; const label = x.fuel ? 'GASOIL' : famName(x); if (!rows.has(label)) rows.set(label, line(label, label, 'achat')); put(rows.get(label), x.mois, x.ht, x.ttc); }
    }
    const done = (ln) => ({ ...ln, ht: ln.ht.map(r3), ttc: ln.ttc.map(r3), total_ht: r3(ln.ht.reduce((a, b) => a + b, 0)), total_ttc: r3(ln.ttc.reduce((a, b) => a + b, 0)) });
    let out = [...rows.values()].map(done);
    if (niveau === 'famille') out.sort((a, b) => b.total_ttc - a.total_ttc || a.label.localeCompare(b.label));
    const total = (key, kind) => { const t = line(key, key === 'achat' ? 'TOTAL ACHATS' : 'TOTAL CONSOMMATION', 'total'); out.filter((x) => x.kind === kind).forEach((x) => months.forEach((_, i) => { t.ht[i] += x.ht[i]; t.ttc[i] += x.ttc[i]; })); return done(t); };
    const totaux = niveau === 'general' ? [total('achat', 'achat'), total('conso', 'conso')] : [total('achat', 'achat')];
    let feuillard = null, feuillard_error = null;
    if (withFeuillard) try { feuillard = await feuillardQty(r, months, niveau); } catch (e) { console.error('achats depenses feuillard error:', e.message); feuillard_error = 'Base feuillard inaccessible.'; }
  let bl_split = null;
  if (split) {
    const d2 = (ln) => done(ln); const nf = d2(split.non_facture), fa = d2(split.facture);
    const tot = { key: 'bl:tous', label: 'Total BL', kind: 'bl', ht: months.map((_, i) => r3(nf.ht[i] + fa.ht[i])), ttc: months.map((_, i) => r3(nf.ttc[i] + fa.ttc[i])) };
    tot.total_ht = r3(nf.total_ht + fa.total_ht); tot.total_ttc = r3(nf.total_ttc + fa.total_ttc);
    bl_split = { rows: [nf, fa, tot] };
  }
  // Activités (sous-traitance) + the grand total "achats + activités" the desktop shows under its two tables
  let activites = null, activites_error = null, general = null;
  if (withAct) try {
    const ar = await rq2(pool, r).query(activitesSql(source));
    const lines = new Map(); const asp = source === 'livraisons' ? { non_facture: line('act:nf', 'BL non facturés', 'bl'), facture: line('act:f', 'BL facturés', 'bl') } : null;
    for (const x of ar.recordset) {
      if (asp) put(asp[Number(x.facture) === 1 ? 'facture' : 'non_facture'], x.mois, x.ht, x.ht);
      if (!(bl === 'tous' || source !== 'livraisons' || (bl === 'facture') === (Number(x.facture) === 1))) continue;
      if (!lines.has(x.activite)) lines.set(x.activite, line('act:' + x.activite, x.activite, 'activite'));
      put(lines.get(x.activite), x.mois, x.ht, x.ht);
    }
    const alines = [...lines.values()].map(done).sort((a, b) => b.total_ht - a.total_ht || a.label.localeCompare(b.label));
    const atot = line('act:total', 'TOTAL ACTIVITÉS', 'total'); alines.forEach((l) => months.forEach((_, i) => { atot.ht[i] += l.ht[i]; atot.ttc[i] += l.ttc[i]; }));
    activites = { rows: alines, total: done(atot), bl_split: asp ? [done(asp.non_facture), done(asp.facture)] : null };
    const sum2 = (key, label, a, b) => { const t = line(key, label, 'total'); months.forEach((_, i) => { t.ht[i] = a.ht[i] + b.ht[i]; t.ttc[i] = a.ttc[i] + b.ttc[i]; }); return done(t); };
    if (bl_split && activites.bl_split) {
      const [anf, afa] = activites.bl_split; const [pnf, pfa] = bl_split.rows;
      const g1 = sum2('g:nf', 'BL non facturés (achats + activités)', pnf, anf), g2 = sum2('g:f', 'BL facturés (achats + activités)', pfa, afa);
      general = { rows: [g1, g2, sum2('g:tot', 'Total BL (achats + activités)', g1, g2)] };
    } else general = { rows: [sum2('g:tot', 'TOTAL GÉNÉRAL (achats + activités)', totaux[0], activites.total)] };
  } catch (e) { console.error('achats depenses activités error:', e.message); activites_error = 'Activités (sous-traitance) inaccessibles.'; }
  return { from: iso(from), to: iso(to), source, niveau, bl, months, rows: out, totaux, bl_split, activites, activites_error, general, feuillard, feuillard_error };
}
async function depenses(req, res) {
  const source = req.query.source || 'livraisons', niveau = req.query.niveau || 'general';
  if (!SOURCES.includes(source)) return res.status(400).json({ error: 'Source invalide.' });
  if (!['general', 'famille'].includes(niveau)) return res.status(400).json({ error: 'Niveau invalide.' });
  const bl = req.query.bl || 'tous';
  if (!BL_MODES.includes(bl)) return res.status(400).json({ error: 'Filtre BL invalide (tous, facture, non_facture).' });
  const today = todayUtc();
  const from = req.query.from ? parseDate(req.query.from) : new Date(Date.UTC(today.getUTCFullYear(), 0, 1));
  const to = req.query.to ? parseDate(req.query.to) : today;
  if (!from || !to) return res.status(400).json({ error: 'Dates invalides (format AAAA-MM-JJ).' });
  if (from > to) return res.status(400).json({ error: 'La date de début est après la date de fin.' });
  if ((to - from) / 86400000 > MAX_SPAN_DAYS) return res.status(400).json({ error: 'Période trop longue (5 ans maximum).' });
  try {
    const pool = await getPool();
    res.json(await depensesData(pool, { from, to, source, niveau, bl, activites: true }));
  } catch (err) {
    console.error('achats depenses error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
}
router.get('/depenses', depenses);
async function pace(req, res) {
  const source = req.query.source || 'livraisons';
  if (!SOURCES.includes(source)) return res.status(400).json({ error: 'Source invalide.' });
  const bl = req.query.bl || 'tous';
  if (!BL_MODES.includes(bl)) return res.status(400).json({ error: 'Filtre BL invalide (tous, facture, non_facture).' });
  try { res.json(await require('../spend').pace(await getPool(), new Date(), source, bl)); }
  catch (err) { console.error('achats pace error:', err); res.status(500).json({ error: 'Erreur serveur.' }); }
}
async function prix(req, res) {
  const today = todayUtc();
  const from = req.query.from ? parseDate(req.query.from) : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const to = req.query.to ? parseDate(req.query.to) : today;
  if (!from || !to) return res.status(400).json({ error: 'Dates invalides (format AAAA-MM-JJ).' });
  if (from > to) return res.status(400).json({ error: 'La date de début est après la date de fin.' });
  if ((to - from) / 86400000 > MAX_SPAN_DAYS) return res.status(400).json({ error: 'Période trop longue (5 ans maximum).' });
  const pct = Number(req.query.min_pct == null ? 5 : req.query.min_pct), x = Number(req.query.big_x == null ? 3 : req.query.big_x);
  if (!(pct >= 0 && pct <= 1000) || !(x >= 1 && x <= 100)) return res.status(400).json({ error: 'Seuils invalides.' });
  try { res.json(await require('../spend').priceWatch(await getPool(), from, to, pct, x)); }
  catch (err) { console.error('achats prix error:', err); res.status(500).json({ error: 'Erreur serveur.' }); }
}
async function alertsRoute(req, res) {
  try { res.json(await require('../spendAlerts').allAlerts(await getPool(), new Date())); }
  catch (err) { console.error('achats alerts error:', err); res.status(500).json({ error: 'Erreur serveur.' }); }
}
router.get('/depenses/alerts', alertsRoute);
router.get('/depenses/pace', pace);
router.get('/depenses/prix', prix);

module.exports = router;
// Shared with the PC spendings page (routes/depenses.js): same SQL, so both screens always agree.
module.exports.depenses = depenses;
module.exports.depensesData = depensesData;
module.exports.pace = pace;
module.exports.alerts = alertsRoute;
module.exports.prix = prix;
module.exports.insightsSql = { FAM_OF, FUEL_JOIN, CATS };   // also served without login on the office network (server.js, /api/pc/depenses)
module.exports.lubSql = { LUB_LIST, FAMILLE_LUBRIFIANT };
module.exports.synth = { achatSql, consoSql, fuelSql, categoryOf, famName, CATS, SOURCES, r3 };
