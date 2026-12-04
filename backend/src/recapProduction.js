const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Brick plant daily recap ("recap production"), read from the Excel / CSV file
// that is filled in by hand every day, for the /briqueterie PC page.
//
// The file is never written to. It is read again only when its modification
// time or size changes, so the page can poll it as often as it likes.
//   RECAP_PRODUCTION_FILE  path of the workbook (.xlsx) or of a CSV export of the sheet,
//                          e.g. \\SERVEUR\Production\recap 2026.xlsx
//   RECAP_PRODUCTION_SHEET sheet to read in a workbook (default Feuil2)
//
// Layout expected (the one of Feuil2): one block per month, side by side days.
//   a header row "libellés / date" (or "-") with one date per column from column E,
//   then rows labelled in column B (C for the sub-rows): Nature du produit,
//   Total Production wg, Sortie four 1 wg, Sortie four 2 wg, Total Sortie fours Wg,
//   Total sortie fours pieces (B12, then H16 on the next row), vente en pieces emb / vrac;
//   and, under the block, "TOTAL SORTIE FOUR [B12|H16] DU dd-mm AU dd-mm= n" followed by
//   "taux de casse = x.xx% (n jours)".
// Typing slips are corrected the way a reader would (see warnings): "39+7" is added up,
// a date out of its month or repeated is replaced by the next day, a kiln figure that
// cannot be a wagon count is recomputed from the total.

const PIECES_PER_WAGON = { B12: 3240, H16: 2370 };
const MAX_WAGONS_PER_KILN = 150;

// ---------------------------------------------------------------- xlsx (zip + XML)

function unzip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Fichier Excel illisible (ce n'est pas un .xlsx).");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Fichier Excel illisible (répertoire zip).');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    files.set(name, { method, csize, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return (name) => {
    const f = files.get(name);
    if (!f) return null;
    const start = f.local + 30 + buf.readUInt16LE(f.local + 26) + buf.readUInt16LE(f.local + 28);
    const data = buf.subarray(start, start + f.csize);
    if (f.method === 0) return data.toString('utf8');
    if (f.method === 8) return zlib.inflateRawSync(data).toString('utf8');
    throw new Error('Fichier Excel : compression non prise en charge.');
  };
}

const unxml = (s) => s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
  const k = e.toLowerCase();
  if (k === 'lt') return '<'; if (k === 'gt') return '>'; if (k === 'quot') return '"'; if (k === 'apos') return "'"; if (k === 'amp') return '&';
  return String.fromCodePoint(k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10));
});
const attr = (tag, name) => { const m = tag.match(new RegExp('\\s' + name + '="([^"]*)"')); return m ? unxml(m[1]) : null; };
const texts = (xml) => { let s = ''; xml.replace(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g, (_, t) => { s += unxml(t); }); return s; };

function colIndex(ref) {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function dateStyles(read) {
  const xml = read('xl/styles.xml');
  const isDate = new Set();
  if (!xml) return isDate;
  const custom = new Map();
  xml.replace(/<numFmt\s[^>]*>/g, (t) => { custom.set(Number(attr(t, 'numFmtId')), attr(t, 'formatCode') || ''); });
  const builtinDate = (id) => (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58);
  const customDate = (code) => /[dmy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));
  const xfs = (xml.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/) || [])[1] || '';
  let i = 0;
  xfs.replace(/<xf\s[^>]*>/g, (t) => {
    const id = Number(attr(t, 'numFmtId') || 0);
    if (builtinDate(id) || (custom.has(id) && customDate(custom.get(id)))) isDate.add(i);
    i++;
  });
  return isDate;
}

function excelDate(serial) {
  return new Date(Math.round((serial - 25569) * 86400000)); // 1899-12-30 epoch, UTC
}

