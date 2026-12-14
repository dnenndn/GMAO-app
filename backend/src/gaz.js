// Gas consumption for the PC page /comparaison ("Gaz" tab and bell alerts).
// The gas loggers (one small Python script per PLC, see logger_*.py) record the counters every 10 minutes into an Excel file and
// keep the same figures in a JSON file next to it; they also serve that JSON at http://<logger PC>:8080/api/data.
// This module reads that data every hour at hh:12 (the loggers read on :00, :10, ... so :12 always has the latest values),
// keeps the last good answer of each source in memory (nothing is written anywhere), and builds the dashboard and the alerts from it.
//
// GAZ_SOURCES in backend/.env: comma separated list, each one of
//   http://192.168.1.50:8080             the logger's own data port (recommended: always up to date)
//   \\PC-GAZ\GasLogger\Gas_Four1         the logger's folder (or its .xlsx / _data.json file) on the network: reads gas_<PLC>_data.json
//   \\PC-GAZ\GasLogger                  a folder holding one sub-folder per logger: reads all of them
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const num = (n, d) => { const v = Number(process.env[n]); return Number.isFinite(v) && process.env[n] !== '' && process.env[n] != null ? v : d; };
const STALE_MIN = () => num('GAZ_STALE_MIN', 60);              // no successful PLC reading for this long -> alert
const SHIFT_PCT = () => num('GAZ_SHIFT_PCT', 25);              // last shift above the usual of that shift by N %
const DAY_PCT = () => num('GAZ_DAY_PCT', 20);                  // last full day above the usual by N %
const FLAT_HOURS = () => num('GAZ_FLAT_HOURS', 3);             // zero consumption for N hours while it is usually > 0
const SPIKE_X = () => num('GAZ_SPIKE_X', 4);                   // a 10-minute value N times the usual one
const KEEP_HOURS = 48;                                         // 10-minute points sent to the page

const sources = () => String(process.env.GAZ_SOURCES || '').split(',').map((s) => s.trim()).filter(Boolean);

const P = (s) => { const m = /^(\d+)-(\d+)-(\d+)[ T](\d+):(\d+)(?::(\d+))?/.exec(String(s || '')); return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) : null; };
const pad = (n) => String(n).padStart(2, '0');
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dkey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const dfr = (s) => String(s).slice(0, 10).split('-').reverse().join('/');
const fr = (x, d = 0) => Number(x || 0).toLocaleString('fr-FR', { maximumFractionDigits: d });
const sum = (o) => Object.values(o || {}).reduce((a, b) => a + (Number(b) || 0), 0);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

// ---- reading one source -----------------------------------------------------------
function getJson(url, ms = 15000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { timeout: ms }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = []; res.on('data', (c) => chunks.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(new Error('réponse illisible')); } });
    });
    req.on('timeout', () => req.destroy(new Error('délai dépassé')));
    req.on('error', reject);
  });
}

function jsonFileFor(p) {
  let st; try { st = fs.statSync(p); } catch (e) { throw new Error(`dossier inaccessible pour le serveur (${e.code || e.message}) : ${p}`); }
  if (st.isDirectory()) {
    const f = fs.readdirSync(p).filter((n) => /^gas_.*_data\.json$/i.test(n));
    if (!f.length) throw new Error('aucun fichier gas_*_data.json dans ce dossier');
    return path.join(p, f[0]);
  }
  if (/\.xlsx$/i.test(p)) return p.replace(/\.xlsx$/i, '_data.json');
  return p;
}

