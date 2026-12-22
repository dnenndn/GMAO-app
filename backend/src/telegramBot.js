// Telegram bot of the magasin / atelier: follow the OF (ordres de fabrication) and everything "mécanique":
// BSM, sorties magasin and réceptions. Read-only: it never writes to the GMAO database (no table, no column).
//
//  - Menu buttons + commands: /of /retard /bsm /sorties /receptions /resume /alertes /filtre /aide
//  - Automatic messages: every new mechanical BSM, every new mechanical réception, every new OF,
//    every réception on an OF (with the new état), and a daily summary (TELEGRAM_DAILY_AT).
//  - Only the chats listed in TELEGRAM_ALLOWED_CHATS get data. Anybody else is told their own chat id (to give to the
//    administrator) and nothing more.
//  - "Mécanique" = the middle part of the article code (MEC-ROUL-0012 -> ROUL) is in TELEGRAM_MECA_CODES (built-in default list),
//    and/or the article's famille / sous-famille name contains a TELEGRAM_MECA_MATCH word. The "Filtre mécanique" button shows what matches.
//  - Long polling (the bot calls Telegram, nothing has to be opened on the firewall). Needs Node 18+ (global fetch).
// State (last ids already announced, who has alerts on) lives in a small JSON file: TELEGRAM_STATE_FILE.
const fs = require('fs');
const path = require('path');
const { sql, getPool } = require('./db');

const env = (k, d) => (process.env[k] != null && process.env[k] !== '' ? process.env[k] : d);
const token = () => env('TELEGRAM_BOT_TOKEN', '');
const api_base = () => env('TELEGRAM_API', 'https://api.telegram.org');
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();                                  // the profile of the chat being served / notified follows every await
const curProf = () => (als.getStore() || {}).prof || 'meca';
// Profiles: every allowed chat follows "meca" (mécanique) or "elec" (électrique & automatique): its own article filter, wording and notifications.
// TELEGRAM_PROFILES=123456:meca,789012:elec   (a chat that is not listed gets TELEGRAM_DEFAULT_PROFILE, "meca" by default)
const PROFILES = { meca: { name: 'mécanique' }, elec: { name: 'électrique & automatique' }, both: { name: 'mécani\u200bque + électrique & automatique' } };
// profiles: meca, elec, both (= mécanique AND électrique & automatique: both article lists, OF kept); written meca / elec / both (also meca+elec, tout)
const normProf = (v) => { const x = String(v || '').trim(); return /^(both|all|tout|m[eé]ca\w*\s*[+&]\s*[eé]lec|[eé]lec\w*\s*[+&]\s*m[eé]ca)/i.test(x) ? 'both' : /^([eé]lec|auto)/i.test(x) ? 'elec' : 'meca'; };
function profileOf(chat) {
  for (const it of String(env('TELEGRAM_PROFILES', '')).split(/[,;\s]+/)) { const i = it.indexOf(':'); if (i > 0 && it.slice(0, i).trim() === String(chat)) return normProf(it.slice(i + 1)); }
  return normProf(env('TELEGRAM_DEFAULT_PROFILE', 'meca'));
}
const loc = (text, prof) => (prof === 'elec' ? String(text).replace(/mécaniques?/g, 'élec. & auto.').replace(/Mécaniques?/g, 'Élec. & auto.') : prof === 'both' ? String(text).replace(/mécaniques?/g, 'méca. + élec.').replace(/Mécaniques?/g, 'Méca. + élec.') : text);   // wording of the messages for the électrique chats
const locKb = (kb, prof) => (kb === MENU && prof === 'elec' ? locKb(MENU_ELEC, prof) : kb && prof !== 'meca' && (kb.keyboard || kb.inline_keyboard) ? { ...kb, ...(kb.keyboard ? { keyboard: kb.keyboard.map((r) => r.map((x) => loc(x, prof))) } : {}), ...(kb.inline_keyboard ? { inline_keyboard: kb.inline_keyboard.map((r) => r.map((b) => ({ ...b, text: loc(b.text, prof) }))) } : {}) } : kb);
const allowed = () => new Set(String(env('TELEGRAM_ALLOWED_CHATS', '')).split(',').map((s) => s.trim()).filter(Boolean));
// "Mécanique" = the middle part of the article code (e.g. MEC-ROUL-0012 -> ROUL) is one of these, and/or the famille / sous-famille name contains a TELEGRAM_MECA_MATCH word
const DEFAULT_CODES = 'roul,cour,ecsr,join,crem,fero,atch,chai,divmec,poul,srax,usi,pali,parh,axxe,usin,tapi,vebl,bage,fili,redu,accp,garn,roue,chem,srcl,vent,guid,patn,rail,aimt,flsq';
// Exact names of the "mécanique" sous-familles, one per line in backend/meca-sousfamilles.txt (TELEGRAM_MECA_SOUSFAMILLES_FILE to move it)
const sfCaches = new Map();
function sfRead(file) {
  try {
    const mt = fs.statSync(file).mtimeMs; const c = sfCaches.get(file);
    if (!c || c.mtime !== mt) {
      const seen = new Set(); const list = [];
      fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l[0] !== '#').forEach((l) => { const k = l.toLowerCase(); if (!seen.has(k)) { seen.add(k); list.push(l); } });
      sfCaches.set(file, { mtime: mt, list: list.slice(0, 400) });
    }
    return sfCaches.get(file).list;
  } catch (e) { return []; }
}
const sousFamilles = () => sfRead(env('TELEGRAM_MECA_SOUSFAMILLES_FILE', path.join(__dirname, '..', 'meca-sousfamilles.txt')));
// the "électrique & automatique" profile: exact sous-famille names in backend/elec-sousfamilles.txt (TELEGRAM_ELEC_SOUSFAMILLES_FILE), and/or TELEGRAM_ELEC_MATCH (famille / sous-famille name contains)
const sousFamillesElec = () => sfRead(env('TELEGRAM_ELEC_SOUSFAMILLES_FILE', path.join(__dirname, '..', 'elec-sousfamilles.txt')));
const patternsElec = () => String(env('TELEGRAM_ELEC_MATCH', '')).split(',').map((x) => x.trim()).filter(Boolean).slice(0, 6);
const lit = (v) => "N'" + String(v).replace(/'/g, "''") + "'";
// With a sous-famille list and no explicit TELEGRAM_MECA_CODES, the article-code rule is off (the list is the definition).
const codes = () => (/^\s*(off|none|aucun|-)\s*$/i.test(String(env('TELEGRAM_MECA_CODES', ''))) || (env('TELEGRAM_MECA_CODES', '') === '' && sousFamilles().length)) ? [] : [...new Set(String(env('TELEGRAM_MECA_CODES', DEFAULT_CODES)).split(/[\s,;]+/).map((c) => c.trim().toLowerCase()).filter((c) => /^[a-z0-9]{2,12}$/.test(c)))];
const NORM = "'-' + replace(replace(replace(replace(ax.code_article, '/', '-'), '.', '-'), ' ', '-'), '_', '-') + '-'";   // MEC.ROUL/01 -> -MEC-ROUL-01-
const codeOr = () => codes().map((c) => `(${NORM}) collate Latin1_General_CI_AI like '%-${c}-%'`).join(' or ');
const patterns = () => String(env('TELEGRAM_MECA_MATCH', '')).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 6);
const pollMs = () => Math.max(10, Number(env('TELEGRAM_POLL_SEC', 60))) * 1000;
const showValues = () => /^(1|true|oui|yes)$/i.test(env('TELEGRAM_SHOW_VALUES', ''));
const ofFrom = () => (/^\d{4}-\d{2}-\d{2}$/.test(env('TELEGRAM_OF_FROM', '')) ? env('TELEGRAM_OF_FROM', '') : '2026-05-01');
const OF_RANGE = 'isnull(a.date_consultation, a.date_prevu) >= cast(@ofFrom as date)';   // only the OF created on / after TELEGRAM_OF_FROM (2026-05-01)
const stateFile = () => env('TELEGRAM_STATE_FILE', path.join(__dirname, '..', 'telegram-state.json'));