function readXlsx(buf, sheetName) {
  const read = unzip(buf);
  const wb = read('xl/workbook.xml');
  const rels = read('xl/_rels/workbook.xml.rels') || '';
  if (!wb) throw new Error('Fichier Excel illisible (workbook.xml absent).');
  const sheets = [];
  wb.replace(/<sheet\s[^>]*>/g, (t) => { sheets.push({ name: attr(t, 'name'), rid: attr(t, 'r:id') }); });
  const sheet = sheets.find((s) => s.name === sheetName) || sheets.find((s) => s.name.toLowerCase() === String(sheetName).toLowerCase());
  if (!sheet) throw new Error(`Feuille « ${sheetName} » introuvable. Feuilles du fichier : ${sheets.map((s) => s.name).join(', ')}.`);
  let target = null;
  rels.replace(/<Relationship\s[^>]*>/g, (t) => { if (attr(t, 'Id') === sheet.rid) target = attr(t, 'Target'); });
  if (!target) throw new Error('Fichier Excel illisible (lien de feuille).');
  target = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
  const xml = read(path.posix.normalize(target));
  if (!xml) throw new Error('Fichier Excel illisible (feuille absente).');

  const shared = [];
  const sst = read('xl/sharedStrings.xml');
  if (sst) sst.replace(/<si>([\s\S]*?)<\/si>/g, (_, si) => { shared.push(texts(si.replace(/<rPh[\s\S]*?<\/rPh>/g, ''))); });
  const isDate = dateStyles(read);

  const grid = [];
  xml.replace(/<row\s[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g, (rowTag, body) => {
    const r = Number(attr(rowTag, 'r')) - 1;
    const row = (grid[r] = []);
    if (!body) return;
    body.replace(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, (_, a, inner) => {
      const tag = ' ' + a;
      const c = colIndex(attr(tag, 'r'));
      const t = attr(tag, 't');
      const s = Number(attr(tag, 's') || 0);
      const v = inner ? (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1] : undefined;
      let val = null;
      if (t === 's') val = v !== undefined ? shared[Number(v)] : null;
      else if (t === 'inlineStr') val = texts(inner || '');
      else if (t === 'str') val = v !== undefined ? unxml(v) : null;
      else if (t === 'e') val = v !== undefined ? unxml(v) : '#ERREUR';
      else if (t === 'b') val = v === '1';
      else if (v !== undefined) { const n = Number(v); val = isDate.has(s) ? excelDate(n) : n; }
      row[c] = val;
    });
  });
  for (let i = 0; i < grid.length; i++) if (!grid[i]) grid[i] = [];
  return grid;
}

// ---------------------------------------------------------------- csv

function readCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/, 1)[0] || '';
  const sep = (first.match(/;/g) || []).length >= (first.match(/,/g) || []).length ? ';' : ',';
  const grid = [[]];
  let cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { grid[grid.length - 1].push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      grid[grid.length - 1].push(cell); cell = ''; grid.push([]);
    } else cell += ch;
  }
  grid[grid.length - 1].push(cell);
  return grid.map((r) => r.map((v) => (v === '' ? null : v)));
}

// ---------------------------------------------------------------- the recap layout

const lc = (v) => (v === null || v === undefined ? '' : String(v)).trim().toLowerCase();
const iso = (d) => d.toISOString().slice(0, 10);

// A number as typed in the sheet: 46, "46", "30,66", "39+7" (summed), "142 930". Null if not a number.
function num(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean' || v instanceof Date) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/[\s\u00a0\u202f]/g, '');
  if (!/^-?[\d.,]+(\+-?[\d.,]+)*$/.test(s)) return null;
  let total = 0;
  for (let part of s.split('+')) {
    if (part.includes(',') && !part.includes('.')) part = part.replace(',', '.');
    else part = part.replace(/,/g, '');
    const n = Number(part);
    if (!Number.isFinite(n)) return null;
    total += n;
  }
  return total;
}

function asDate(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v;
  const s = lc(v);
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (m) return new Date(Date.UTC(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2] - 1, +m[1]));
  return null;
}

const FIRST_DAY_COL = 4; // column E
const LABELS = [
  ['product', (b) => b.startsWith('nature du produit')],
  ['prod', (b) => b.startsWith('total production')],
  ['f1', (b) => /^sortie four\s*1/.test(b)],
  ['f2', (b) => /^sortie four\s*2/.test(b)],
  ['sortie', (b) => b.startsWith('total sortie fours wg')],
  ['pcs', (b) => b.startsWith('total sortie fours pi')],
  ['vente', (b) => b.startsWith('vente en pi')],
];

function isHeaderRow(row) {
  const b = lc(row[1]);
  if (!(b.startsWith('libell') || b === '-')) return false;
  let dates = 0;
  for (let c = FIRST_DAY_COL; c < row.length; c++) if (asDate(row[c])) dates++;
  return dates >= 3;
}

