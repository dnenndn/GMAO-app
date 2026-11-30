const { sql, getAppPool } = require('./appDb');

// Audit trail of what was done from the phone on the desktop tables (tools, crew assignment).
// Never throws: a missing table (sql/13_maint_log.sql not run yet) must not undo a completed action.
async function log(req, kind, refId, summary) {
  try {
    const pool = await getAppPool();
    await pool.request().input('k', sql.VarChar, kind).input('r', sql.Int, refId == null ? null : refId)
      .input('u', sql.Int, req.user ? req.user.id : null).input('l', sql.NVarChar, req.user ? String(req.user.login || '') : null)
      .input('s', sql.NVarChar, String(summary || '').slice(0, 300))
      .query('insert into app_maint_log (kind, ref_id, id_user, login, summary) values (@k, @r, @u, @l, @s)');
  } catch (err) { console.error('maint log skipped (is sql/13_maint_log.sql applied?):', err.message); }
}

module.exports = { log };
