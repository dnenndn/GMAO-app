// Maintenance indicators, same formulas as the desktop (ot_kpi_tous.cs), per group of closed corrective OT:
//   d = duration of an OT (hours)          TTR = sum(d)           MTTR = average(d)
//   TBF = (last end - first start) - TTR   MTBF = TBF / (n - 1)  (the desktop divides by n when TBF = 0)
//   availability = MTBF / (MTBF + MTTR)    lambda = 1 / MTBF      mu = 1 / MTTR
// As on the desktop, TBF, MTBF, availability and lambda are not shown when TBF = 0 (a single OT): null here.
const H = 3600e3;
const r2 = (n) => Math.round(n * 100) / 100;
const r4 = (n) => Math.round(n * 10000) / 10000;

// date_debut (a date) + heure_debut ("HH:mm" text) -> Date, or null when one of them is missing/unreadable.
function toDate(date, hhmm) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return new Date(date.getTime() + (Number(m[1]) * 60 + Number(m[2])) * 60000);
}

function indicators(rows) {
  const groups = new Map();
  for (const x of rows) {
    const a = x.debut instanceof Date ? x.debut.getTime() : NaN, b = x.fin instanceof Date ? x.fin.getTime() : NaN;
    if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) continue;
    let g = groups.get(x.key);
    if (!g) { g = { key: x.key, code: x.code, designation: x.designation, d: [], first: a, last: b }; groups.set(x.key, g); }
    g.d.push((b - a) / H); g.first = Math.min(g.first, a); g.last = Math.max(g.last, b);
  }
  return [...groups.values()].map((g) => {
    const n = g.d.length, ttr = g.d.reduce((s, v) => s + v, 0), mttr = ttr / n;
    const tbf = (g.last - g.first) / H - ttr;
    const shown = tbf > 1e-9;
    const mtbf = shown ? tbf / (n > 1 ? n - 1 : n) : null;
    return { key: g.key, code: g.code, designation: g.designation, nb: n, ttr: r2(ttr), mttr: r2(mttr),
      tbf: shown ? r2(tbf) : null, mtbf: shown ? r2(mtbf) : null,
      dispo: shown ? r2(mtbf / (mtbf + mttr) * 100) : null, lambda: shown ? r4(1 / mtbf) : null, mu: mttr > 0 ? r4(1 / mttr) : null };
  });
}

module.exports = { indicators, toDate };
