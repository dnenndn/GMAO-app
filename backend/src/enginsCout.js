// Cost per vehicle of the parc roulant (READ ONLY, nothing is written anywhere).
// Same rules as the Dépenses page: fuel = engin_sortie_carburant (the desktop stores only the TTC amount, HT = TTC / (1 + VAT of the fuel article)),
// BSM lines linked to the vehicle (bsm_equipement.id_equipement = engins.liaison, like the desktop's parc roulant report) split into
// LUBRIFIANTS (Fuel oil, graisse, huile, lubrifiants parc roulant...) and PIÈCES, plus the papers (assurance, vignette, visite technique) starting in the period.
// A BSM listing several vehicles is split equally between them.
const { sql } = require('./db');
const r3 = (x) => Math.round(Number(x || 0) * 1000) / 1000;

async function enginsCout(pool, from, to, opts) {
  const { LUB_LIST, FAMILLE_LUBRIFIANT } = require('./routes/achats').lubSql;
  const FAM_LIST = (FAMILLE_LUBRIFIANT.length ? FAMILLE_LUBRIFIANT : ['']).map((n) => "N'" + n.replace(/'/g, "''") + "'").join(', ');
  const rq = () => pool.request().input('d1', sql.Date, from).input('d2', sql.Date, to);
  const [eng, fuel, bsm, papiers] = await Promise.all([
    rq().query(`select e.id, e.designation, e.matricule, v.designation as vehicule, isnull(e.deleted, 0) as deleted from engins e left join type_de_vehicule v on v.id = e.id_vehicule`),
    rq().query(`select s.id_engin, sum(s.quantite) as litres, sum(s.prix_ttc) as ttc, sum(s.prix_ttc / (1 + isnull(a.tva, 0) / 100.0)) as ht
      from engin_sortie_carburant s left join engin_parc_liaison_carburant l on l.id = s.id_carbu left join article a on a.id = l.id_carburant
      where s.date between @d1 and @d2 and isnull(s.deleted, 0) = 0 group by s.id_engin`),
    rq().query(`select l.id_engin, case when lu.id_article is null then 0 else 1 end as lub, count(distinct b.id) as nb_bsm,
        sum(ba.quantite * ba.prix_ht / l.nb) as ht, sum(ba.quantite * ba.prix_ht * (1 + isnull(a.tva, 0) / 100.0) / l.nb) as ttc
      from (select x.id_bsm, x.id_engin, count(*) over (partition by x.id_bsm) as nb
            from (select distinct be.id_bsm, e.id as id_engin from bsm_equipement be inner join engins e on e.liaison = be.id_equipement) x) l
      inner join bsm b on b.id = l.id_bsm inner join bsm_article ba on ba.id_bsm = b.id inner join article a on a.id = ba.id_article
      left join (select distinct tl.id_article from tableau_article_sous_famille tl inner join sous_famille sl on sl.id = tl.id_sous_famille left join famille fl on fl.id = sl.id_famille
                 where ltrim(rtrim(sl.designation)) collate Latin1_General_CI_AI in (${LUB_LIST}) or ltrim(rtrim(fl.designation)) collate Latin1_General_CI_AI in (${FAM_LIST})) lu on lu.id_article = a.id
      left join (select distinct id_carburant from engin_parc_liaison_carburant where id_carburant is not null) fu on fu.id_carburant = a.id
      where b.date_bsm between @d1 and @d2 and ba.quantite <> 0 and fu.id_carburant is null
      group by l.id_engin, case when lu.id_article is null then 0 else 1 end`),
    rq().query(`select id_engin, kind, sum(prix) as montant from (
        select id_engin, prix, 'assurance' as kind from engins_assurance where isnull(deleted, 0) = 0 and date_deb between @d1 and @d2
        union all select id_engin, prix, 'vignette' from engins_vignette where isnull(deleted, 0) = 0 and date_deb between @d1 and @d2
        union all select id_engin, prix, 'visite' from engins_visite_technique where isnull(deleted, 0) = 0 and date_deb between @d1 and @d2) x group by id_engin, kind`)
  ]);
  const by = new Map(eng.recordset.map((e) => [e.id, {
    id_engin: e.id, engin: (e.designation || '').trim() + (Number(e.deleted) ? ' (supprimé)' : ''), matricule: (e.matricule || '').trim(), vehicule: (e.vehicule || '').trim(),
    litres: 0, carburant_ht: 0, carburant_ttc: 0, lubrifiants_ht: 0, lubrifiants_ttc: 0, pieces_ht: 0, pieces_ttc: 0, nb_bsm: 0, assurance: 0, vignette: 0, visite: 0 }]));
  // fuel with no (known) engine still counts, so the total carburant always equals the CONSOMMATION GASOIL line of Dépenses
  const blank = () => ({ id_engin: 0, engin: '(sans engin)', matricule: '', vehicule: '', litres: 0, carburant_ht: 0, carburant_ttc: 0, lubrifiants_ht: 0, lubrifiants_ttc: 0, pieces_ht: 0, pieces_ttc: 0, nb_bsm: 0, assurance: 0, vignette: 0, visite: 0 });
  for (const x of fuel.recordset) { if (!by.has(x.id_engin)) { if (!by.has(0)) by.set(0, blank()); x.id_engin = 0; } const e = by.get(x.id_engin); if (e) { e.litres += Number(x.litres || 0); e.carburant_ht += Number(x.ht || 0); e.carburant_ttc += Number(x.ttc || 0); } }
  for (const x of bsm.recordset) { const e = by.get(x.id_engin); if (!e) continue; const k = Number(x.lub) === 1 ? 'lubrifiants' : 'pieces'; e[k + '_ht'] += Number(x.ht || 0); e[k + '_ttc'] += Number(x.ttc || 0); e.nb_bsm += Number(x.nb_bsm || 0); }
  for (const x of papiers.recordset) { const e = by.get(x.id_engin); if (e) e[x.kind] += Number(x.montant || 0); }
  // opts.all (PC page): every active engin is listed, even with no cost in the period
  const rows = [...by.values()].map((e) => {
    const papiers = e.assurance + e.vignette + e.visite;
    const o = { ...e, papiers, total_ht: e.carburant_ht + e.lubrifiants_ht + e.pieces_ht + papiers, total_ttc: e.carburant_ttc + e.lubrifiants_ttc + e.pieces_ttc + papiers };
    for (const k of Object.keys(o)) if (typeof o[k] === 'number' && k !== 'id_engin' && k !== 'nb_bsm') o[k] = r3(o[k]);
    return o;
  }).filter((e) => e.total_ht > 0 || e.total_ttc > 0 || e.litres > 0 || (opts && opts.all && e.id_engin && !/\(supprimé\)$/.test(e.engin))).sort((a, b) => b.total_ttc - a.total_ttc || a.engin.localeCompare(b.engin));
  rows.forEach((e, i) => { e.rang = i + 1; });
  const sum = (k) => r3(rows.reduce((t, e) => t + e[k], 0));
  const totaux = {}; for (const k of ['litres', 'carburant_ht', 'carburant_ttc', 'lubrifiants_ht', 'lubrifiants_ttc', 'pieces_ht', 'pieces_ttc', 'assurance', 'vignette', 'visite', 'papiers', 'total_ht', 'total_ttc']) totaux[k] = sum(k);
  return { engins: rows, totaux };
}

// Office-network page (no login, like /api/pc/depenses): ?from=YYYY-MM-DD&to=YYYY-MM-DD (default: this month)
async function handler(req, res) {
  try {
    const re = /^\d{4}-\d{2}-\d{2}$/; const now = new Date(); const pad = (n) => String(n).padStart(2, '0');
    const from = String(req.query.from || `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`); const to = String(req.query.to || `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
    if (!re.test(from) || !re.test(to) || from > to) return res.status(400).json({ error: 'Période invalide.' });
    const d = (x) => new Date(x + 'T00:00:00Z');   // UTC midnight like lib.period(): a local midnight would reach SQL Server as the previous day on a UTC+1 PC
    if ((d(to) - d(from)) / 864e5 > 800) return res.status(400).json({ error: 'Période trop longue (800 jours maximum).' });
    const { getPool } = require('./db');
    res.json({ from, to, ...(await enginsCout(await getPool(), d(from), d(to), { all: true })) });
  } catch (e) { console.error('engins cout error:', e.message); res.status(500).json({ error: 'Erreur serveur.' }); }
}
module.exports = { enginsCout, handler };