// a folder holding one sub-folder per logger (\\PC\GasLogger\Gas_Four1, Gas_Four2, ...) stands for all of them
function expand(src) {
  if (/^https?:\/\//i.test(src)) return [src];
  try {
    if (!fs.statSync(src).isDirectory() || fs.readdirSync(src).some((n) => /^gas_.*_data\.json$/i.test(n))) return [src];
    const subs = fs.readdirSync(src, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(src, d.name))
      .filter((d) => { try { return fs.readdirSync(d).some((n) => /^gas_.*_data\.json$/i.test(n)); } catch (e) { return false; } });
    return subs.length ? subs : [src];
  } catch (e) { return [src]; }                       // unreachable: kept as a source that reports its error
}
const allSources = () => sources().flatMap(expand);

async function readSource(src) {
  if (/^https?:\/\//i.test(src)) return normalize(await getJson(src.replace(/\/+$/, '').replace(/\/api\/data$/, '') + '/api/data'), src);
  const f = jsonFileFor(src);
  const st = JSON.parse(fs.readFileSync(f, 'utf8'));
  const m = /^gas_(.*)_data\.json$/i.exec(path.basename(f));
  return normalize({ plc: m ? m[1] : path.basename(f), readings: st.readings, shifts: st.shifts, running: st.running }, src);
}

// the logger's answer (or its json file) in one shape
function normalize(raw, source) {
  const readings = (raw.readings || []).filter((r) => r && r.t && r.v).sort((a, b) => (a.t < b.t ? -1 : 1));
  const counters = raw.counters && raw.counters.length ? raw.counters : Object.keys((readings[readings.length - 1] || {}).v || {});
  return { source, plc: raw.plc || source, ip: raw.ip || null, counters, now: raw.now || null,
    last_ok: raw.last_ok || (readings.length ? readings[readings.length - 1].t : null), last_attempt: raw.last_attempt || null, plc_ok: raw.plc_ok == null ? null : !!raw.plc_ok,
    readings, shifts: Object.values(raw.shifts || {}).sort((a, b) => (a.start < b.start ? -1 : 1)), running: raw.running || {} };
}

// ---- the figures the page and the alerts need --------------------------------------
function deltas(n) {                                   // consumption of each 10-minute interval (none across a gap)
  const out = []; let prev = null;
  for (const r of n.readings) {
    if (prev && (P(r.t) - P(prev.t)) <= 15 * 60000) { const c = {}; for (const k of n.counters) c[k] = Math.max(0, (r.v[k] || 0) - (prev.v[k] || 0)); out.push({ t: r.t, c }); }
    prev = r;
  }
  return out;
}

function dayTotals(n) {                                // days whose three shifts are complete (business day starts at 05:00)
  const by = new Map();
  for (const s of n.shifts) { if (!by.has(s.date)) by.set(s.date, []); by.get(s.date).push(s); }
  const out = [];
  for (const [date, l] of by) if (l.length === 3 && l.every((s) => s.status === 'Complete')) { const v = {}; for (const k of n.counters) v[k] = l.reduce((a, s) => a + ((s.values || {})[k] || 0), 0); out.push({ date, values: v, total: sum(v) }); }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

function summarise(n, now = new Date()) {
  const d = deltas(n); const since = new Date(now.getTime() - KEEP_HOURS * 3600000);
  const last = n.readings[n.readings.length - 1] || null; const lastT = last ? P(last.t) : null;
  const okAt = n.last_ok ? P(n.last_ok) : lastT;
  const shifts = n.shifts.slice(-24).map((s) => ({ key: s.key, date: s.date, shift: s.shift, name: s.name, start: s.start, end: s.end, values: s.values, total: sum(s.values), status: s.status, note: s.note }));
  const stat = {}; for (const lab of ['S1', 'S2', 'S3']) { const c = n.shifts.filter((s) => s.shift === lab && s.status === 'Complete'); stat[lab] = c.length ? { n: c.length, avg: mean(c.map((s) => sum(s.values))) } : null; }
  const days = dayTotals(n).slice(-7);
  return { source: n.source, plc: n.plc, ip: n.ip, counters: n.counters, last_reading: last ? last.t : null, last_ok: n.last_ok, last_attempt: n.last_attempt, plc_ok: n.plc_ok,
    age_min: okAt ? Math.max(0, Math.round((now - okAt) / 60000)) : null, current: last ? last.v : null, running: n.running,
    series: d.filter((x) => P(x.t) >= since), shifts, shift_avg: stat, days, current_shift: shifts.filter((s) => s.status === 'In progress').pop() || null };
}

// ---- reading every hh:12 -------------------------------------------------------------
let SNAP = { at: null, entries: new Map(), configured: false }; let inflight = null; let timer = null;
async function refresh() {
  if (inflight) return inflight;
  inflight = (async () => {
    const list = allSources(); const old = SNAP.entries; const entries = new Map();
    const res = await Promise.all(list.map(async (s) => {
      try { return { source: s, ok: true, error: null, at: new Date(), data: await readSource(s) }; }
      catch (e) { const o = old.get(s); console.error(`gaz: ${s}: ${e.message}`); return { source: s, ok: false, error: e.message, at: o ? o.at : null, tried: new Date(), data: o ? o.data : null }; }
    }));
    res.forEach((r) => entries.set(r.source, r));                      // same order as GAZ_SOURCES
    SNAP = { at: new Date(), entries, configured: list.length > 0 };
    return SNAP;
  })().finally(() => { inflight = null; });
  return inflight;
}
const nextRun = (now = new Date()) => { const t = new Date(now); t.setSeconds(0, 0); t.setMinutes(12); if (t <= now) t.setHours(t.getHours() + 1); return t; };
function start() {
  if (!sources().length) { console.log('gaz: GAZ_SOURCES is empty, gas tab disabled'); return; }
  const loop = () => { const t = nextRun(); timer = setTimeout(async () => { try { await refresh(); } catch (e) { console.error('gaz refresh', e.message); } loop(); }, t - Date.now()); timer.unref && timer.unref(); };
  refresh().catch((e) => console.error('gaz refresh', e.message)); loop();
}
async function snapshot(fresh, now = new Date()) {
  if (sources().length && (!SNAP.at || (fresh && Date.now() - SNAP.at > 30000))) await refresh();
  const plcs = [...SNAP.entries.values()].map((e) => ({ source: e.source, ok: e.ok, error: e.error, fetched_at: e.at, tried_at: e.tried || null, ...(e.data ? summarise(e.data, now) : { plc: e.source, counters: [], series: [], shifts: [], days: [], running: {} }) }));
  return { configured: sources().length > 0, at: SNAP.at, next_run: sources().length ? nextRun(now) : null, plcs };
}

// ---- alerts ------------------------------------------------------------------------------
const al = (key, severity, title, body) => ({ cat: 'gaz', key, severity, title, body });
function plcAlerts(e, now) {
  const out = []; const day = dkey(now);
  if (!e.data) { out.push(al(`gaz|down|${e.source}|${day}`, 'high', 'Gaz : enregistreur injoignable', `${e.source} ne répond pas (${e.error}). Aucune donnée de gaz reçue.`)); return out; }
  const n = e.data; const S = summarise(n, now); const name = n.plc;
  if (!e.ok) out.push(al(`gaz|down|${name}|${day}`, 'high', `Gaz : ${name} injoignable`, `Le PC de l'enregistreur ne répond pas (${e.error}). Données affichées : ${S.last_ok ? 'dernière lecture le ' + dfr(S.last_ok) + ' à ' + S.last_ok.slice(11, 16) : 'aucune'}.`));
  else if (S.age_min == null || S.age_min > STALE_MIN()) out.push(al(`gaz|stale|${name}|${day}`, 'high', `Gaz : plus de lecture récente pour ${name}`, S.last_ok ? `Dernière lecture de l'automate réussie le ${dfr(S.last_ok)} à ${S.last_ok.slice(11, 16)} (il y a ${S.age_min >= 120 ? Math.round(S.age_min / 60) + ' h' : S.age_min + ' min'}). Vérifier l'automate${n.ip ? ' ' + n.ip : ''} et le réseau.` : 'Aucune lecture réussie.'));
  else if (n.plc_ok === false) out.push(al(`gaz|plc|${name}|${day}`, 'warn', `Gaz : ${name}, dernière lecture échouée`, `L'enregistreur n'a pas pu lire l'automate${n.ip ? ' ' + n.ip : ''} à la dernière tentative${n.last_attempt ? ' (' + n.last_attempt.slice(11, 16) + ')' : ''}.`));
  // shifts: the last complete one against the usual of the same shift
  const done = n.shifts.filter((s) => s.status === 'Complete');
  const lastDone = done[done.length - 1];
  if (lastDone && (now - P(lastDone.end)) < 24 * 3600000) {
    const peers = done.filter((s) => s.shift === lastDone.shift && s.key !== lastDone.key).map((s) => sum(s.values));
    const cur = sum(lastDone.values), avg = mean(peers);
    if (peers.length >= 3 && avg > 0 && (cur / avg - 1) * 100 >= SHIFT_PCT()) { const p = Math.round((cur / avg - 1) * 100); out.push(al(`gaz|shift|${name}|${lastDone.key}`, p >= 2 * SHIFT_PCT() ? 'high' : 'warn', `Gaz : ${name}, ${lastDone.name} élevé`, `${lastDone.key} : ${fr(cur)} m³ contre ${fr(avg)} m³ en moyenne pour ce poste (+${p} %).`)); }
  }
  // days: the last full day against the usual
  const days = dayTotals(n); const ld = days[days.length - 1];
  if (ld && (now - P(ld.date + ' 05:00:00')) < 3 * 86400000) {
    const others = days.slice(0, -1).map((x) => x.total); const avg = mean(others);
    if (others.length >= 3 && avg > 0 && (ld.total / avg - 1) * 100 >= DAY_PCT()) { const p = Math.round((ld.total / avg - 1) * 100); out.push(al(`gaz|day|${name}|${ld.date}`, p >= 2 * DAY_PCT() ? 'high' : 'warn', `Gaz : ${name}, journée élevée`, `Journée du ${dfr(ld.date)} : ${fr(ld.total)} m³ contre ${fr(avg)} m³ en moyenne sur les ${others.length} jours précédents (+${p} %).`)); }
  }
  if (S.age_min != null && S.age_min <= STALE_MIN()) {
    const d = deltas(n); const nHalf = Math.round(FLAT_HOURS() * 6);
    for (const k of n.counters) {
      const all = d.map((x) => x.c[k]); const recent = all.slice(-nHalf);
      if (recent.length >= nHalf && all.length >= nHalf * 3 && recent.every((v) => v === 0) && mean(all) > 0) out.push(al(`gaz|flat|${name}|${k}|${day}`, 'warn', `Gaz : ${k} ne consomme plus`, `Aucune consommation sur ${name} / ${k} depuis ${FLAT_HOURS()} h alors que la moyenne est de ${fr(mean(all), 1)} m³ par 10 min : four à l'arrêt ou compteur bloqué.`));
      const pos = all.filter((v) => v > 0).sort((a, b) => a - b);
      if (pos.length >= 30) {
        const med = pos[Math.floor(pos.length / 2)]; const recentD = d.slice(-12); let best = null;
        for (const x of recentD) if (x.c[k] >= SPIKE_X() * med && (!best || x.c[k] > best.c[k])) best = x;
        if (best) out.push(al(`gaz|spike|${name}|${k}|${best.t}`, 'warn', `Gaz : pic de consommation sur ${k}`, `${name} / ${k} : ${fr(best.c[k])} m³ en 10 min à ${best.t.slice(11, 16)}, soit ${fr(best.c[k] / med, 1)} fois la valeur habituelle (${fr(med)} m³).`));
      }
    }
  }
  return out;
}
async function alerts(now = new Date()) {
  if (!sources().length) return [];
  if (!SNAP.at) await refresh();
  const out = []; for (const e of SNAP.entries.values()) out.push(...plcAlerts(e, now));
  return out;
}
const _reset = () => { SNAP = { at: null, entries: new Map(), configured: false }; inflight = null; if (timer) clearTimeout(timer); };

module.exports = { refresh, start, snapshot, alerts, summarise, normalize, nextRun, readSource, deltas, dayTotals, _reset };
