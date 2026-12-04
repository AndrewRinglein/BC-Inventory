// Bulk import of boxes from a spreadsheet (CSV) — the instant-ticket inventory sheet
// kept before this app: one row per box with its serial, distributor, invoice, game,
// form number, the ticket-sheet figures and the cost of that box.
//
// Pure functions: the screen shows the plan, the store carries it out. Nothing here
// writes anything.
//
// The sheet is typed by hand, so the plan checks it the way a careful person would:
//   - games are matched by form number AND name; when they disagree, the name wins
//     only if it clearly names another game (a dragged-down form number), and the
//     row says so
//   - a run of rows where the invoice number, the date and the form number all count
//     up together is spreadsheet auto-fill, not real data; it is put back to the
//     first row of the run (can be switched off)
//   - a year like 2206 is read as 2026, and says so
//   - a box already in the system, or twice in the file, is skipped; a serial that is
//     another row's serial with something stuck on the front is held back for a look
//   - a price far from the game's usual price is flagged, not changed

import { normCode, normSerial, boxesFor } from './scan.js';
import { round2 } from './pricing.js';

// ---------------------------------------------------------------- CSV

/** RFC-4180-ish CSV: quoted fields, doubled quotes, CRLF, a BOM. Returns rows of strings. */
export function parseCsv(text) {
  const s = String(text ?? '').replace(/^﻿/, '');
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
}

// Columns, found by what the header says (the sheet spells "Receits" its own way).
const COLS = [
  ['serial', /serial/],
  ['distributor', /distributor|vendor/],
  ['invoiceDate', /invoice\s*date/],
  ['invoiceNo', /invoice/],
  ['name', /name of game|game\s*name|^game$/],
  ['form', /form/],
  ['inPlay', /put in play|date opened/],
  ['removed', /removed from play|date closed/],
  ['igr', /ideal gross/],
  ['icp', /ideal cash/],
  ['ip', /ideal profit/],
  ['ncp', /non.?cash/],
  ['np', /net profit/],
  ['cost', /cost/],
];

/** Which column holds what. Throws if the essentials are missing. */
export function mapHeader(header) {
  const map = {};
  header.forEach((h, i) => {
    const t = String(h).trim().toLowerCase();
    const hit = COLS.find(([k, re]) => map[k] == null && re.test(t));
    if (hit) map[hit[0]] = i;
  });
  const need = [['serial', 'Game Serial #'], ['name', 'Name of Game'], ['form', 'Game Form #']];
  const missing = need.filter(([k]) => map[k] == null).map(([, l]) => l);
  if (missing.length) throw new Error(`This file has no ${missing.join(' / ')} column. The first row must be the column headings.`);
  return map;
}

export const parseMoney = (v) => {
  const t = String(v ?? '').replace(/[$,\s]/g, '');
  if (t === '' || t === '-') return null;
  const neg = /^\(.*\)$/.test(t);
  const n = Number(t.replace(/[()]/g, ''));
  return Number.isFinite(n) ? round2(neg ? -n : n) : null;
};

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const validYmd = (y, m, d) => {
  const t = new Date(y, m - 1, d);
  return t.getFullYear() === y && t.getMonth() === m - 1 && t.getDate() === d;
};

/**
 * "8/31/2026", "2026-08-31" or "8/31/26" → { ymd, fixed? }. A year far out of range whose
 * digits rearrange into a sensible one (2206 → 2026) is read as that, and `fixed`
 * says what it was. Returns null for blank, { error } for nonsense.
 */
export function parseDate(v, { thisYear = new Date().getFullYear() } = {}) {
  const t = String(v ?? '').trim();
  if (!t) return null;
  let y, m, d;
  let mm = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (mm) { m = +mm[1]; d = +mm[2]; y = +mm[3]; if (mm[3].length === 2) y += 2000; }
  else if ((mm = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/))) { y = +mm[1]; m = +mm[2]; d = +mm[3]; }
  else return { error: `"${t}" is not a date` };
  let fixed = null;
  if (y < 2000 || y > thisYear + 1) {
    const digits = String(y).split('');
    const perms = new Set();
    const perm = (rest, acc) => {
      if (!rest.length) { perms.add(Number(acc)); return; }
      rest.forEach((c, i) => perm([...rest.slice(0, i), ...rest.slice(i + 1)], acc + c));
    };
    perm(digits, '');
    const ok = [...perms].filter((p) => p >= 2000 && p <= thisYear + 1).sort((a, b) => Math.abs(a - thisYear) - Math.abs(b - thisYear));
    if (!ok.length) return { error: `the year in "${t}" is not right` };
    fixed = t; y = ok[0];
  }
  if (!validYmd(y, m, d)) return { error: `"${t}" is not a real date` };
  return { ymd: ymd(y, m, d), fixed };
}

