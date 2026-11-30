const express = require('express');
const { sql, getPool } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { requireAny } = require('../features');

// Compact copy of the article catalogue so the phone can search articles (and prepare a BSM, BRM or
// DA) with no network. Same columns as GET /articles, same rights, one row per article.
const router = express.Router();
router.use(requireAuth, requireAny(['stock.view', 'bsm.create', 'brm.create', 'da.create']));

router.get('/catalog', async (req, res) => {
  try {
    const pool = await getPool();
    const r = await pool.request().input('d', sql.Bit, false).query(`
      select top (30000) a.id, a.code_article, a.reference, a.designation, a.marque,
             a.stock_neuf, a.stock_use, a.stock_rebute, a.stock_mini, a.stock_maxi, a.stock_securite,
             a.prix_ht, a.tva, a.id_magasin, u.designation as unite
      from article a
      left join tableau_article_unite tau on tau.id_article = a.id
      left join parametre_unite_article u on u.id = tau.id_unite
      where a.deleted = @d order by a.designation`);
    res.json({ generated_at: new Date().toISOString(), rows: r.recordset });
  } catch (err) {
    console.error('offline catalog error:', err);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

module.exports = router;
