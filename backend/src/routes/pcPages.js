const express = require('express');
const path = require('path');

// Pages for the PC browser (not the phone app). Plain HTML files in backend/public, served as they are;
// they log in and call the same /api routes as the phone, so the same users and rights apply.
//   GET /comparaison   entries / issues comparison of the magasin (needs the stock.insight right)
//   GET /briqueterie   brick plant daily production, read from the hand-filled recap workbook
const router = express.Router();
const fs = require('fs');
const { STAGING, withBanner } = require('../staging');
// In the TEST copy (STAGING=1) a red "environnement de test" banner is added to the pages.
const page = (name) => (_req, res) => {
  const f = path.join(__dirname, '..', '..', 'public', name);
  if (!STAGING) return res.sendFile(f);
  fs.readFile(f, 'utf8', (err, html) => (err ? res.status(404).end() : res.type('html').send(withBanner(html))));
};
router.get('/comparaison', page('comparaison.html'));
router.get('/briqueterie', page('briqueterie.html'));
module.exports = router;