function parseRecap(grid) {
  const warnings = [];
  const warn = (date, text) => warnings.push({ date, text });
  const days = new Map();

  for (let h = 0; h < grid.length; h++) {
    if (!isHeaderRow(grid[h])) continue;
    const header = grid[h];
    // Which row holds what, until the next block.
    const at = {};
    for (let r = h + 1; r < Math.min(grid.length, h + 30); r++) {
      if (isHeaderRow(grid[r])) break;
      const b = lc(grid[r][1]), c = lc(grid[r][2]);
      if (b.startsWith('casse')) break;
      for (const [key, test] of LABELS) {
        if (!b || !test(b)) continue;
        if (key === 'pcs') { at.pcs = r; if (lc(grid[r + 1] && grid[r + 1][2]) === 'h16') at.h16 = r + 1; }
        else if (key === 'vente') { at.emb = r; if (lc(grid[r + 1] && grid[r + 1][2]) === 'vrac') at.vrac = r + 1; }
        else if (!(key in at)) at[key] = r;
      }
      if (!b && c === 'vrac' && at.emb !== undefined && at.vrac === undefined) at.vrac = r;
    }
    if (at.pcs === undefined && at.sortie === undefined) continue;

    // The block's month and year: the most common among its header dates.
    const tally = new Map();
    for (let c = FIRST_DAY_COL; c < header.length; c++) {
      const d = asDate(header[c]);
      if (d) { const k = `${d.getUTCFullYear()}-${d.getUTCMonth()}`; tally.set(k, (tally.get(k) || 0) + 1); }
    }
    const [y, mo] = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0].split('-').map(Number);

    const cell = (key, c) => (at[key] === undefined ? null : grid[at[key]][c]);
    let prev = null;
    const width = Math.max(...Object.values(at).map((r) => grid[r].length), header.length);
    for (let c = FIRST_DAY_COL; c < width; c++) {
      const vals = ['prod', 'f1', 'f2', 'sortie', 'pcs'].map((k) => num(cell(k, c)));
      if (vals.every((v) => v === null || v === 0)) continue;
      const hd = asDate(header[c]);
      let d;
      if (hd) {
        d = new Date(Date.UTC(y, mo, hd.getUTCDate()));
        if (d.getUTCMonth() !== mo) d = null; // 31st typed in a 30-day month
        else if (hd.getUTCMonth() !== mo || hd.getUTCFullYear() !== y) warn(iso(d), `date saisie « ${hd.getUTCDate()}/${hd.getUTCMonth() + 1}/${hd.getUTCFullYear()} » lue comme le ${iso(d)}`);
      }
      if (d && prev && d <= prev) {
        const next = new Date(prev.getTime() + 86400000);
        warn(iso(next), `date « ${iso(d)} » répétée, lue comme le ${iso(next)}`);
        d = next;
      }
      if (!d) {
        if (!prev) continue;
        d = new Date(prev.getTime() + 86400000);
        warn(iso(d), `colonne sans date valide (« ${header[c] === null || header[c] === undefined ? 'vide' : header[c]} »), lue comme le ${iso(d)}`);
      }
      if (d.getUTCMonth() !== mo) continue;
      prev = d;
      const date = iso(d);

      let f1 = num(cell('f1', c)) || 0, f2 = num(cell('f2', c)) || 0;
      const sortie = num(cell('sortie', c)) || 0;
      if (f1 > MAX_WAGONS_PER_KILN) { warn(date, `four 1 = ${f1} wagons, remplacé par ${sortie - f2} (total − four 2)`); f1 = Math.max(0, sortie - f2); }
      if (f2 > MAX_WAGONS_PER_KILN) { warn(date, `four 2 = ${f2} wagons, remplacé par ${sortie - f1} (total − four 1)`); f2 = Math.max(0, sortie - f1); }
      for (const k of ['prod', 'f1', 'f2', 'sortie', 'pcs', 'emb', 'vrac']) {
        const raw = cell(k, c);
        if (raw !== null && raw !== undefined && raw !== '' && num(raw) === null) warn(date, `valeur « ${raw} » illisible (${k === 'pcs' ? 'sortie pièces' : k}), comptée 0`);
      }
      const b12 = num(cell('pcs', c)) || 0, h16 = at.h16 !== undefined ? num(cell('h16', c)) || 0 : null;
      if (days.has(date)) days.delete(date); // the same month copied twice: the later block wins
      days.set(date, {
        date,
        month: date.slice(0, 7),
        product: String(cell('product', c) || '').trim().toUpperCase(),
        prod_wg: round2(num(cell('prod', c)) || 0),
        four1_wg: round2(f1),
        four2_wg: round2(f2),
        sortie_wg: round2(sortie),
        pcs_b12: h16 === null ? null : Math.round(b12),
        pcs_h16: h16 === null ? null : Math.round(h16),
        pcs_total: Math.round(b12 + (h16 || 0)),
        vente_emb: Math.round(num(cell('emb', c)) || 0),
        vente_vrac: Math.round(num(cell('vrac', c)) || 0),
      });
    }
  }

  const list = [...days.values()].sort((a, b) => (a.date < b.date ? -1 : 1));

  // Days missing inside a month (between the 1st and the last day entered).
  const byMonth = new Map();
  for (const d of list) { if (!byMonth.has(d.month)) byMonth.set(d.month, new Set()); byMonth.get(d.month).add(Number(d.date.slice(8))); }
  for (const [m, set] of byMonth) {
    const last = Math.max(...set);
    for (let i = 1; i < last; i++) if (!set.has(i)) warn(`${m}-${String(i).padStart(2, '0')}`, 'jour non saisi');
  }

  return { days: list, casse: parseCasse(grid, list), warnings: warnings.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)) };
}

const round2 = (n) => Math.round(n * 100) / 100;