// ---------- small helpers
const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const fmtD = (v) => { if (!v) return ''; const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10); return s.split('-').reverse().join('/'); };
const fmtT = (v) => { if (!v) return ''; if (v instanceof Date) return v.toISOString().slice(11, 16); const m = /(\d{1,2}):(\d{2})/.exec(String(v)); return m ? `${pad(m[1])}:${m[2]}` : ''; };
const n2 = (v) => Number(v || 0).toLocaleString('fr-FR', { maximumFractionDigits: 2 });
const m3 = (v) => Number(v || 0).toLocaleString('fr-FR', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
const t = (s, n) => { s = String(s == null ? '' : s).trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

const PERIODS = { today: "Aujourd'hui", yday: 'Hier', w7: '7 jours', month: 'Ce mois' };
function period(k) {
  const now = new Date(); const today = iso(now);
  if (k === 'yday') { const y = iso(addDays(now, -1)); return { from: y, to: y, label: 'hier ' + fmtD(y) }; }
  if (k === 'w7') return { from: iso(addDays(now, -6)), to: today, label: 'les 7 derniers jours' };
  if (k === 'month') return { from: today.slice(0, 8) + '01', to: today, label: 'ce mois-ci' };
  return { from: today, to: today, label: "aujourd'hui " + fmtD(today) };
}

// "mécanique" condition on an article column; bind() adds the parameters to a request
function mecaCond(col) {
  const parts = [];
  if (codes().length) parts.push(`exists (select 1 from article ax where ax.id = ${col} and (${codeOr()}))`);
  if (sousFamilles().length) parts.push(`exists (select 1 from tableau_article_sous_famille ts inner join sous_famille sg on sg.id = ts.id_sous_famille where ts.id_article = ${col} and ltrim(rtrim(sg.designation)) collate Latin1_General_CI_AI in (${sousFamilles().map(lit).join(', ')}))`);
  if (patterns().length) {
    const ors = patterns().map((_, i) => `f.designation collate Latin1_General_CI_AI like @m${i} or sf.designation collate Latin1_General_CI_AI like @m${i}`).join(' or ');
    parts.push(`exists (select 1 from tableau_article_sous_famille tt inner join sous_famille sf on sf.id = tt.id_sous_famille inner join famille f on f.id = sf.id_famille where tt.id_article = ${col} and (${ors}))`);
  }
  return parts.length ? '(' + parts.join(' or ') + ')' : '1 = 0';
}
function elecCond(col) {
  const parts = [];
  if (sousFamillesElec().length) parts.push(`exists (select 1 from tableau_article_sous_famille te inner join sous_famille se on se.id = te.id_sous_famille where te.id_article = ${col} and ltrim(rtrim(se.designation)) collate Latin1_General_CI_AI in (${sousFamillesElec().map(lit).join(', ')}))`);
  if (patternsElec().length) {
    const ors = patternsElec().map((_, i) => `fe.designation collate Latin1_General_CI_AI like @e${i} or se2.designation collate Latin1_General_CI_AI like @e${i}`).join(' or ');
    parts.push(`exists (select 1 from tableau_article_sous_famille tf inner join sous_famille se2 on se2.id = tf.id_sous_famille inner join famille fe on fe.id = se2.id_famille where tf.id_article = ${col} and (${ors}))`);
  }
  return parts.length ? '(' + parts.join(' or ') + ')' : '1 = 0';
}
// the article filter of the chat being served (mécanique or électrique & automatique)
const meca = (col) => (curProf() === 'elec' ? elecCond(col) : curProf() === 'both' ? `(${mecaCond(col)} or ${elecCond(col)})` : mecaCond(col));
function bind(request) { patternsElec().forEach((p, i) => request.input('e' + i, sql.NVarChar, '%' + p + '%')); request.input('ofFrom', sql.NVarChar, ofFrom()); patterns().forEach((p, i) => request.input('m' + i, sql.NVarChar, '%' + p + '%')); return request; }
async function q(text, params = {}) {
  const pool = await getPool(); const r = bind(pool.request());
  for (const [k, v] of Object.entries(params)) r.input(k, sql.NVarChar, v == null ? null : String(v));
  return (await r.query(text)).recordset;
}

// ---------- Telegram API
let running = false; let offset = 0; let timer = null; let inPoll = false;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const netWhy = (e) => { const c = e && e.cause; return c ? `${c.code || c.name || ''} ${c.message || ''}`.trim() : (e && e.message) || String(e); };
// A dropped connection ("fetch failed": reset socket, DNS hiccup, proxy) is retried; getUpdates is retried by its own loop.
async function api(method, body, timeoutMs = 35000) {
  const tries = method === 'getUpdates' ? 1 : 3; let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`${api_base()}/bot${token()}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(timeoutMs) });
      const j = await res.json().catch(() => ({}));
      if (!j.ok) { const e = new Error(`Telegram ${method}: ${j.description || res.status}`); e.code = j.error_code || res.status; if (e.code === 429) { await sleepMs(((j.parameters && j.parameters.retry_after) || 2) * 1000); last = e; continue; } throw e; }
      return j.result;
    } catch (e) {
      if (e.code) throw e;                                  // an answer from Telegram: not a network problem
      last = new Error(`réseau vers Telegram (${method}) : ${netWhy(e)}`); last.net = true;
      if (i < tries - 1) await sleepMs(700 * (i + 1));
    }
  }
  throw last;
}
const MENU = { keyboard: [['📋 OF', '📊 Résumé du jour'], ['🔧 BSM mécanique', '📦 Sorties magasin'], ['📥 Réceptions', '🔔 Notifications'], ['🔎 Filtre mécanique', 'ℹ️ Aide']], resize_keyboard: true, is_persistent: true };
const periodKb = (cmd, cur) => ({ inline_keyboard: [Object.entries(PERIODS).map(([k, l]) => ({ text: (k === cur ? '• ' : '') + l, callback_data: `p:${cmd}:${k}` }))] });
// the électrique & automatique chats have no OF at all: neither the button nor the OF notifications
const MENU_ELEC = { keyboard: [['📊 Résumé du jour', '🔧 BSM mécanique'], ['📦 Sorties magasin', '📥 Réceptions'], ['🔔 Notifications', '🔎 Filtre mécanique'], ['ℹ️ Aide']], resize_keyboard: true, is_persistent: true };
const OF_KINDS = ['of', 'ofr', 'etat'];
const OF_MODES = [['open', 'En cours'], ['late', 'En retard'], ['partial', 'Partiellement soldés'], ['done', 'Soldés (30 j)'], ['other', 'Autres états'], ['all', 'Tous']];
const ofKb = (cur) => ({ inline_keyboard: [0, 2, 4].map((i) => OF_MODES.slice(i, i + 2).map(([k, l]) => ({ text: (k === cur ? '• ' : '') + l, callback_data: `o:${k}` }))) });

function chunks(text, max = 3800) {
  const out = []; let cur = '';
  for (const line of String(text).split('\n')) {
    if ((cur + '\n' + line).length > max && cur) { out.push(cur); cur = line; } else cur = cur ? cur + '\n' + line : line;
  }
  if (cur) out.push(cur); return out;
}
async function send(chat, text, kb) {
  const prof = profileOf(chat); kb = locKb(kb, prof); const parts = chunks(loc(text, prof));
  for (let i = 0; i < parts.length; i++) {
    await api('sendMessage', { chat_id: chat, text: parts[i], parse_mode: 'HTML', disable_web_page_preview: true, ...(i === parts.length - 1 && kb ? { reply_markup: kb } : {}) }, 20000);
  }
}
async function edit(chat, msgId, text, kb) {
  const prof = profileOf(chat); text = loc(text, prof); kb = locKb(kb, prof);
  try { await api('editMessageText', { chat_id: chat, message_id: msgId, text: chunks(text)[0], parse_mode: 'HTML', disable_web_page_preview: true, ...(kb ? { reply_markup: kb } : {}) }, 20000); }
  catch (e) { if (!/not modified/i.test(e.message)) await send(chat, text, kb); }
}

// ---------- state
let state = null;
function loadState() {
  if (state) return state;
  try { state = JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch (e) { state = {}; }
  state.chats = state.chats || {}; state.seen = state.seen || null; state.lastDaily = state.lastDaily || ''; return state;
}
function saveState() { try { fs.writeFileSync(stateFile(), JSON.stringify(state, null, 1)); } catch (e) { console.error('telegram: cannot write', stateFile(), e.message); } }
const alertsOn = (chat) => (loadState().chats[chat] || {}).alerts !== false;
// every automatic message belongs to one kind; each chat can switch each kind on or off
const KINDS = [['bsm', '🔧 BSM mécanique'], ['rec', '📥 Réceptions mécaniques'], ['brm', '↩️ Retours magasin (BRM)'], ['of', '📋 Nouveaux OF'], ['ofr', "✅ Réceptions sur OF"], ['etat', "🔄 Changements d'état d'OF"], ['daily', '📊 Résumé quotidien']];
const kindsFor = (chat) => (profileOf(chat) === 'elec' ? KINDS.filter(([k]) => !OF_KINDS.includes(k)) : KINDS);
const kindOn = (chat, k) => alertsOn(chat) && !((loadState().chats[chat] || {}).off || {})[k];
function notifPanel(chat) {
  const KS = kindsFor(chat); const on = KS.filter(([k]) => kindOn(chat, k)).length;
  const text = head('🔔', 'Notifications', alertsOn(chat) ? `${on} sur ${KS.length} activée(s) pour cette conversation` : 'toutes coupées pour cette conversation')
    + '\nAppuyez sur un type pour l\'activer (✅) ou le couper (🔕).';
  const rows = KS.map(([k, l]) => [{ text: `${kindOn(chat, k) ? '✅' : '🔕'} ${l}`, callback_data: `n:${k}` }]);
  rows.push([{ text: '✅ Tout activer', callback_data: 'n:all' }, { text: '🔕 Tout couper', callback_data: 'n:none' }]);
  return { text, kb: { inline_keyboard: rows } };
}
function setNotif(chat, k) {
  const st = loadState(); const c = st.chats[chat] = st.chats[chat] || {}; c.off = c.off || {};
  if (k === 'all') { c.alerts = true; c.off = {}; } else if (k === 'none') c.alerts = false;
  else if (KINDS.some(([x]) => x === k)) { c.alerts = true; if (c.off[k]) delete c.off[k]; else c.off[k] = true; }
  saveState();
}

// ---------- data -> text
const head = (icon, title, sub) => `${icon} <b>${esc(title)}</b>${sub ? '\n<i>' + esc(sub) + '</i>' : ''}\n`;
const none = '\nAucune donnée sur la période.';
const mecaOr = () => patterns().map((_, i) => `f.designation collate Latin1_General_CI_AI like @m${i} or sf.designation collate Latin1_General_CI_AI like @m${i}`).join(' or ') || '1 = 0';
// an empty list is only normal if the "mécanique" filter does match some articles: say so when it matches none
async function emptyHint() {
  try {
    const n = Number(((await q(`select count(*) as n from article a where a.deleted = 0 and ${meca('a.id')}`))[0] || {}).n) || 0;
    if (curProf() === 'elec') return n ? `\n(${n} article(s) élec. & auto. reconnus, aucun mouvement sur la période)` : '\n\n⚠️ <b>Le filtre « électrique & automatique » ne reconnaît aucun article.</b>\nOuvrez 🔎 <b>Filtre élec. & auto.</b> : complétez le fichier backend/elec-sousfamilles.txt (une sous-famille par ligne) puis redémarrez le serveur.';
    return n ? `\n(${n} article(s) mécaniques reconnus, aucun mouvement sur la période)` : '\n\n⚠️ <b>Le filtre « mécanique » ne reconnaît aucun article.</b>\nOuvrez 🔎 <b>Filtre mécanique</b> pour voir ce qui est reconnu (réglage TELEGRAM_MECA_CODES / TELEGRAM_MECA_MATCH dans le fichier .env).';
  } catch (e) { return ''; }
}

// "Emplacement" column of Historique BSM in the desktop app = the equipment (arbre équipement) the BSM is made for (bsm_equipement -> equipement.designation); a BSM may list several
const empl = (al) => `(select stuff((select distinct ', ' + ltrim(rtrim(eq.designation)) from bsm_equipement be inner join equipement eq on eq.id = be.id_equipement where be.id_bsm = ${al}.id and eq.designation is not null for xml path(''), type).value('.', 'nvarchar(max)'), 1, 2, '')) as empl`;
const emplTxt = (r) => (r.empl && String(r.empl).trim() ? ` · 📍 ${esc(t(String(r.empl).trim(), 80))}` : '');
async function bsmText(p) {
  const rows = await q(`select top 600 b.id, b.date_bsm, b.heure_bsm, b.n_ot, b.type_stock, u.login as createur, i.nom as receptionniste,
      a.code_article, a.designation, ba.quantite, ${empl('b')}
    from bsm b inner join bsm_article ba on ba.id_bsm = b.id inner join article a on a.id = ba.id_article
    left join utilisateur u on u.id = b.createur left join intervenant i on i.id = b.id_receptionniste
    where b.date_bsm between cast(@from as date) and cast(@to as date) and ba.quantite <> 0 and ${meca('ba.id_article')}
    order by b.id desc`, { from: p.from, to: p.to });
  const by = new Map(); rows.forEach((r) => { if (!by.has(r.id)) by.set(r.id, { r, lines: [] }); by.get(r.id).lines.push(r); });
  let out = head('🔧', 'BSM mécanique', p.label) + `\n<b>${by.size}</b> BSM · <b>${rows.length}</b> ligne(s)\n`;
  if (!by.size) return out + none + await emptyHint();
  [...by.values()].slice(0, 12).forEach(({ r, lines }) => {
    out += `\n<b>BSM n° ${r.id}</b> · ${fmtD(r.date_bsm)} ${fmtT(r.heure_bsm)}${r.n_ot ? ' · OT ' + esc(r.n_ot) : ''}${emplTxt(r)}\n<i>${esc(r.type_stock || '')}${r.receptionniste ? ' · pour ' + esc(r.receptionniste) : ''}${r.createur ? ' · saisi par ' + esc(r.createur) : ''}</i>\n`;
    lines.slice(0, 8).forEach((l) => { out += `  • ${esc(t(l.designation, 40))} <code>${esc(l.code_article)}</code> × <b>${n2(l.quantite)}</b>\n`; });
    if (lines.length > 8) out += `  … et ${lines.length - 8} autre(s) ligne(s)\n`;
  });
  if (by.size > 12) out += `\n… et ${by.size - 12} autre(s) BSM (réduisez la période ou ouvrez /comparaison).`;
  return out;
}

async function sortiesText(p) {
  const rows = await q(`select top 15 a.code_article, a.designation, sum(ba.quantite) as qt, count(distinct b.id) as nb, sum(ba.quantite * isnull(a.prix_ht, 0)) as valeur
    from bsm_article ba inner join bsm b on b.id = ba.id_bsm inner join article a on a.id = ba.id_article
    where b.date_bsm between cast(@from as date) and cast(@to as date) and ba.quantite <> 0 and ${meca('ba.id_article')}
    group by a.code_article, a.designation order by sum(ba.quantite) desc`, { from: p.from, to: p.to });
  const tot = (await q(`select count(distinct b.id) as nb, count(distinct ba.id_article) as arts, sum(ba.quantite * isnull(a.prix_ht, 0)) as valeur
    from bsm_article ba inner join bsm b on b.id = ba.id_bsm inner join article a on a.id = ba.id_article
    where b.date_bsm between cast(@from as date) and cast(@to as date) and ba.quantite <> 0 and ${meca('ba.id_article')}`, { from: p.from, to: p.to }))[0] || {};
  let out = head('📦', 'Sorties magasin mécanique', p.label) + `\n<b>${tot.nb || 0}</b> BSM · <b>${tot.arts || 0}</b> article(s) sorti(s)`;
  if (showValues()) out += ` · valeur <b>${m3(tot.valeur)}</b> TND HT`;
  out += '\n';
  if (!rows.length) return out + none + await emptyHint();
  out += '\n<b>Les plus sortis</b>\n';
  rows.forEach((r, i) => { out += `${i + 1}. ${esc(t(r.designation, 38))} <code>${esc(r.code_article)}</code> : <b>${n2(r.qt)}</b> (${r.nb} BSM)${showValues() ? ' · ' + m3(r.valeur) : ''}\n`; });
  return out;
}

async function receptionsText(p) {
  const rows = await q(`select top 300 r.id, isnull(r.date_reel, r.date_reception) as d, r.heure_reception, f.nom as fournisseur, c.n_commande,
      a.code_article, a.designation, ra.qt_recu, ra.qt_bon_etat, ra.qt_mauvais_etat
    from reception r inner join reception_article ra on ra.id_reception = r.id inner join article a on a.id = ra.id_article
    left join commande c on c.id = ra.id_commande left join fournisseur f on f.id = c.id_fournisseur
    where isnull(r.date_reel, r.date_reception) between cast(@from as date) and cast(@to as date) and ${meca('ra.id_article')}
    order by r.id desc`, { from: p.from, to: p.to });
  const by = new Map(); rows.forEach((r) => { if (!by.has(r.id)) by.set(r.id, { r, lines: [] }); by.get(r.id).lines.push(r); });
  let out = head('📥', 'Réceptions mécaniques', p.label) + `\n<b>${by.size}</b> réception(s) · <b>${rows.length}</b> ligne(s)\n`;
  if (!by.size) return out + none + await emptyHint();
  [...by.values()].slice(0, 10).forEach(({ r, lines }) => {
    out += `\n<b>Réception n° ${r.id}</b> · ${fmtD(r.d)} ${fmtT(r.heure_reception)}\n<i>${esc(r.fournisseur || '')}${r.n_commande ? ' · commande ' + esc(r.n_commande) : ''}</i>\n`;
    lines.slice(0, 8).forEach((l) => { out += `  • ${esc(t(l.designation, 40))} <code>${esc(l.code_article)}</code> : <b>${n2(l.qt_recu)}</b>${Number(l.qt_mauvais_etat) > 0 ? ` ⚠️ ${n2(l.qt_mauvais_etat)} en mauvais état` : ''}\n`; });
    if (lines.length > 8) out += `  … et ${lines.length - 8} autre(s) ligne(s)\n`;
  });
  if (by.size > 10) out += `\n… et ${by.size - 10} autre(s) réception(s).`;
  return out;
}

const OF_BASE = `select a.id, a.n_of, isnull(a.etat, '') as etat, a.date_prevu, a.quantite, isnull(r.recu, 0) as recu, r.derniere, art.code_article, art.designation
  from atelier_creer a left join article art on art.id = a.id_article
  outer apply (select sum(qt_recu) as recu, max(date_reception) as derniere from atelier_reception where id_atelier = a.id) r`;
const ofLine = (r, today) => {
  const reste = Math.max(0, Number(r.quantite) - Number(r.recu)); const late = r.date_prevu && (r.date_prevu instanceof Date ? r.date_prevu.toISOString().slice(0, 10) : String(r.date_prevu).slice(0, 10)) < today && r.etat !== 'Soldé';
  return `${late ? '⏰' : '•'} <b>OF ${esc(r.n_of)}</b> · ${esc(t(r.designation, 38))}\n    ${n2(r.recu)} / ${n2(r.quantite)}${reste > 0 ? ` (reste ${n2(reste)})` : ''} · ${esc(r.etat || 'Sans état')}${r.date_prevu ? ' · prévu ' + fmtD(r.date_prevu) : ''}\n`;
};
async function ofText(mode) {
  const today = iso(new Date());
  const where = { open: "isnull(a.etat, '') <> 'Soldé'", late: "isnull(a.etat, '') <> 'Soldé' and a.date_prevu < cast(getdate() as date)", partial: "isnull(a.etat, '') = 'Partiellement Soldé'",
    done: "isnull(a.etat, '') = 'Soldé' and r.derniere >= dateadd(day, -30, cast(getdate() as date))", other: "isnull(a.etat, '') not in ('Soldé', 'Partiellement Soldé')", all: '1 = 1' }[mode] || '1 = 1';
  const order = mode === 'done' ? 'r.derniere desc' : mode === 'all' ? 'a.id desc' : 'a.date_prevu, a.id';
  const rows = await q(`select top 25 ${OF_BASE.slice(7)} where (${where}) and ${OF_RANGE} order by ${order}`);
  const par = await q(`select isnull(a.etat, '') as etat, count(*) as nb from atelier_creer a where ${OF_RANGE} group by isnull(a.etat, '') order by count(*) desc`);
  const cnt = (await q(`select sum(case when isnull(a.etat, '') <> 'Soldé' then 1 else 0 end) as ouverts, sum(case when isnull(a.etat, '') <> 'Soldé' and a.date_prevu < cast(getdate() as date) then 1 else 0 end) as retard from atelier_creer a where ${OF_RANGE}`))[0] || {};
  const title = { open: 'OF en cours', late: 'OF en retard', partial: 'OF partiellement soldés', done: 'OF soldés (30 derniers jours)', other: 'OF dans un autre état (ni soldé, ni partiellement soldé)', all: 'Tous les OF (les plus récents)' }[mode] || 'OF';
  let out = head('📋', title) + `\n<b>${cnt.ouverts || 0}</b> OF ouvert(s) dont <b>${cnt.retard || 0}</b> en retard\n`
    + 'Par état : ' + par.map((x) => `${esc(x.etat || 'Sans état')} <b>${x.nb}</b>`).join(' · ') + '\n\n';
  if (!rows.length) return out + 'Aucun OF dans cette liste.';
  out += rows.map((r) => ofLine(r, today)).join('\n');
  if (rows.length === 25) out += '\n… liste limitée aux 25 premiers.';
  return out;
}

async function resumeText(p) {
  const one = async (s, params) => ((await q(s, params))[0] || {});
  const pr = { from: p.from, to: p.to };
  const b = await one(`select count(distinct b.id) as nb, count(*) as lignes from bsm_article ba inner join bsm b on b.id = ba.id_bsm where b.date_bsm between cast(@from as date) and cast(@to as date) and ba.quantite <> 0 and ${meca('ba.id_article')}`, pr);
  const r = await one(`select count(distinct r.id) as nb, count(*) as lignes, sum(case when ra.qt_mauvais_etat > 0 then 1 else 0 end) as mauvais from reception r inner join reception_article ra on ra.id_reception = r.id where isnull(r.date_reel, r.date_reception) between cast(@from as date) and cast(@to as date) and ${meca('ra.id_article')}`, pr);
  const elec = curProf() === 'elec';
  const o = elec ? {} : await one(`select sum(case when isnull(a.etat, '') <> 'Soldé' then 1 else 0 end) as ouverts, sum(case when isnull(a.etat, '') <> 'Soldé' and a.date_prevu < cast(getdate() as date) then 1 else 0 end) as retard from atelier_creer a where ${OF_RANGE}`);
  const orc = elec ? {} : await one(`select count(*) as nb, sum(r.qt_recu) as qt from atelier_reception r inner join atelier_creer a on a.id = r.id_atelier where r.date_reception between cast(@from as date) and cast(@to as date) and ${OF_RANGE}`, pr);
  return head('📊', 'Résumé', p.label)
    + `\n🔧 BSM mécanique : <b>${b.nb || 0}</b> (${b.lignes || 0} ligne(s))`
    + `\n📥 Réceptions mécaniques : <b>${r.nb || 0}</b> (${r.lignes || 0} ligne(s))${Number(r.mauvais) > 0 ? ` · ⚠️ ${r.mauvais} avec articles en mauvais état` : ''}`
    + (elec ? '' : `\n📋 OF : <b>${o.ouverts || 0}</b> ouvert(s), <b>${o.retard || 0}</b> en retard${Number(o.retard) > 0 ? ' ⏰' : ''}`
      + `\n✅ Réceptions d'OF : <b>${orc.nb || 0}</b>${orc.nb ? ' (' + n2(orc.qt) + ' pièces)' : ''}`);
}

async function filtreElecText() {
  let out = head('🔎', 'Filtre « électrique & automatique »'); let found = 0;
  const names = sousFamillesElec();
  if (names.length) {
    const rows = await q(`select k.n as nom, count(distinct ts.id_article) as nb from (values ${names.map((n) => '(' + lit(n) + ')').join(',')}) k(n)
      left join sous_famille sg on ltrim(rtrim(sg.designation)) collate Latin1_General_CI_AI = k.n collate Latin1_General_CI_AI
      left join tableau_article_sous_famille ts on ts.id_sous_famille = sg.id group by k.n order by count(distinct ts.id_article) desc`);
    const tot = rows.reduce((x, r) => x + Number(r.nb), 0); found += tot;
    out += `\n<b>Sous-familles</b> : ${names.length} noms dans elec-sousfamilles.txt · <b>${tot}</b> article(s)\n`;
    out += rows.filter((r) => Number(r.nb) > 0).slice(0, 25).map((r) => `• ${esc(t(r.nom, 40))} : ${r.nb}`).join('\n') + '\n';
    const none0 = rows.filter((r) => !Number(r.nb)).map((r) => r.nom);
    if (none0.length) out += `\n⚠️ Noms sans article (faute de frappe ou sous-famille vide) : ${none0.map((n) => esc(n)).join(' · ')}\n`;
  }
  if (patternsElec().length) {
    const ors = patternsElec().map((_, i) => `f.designation collate Latin1_General_CI_AI like @e${i} or sf.designation collate Latin1_General_CI_AI like @e${i}`).join(' or ');
    const rows = await q(`select f.designation as famille, sf.designation as sous_famille, count(distinct tt.id_article) as nb from famille f inner join sous_famille sf on sf.id_famille = f.id inner join tableau_article_sous_famille tt on tt.id_sous_famille = sf.id where ${ors} group by f.designation, sf.designation order by f.designation, sf.designation`);
    found += rows.length; out += `\n<b>Famille / sous-famille</b> contenant <code>${esc(patternsElec().join(', '))}</code>`;
    rows.forEach((r) => { out += `\n• ${esc((r.famille || '').trim())} › ${esc((r.sous_famille || '').trim())} : ${r.nb} article(s)`; });
  }
  if (!names.length && !patternsElec().length) out += '\n⚠️ <b>Le filtre est vide.</b> Écrivez les sous-familles (une par ligne) dans le fichier backend/elec-sousfamilles.txt, ou un mot dans TELEGRAM_ELEC_MATCH (fichier .env), puis redémarrez le serveur.';
  else if (!found) out += '\n⚠️ <b>Rien ne correspond.</b> Vérifiez l\'orthographe des noms.';
  return out;
}
async function filtreText() {
  if (curProf() === 'elec') return filtreElecText();
  if (curProf() === 'both') return (await als.run({ prof: 'meca' }, () => filtreText())).replace(/([mM])écanique/g, '$1écani\u200bque') + '\n\n' + (await filtreElecText());
  let out = head('🔎', 'Filtre « mécanique »'); let found = 0;
  if (codes().length) {
    const rows = await q(`select k.c as code, count(*) as nb from article ax inner join (values ${codes().map((c) => `('${c}')`).join(',')}) k(c) on (${NORM}) collate Latin1_General_CI_AI like '%-' + k.c + '-%' where ax.deleted = 0 group by k.c order by count(*) desc`);
    const by = new Map(rows.map((r) => [String(r.code).toLowerCase(), r.nb])); found += rows.reduce((t, r) => t + Number(r.nb), 0);
    out += `\n<b>Code article</b> (partie du milieu du code) : ${codes().length} repères\n` + codes().map((c) => `<code>${esc(c)}</code> ${by.get(c) || 0}`).join(' · ') + '\n';
    const none0 = codes().filter((c) => !by.get(c)); if (none0.length) out += `\n⚠️ Aucun article pour : ${none0.map((c) => esc(c)).join(', ')}\n`;
  }
  if (sousFamilles().length) {
    const rows = await q(`select k.n as nom, count(distinct ts.id_article) as nb from (values ${sousFamilles().map((n) => '(' + lit(n) + ')').join(',')}) k(n)
      left join sous_famille sg on ltrim(rtrim(sg.designation)) collate Latin1_General_CI_AI = k.n collate Latin1_General_CI_AI
      left join tableau_article_sous_famille ts on ts.id_sous_famille = sg.id group by k.n order by count(distinct ts.id_article) desc`);
    const tot = rows.reduce((t, r) => t + Number(r.nb), 0); found += tot;
    out += `\n<b>Sous-familles mécaniques</b> : ${sousFamilles().length} noms dans meca-sousfamilles.txt · <b>${tot}</b> article(s)\n`;
    out += rows.filter((r) => Number(r.nb) > 0).slice(0, 25).map((r) => `• ${esc(t(r.nom, 40))} : ${r.nb}`).join('\n') + '\n';
    const none0 = rows.filter((r) => !Number(r.nb)).map((r) => r.nom);
    if (none0.length) out += `\n⚠️ Noms sans article (faute de frappe ou sous-famille vide) : ${none0.map((n) => esc(n)).join(' · ')}\n`;
  }
  if (patterns().length) {
    const rows = await q(`select f.designation as famille, sf.designation as sous_famille, count(distinct tt.id_article) as nb
      from famille f inner join sous_famille sf on sf.id_famille = f.id inner join tableau_article_sous_famille tt on tt.id_sous_famille = sf.id
      where ${mecaOr()}
      group by f.designation, sf.designation order by f.designation, sf.designation`);
    found += rows.length; out += `\n<b>Famille / sous-famille</b> contenant <code>${esc(patterns().join(', '))}</code>`;
    rows.forEach((r) => { out += `\n• ${esc((r.famille || '').trim())} › ${esc((r.sous_famille || '').trim())} : ${r.nb} article(s)`; });
  }
  if (!found) {
    const all = await q(`select top 40 f.designation as famille, count(distinct tt.id_article) as nb from famille f inner join sous_famille sf on sf.id_famille = f.id inner join tableau_article_sous_famille tt on tt.id_sous_famille = sf.id group by f.designation order by count(distinct tt.id_article) desc`);
    out += '\n⚠️ <b>Rien ne correspond.</b> Réglez TELEGRAM_MECA_CODES (repères du code article) ou TELEGRAM_MECA_MATCH (mot du nom de famille) dans le fichier .env, puis redémarrez le serveur. Familles existantes :\n' + all.map((r) => `\n• ${esc((r.famille || '').trim())} : ${r.nb} article(s)`).join('');
  }
  return out;
}

const HELP = `ℹ️ <b>Bot Magasin / Atelier</b>
Profil de cette conversation : <b>{PROFIL}</b>

Tout se fait avec les boutons du menu en bas de l'écran.

📋 <b>OF</b> : ordres de fabrication (depuis le {OF_FROM}). Boutons sous la liste : en cours, en retard, partiellement soldés, soldés, autres états, tous.
🔧 <b>BSM mécanique</b> : bons de sortie matière.
📦 <b>Sorties magasin</b> : articles mécaniques les plus sortis.
📥 <b>Réceptions</b> : réceptions mécaniques.
📊 <b>Résumé du jour</b> : l'essentiel de la journée.
Sous chaque résultat, choisissez la période : aujourd'hui, hier, 7 jours, ce mois. Chaque nouveauté arrive aussi toute seule en notification.

🔔 <b>Notifications</b> : choisissez les messages automatiques à recevoir (nouveau BSM, nouvelle réception, retour magasin, nouvel OF, réception d'OF, changement d'état d'OF, résumé quotidien).
🔎 <b>Filtre mécanique</b> : ce que « mécanique » recouvre.

Si le menu a disparu, envoyez n'importe quel message : il revient.`;

// ---------- commands
const TEXT_CMD = { '📋 OF': 'of', '📋 OF en cours': 'of', '🔎 Filtre mécanique': 'filtre', '🔧 BSM mécanique': 'bsm', '📦 Sorties magasin': 'sorties', '📥 Réceptions': 'receptions', '📊 Résumé du jour': 'resume', '🔔 Notifications': 'alertes', '🔔 Alertes': 'alertes', 'ℹ️ Aide': 'aide' };
['elec', 'both'].forEach((pr) => Object.keys(TEXT_CMD).forEach((k) => { const v = loc(k, pr); if (v !== k) TEXT_CMD[v] = TEXT_CMD[k]; }));   // the same buttons, worded for the électrique chats
const PERIOD_CMDS = { bsm: bsmText, sorties: sortiesText, receptions: receptionsText, resume: resumeText };

async function render(cmd, arg) {
  if (PERIOD_CMDS[cmd]) { const k = PERIODS[arg] ? arg : 'today'; return { text: await PERIOD_CMDS[cmd](period(k)), kb: periodKb(cmd, k) }; }
  if ((cmd === 'of' || cmd === 'retard') && curProf() === 'elec') return null;   // no OF for the électrique chats
  if (cmd === 'of' || cmd === 'retard') { const m = cmd === 'retard' ? 'late' : (OF_MODES.some(([k]) => k === arg) ? arg : 'open'); return { text: await ofText(m), kb: ofKb(m) }; }
  if (cmd === 'filtre') return { text: await filtreText() };
  return null;
}

function helpText() {
  let h = HELP.replace('{OF_FROM}', fmtD(ofFrom())).replace('{PROFIL}', PROFILES[curProf()].name);
  if (curProf() === 'elec') h = h.replace(/📋 <b>OF<\/b>[^\n]*\n/, '').replace(', nouvel OF, réception d\'OF, changement d\'état d\'OF', '');
  return h;
}
async function handleCommand(chat, cmd, msgId, arg) {
  if (cmd === 'start' || cmd === 'aide' || cmd === 'help') return send(chat, helpText(), MENU);
  if (cmd === 'alertes' || cmd === 'notifications') {
    if (arg === 'on') setNotif(chat, 'all'); else if (arg === 'off') setNotif(chat, 'none');
    const pn = notifPanel(chat); if (msgId) return edit(chat, msgId, pn.text, pn.kb);
    return send(chat, pn.text, pn.kb);
  }
  try {
    const r = await render(cmd, arg);
    if (!r) return send(chat, '👋 Choisissez une option dans le menu ci-dessous.', MENU);
    if (msgId) return edit(chat, msgId, r.text, r.kb);
    return send(chat, r.text, r.kb);
  } catch (e) {
    console.error('telegram command error:', cmd, e.message);
    return send(chat, '⚠️ La base GMAO ne répond pas pour le moment. Réessayez dans un instant.', MENU);
  }
}

async function onUpdate(u) {
  const m0 = u.message || (u.callback_query && u.callback_query.message);
  return als.run({ prof: m0 ? profileOf(String(m0.chat.id)) : 'meca' }, () => onUpdateInner(u));
}
async function onUpdateInner(u) {
  const cb = u.callback_query; const msg = u.message || (cb && cb.message);
  if (!msg) return;
  const chat = String(msg.chat.id);
  if (!allowed().has(chat)) {
    if (cb) { try { await api('answerCallbackQuery', { callback_query_id: cb.id }); } catch (e) { /* ignore */ } }
    if (!cb) await send(chat, `⛔ Accès non autorisé.\nVotre identifiant Telegram : <code>${esc(chat)}</code>\nTransmettez-le à l'administrateur pour être ajouté.`);
    return;
  }
  if (cb) {
    try { await api('answerCallbackQuery', { callback_query_id: cb.id }); } catch (e) { /* ignore */ }
    const [kind, a, b] = String(cb.data || '').split(':');
    if (kind === 'p') return handleCommand(chat, a, msg.message_id, b);
    if (kind === 'o') return handleCommand(chat, 'of', msg.message_id, a);
    if (kind === 'n') { setNotif(chat, a); const pn = notifPanel(chat); return edit(chat, msg.message_id, pn.text, pn.kb); }
    return;
  }
  const text = String(u.message.text || '').trim(); if (!text) return;
  let cmd = TEXT_CMD[text];
  let arg = '';
  if (!cmd && text[0] === '/') { const m = /^\/([a-z_]+)(?:@\w+)?\s*(.*)$/i.exec(text); if (m) { cmd = m[1].toLowerCase(); arg = m[2].trim().toLowerCase(); } }
  if (!cmd) return send(chat, '👋 Bonjour ! Choisissez une option dans le menu ci-dessous.', MENU);
  if (arg && !((cmd === 'alertes' || cmd === 'notifications') && /^(on|off)$/.test(arg))) arg = '';
  return handleCommand(chat, cmd, null, arg);
}

// ---------- automatic messages
const MAXI = (table) => `select isnull(max(id), 0) as m from ${table}`;
async function baseline() {
  const st = loadState();
  if (st.seen) { if (!st.launch) { st.launch = { at: new Date().toISOString(), bsm: st.seen.bsm.max, rec: st.seen.rec.max }; saveState(); } return; }
  const m = async (tb) => Number((await q(MAXI(tb)))[0].m) || 0;
  st.seen = { bsm: { max: await m('bsm'), above: [] }, rec: { max: await m('reception'), above: [] }, of: { max: await m('atelier_creer'), above: [] }, ofr: { max: await m('atelier_reception'), above: [] } };
  st.launch = st.launch || { at: new Date().toISOString(), bsm: st.seen.bsm.max, rec: st.seen.rec.max };
  saveState();
}
// Announce the documents whose id is above the last one seen. A document whose lines are not saved yet (the desktop saves the header, then the lines)
// is waited for up to 10 minutes. `seen.max` only moves up as far as everything below it has been dealt with.
const waiting = new Map();
async function news(kind0, table, fetchRows, format, extra, dateOf) {
  const kind = (curProf() === 'meca' ? '' : curProf() + ':') + kind0;   // each profile has its own position
  const st = loadState(); const out = [];
  if (!st.seen[kind]) { st.seen[kind] = { max: Number((await q(MAXI(table)))[0].m) || 0, above: [] }; saveState(); return out; }
  const s = st.seen[kind];
  const cutoff = st.launch && st.launch.at ? new Date(new Date(st.launch.at).getTime() - 36 * 3600 * 1000) : null;
  const ids = (await q(`select top 200 id from ${table} where id > @m${extra ? ' and ' + extra : ''} order by id`, { m: s.max })).map((r) => r.id);
  if (!ids.length) return out;
  const rows = await fetchRows(ids);
  const byId = new Map(); rows.forEach((r) => { if (!byId.has(r.id)) byId.set(r.id, []); byId.get(r.id).push(r); });
  let max = s.max; let blocked = false; const above = new Set(s.above);
  for (const id of ids) {
    const lines = byId.get(id);
    if (lines && lines.length && !above.has(id)) {
      // never announce a document dated before the bot was launched (only the new ones): protects against a lost / wrong saved position
      const dt = dateOf ? dateOf(lines[0]) : null; const old = dt && cutoff && new Date(dt) < cutoff;
      if (!old) out.push(format(id, lines)); above.add(id);
    }
    const ready = !!(lines && lines.length);
    // a BSM / réception with no mechanical line is simply not for us: let it go after the grace period (lines may still be on their way)
    const key = kind + id; if (!ready && !above.has(id)) { if (!waiting.has(key)) waiting.set(key, Date.now()); if (Date.now() - waiting.get(key) < 10 * 60 * 1000) blocked = true; else { waiting.delete(key); above.add(id); } }
    if (!blocked) max = id;
  }
  s.max = max; s.above = [...above].filter((i) => i > max); saveState();
  // flood guard: more than TELEGRAM_MAX_NEW documents of one kind in one poll is not "new" activity (lost position, long stop...): one summary line instead
  const cap = Number(env('TELEGRAM_MAX_NEW', 15)) || 15;
  if (out.length > cap) return [`ℹ️ ${out.length} documents (${kind0.toUpperCase()}) ajoutés depuis la dernière vérification : non détaillés. Utilisez le menu pour les consulter.`];
  return out;
}

const touched = new Set();
// part: 'art' = the documents filtered by article (BSM, réceptions, BRM: run once per profile), 'com' = the rest (OF, état: same for every chat)
async function pollNews(part) {
  const art = part !== 'com', com = part !== 'art'; const msgs = []; if (com) touched.clear();
  const mecaLines = (table, lineTbl, key, cols) => async (ids) => q(`select h.id, ${cols} from ${table} h inner join ${lineTbl} l on l.${key} = h.id inner join article a on a.id = l.id_article ${table === 'bsm' ? 'left join utilisateur u on u.id = h.createur left join intervenant i on i.id = h.id_receptionniste' : 'left join commande c on c.id = l.id_commande left join fournisseur f on f.id = c.id_fournisseur left join utilisateur u on u.id = h.reception_par'}
    where h.id in (${ids.join(',')}) and ${meca('l.id_article')} ${table === 'bsm' ? 'and l.quantite <> 0' : ''} order by h.id`);
  const tag = (k) => (arr) => arr.map((text) => ({ kind: k, text }));
  if (art) msgs.push(...tag('bsm')(await news('bsm', 'bsm', mecaLines('bsm', 'bsm_article', 'id_bsm', 'h.date_bsm, h.heure_bsm, h.n_ot, h.type_stock, u.login as createur, i.nom as receptionniste, a.code_article, a.designation, l.quantite, ' + empl('h')),
    (id, ls) => { const r = ls[0]; return `🔧 <b>Nouveau BSM mécanique n° ${id}</b>\n<i>${fmtD(r.date_bsm)} ${fmtT(r.heure_bsm)}${r.n_ot ? ' · OT ' + esc(r.n_ot) : ''}${r.receptionniste ? ' · pour ' + esc(r.receptionniste) : ''}${r.createur ? ' · saisi par ' + esc(r.createur) : ''}</i>${emplTxt(r) ? '\n<i>' + emplTxt(r).slice(3) + '</i>' : ''}\n` + ls.slice(0, 10).map((l) => `  • ${esc(t(l.designation, 40))} <code>${esc(l.code_article)}</code> × <b>${n2(l.quantite)}</b>`).join('\n') + (ls.length > 10 ? `\n  … et ${ls.length - 10} autre(s)` : ''); }, undefined, (r) => r.date_bsm)));
  if (art) msgs.push(...tag('rec')(await news('rec', 'reception', mecaLines('reception', 'reception_article', 'id_reception', 'isnull(h.date_reel, h.date_reception) as d, h.heure_reception, f.nom as fournisseur, c.n_commande, u.login as createur, a.code_article, a.designation, l.qt_recu, l.qt_mauvais_etat'),
    (id, ls) => { const r = ls[0]; return `📥 <b>Nouvelle réception mécanique n° ${id}</b>\n<i>${fmtD(r.d)} ${fmtT(r.heure_reception)}${r.fournisseur ? ' · ' + esc(r.fournisseur) : ''}${r.n_commande ? ' · commande ' + esc(r.n_commande) : ''}${r.createur ? ' · saisi par ' + esc(r.createur) : ''}</i>\n` + ls.slice(0, 10).map((l) => `  • ${esc(t(l.designation, 40))} <code>${esc(l.code_article)}</code> : <b>${n2(l.qt_recu)}</b>${Number(l.qt_mauvais_etat) > 0 ? ` ⚠️ ${n2(l.qt_mauvais_etat)} en mauvais état` : ''}`).join('\n') + (ls.length > 10 ? `\n  … et ${ls.length - 10} autre(s)` : ''); }, undefined, (r) => r.d)));
  if (com) msgs.push(...tag('of')(await news('of', 'atelier_creer', async (ids) => q(`select a.id, a.n_of, a.quantite, a.date_prevu, a.etat, art.designation, art.code_article, u.login as createur from atelier_creer a left join article art on art.id = a.id_article left join utilisateur u on u.id = a.createur where a.id in (${ids.join(',')})`),
    (id, [r]) => `📋 <b>Nouvel OF ${esc(r.n_of)}</b>\n  • ${esc(t(r.designation, 44))} <code>${esc(r.code_article || '')}</code>\n  Quantité <b>${n2(r.quantite)}</b>${r.date_prevu ? ' · prévu le ' + fmtD(r.date_prevu) : ''}${r.createur ? '\n  <i>saisi par ' + esc(r.createur) + '</i>' : ''}`, "isnull(date_consultation, date_prevu) >= cast(@ofFrom as date)")));
  if (com) msgs.push(...tag('ofr')(await news('ofr', 'atelier_reception', async (ids) => q(`select r.id, r.id_atelier, r.qt_recu, r.date_reception, a.n_of, a.quantite, isnull(a.etat, '') as etat, art.designation, u.login as createur, (select sum(qt_recu) from atelier_reception where id_atelier = a.id) as total from atelier_reception r inner join atelier_creer a on a.id = r.id_atelier left join article art on art.id = a.id_article left join utilisateur u on u.id = a.createur where r.id in (${ids.join(',')})`),
    (id, [r]) => touched.add(r.id_atelier) && `✅ <b>Réception sur l'OF ${esc(r.n_of)}</b>\n  • ${esc(t(r.designation, 44))}\n  +<b>${n2(r.qt_recu)}</b> reçu(s) · total ${n2(r.total)} / ${n2(r.quantite)} · <b>${esc(r.etat || '—')}</b>${r.createur ? `\n  <i>OF saisi par ${esc(r.createur)}</i>` : ''}`, "id_atelier in (select a.id from atelier_creer a where " + OF_RANGE + ")", (r) => r.date_reception)));
  if (art) msgs.push(...tag('brm')(await news('brm', 'brm', async (ids) => q(`select h.id, h.date_retour, u.login as createur, a.code_article, a.designation, l.quantite from brm h inner join brm_article l on l.id_brm = h.id inner join article a on a.id = l.id_article left join utilisateur u on u.id = h.retour_par where h.id in (${ids.join(',')}) and ${meca('l.id_article')} and l.quantite <> 0 order by h.id`),
    (id, ls) => `↩️ <b>Nouveau retour magasin mécanique (BRM) n° ${id}</b>\n<i>${fmtD(ls[0].date_retour)}${ls[0].createur ? ' · saisi par ' + esc(ls[0].createur) : ''}</i>\n` + ls.slice(0, 10).map((l) => `  • ${esc(t(l.designation, 40))} <code>${esc(l.code_article)}</code> × <b>${n2(l.quantite)}</b>`).join('\n') + (ls.length > 10 ? `\n  … et ${ls.length - 10} autre(s)` : ''), undefined, (r) => r.date_retour)));
  // an OF changes état (without a réception being entered through the bot's own "réception" message above)
  if (!com) return msgs;
  const st = loadState(); const known = st.ofEtat || null;
  const cur = await q(`select a.id, a.n_of, isnull(a.etat, '') as etat, a.quantite, art.designation, u.login as createur, isnull((select sum(qt_recu) from atelier_reception where id_atelier = a.id), 0) as recu from atelier_creer a left join article art on art.id = a.id_article left join utilisateur u on u.id = a.createur where (isnull(a.etat, '') <> 'Soldé'${known && Object.keys(known).length ? ` or a.id in (${Object.keys(known).map(Number).filter(Number.isInteger).slice(0, 2000).join(',')})` : ''}) and ${OF_RANGE}`);
  const next = {};
  cur.forEach((r) => {
    next[r.id] = r.etat;
    if (known && known[r.id] !== undefined && known[r.id] !== r.etat && !touched.has(r.id)) msgs.push({ kind: 'etat', text: `🔄 <b>OF ${esc(r.n_of)} : changement d'état</b>\n  • ${esc(t(r.designation, 44))}\n  ${esc(known[r.id] || 'Sans état')} → <b>${esc(r.etat || 'Sans état')}</b> · ${n2(r.recu)} / ${n2(r.quantite)}${r.createur ? `\n  <i>OF saisi par ${esc(r.createur)}</i>` : ''}` });
  });
  Object.keys(next).forEach((k) => { if (next[k] === 'Soldé') delete next[k]; });
  st.ofEtat = next; saveState();
  return msgs;
}

async function broadcast(items) {
  for (const chat of allowed()) {
    for (const it of items) { if (!kindOn(chat, it.kind) || (profileOf(chat) === 'elec' && OF_KINDS.includes(it.kind)) || (it.prof && it.prof !== profileOf(chat))) continue; try { await send(chat, it.text); } catch (e) { console.error('telegram send', chat, e.message); } }
  }
}

async function tick() {
  if (inPoll) return; inPoll = true;
  try {
    await baseline();
    const profs = [...new Set([...allowed()].map(profileOf))]; if (!profs.length) profs.push('meca');
    const msgs = await pollNews('com');
    for (const prof of profs) msgs.push(...(await als.run({ prof }, () => pollNews('art'))).map((m) => ({ ...m, prof })));
    if (msgs.length) await broadcast(msgs);
    const st = loadState(); const now = new Date(); const [hh, mm] = String(env('TELEGRAM_DAILY_AT', '17:30')).split(':').map(Number);
    const due = now.getHours() * 60 + now.getMinutes() >= hh * 60 + (mm || 0);
    if (due && st.lastDaily !== iso(now) && now.getDay() !== 0) {
      st.lastDaily = iso(now); saveState();
      const late = await ofText('late');
      for (const prof of profs) { const sum = await als.run({ prof }, () => resumeText(period('today'))); await broadcast([{ kind: 'daily', prof, text: prof === 'elec' ? sum : sum + '\n\n' + late }]); }
    }
  } catch (e) { console.error('telegram poll error:', e.message); } finally { inPoll = false; }
}

// ---------- main loops
async function loop() {
  while (running) {
    try {
      const ups = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] }, 40000);
      for (const u of ups) { offset = u.update_id + 1; try { await onUpdate(u); } catch (e) { console.error('telegram update error:', e.message); } }
    } catch (e) {
      if (e.code === 401) { console.error('telegram: token refusé (401). Bot arrêté.'); running = false; return; }
      console.error('telegram getUpdates:', e.message); await new Promise((r) => setTimeout(r, e.code === 409 ? 30000 : 5000));
    }
  }
}

