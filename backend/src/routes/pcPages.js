const express = require('express');
const path = require('path');

// Pages for the PC browser (not the phone app). Plain HTML files in backend/public, served as they are;
// they log in and call the same /api routes as the phone, so the same users and rights apply.
//   GET /comparaison   entries / issues comparison of the magasin (needs the stock.insight right)
//   GET /briqueterie   brick plant daily production, read from the hand-filled recap workbook
const router = express.Router();
router.get('/comparaison', (_req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', 'comparaison.html')));
router.get('/briqueterie', (_req, res) => res.sendFile(path.join(__dirname, '..', '..', 'public', 'briqueterie.html')));
module.exports = router;