// Footers: "TOTAL SORTIE FOUR [B12|H16] DU 01-02 AU 15-02=2 260 206" then "taux de casse = 5.09% (15jours)".
function parseCasse(grid, days) {
  const years = new Map();
  for (const d of days) years.set(d.month.slice(5), d.month.slice(0, 4));
  const out = [];
  for (let r = 0; r < grid.length; r++) {
    let m = null;
    for (const v of grid[r] || []) {
      if (typeof v !== 'string') continue;
      m = v.match(/total\s+sortie\s+four\s*(b12|h16)?\s*du\s*(\d{1,2})-(\d{1,2})\s*au\s*(\d{1,2})-(\d{1,2})\s*=\s*([\d\s\u00a0\u202f.,]+)/i);
      if (m) break;
    }
    if (!m) continue;
    let rate = null, nDays = null;
    for (let k = r + 1; k < Math.min(grid.length, r + 3); k++) {
      const t = (grid[k] || []).map((v) => (v === null || v === undefined ? '' : String(v))).join(' ');
      if (!/taux de casse/i.test(t)) continue;
      const rm = t.match(/(\d+(?:[.,]\d+)?)\s*%/), dm = t.match(/\((\d+)\s*jours?\)/i);
      if (rm) rate = Number(rm[1].replace(',', '.'));
      if (dm) nDays = Number(dm[1]);
      break;
    }
    if (rate === null) continue;
    const mm = String(m[3]).padStart(2, '0');
    const year = years.get(mm) || (days.length ? days[days.length - 1].month.slice(0, 4) : String(new Date().getFullYear()));
    const fromDay = Number(m[2]);
    out.push({
      month: `${year}-${mm}`,
      product: (m[1] || 'B12').toUpperCase(),
      from_day: fromDay,
      days: nDays,
      whole_month: fromDay === 1 && nDays !== null && nDays >= 28,
      pieces_declared: Number(m[6].replace(/[^\d]/g, '')) || null,
      rate_pct: rate,
    });
  }
  // Per month and product: the half-months if there are any, else the whole month.
  // A footer copied twice (the same month block kept twice) counts once: the later one wins.
  const unique = new Map();
  for (const c of out) unique.set(`${c.month}|${c.product}|${c.from_day}|${c.whole_month}`, c);
  const keep = [];
  const groups = new Map();
  for (const c of unique.values()) { const k = c.month + c.product; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); }
  for (const g of groups.values()) {
    const halves = g.filter((c) => !c.whole_month);
    const whole = g.find((c) => c.whole_month);
    for (const c of halves.length ? halves : g) keep.push({ ...c, period: halves.length ? (c.from_day === 1 ? 'Q1' : 'Q2') : 'mois', month_rate_pct: whole ? whole.rate_pct : null });
  }
  return keep.sort((a, b) => (a.month + a.product + a.from_day < b.month + b.product + b.from_day ? -1 : 1));
}

// ---------------------------------------------------------------- file + cache

let cache = null; // { key, data }

async function load() {
  const file = process.env.RECAP_PRODUCTION_FILE;
  if (!file) {
    const e = new Error('Fichier non configuré : ajoutez RECAP_PRODUCTION_FILE dans backend/.env puis redémarrez le serveur.');
    e.status = 503; throw e;
  }
  let st;
  try { st = await fs.promises.stat(file); } catch (err) {
    const e = new Error(`Fichier introuvable ou inaccessible : ${path.basename(file)}.`); e.status = 503; throw e;
  }
  const sheet = process.env.RECAP_PRODUCTION_SHEET || 'Feuil2';
  const key = `${st.mtimeMs}|${st.size}|${sheet}`;
  if (cache && cache.key === key) return cache.data;
  const buf = await fs.promises.readFile(file);
  const grid = /\.csv$|\.txt$/i.test(file) ? readCsv(decodeText(buf)) : readXlsx(buf, sheet);
  const parsed = parseRecap(grid);
  const data = { file: path.basename(file), sheet: /\.csv$|\.txt$/i.test(file) ? null : sheet, modified: st.mtime.toISOString(), read_at: new Date().toISOString(), pieces_per_wagon: PIECES_PER_WAGON, ...parsed };
  cache = { key, data };
  return data;
}

function decodeText(buf) {
  const s = buf.toString('utf8');
  return s.includes('\uFFFD') ? buf.toString('latin1') : s; // Excel's "CSV (séparateur : point-virgule)" is Windows-1252
}

async function handler(_req, res) {
  try {
    res.json(await load());
  } catch (err) {
    if (!err.status) console.error('recap production:', err);
    res.status(err.status || 500).json({ error: err.status ? err.message : `Lecture du fichier impossible : ${err.message}` });
  }
}

module.exports = { handler, load, parseRecap, readXlsx, readCsv, num };