async function start() {
  if (!token()) { console.log('telegram: TELEGRAM_BOT_TOKEN absent, bot désactivé'); return; }
  if (running) return; running = true;
  if (!allowed().size) console.warn('telegram: TELEGRAM_ALLOWED_CHATS est vide : le bot répondra seulement « accès non autorisé » avec l\'identifiant de chaque conversation.');
  try {
    await api('deleteWebhook', { drop_pending_updates: false }, 15000);
    await api('deleteMyCommands', {}, 15000);
    await api('setMyDescription', { description: 'Suivi du magasin et de l\'atelier : OF, BSM, sorties magasin et réceptions mécaniques, avec notifications automatiques.' }, 15000).catch(() => {});
    await api('setMyShortDescription', { short_description: 'OF, BSM, sorties et réceptions mécaniques' }, 15000).catch(() => {});
    const me = await api('getMe', {}, 15000); console.log(`telegram: bot @${me.username} prêt (${allowed().size} conversation(s) autorisée(s))`);
  } catch (e) { console.error('telegram: démarrage', e.message); }
  for (const chat of allowed()) {
    const c = loadState().chats[chat] = loadState().chats[chat] || {};
    if (!c.menuSent) { try { await send(chat, '👋 Bot Magasin / Atelier prêt. Utilisez les boutons du menu ci-dessous.', MENU); c.menuSent = true; saveState(); } catch (e) { console.error('telegram: menu non envoyé à', chat, '-', e.message); } }
  }
  loop();
  timer = setInterval(tick, pollMs()); setTimeout(tick, 5000);
}
function stop() { running = false; if (timer) clearInterval(timer); timer = null; }

module.exports = { start, stop, _t: { als, profileOf, meca, codes, sousFamilles, onUpdate, tick, period, ofText, resumeText, bsmText, news, loadState, send, baseline } };
