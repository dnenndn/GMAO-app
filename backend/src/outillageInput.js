// Validation of what the phone sends for tool check-out / return (pure functions, no database).
class Bad extends Error { constructor(msg) { super(msg); this.status = 400; } }
const fail = (m) => { throw new Bad(m); };

function id(v, label) { const n = Number(v); if (!Number.isInteger(n) || n <= 0) fail(`${label} : choix invalide.`); return n; }
function date(v, now = new Date()) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) fail('Date invalide.');
  const tomorrow = new Date(now.getTime() + 864e5).toISOString().slice(0, 10);   // one day of tolerance for time zones
  if (v > tomorrow) fail('La date ne peut pas être dans le futur.');
  const oldest = new Date(now.getTime() - 7 * 864e5).toISOString().slice(0, 10);
  if (v < oldest) fail('Date trop ancienne (7 jours maximum) : saisissez-la au bureau.');
  return v;
}
function heure(v) { if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) fail('Heure invalide (HH:mm).'); return v; }
function text(v, max, label) {
  const s = v == null ? '' : String(v).trim();
  if (s.length > max) fail(`${label} : ${max} caractères au maximum.`);
  return s;
}

const sortie = (b, now) => ({ id_outil: id(b.id_outil, 'Outil'), id_intervenant: id(b.id_intervenant, 'Intervenant'), date: date(b.date, now), heure: heure(b.heure), commentaire: text(b.commentaire, 200, 'Commentaire'), n_ot: text(b.n_ot, 50, 'N° OT') });
const retour = (b, now) => ({ date: date(b.date, now), heure: heure(b.heure) });

module.exports = { Bad, sortie, retour };