const addDays = (s, n) => {
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(y, m - 1, d + n, 12);
  return ymd(t.getFullYear(), t.getMonth() + 1, t.getDate());
};
const daysBetween = (a, b) => {
  const [y1, m1, d1] = a.split('-').map(Number), [y2, m2, d2] = b.split('-').map(Number);
  return Math.round((new Date(y2, m2 - 1, d2, 12) - new Date(y1, m1 - 1, d1, 12)) / 86400000);
};

// ---------------------------------------------------------------- names

const STOP = new Set(['the', 'of', 'a', 'an', 'on', 'and', 'bingo', 'game']);
const words = (s) => String(s ?? '').toLowerCase().replace(/&/g, ' and ').replace(/\bfour\b/g, '4')
  .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
const squash = (s) => words(s).filter((w) => w !== 'the').join('');
const tokens = (s) => new Set(words(s).filter((w) => !STOP.has(w)).map((w) => w.replace(/s$/, '')));

function dice(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = (s) => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
  const A = grams(a), B = grams(b);
  let hit = 0;
  for (const [g, n] of A) hit += Math.min(n, B.get(g) || 0);
  return (2 * hit) / (a.length - 1 + b.length - 1);
}

const namesOf = (p) => [p.name, ...(p.aliases || [])];

/** The same game by name: same letters, or nearly (a typo like "Mountian"). */
export const sameName = (a, b) => {
  const x = squash(a), y = squash(b);
  return !!x && !!y && (x === y || dice(x, y) >= 0.85);
};

/** Names that could be the same game: one's words inside the other's, or close. */
export function namesAgree(a, b) {
  if (sameName(a, b)) return true;
  const A = tokens(a), B = tokens(b);
  if (A.size && B.size) {
    const sub = (X, Y) => [...X].every((w) => Y.has(w));
    if (sub(A, B) || sub(B, A)) return true;
  }
  return dice(squash(a), squash(b)) >= 0.5;
}

// ---------------------------------------------------------------- games

/**
 * The game a form number belongs to: exact, the alternate code, then the code with a
 * 1–3 letter manufacturer prefix taken off ("IGCR5" → CR5, "GPSBFR500" → BFR500).
 * Only codes of 3+ characters count, so a stripped "R5" can never match.
 */
export function gameByForm(products, form) {
  const f = normCode(form);
  if (!f) return null;
  const exact = (code) => (code.length >= 3 && products.find((p) => normCode(p.form_number) === code))
    || products.find((p) => p.vendor_sku && normCode(p.vendor_sku) === code) || null;
  const hit = exact(f);
  if (hit) return hit;
  for (let k = 1; k <= 3; k++) {
    const m = f.match(new RegExp(`^[A-Z]{${k}}(.+)$`));
    if (m && m[1].length >= 3) { const h = exact(m[1]); if (h) return h; }
  }
  return null;
}

/** A game whose name (or old name) is this name. */
export const gameByName = (products, name) =>
  products.find((p) => p.active !== false && namesOf(p).some((n) => sameName(n, name)))
  || products.find((p) => namesOf(p).some((n) => sameName(n, name))) || null;

/**
 * Which game a row is.
 * → { product, how, warning? }  or  { product: null } (a game the catalog doesn't have)
 */
export function matchGame(products, name, form) {
  const byForm = gameByForm(products, form);
  if (byForm) {
    if (namesOf(byForm).some((n) => namesAgree(n, name))) return { product: byForm, how: 'form' };
    const byName = gameByName(products, name);
    if (byName && byName.id !== byForm.id) {
      return { product: byName, how: 'name',
        warning: `Form # ${form} is ${byForm.name}'s, but the row says "${name}" — imported as ${byName.name}.` };
    }
    return { product: byForm, how: 'form',
      warning: `Name "${name}" is not what the catalog calls form ${byForm.form_number} (${byForm.name}) — matched on the form #.` };
  }
  const byName = gameByName(products, name);
  if (byName) {
    return { product: byName, how: 'name',
      warning: form ? `Form # ${form} is not ${byName.name}'s (${byName.form_number}) — matched on the name.` : undefined };
  }
  return { product: null };
}

