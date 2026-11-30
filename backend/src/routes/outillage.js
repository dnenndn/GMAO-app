const express = require('express');
const { sql, getPool } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { requireFeature } = require('../features');
const V = require('../outillageInput');
const { log } = require('../maintLog');

// Tool check-out and return, as the desktop does it (Outillage_utilisation_lancement.cs / outillage_date_heure_fin.cs):
//   check-out: insert into tab_lancement_affectation (encours = 1) + outils.statut = 1
//   return   : tab_lancement_affectation.encours = 0 with the end date/time + outils.statut = 0
// Improvement over the desktop: each pair of statements is ONE transaction and the tool is taken with a conditional
// update (statut = 0), so two people cannot take the same tool. Nothing is added to GMAO_NGES.
//   GET  /              free tools, open check-outs, returns of the last 30 days
//   GET  /options       lists for the check-out form
//   POST /sortie        { id_outil, id_intervenant, date, heure, commentaire?, n_ot? }
//   POST /:id/retour    { date, heure }   (:id = tab_lancement_affectation.id)
const router = express.Router();
router.use(requireAuth, requireFeature('outillage.use'));

class Refused extends Error { constructor(msg, status = 409) { super(msg); this.status = status; } }
const fail = (res, err, what) => {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  console.error(`outillage ${what} error:`, err);
  res.status(500).json({ error: 'Erreur serveur.' });
};
const trim = (v) => (v == null ? v : String(v).trim());
async function inTx(fn) {
  const pool = await getPool();
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try { const out = await fn(() => new sql.Request(tx)); await tx.commit(); return out; }
  catch (e) { try { await tx.rollback(); } catch (e2) { console.error('outillage rollback failed:', e2.message); } throw e; }
}
const ymd = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);

router.get('/', async (req, res) => {
  try {
    const pool = await getPool();
    const libres = await pool.request().query('select o.id, o.code_outils as code, o.designation from outils o where o.statut = 0 order by o.designation');
    const sortis = await pool.request().query(`select a.id, o.id as id_outil, o.code_outils as code, o.designation, i.nom, a.date_debut, a.heure_debut, a.n_ot, a.commentaire
      from tab_lancement_affectation a inner join outils o on a.outil = o.id inner join intervenant i on a.id_intervenant = i.id where a.encours = 1 order by a.date_debut desc, a.heure_debut desc`);
    const retours = await pool.request().query(`select top 100 a.id, o.designation, i.nom, a.date_debut, a.heure_debut, a.date_fin, a.heure_fin
      from tab_lancement_affectation a inner join outils o on a.outil = o.id inner join intervenant i on a.id_intervenant = i.id
      where a.encours = 0 and a.date_fin >= dateadd(day, -30, cast(getdate() as date)) order by a.date_fin desc, a.heure_fin desc`);
    const row = (r) => ({ ...r, code: trim(r.code), designation: trim(r.designation), nom: trim(r.nom), date_debut: ymd(r.date_debut), date_fin: ymd(r.date_fin) });
    res.json({ libres: libres.recordset.map(row), sortis: sortis.recordset.map(row), retours: retours.recordset.map(row) });
  } catch (err) { fail(res, err, 'list'); }
});

router.get('/options', async (req, res) => {
  try {
    const pool = await getPool();
    const o = await pool.request().query('select o.id, o.code_outils as code, o.designation from outils o where o.statut = 0 order by o.designation');
    const i = await pool.request().query('select id, nom from intervenant where deleted = 0 order by nom');
    res.json({ outils: o.recordset.map((r) => ({ id: r.id, code: trim(r.code), designation: trim(r.designation) })), intervenants: i.recordset.map((r) => ({ id: r.id, nom: trim(r.nom) })) });
  } catch (err) { fail(res, err, 'options'); }
});

router.post('/sortie', async (req, res) => {
  try {
    const d = V.sortie(req.body || {});
    const out = await inTx(async (rq) => {
      const who = await rq().input('i', sql.Int, d.id_intervenant).query('select id from intervenant where id = @i and deleted = 0');
      if (!who.recordset.length) throw new Refused('Intervenant introuvable.', 400);
      const tool = await rq().input('i', sql.Int, d.id_outil).query('select id, designation from outils where id = @i');
      if (!tool.recordset.length) throw new Refused('Outil introuvable.', 400);
      const taken = await rq().input('i', sql.Int, d.id_outil).query('update outils set statut = 1 where id = @i and statut = 0');
      if (!taken.rowsAffected || !taken.rowsAffected[0]) throw new Refused('Cet outil est déjà sorti.', 409);
      const r = await rq().input('p', sql.Int, d.id_intervenant).input('o', sql.Int, d.id_outil).input('d', sql.Date, d.date).input('h', sql.VarChar, d.heure)
        .input('c', sql.VarChar, d.commentaire).input('n', sql.VarChar, d.n_ot)
        .query('insert into tab_lancement_affectation (id_intervenant, outil, date_debut, heure_debut, commentaire, encours, n_ot) values (@p, @o, @d, @h, @c, 1, @n) select cast(scope_identity() as int) as id');
      return { id: r.recordset[0].id, designation: trim(tool.recordset[0].designation) };
    });
    await log(req, 'outil_sortie', out.id, `Sortie ${out.designation} (intervenant ${d.id_intervenant})${d.n_ot ? ' OT ' + d.n_ot : ''}`);
    res.status(201).json({ ok: true, id: out.id });
  } catch (err) { fail(res, err, 'sortie'); }
});

router.post('/:id/retour', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'Sortie introuvable.' });
    const d = V.retour(req.body || {});
    const out = await inTx(async (rq) => {
      const a = await rq().input('i', sql.Int, id).query('select outil, encours from tab_lancement_affectation where id = @i');
      if (!a.recordset.length) throw new Refused('Sortie introuvable.', 404);
      const done = await rq().input('i', sql.Int, id).input('d', sql.Date, d.date).input('h', sql.VarChar, d.heure)
        .query('update tab_lancement_affectation set encours = 0, date_fin = @d, heure_fin = @h where id = @i and encours = 1');
      if (!done.rowsAffected || !done.rowsAffected[0]) throw new Refused('Cet outil est déjà rendu.', 409);
      await rq().input('o', sql.Int, a.recordset[0].outil).query('update outils set statut = 0 where id = @o');
      return { outil: a.recordset[0].outil };
    });
    await log(req, 'outil_retour', id, `Retour de l'outil ${out.outil}`);
    res.json({ ok: true });
  } catch (err) { fail(res, err, 'retour'); }
});

module.exports = router;
