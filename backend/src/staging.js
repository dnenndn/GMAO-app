// TEST environment ("STAGING=1"): a second copy of the backend (port 4001) to try new changes on the real data BEFORE they go to production.
// - READ ONLY: every write request on /api is refused (except the login), so nothing can be changed in the databases by mistake.
// - No background jobs: no Telegram bot, no alerts, no push, so nobody receives a duplicate notification.
// - A red banner on the PC pages tells that this is the test copy.
const STAGING = /^(1|true|yes|test)$/i.test(String(process.env.STAGING || ''));

function readOnlyGuard(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.method === 'POST' && /^\/auth\/login\/?$/.test(req.path)) return next();
  return res.status(403).json({ error: 'Environnement de TEST : lecture seule, aucune modification possible.' });
}

const BANNER = '<div style="position:fixed;left:0;right:0;top:0;z-index:99999;background:#c0392b;color:#fff;text-align:center;font:600 13px/22px system-ui,sans-serif;pointer-events:none">ENVIRONNEMENT DE TEST — lecture seule — ne pas utiliser en production</div><div style="height:22px"></div>';
function withBanner(html) {
  return String(html).replace(/<title>/i, '<title>[TEST] ').replace(/<body([^>]*)>/i, (m) => m + BANNER);
}
module.exports = { STAGING, readOnlyGuard, withBanner };