/** The distributor a name in the sheet means. */
export function vendorFor(vendors, name) {
  const key = (s) => squash(s).replace(/(inc|llc|co|corp|company)$/, '');
  const n = key(name);
  if (!n) return null;
  return vendors.find((v) => key(v.name) === n)
    || vendors.find((v) => key(v.name).startsWith(n) || n.startsWith(key(v.name))) || null;
}

const trailingNum = (s) => {
  const m = String(s ?? '').match(/^(.*?)(\d+)$/);
  return m ? { head: m[1].toUpperCase(), n: Number(m[2]) } : null;
};
/** b counts up from a by k (same text in front, number + k). */
const stepOf = (a, b) => {
  const x = trailingNum(a), y = trailingNum(b);
  return x && y && x.head === y.head ? y.n - x.n : null;
};

const mode = (xs) => {
  const c = new Map();
  for (const x of xs) c.set(x, (c.get(x) || 0) + 1);
  return [...c.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
};

// ---------------------------------------------------------------- the plan

/**
 * Read the file and work out what importing it would do.
 *
 *   text             the CSV
 *   products, vendors, boxes, shipments   what is in the system now
 *   opts.overrides   { [rowIndex]: gameId | 'new' }   game picked by hand on the preview
 *   opts.include     { [rowIndex]: boolean }          ticked / unticked by hand
 *   opts.fixAutofill put dragged-down invoice / date / form runs back (default true)
 *   opts.fillGamePrices  give games with no price the price most of their boxes cost (default true)
 *
 * → { items, newGames, gamePrices, deliveries, totals, autofillRows }
 */
export function planImport(text, { products = [], vendors = [], boxes = [], shipments = [] } = {}, opts = {}) {
  const { overrides = {}, include = {}, fixAutofill = true, fillGamePrices = true, thisYear } = opts;
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error('The file has no rows under the headings.');
  const map = mapHeader(rows[0]);
  const cell = (r, k) => (map[k] == null ? '' : String(r[map[k]] ?? '').trim());

  // 1. read every row
  let items = rows.slice(1).map((r, i) => {
    const warnings = [];
    const errs = [];
    const date = (k, label) => {
      const d = parseDate(cell(r, k), { thisYear });
      if (d?.error) { errs.push(`${label}: ${d.error}`); return null; }
      if (d?.fixed) warnings.push(`${label} "${d.fixed}" read as ${d.ymd.slice(5, 7)}/${d.ymd.slice(8)}/${d.ymd.slice(0, 4)}.`);
      return d?.ymd || null;
    };
    return {
      index: i,
      line: i + 2,
      serial: normSerial(cell(r, 'serial')),
      distributor: cell(r, 'distributor'),
      invoiceNo: cell(r, 'invoiceNo'),
      invoiceDate: date('invoiceDate', 'Invoice date'),
      name: cell(r, 'name').replace(/\s+/g, ' '),
      form: normCode(cell(r, 'form')),
      inPlay: date('inPlay', 'Date put in play'),
      removed: date('removed', 'Date removed'),
      cost: parseMoney(cell(r, 'cost')),
      snap: {
        ideal_gross_receipts: parseMoney(cell(r, 'igr')),
        ideal_cash_prize: parseMoney(cell(r, 'icp')),
        ideal_profit: parseMoney(cell(r, 'ip')),
        non_cash_prize_value: parseMoney(cell(r, 'ncp')),
        net_profit: parseMoney(cell(r, 'np')),
      },
      orig: null,         // { invoiceNo, invoiceDate, form } when auto-fill was put back
      warnings, errors: errs,
    };
  });

  // 2. spreadsheet auto-fill: same game as the row above, and the invoice number and
  //    the date both count up by the same step — put it back to where the run started
  const autofillRows = [];
  let anchor = null;
  for (let i = 0; i < items.length; i++) {
    const it = items[i], prev = items[i - 1];
    if (prev && anchor && squash(it.name) === squash(prev.name) && it.invoiceDate && prev.raw?.invoiceDate) {
      const k = stepOf(prev.raw.invoiceNo, it.invoiceNo);
      const days = daysBetween(prev.raw.invoiceDate, it.invoiceDate);
      if (k && k > 0 && k <= 31 && days === k) {
        autofillRows.push(it.index);
        it.raw = { invoiceNo: it.invoiceNo, invoiceDate: it.invoiceDate, form: it.form };
        if (fixAutofill) {
          const formStep = stepOf(prev.raw.form, it.form);
          it.orig = { ...it.raw };
          it.invoiceNo = anchor.invoiceNo;
          it.invoiceDate = anchor.invoiceDate;
          if (formStep === k) it.form = anchor.form; else delete it.orig.form;
          const was = [`invoice ${it.orig.invoiceNo}`, `date ${it.orig.invoiceDate}`, it.orig.form && `form ${it.orig.form}`].filter(Boolean).join(', ');
          it.warnings.push(`Looks like spreadsheet auto-fill (${was} count up from the row above) — used the values from line ${anchor.line}.`);
        } else {
          it.warnings.push('Invoice # and date count up from the row above — possibly spreadsheet auto-fill.');
        }
        continue;
      }
    }
    it.raw = { invoiceNo: it.invoiceNo, invoiceDate: it.invoiceDate, form: it.form };
    anchor = { invoiceNo: it.invoiceNo, invoiceDate: it.invoiceDate, form: it.form, line: it.line };
  }

  // 3. which game each row is; games the catalog doesn't have become new games, one per form #
  const newByKey = new Map();
  for (const it of items) {
    const forced = overrides[it.index];
    let m;
    if (forced && forced !== 'new') {
      const p = products.find((x) => x.id === forced);
      m = p ? { product: p, how: 'picked' } : matchGame(products, it.name, it.form);
    } else if (forced === 'new') m = { product: null };
    else m = matchGame(products, it.name, it.form);
    if (m.warning) it.warnings.push(m.warning);
    if (m.product) { it.game = { id: m.product.id }; it.product = m.product; it.how = m.how; continue; }
    const key = it.form || 'N:' + squash(it.name);
    if (!newByKey.has(key)) {
      const v = vendorFor(vendors, it.distributor);
      newByKey.set(key, {
        key, name: it.name, form_number: it.form, vendor_id: v?.id || null, distributor: it.distributor,
        rows: [],
      });
    }
    const g = newByKey.get(key);
    g.rows.push(it);
    it.game = { key };
    it.newGame = g;
    it.how = 'new';
    if (g.rows.length === 1) {
      const like = products.find((p) => p.active !== false && namesOf(p).some((n) => namesAgree(n, it.name)));
      if (like) it.warnings.push(`New game — not in the catalog by form # or name. Close to ${like.name}; pick it in the Game column if it's the same game.`);
    }
    if (!g.vendor_id) it.errors.push(`Distributor "${it.distributor || '(blank)'}" is not one we know — add it under Settings first.`);
  }

  // 4. what to skip or hold back
  const seen = new Map();     // game ref → [{serial, item}]
  const refOf = (it) => it.game.id || 'new:' + it.game.key;
  for (const it of items) {
    it.skip = null;
    it.hold = null;
    if (!it.name && !it.form) { it.skip = 'No game on this row.'; continue; }
    if (!it.serial) { it.hold = 'No serial number — without one the box can\'t be scanned open.'; }
    else {
      if (it.game.id) {
        const dup = boxesFor(boxes, it.game.id, it.serial).find((b) => b.state !== 'on_order');
        if (dup) { it.skip = `Already in the system (${dup.state.replace('_', ' ')}).`; continue; }
      }
      const mine = seen.get(refOf(it)) || [];
      const same = mine.find((x) => x.serial === it.serial);
      if (same) { it.skip = `Same box as line ${same.item.line}.`; continue; }
      const near = mine.find((x) => x.serial.length >= 4 && it.serial.length >= 4
        && (it.serial.endsWith(x.serial) || x.serial.endsWith(it.serial)));
      if (near) it.hold = `Looks like the same box as line ${near.item.line} (serial ${near.serial} vs ${it.serial}) — tick it if it really is a second box.`;
      mine.push({ serial: it.serial, item: it });
      seen.set(refOf(it), mine);
    }
    if (!it.invoiceDate) it.warnings.push('No invoice date — filed under today.');
  }

  // 5. prices far from what the game usually costs
  const byGame = new Map();
  for (const it of items) if (!it.skip && it.cost != null) {
    const r = refOf(it); if (!byGame.has(r)) byGame.set(r, []); byGame.get(r).push(it.cost);
  }
  for (const it of items) {
    if (it.skip || it.cost == null) continue;
    const usual = mode(byGame.get(refOf(it)) || []);
    if (usual > 0 && (it.cost < usual * 0.5 || it.cost > usual * 2)) {
      it.warnings.push(`Price $${it.cost.toFixed(2)} is far from the usual $${usual.toFixed(2)} for this game — check it.`);
    }
  }

  // 6. in or out, and what state each box lands in
  for (const it of items) {
    const auto = !it.skip && !it.hold && !it.errors.length;
    it.include = !it.skip && !it.errors.length && (include[it.index] ?? auto);
    it.state = it.inPlay && it.removed ? 'sold_out' : it.inPlay ? 'opened' : 'in_inventory';
    it.status = it.skip ? 'skip' : it.errors.length ? 'error' : it.hold ? 'hold' : it.warnings.length ? 'warn' : 'ok';
  }

  const kept = items.filter((it) => it.include);

  // 7. new games (only those a kept row uses), priced at what most of their boxes cost
  const newGames = [...newByKey.values()].filter((g) => g.rows.some((r) => r.include)).map((g) => {
    const rs = g.rows.filter((r) => r.include);
    const first = rs[0];
    const igr = first.snap.ideal_gross_receipts;
    const cost = mode(rs.map((r) => r.cost).filter((c) => c != null)) ?? 0;
    return {
      key: g.key, name: g.name, form_number: g.form_number, vendor_id: g.vendor_id,
      cost, tickets: igr != null ? Math.round(igr) : null, price_per_ticket: 1,
      ideal_gross_receipts: igr, ideal_cash_prize: first.snap.ideal_cash_prize, ideal_profit: first.snap.ideal_profit,
      non_cash_prize_value: first.snap.non_cash_prize_value ?? 0, net_profit: first.snap.ideal_profit,
      progressive_amount: 0, boxes: rs.length,
    };
  });

  // 8. games with no price yet get the price most of their boxes in the file cost
  const gamePrices = [];
  if (fillGamePrices) {
    const byId = new Map();
    for (const it of kept) if (it.game.id && it.cost != null) {
      if (!byId.has(it.game.id)) byId.set(it.game.id, []); byId.get(it.game.id).push(it.cost);
    }
    for (const [id, cs] of byId) {
      const p = products.find((x) => x.id === id);
      const c = mode(cs);
      if (p && !(Number(p.cost) > 0) && c > 0) gamePrices.push({ id, name: p.name, cost: c });
    }
  }

  // 9. deliveries: one per invoice + date; an invoice already received that day is reused
  const deliveries = new Map();
  for (const it of kept) {
    const on = it.invoiceDate || null;
    const key = `${normCode(it.invoiceNo)}|${on || ''}`;
    if (!deliveries.has(key)) {
      const existing = (shipments || []).find((s) => normCode(s.invoice_no) === normCode(it.invoiceNo)
        && (s.received_on || '').slice(0, 10) === (on || ''));
      deliveries.set(key, { key, invoice_no: it.invoiceNo, received_on: on, distributor: it.distributor,
        existing_id: it.invoiceNo && existing ? existing.id : null, boxes: 0 });
    }
    deliveries.get(key).boxes++;
    it.delivery = key;
  }

  const totals = {
    rows: items.length,
    importing: kept.length,
    skipped: items.filter((it) => it.skip).length,
    held: items.filter((it) => !it.skip && !it.include).length,
    flagged: kept.filter((it) => it.warnings.length).length,
    value: round2(kept.reduce((a, it) => a + (it.cost ?? (Number(it.product?.cost) || 0)), 0)),
    unpriced: kept.filter((it) => it.cost == null).length,
  };
  return { items, newGames, gamePrices, deliveries: [...deliveries.values()], totals, autofillRows };
}

/**
 * The box rows to insert, once new games have ids and deliveries have shipments.
 *   idFor(item)       → product id
 *   productFor(id)    → product (for the snapshot)
 *   shipmentFor(key)  → shipment id
 */
export function boxRows(plan, { hallId, idFor, productFor, shipmentFor, snapshot, noonIso }) {
  return plan.items.filter((it) => it.include).map((it) => {
    const pid = idFor(it);
    const p = productFor(pid);
    const snap = snapshot(p);
    for (const [k, v] of Object.entries(it.snap)) if (v != null) snap[k] = v;
    if (it.snap.ideal_gross_receipts != null) snap.tickets = Math.round(it.snap.ideal_gross_receipts);
    const received = it.invoiceDate || null;
    const priced = it.cost != null;
    const row = {
      hall_id: hallId, product_id: pid, shipment_id: shipmentFor(it.delivery), source: 'receive',
      serial: it.serial, state: it.state,
      cost: priced ? it.cost : (Number(p?.cost) || 0),
      price_tbd: priced ? false : !(Number(p?.cost) > 0),
      game_snapshot: snap,
      received_on: received, received_at: noonIso(received),
      ordered_at: null,
    };
    if (it.state !== 'in_inventory') { row.opened_on = it.inPlay; row.opened_at = noonIso(it.inPlay); }
    if (it.state === 'sold_out') { row.closed_on = it.removed; row.sold_out_at = noonIso(it.removed); }
    return row;
  });
}
