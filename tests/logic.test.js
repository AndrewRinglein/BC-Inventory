// BC Inventory — logic and store tests. Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

// the demo store keeps its data in localStorage
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { poTotals, nextPoNum, buildDrafts, lineName, fmtMoney } = await import('../src/lib/logic/po.js');
const { canTransition, transition, countByProduct, closedAt } = await import('../src/lib/logic/boxes.js');
const { parseScan, gameForForm, resolveReceiveScan, resolveOpenScan, normCode } = await import('../src/lib/logic/scan.js');
const { checkCount, ticketsIn, gameSnapshot, gameOf, atLocalNoonIso, localYmd } = await import('../src/lib/logic/bc.js');
const { needsCost, needsTickets, needsForm, needsVendor, needsAnyUpdate } = await import('../src/lib/logic/setup.js');
const { buildReport, monthBounds, inPeriod } = await import('../src/lib/logic/report.js');
const { buildDeliveredEmail, buildShortageEmail } = await import('../src/lib/logic/emails.js');
const { receivedLine, missingLine } = await import('../src/lib/logic/receiving.js');
const { CATALOG } = await import('../src/data/catalog.js');
const { DemoStore } = await import('../src/lib/store/demoStore.js');

const G = (over = {}) => ({
  id: 'G1', name: '4 Corner - $500', form_number: 'CR3', vendor_id: 'lib', cost: 0, tickets: 945,
  price_per_ticket: 1, ideal_gross_receipts: 945, ideal_cash_prize: 665, ideal_profit: 280,
  non_cash_prize_value: 0, net_profit: 280, progressive_amount: 0, active: true, ...over,
});
const G2 = G({ id: 'G2', name: 'Jackpot Derby', form_number: '52266', vendor_id: 'clk', cost: 470, tickets: 1806,
  ideal_gross_receipts: 1806, ideal_cash_prize: 1400, ideal_profit: 406, net_profit: 406, progressive_amount: 300 });
const vendors = [{ id: 'lib', name: 'Liberty Gaming', email: 'l@x.com', tax_rate: 0 }, { id: 'clk', name: 'Clarko', email: 'c@x.com', tax_rate: 0 }];

// ---------------------------------------------------------------- catalog seed
test('the seed has all 38 games from the sheet, one per form number', () => {
  assert.equal(CATALOG.products.length, 38);
  const forms = CATALOG.products.map((p) => normCode(p.form));
  assert.equal(new Set(forms).size, 38);
});
test('ticket count equals ideal gross receipts ($1 per ticket)', () => {
  for (const p of CATALOG.products) assert.equal(p.tickets, p.igr, p.name);
});
test('"Libery Gaming" is merged into Liberty Gaming', () => {
  assert.equal(CATALOG.vendors.length, 4);
  assert.equal(CATALOG.products.filter((p) => p.vendor === 'lib').length, 19);
});
test('the colour-split progressive is stored as its total with the breakdown kept', () => {
  const f = CATALOG.products.find((p) => p.name === 'Freedom Flashboard');
  assert.equal(f.prog, 350);
  assert.equal(f.progNote, 'Red: 200, White: 100, Blue: 50');
});
test('numeric form numbers are stored as text', () => {
  assert.equal(CATALOG.products.find((p) => p.name === 'Jackpot Derby').form, '52266');
});

// ---------------------------------------------------------------- scanning
test('a scan splits into form number and serial on the last space', () => {
  assert.deepEqual(parseScan('CR3 0012345'), { form: 'CR3', serial: '0012345' });
  assert.deepEqual(parseScan('  bp52634   991 '), { form: 'BP52634', serial: '991' });
  assert.deepEqual(parseScan('52266\t000777'), { form: '52266', serial: '000777' });
});
test('a scan with no space is not a box barcode', () => {
  assert.equal(parseScan('CR30012345'), null);
  assert.equal(parseScan(''), null);
});
test('serials keep their leading zeros', () => {
  assert.equal(parseScan('CR3 000001').serial, '000001');
});
test('serials match ignoring case, like the Bingo Vision verifier', () => {
  assert.equal(parseScan('bp52634 pack-a1').serial, 'PACK-A1');
  const boxes = [{ id: 'b', product_id: 'G1', serial: 'pack-a1', state: 'in_inventory' }];
  assert.equal(resolveOpenScan('CR3 PACK-A1', { products: [G()], boxes }).ok, true);
  assert.equal(resolveReceiveScan('CR3 Pack-A1', { products: [G()], boxes }).reason, 'duplicate');
});
test('form numbers match case-insensitively, then by the alternate code', () => {
  const ps = [G(), G2, G({ id: 'G3', form_number: 'XCR2', vendor_sku: 'ALT-9' })];
  assert.equal(gameForForm(ps, 'cr3').id, 'G1');
  assert.equal(gameForForm(ps, '52266').id, 'G2');
  assert.equal(gameForForm(ps, 'alt-9').id, 'G3');
  assert.equal(gameForForm(ps, 'NOPE'), null);
});

test('receive: an unknown form number asks for the game to be added', () => {
  const r = resolveReceiveScan('ZZ9 1', { products: [G()], boxes: [] });
  assert.equal(r.reason, 'unknown_game');
  assert.equal(r.form, 'ZZ9');
  assert.equal(r.serial, '1');
});
test('receive: a known game with a new serial is received', () => {
  const r = resolveReceiveScan('CR3 100', { products: [G()], boxes: [] });
  assert.equal(r.ok, true);
  assert.equal(r.product.id, 'G1');
  assert.equal(r.placeholder, null);
});
test('receive: the same game + serial twice is a duplicate', () => {
  const boxes = [{ id: 'b', product_id: 'G1', serial: '100', state: 'in_inventory' }];
  assert.equal(resolveReceiveScan('CR3 100', { products: [G()], boxes }).reason, 'duplicate');
});
test('receive: the same serial on a DIFFERENT game is not a duplicate', () => {
  const boxes = [{ id: 'b', product_id: 'G2', serial: '100', state: 'in_inventory' }];
  assert.equal(resolveReceiveScan('CR3 100', { products: [G(), G2], boxes }).ok, true);
});
test('receive: with a PO, the scan claims that PO\'s placeholder for the game', () => {
  const boxes = [
    { id: 'p1', product_id: 'G1', po_id: 'po1', state: 'on_order', serial: '' },
    { id: 'p2', product_id: 'G1', po_id: 'po2', state: 'on_order', serial: '' },
  ];
  assert.equal(resolveReceiveScan('CR3 5', { products: [G()], boxes, poId: 'po2' }).placeholder.id, 'p2');
  assert.equal(resolveReceiveScan('CR3 5', { products: [G()], boxes, poId: null }).placeholder, null);
});

test('open: a sealed box opens', () => {
  const boxes = [{ id: 'b', product_id: 'G1', serial: '100', state: 'in_inventory' }];
  const r = resolveOpenScan('CR3 100', { products: [G()], boxes });
  assert.equal(r.ok, true);
  assert.equal(r.box.id, 'b');
});
test('open: an open box is not opened twice', () => {
  const boxes = [{ id: 'b', product_id: 'G1', serial: '100', state: 'opened', opened_at: new Date().toISOString() }];
  assert.equal(resolveOpenScan('CR3 100', { products: [G()], boxes }).reason, 'already_open');
});
test('open: a closed box cannot be reopened by scanning', () => {
  for (const state of ['sold_out', 'closed_unsold']) {
    const boxes = [{ id: 'b', product_id: 'G1', serial: '100', state }];
    assert.equal(resolveOpenScan('CR3 100', { products: [G()], boxes }).reason, 'closed');
  }
});
test('open: a box never received is offered receive-and-open', () => {
  const r = resolveOpenScan('CR3 999', { products: [G()], boxes: [] });
  assert.equal(r.reason, 'not_received');
  assert.equal(r.serial, '999');
});

// ---------------------------------------------------------------- box states
test('the floor lifecycle passes; illegal jumps throw', () => {
  let b = { state: 'on_order' };
  b = transition(b, 'in_inventory'); assert.ok(b.received_at);
  b = transition(b, 'opened'); assert.ok(b.opened_at);
  const sold = transition(b, 'sold_out'); assert.ok(sold.sold_out_at);
  const unsold = transition(b, 'closed_unsold'); assert.ok(unsold.closed_at);
  assert.throws(() => transition({ state: 'in_inventory' }, 'sold_out'));
  assert.throws(() => transition({ state: 'sold_out' }, 'closed_unsold'));
  assert.throws(() => transition({ state: 'on_order' }, 'opened'));
});
test('undo paths go one step back and clear the stamp they undo', () => {
  assert.ok(canTransition('opened', 'in_inventory'));
  assert.ok(canTransition('sold_out', 'opened'));
  assert.ok(canTransition('closed_unsold', 'opened'));
  assert.ok(canTransition('in_inventory', 'on_order'));
  const back = transition({ state: 'sold_out', sold_out_at: 'x', opened_at: 'y' }, 'opened');
  assert.equal(back.sold_out_at, null);
  assert.equal(back.opened_at, 'y');
});
test('closedAt reads the right stamp for each kind of close', () => {
  assert.equal(closedAt({ state: 'sold_out', sold_out_at: 'a' }), 'a');
  assert.equal(closedAt({ state: 'closed_unsold', closed_at: 'b' }), 'b');
  assert.equal(closedAt({ state: 'opened' }), null);
});
test('countByProduct tallies every state', () => {
  const c = countByProduct([
    { product_id: 'G1', state: 'in_inventory' }, { product_id: 'G1', state: 'opened' },
    { product_id: 'G1', state: 'sold_out' }, { product_id: 'G1', state: 'closed_unsold' },
    { product_id: 'G1', state: 'on_order' },
  ]).G1;
  assert.deepEqual([c.inv, c.open, c.sold, c.closed, c.onorder, c.owned], [1, 1, 1, 1, 1, 2]);
});

// ---------------------------------------------------------------- tickets
test('a remainder must be a whole number no bigger than the box', () => {
  const box = { product_id: 'G1' };
  assert.equal(checkCount('125', box, [G()]), 125);
  assert.equal(checkCount(0, box, [G()]), 0);
  assert.throws(() => checkCount(946, box, [G()]), /945/);
  assert.throws(() => checkCount(-1, box, [G()]));
  assert.throws(() => checkCount(1.5, box, [G()]));
});
test('tickets in a box come from the snapshot taken when it was received', () => {
  const snap = gameSnapshot(G());
  const edited = G({ tickets: 2000, ideal_gross_receipts: 2000 });
  assert.equal(ticketsIn({ game_snapshot: snap }, edited), 945);
  assert.equal(ticketsIn({}, edited), 2000);
  assert.equal(gameOf({ game_snapshot: snap }, edited).ideal_gross_receipts, 945);
});
test('a past date is pinned to local noon; today is now', () => {
  const past = new Date(atLocalNoonIso('2026-10-01'));
  assert.equal(past.getHours(), 12);
  assert.equal(localYmd(past), '2026-10-01');
  const t = new Date(atLocalNoonIso(localYmd()));
  assert.ok(Math.abs(t - Date.now()) < 5000);
});

// ---------------------------------------------------------------- catalog gaps
test('a blank cost asks for an update but does not block ordering', () => {
  assert.ok(needsCost(G()));
  assert.ok(needsAnyUpdate(G()));
  assert.ok(!needsVendor(G()));
  assert.ok(!needsCost(G2));
});
test('a game with no form number or ticket count is flagged', () => {
  assert.ok(needsForm(G({ form_number: '' })));
  assert.ok(needsTickets(G({ tickets: null })));
});

// ---------------------------------------------------------------- purchase orders
test('PO numbers carry BC, the date and a distributor code, and increment', () => {
  const d = new Date(2026, 9, 22);
  let r = nextPoNum({}, 'bc', 'lib', d);
  assert.equal(r.num, 'BC-26-10-22-LIB-001');
  r = nextPoNum(r.seq, 'bc', 'lib', d);
  assert.equal(r.num, 'BC-26-10-22-LIB-002');
  assert.equal(nextPoNum(r.seq, 'bc', 'clk', d).num, 'BC-26-10-22-CLK-001');
});
test('a PO line names the game, its form number and ticket count', () => {
  assert.equal(lineName(G()), '4 Corner - $500 (form CR3, 945/$1)');
});
test('drafts group by distributor; a blank cost goes out as "?"', () => {
  const drafts = buildDrafts({ G1: 2, G2: 1 }, [G(), G2], vendors);
  assert.equal(drafts.length, 2);
  const lib = drafts.find((d) => d.vendor_id === 'lib');
  assert.equal(lib.lines[0].price_tbd, true);
  assert.equal(lib.partial, true);
  const clk = drafts.find((d) => d.vendor_id === 'clk');
  assert.equal(clk.total, 470);
  assert.equal(clk.lines[0].split_boxes, 1);
  assert.equal(clk.lines[0].packing_each, 0);
});
test('totals count priced lines only and tax at the distributor rate', () => {
  const t = poTotals([{ qty: 2, cost: 100 }, { qty: 1, cost: 0, price_tbd: true }], 0.1);
  assert.equal(t.subtotal, 200);
  assert.equal(t.tax, 20);
  assert.equal(t.tbd, 1);
});
test('money formats even when Postgres sends a string', () => {
  assert.equal(fmtMoney('1806'), '$1,806.00');
});
test('the delivered email asks accounting to pay for what arrived, not the PO', () => {
  const po = { num: 'BC-1', total: 940 };
  const line = { name_snapshot: 'Jackpot Derby', qty: 2, cost: 470, packing_each: 0, split_boxes: 1 };
  const got = [receivedLine(line, G2, 1, 470)];
  const miss = [missingLine(line, G2, 1, 470)];
  const e = buildDeliveredEmail(po, vendors[1], 'BC', 'INV-1', got, miss, {}, '');
  assert.equal(e.amount, 470);
  assert.match(e.subject, /short delivery/);
  assert.match(buildShortageEmail(po, vendors[1], 'BC', miss).body, /\$470\.00/);
});

// ---------------------------------------------------------------- the report
const at = (y, m, d, h = 18) => new Date(y, m - 1, d, h, 0, 0).toISOString();
const reportBoxes = [
  { id: 'a', product_id: 'G1', serial: '1', state: 'sold_out', opened_at: at(2026, 10, 1), sold_out_at: at(2026, 10, 2), shipment_id: 's1', cost: 0 },
  { id: 'b', product_id: 'G2', serial: '2', state: 'closed_unsold', opened_at: at(2026, 10, 2), closed_at: at(2026, 10, 2, 23), tickets_remaining: 88, cost: 470 },
  { id: 'c', product_id: 'G2', serial: '3', state: 'opened', opened_at: at(2026, 10, 2), tickets_remaining: 125 },
  { id: 'd', product_id: 'G1', serial: '4', state: 'sold_out', opened_at: at(2026, 9, 28), sold_out_at: at(2026, 10, 3), cost: 0 },
  { id: 'e', product_id: 'G1', serial: '5', state: 'in_inventory' },
];
const rep = (from, to) => buildReport({
  boxes: reportBoxes, products: [G(), G2], vendors,
  shipments: [{ id: 's1', invoice_no: '55102', received_on: '2026-09-30' }], period: { from, to },
});
test('closed in a day lists every sold-out and closed-unsold box, not open ones', () => {
  const r = rep('2026-10-02', '2026-10-02');
  assert.deepEqual(r.closed.map((x) => x.b.id).sort(), ['a', 'b']);
  assert.equal(r.summary.soldOut, 1);
  assert.equal(r.summary.closedUnsold, 1);
});
test('a box opened last month and sold out this month is in this month\'s closed list', () => {
  const r = rep(...Object.values(monthBounds('2026-10')));
  assert.ok(r.closed.some((x) => x.b.id === 'd'));
  assert.ok(!r.opened.some((x) => x.b.id === 'd'));
});
test('opened in period lists boxes by the day they were opened', () => {
  assert.deepEqual(rep('2026-10-02', '2026-10-02').opened.map((x) => x.b.id).sort(), ['b', 'c']);
});
test('still open counts boxes open at the end of the last day', () => {
  assert.equal(rep('2026-10-02', '2026-10-02').summary.stillOpen, 2);   // c, and d (closes the 3rd)
  assert.equal(rep('2026-10-03', '2026-10-03').summary.stillOpen, 1);   // c
});
test('a row carries the receipt\'s invoice, the open/close times and the game attributes', () => {
  const row = rep('2026-10-02', '2026-10-02').closed.find((x) => x.b.id === 'a');
  assert.equal(row.invoiceNo, '55102');
  assert.equal(row.invoiceDate, '2026-09-30');
  assert.equal(row.status, 'Sold out');
  assert.equal(row.g.form_number, 'CR3');
  assert.equal(row.vendor, 'Liberty Gaming');
  assert.ok(row.b.opened_at && row.closedAt);
});
test('a closed-unsold row shows its tickets left', () => {
  assert.equal(rep('2026-10-02', '2026-10-02').closed.find((x) => x.b.id === 'b').left, 88);
});
test('summary money counts sold-out boxes only', () => {
  const s = rep('2026-10-02', '2026-10-02').summary;
  assert.equal(s.idealGross, 945);
  assert.equal(s.idealCashPrize, 665);
  assert.equal(s.costClosed, 470);
});
test('period edges are local calendar days', () => {
  assert.ok(inPeriod(at(2026, 10, 2, 23), { from: '2026-10-02', to: '2026-10-02' }));
  assert.ok(!inPeriod(at(2026, 10, 3, 0), { from: '2026-10-02', to: '2026-10-02' }));
  assert.deepEqual(monthBounds('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
});

// ---------------------------------------------------------------- the store, end to end
async function freshStore() {
  mem.clear();
  const s = new DemoStore(false);
  await s.init();
  return s;
}
const prod = async (s, form) => (await s.getProducts()).find((p) => p.form_number === form);

test('sending a PO puts placeholder boxes on order', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const drafts = buildDrafts({ [g.id]: 3 }, await s.getProducts(), await s.getVendors());
  const [po] = await s.createSentPos('bc', drafts, drafts.map((d) => ({ ...d, num: 'BC-T-1' })));
  const boxes = (await s.getBoxes('bc')).filter((b) => b.po_id === po.id);
  assert.equal(boxes.length, 3);
  assert.ok(boxes.every((b) => b.state === 'on_order' && b.source === 'po' && !b.serial));
});

test('receiving against a PO claims placeholders, then creates boxes past the order', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const drafts = buildDrafts({ [g.id]: 1 }, await s.getProducts(), await s.getVendors());
  const [po] = await s.createSentPos('bc', drafts, drafts.map((d) => ({ ...d, num: 'BC-T-2' })));
  const sh = await s.createShipment({ hall_id: 'bc', po_id: po.id, invoice_no: 'I-1', received_on: '2026-10-20' });
  const a = await s.receiveBox({ hallId: 'bc', shipmentId: sh.id, poId: po.id, product: g, serial: '100', receivedOn: '2026-10-20' });
  const b = await s.receiveBox({ hallId: 'bc', shipmentId: sh.id, poId: po.id, product: g, serial: '101', receivedOn: '2026-10-20' });
  assert.equal(a.source, 'po');
  assert.equal(b.source, 'receive');
  const mine = (await s.getBoxes('bc')).filter((x) => x.shipment_id === sh.id);
  assert.equal(mine.length, 2);
  assert.ok(mine.every((x) => x.state === 'in_inventory' && x.received_on === '2026-10-20' && x.game_snapshot?.form_number === 'CR3'));
  await assert.rejects(() => s.receiveBox({ hallId: 'bc', product: g, serial: '100' }), /already received/);
});

test('undoing a receive puts a placeholder back on order and removes a created box', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const drafts = buildDrafts({ [g.id]: 1 }, await s.getProducts(), await s.getVendors());
  const [po] = await s.createSentPos('bc', drafts, drafts.map((d) => ({ ...d, num: 'BC-T-3' })));
  const a = await s.receiveBox({ hallId: 'bc', poId: po.id, product: g, serial: '1' });
  const b = await s.receiveBox({ hallId: 'bc', product: g, serial: '2' });
  await s.undoReceiveBox(a.id);
  await s.undoReceiveBox(b.id);
  const all = await s.getBoxes('bc');
  assert.equal(all.find((x) => x.id === a.id).state, 'on_order');
  assert.equal(all.find((x) => x.id === a.id).serial, '');
  assert.equal(all.find((x) => x.id === b.id), undefined);
});

test('open → remainder → remainder → sold out keeps every count', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const box = await s.receiveBox({ hallId: 'bc', product: g, serial: '9' });
  const opened = await s.openBox(box.id, { openedOn: '2026-10-20' });
  assert.equal(opened.opened_on, '2026-10-20');
  assert.ok(opened.opened_at);
  await s.recordRemainder(box.id, 400, { sessionDate: '2026-10-20' });
  await s.recordRemainder(box.id, 125, { sessionDate: '2026-10-21' });
  let b = (await s.getBoxes('bc')).find((x) => x.id === box.id);
  assert.equal(b.state, 'opened');
  assert.equal(b.tickets_remaining, 125);
  assert.deepEqual((await s.getBoxCounts('bc')).filter((c) => c.box_id === box.id).map((c) => c.tickets_left), [400, 125]);
  await assert.rejects(() => s.recordRemainder(box.id, 2000), /945/);
  await s.soldOut(box.id);
  b = (await s.getBoxes('bc')).find((x) => x.id === box.id);
  assert.equal(b.state, 'sold_out');
  assert.equal(b.tickets_remaining, 0);
  assert.ok(b.sold_out_at);
});

test('close unsold records the tickets left; reopening restores the last remainder', async () => {
  const s = await freshStore();
  const g = await prod(s, '52266');
  const box = await s.receiveBox({ hallId: 'bc', product: g, serial: '77' });
  await s.openBox(box.id);
  await s.recordRemainder(box.id, 300);
  await s.closeUnsold(box.id, 88);
  let b = (await s.getBoxes('bc')).find((x) => x.id === box.id);
  assert.equal(b.state, 'closed_unsold');
  assert.equal(b.tickets_remaining, 88);
  assert.ok(b.closed_at);
  await s.reopenBox(box.id);
  b = (await s.getBoxes('bc')).find((x) => x.id === box.id);
  assert.equal(b.state, 'opened');
  assert.equal(b.closed_at, null);
  assert.equal(b.tickets_remaining, 300);
});

test('a remainder can only be logged on an open box', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const box = await s.receiveBox({ hallId: 'bc', product: g, serial: '5' });
  await assert.rejects(() => s.recordRemainder(box.id, 10), /open box/);
});

test('every action leaves a labelled line in History', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const box = await s.receiveBox({ hallId: 'bc', product: g, serial: '6' });
  await s.openBox(box.id);
  await s.recordRemainder(box.id, 50);
  await s.soldOut(box.id);
  const kinds = (await s.getEvents(20)).map((e) => e.kind);
  for (const k of ['box.receive', 'box.open', 'box.remainder', 'box.soldout']) assert.ok(kinds.includes(k), k);
});

test('the training sandbox has boxes at every stage, each closed box with its times', async () => {
  mem.clear();
  const s = new DemoStore(true);
  await s.init();
  const boxes = await s.getBoxes('bc');
  for (const st of ['on_order', 'in_inventory', 'opened', 'sold_out', 'closed_unsold', 'missing']) {
    assert.ok(boxes.some((b) => b.state === st), st);
  }
  for (const b of boxes.filter((x) => x.state === 'sold_out' || x.state === 'closed_unsold')) {
    assert.ok(b.opened_at && closedAt(b) && b.opened_at <= closedAt(b), b.serial);
  }
  assert.ok(boxes.some((b) => b.state === 'opened' && b.tickets_remaining != null));
});

// ---------------------------------------------------------------- from the independent review
test('a closed box cannot be put back on the floor by opening it', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const box = await s.receiveBox({ hallId: 'bc', product: g, serial: '31' });
  await s.openBox(box.id);
  await assert.rejects(() => s.openBox(box.id), /already open/);
  await s.soldOut(box.id);
  await assert.rejects(() => s.openBox(box.id), /already sold out/);
});
test('closes carry the session date picked on Open', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const box = await s.receiveBox({ hallId: 'bc', product: g, serial: '32' });
  await s.openBox(box.id, { openedOn: '2026-10-16' });
  await s.soldOut(box.id, { sessionDate: '2026-10-16' });
  const b = (await s.getBoxes('bc')).find((x) => x.id === box.id);
  assert.equal(b.closed_on, '2026-10-16');
  await s.reopenBox(box.id);
  assert.equal((await s.getBoxes('bc')).find((x) => x.id === box.id).closed_on, null);
});
test('the report files a box by its session dates, not the scan clock', () => {
  // Friday's session entered on Saturday morning
  const b = { id: 'z', product_id: 'G1', serial: '9', state: 'sold_out',
    opened_on: '2026-10-16', opened_at: at(2026, 10, 17, 9), closed_on: '2026-10-16', sold_out_at: at(2026, 10, 17, 9) };
  const fri = buildReport({ boxes: [b], products: [G()], vendors, shipments: [], period: { from: '2026-10-16', to: '2026-10-16' } });
  const sat = buildReport({ boxes: [b], products: [G()], vendors, shipments: [], period: { from: '2026-10-17', to: '2026-10-17' } });
  assert.equal(fri.closed.length, 1);
  assert.equal(fri.opened.length, 1);
  assert.equal(sat.closed.length + sat.opened.length, 0);
});
test('undoing an open clears any remainder on the box', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const box = await s.receiveBox({ hallId: 'bc', product: g, serial: '33' });
  await s.openBox(box.id);
  await s.recordRemainder(box.id, 300);
  await s.undoOpen(box.id);
  assert.equal((await s.getBoxes('bc')).find((x) => x.id === box.id).tickets_remaining, null);
});

// ---------------------------------------------------------------- real field barcodes (Frontier flash catalog)
const { readScan } = await import('../src/lib/logic/scan.js');
const CANDY = G({ id: 'G11', name: 'Candy Pack', form_number: '6747U', tickets: 250 });
const UNICORN = G({ id: 'G30', name: 'Wild Unicorn', form_number: '6303W', tickets: 1060 });
const SR = G({ id: 'G2b', name: 'Shamrocks', form_number: 'SR3' });
const field = [CANDY, UNICORN, SR, G()];
test('a game barcode with a maker prefix finds the game by its form number', () => {
  assert.equal(gameForForm(field, 'AI6747U').id, 'G11');   // Candy Pack, as in the Frontier catalog
  assert.equal(gameForForm(field, 'AN6303W').id, 'G30');   // Wild Unicorn
  assert.equal(gameForForm(field, 'SR3').id, 'G2b');       // a bare form number still works
});
test('a suffix letter is never ignored — AN6303WR is a different box', () => {
  assert.equal(gameForForm(field, 'AN6303WR'), null);
});
test('two scans: game barcode, then serial', () => {
  const boxes = [];
  const first = resolveReceiveScan('AI6747U', { products: field, boxes });
  assert.equal(first.action, 'pick');
  assert.equal(first.product.id, 'G11');
  const second = resolveReceiveScan('0012345', { products: field, boxes, pending: first.product });
  assert.equal(second.ok, true);
  assert.equal(second.product.id, 'G11');
  assert.equal(second.serial, '0012345');
});
test('one combined scan with a maker prefix also works', () => {
  const r = resolveReceiveScan('AI6747U 0012345', { products: field, boxes: [] });
  assert.equal(r.ok, true);
  assert.equal(r.product.id, 'G11');
});
test('with a game picked, the next scan is its serial even if it looks like a code', () => {
  const r = readScan('SR3', { products: field, pending: CANDY });
  assert.equal(r.type, 'box');
  assert.equal(r.product.id, 'G11');
  assert.equal(r.serial, 'SR3');
});
test('an unknown lone code offers Add game, with the serial still to come', () => {
  const r = resolveReceiveScan('AN9999Z', { products: field, boxes: [] });
  assert.equal(r.reason, 'unknown_game');
  assert.equal(r.form, 'AN9999Z');
  assert.equal(r.serial, null);
});
test('Open takes the same two scans', () => {
  const boxes = [{ id: 'b', product_id: 'G30', serial: '77', state: 'in_inventory' }];
  const pick = resolveOpenScan('AN6303W', { products: field, boxes });
  assert.equal(pick.action, 'pick');
  assert.equal(resolveOpenScan('77', { products: field, boxes, pending: pick.product }).box.id, 'b');
});
test('a typed game name picks the game, as the admin scanner allows', () => {
  assert.equal(resolveReceiveScan('candy', { products: field, boxes: [] }).product.id, 'G11');
  assert.equal(resolveReceiveScan('Wild Unicorn', { products: field, boxes: [] }).product.id, 'G30');
});
test('a name that matches several games asks which one', () => {
  const two = [...field, G({ id: 'G31', name: 'Wild Unicorn Deluxe', form_number: '6303X' })];
  const r = resolveReceiveScan('unicorn', { products: two, boxes: [] });
  assert.equal(r.reason, 'choose');
  assert.equal(r.matches.length, 2);
});
test('one trigger pull with a space still works when a game is waiting', () => {
  const r = resolveReceiveScan('AN6303W 0099009', { products: field, boxes: [], pending: CANDY });
  assert.equal(r.product.id, 'G30');   // the combined scan names its own game
});

// ---- progressive jackpots ----
import { defaultProgressives, normalize, partAmount, progAmount, hit as hitProg, BC_PROGRESSIVES } from '../src/lib/logic/progressive.js';
const PG = [{ id: 'G010', progressive_amount: 25 }, { id: 'G032', progressive_amount: 300 }, { id: 'G034', progressive_amount: 250 }, { id: 'G035', progressive_amount: 250 },
  { id: 'G012', progressive_amount: 300 }, { id: 'G033', progressive_amount: 350 }];
const sold = (pid, at) => ({ product_id: pid, state: 'sold_out', sold_out_at: at });
test('progressive: BC has three — Flashboard (3 games), Jackpot Derby, Freedom Flash red/white/blue', () => {
  const ps = defaultProgressives(PG);
  assert.deepEqual(ps.map((p) => p.name), BC_PROGRESSIVES.map((p) => p.name));
  assert.deepEqual(ps[2].parts.map((x) => [x.label, x.per_box]), [['Red', 200], ['White', 100], ['Blue', 50]]);
});
test('progressive: a shared pot adds each game\'s own amount', () => {
  const fb = defaultProgressives(PG)[0];
  const bx = [sold('G032', '2026-10-01T01:00:00Z'), sold('G034', '2026-10-01T02:00:00Z'), { product_id: 'G032', state: 'opened' }, sold('G012', '2026-10-01T03:00:00Z'), sold('G010', '2026-10-01T04:00:00Z')];
  assert.equal(progAmount(fb, bx, PG), 575);
});
test('progressive: Freedom parts grow per deal and pay separately or all at once', () => {
  const fr = defaultProgressives(PG)[2];
  const bx = [sold('G033', '2026-10-01T01:00:00Z'), sold('G033', '2026-10-02T01:00:00Z')];
  assert.deepEqual(fr.parts.map((pt) => partAmount(fr, pt, bx, PG)), [400, 200, 100]);
  const afterWhite = hitProg(fr, ['white'], bx, PG, '2026-10-03T00:00:00Z');
  assert.deepEqual(afterWhite.parts.map((pt) => partAmount(afterWhite, pt, bx, PG)), [400, 0, 100]);
  assert.equal(afterWhite.parts[1].hits[0].amount, 200);
  bx.push(sold('G033', '2026-10-04T01:00:00Z'));
  const all = hitProg(afterWhite, ['red', 'white', 'blue'], bx, PG, '2026-10-05T00:00:00Z');
  assert.deepEqual(all.parts.map((pt) => pt.hits[0].amount), [600, 100, 150]);
  assert.ok(all.parts.every((pt) => pt.hits[0].together));
  assert.equal(progAmount(all, bx, PG), 0);
});
test('progressive: old one-pot shape still reads', () => {
  const p = normalize({ id: 'x', name: 'X', game_ids: ['G012'], per_box: 50, seed: 100, adjust: 5, reset_at: null });
  assert.equal(progAmount(p, [sold('G012', '2026-10-01T00:00:00Z')], PG), 155);
});

// ---- TV rotation ----
import { defaultPlaylist, buildSlides, missingScreens, cycleSeconds } from '../src/lib/logic/tv.js';
test('tv: starts as each progressive for 6s, then all together for 6s', () => {
  const ps = defaultProgressives(PG);
  const pl = defaultPlaylist(ps);
  assert.deepEqual(pl.map((s) => [s.type, s.prog_id || '', s.seconds]),
    [['progressive', 'flashboard', 6], ['progressive', 'derby', 6], ['progressive', 'freedom', 6], ['all', '', 6]]);
  assert.equal(cycleSeconds(pl), 24);
  assert.deepEqual(missingScreens(pl, ps), []);
});
test('tv: messages and art join the rotation; off screens are skipped; Freedom counts once on the all screen', () => {
  const ps = defaultProgressives(PG);
  const pl = [...defaultPlaylist(ps), { id: 'm', type: 'message', text: 'Hello, welcome to Bingo', seconds: 4 },
    { id: 'a', type: 'art', url: 'x.webp', seconds: 6 }, { id: 'm2', type: 'message', text: 'off', seconds: 5, enabled: false }];
  const { slides } = buildSlides(pl, ps, [sold('G033', '2026-10-01T00:00:00Z')], PG);
  assert.deepEqual(slides.map((s) => [s.type, s.seconds]), [['progressive', 6], ['progressive', 6], ['progressive', 6], ['all', 6], ['message', 4], ['art', 6]]);
  const all = slides.find((s) => s.type === 'all');
  assert.equal(all.items.length, 3);
  assert.equal(all.items[2].amount, 350);
  assert.equal(cycleSeconds(pl), 34);
});

// ---------------------------------------------------------------- per-box prices
const { boxPrice, isPriced, isCustomPrice, priceSpread, priceFields, sumPrices, netProfitFor } = await import('../src/lib/logic/boxPrice.js');

test('a box is worth its own price; a box received before the game had a price takes the game\'s', () => {
  const g = G({ cost: 42 });
  assert.equal(boxPrice({ cost: 40, price_tbd: false }, g), 40);
  assert.equal(boxPrice({ cost: 0, price_tbd: true }, g), 42);
  assert.equal(boxPrice({ cost: 0, price_tbd: true }, G({ cost: 0 })), 0);
  assert.equal(isPriced({ cost: 0, price_tbd: true }, G({ cost: 0 })), false);
  assert.equal(isPriced({ cost: 0, price_tbd: false }, G({ cost: 0 })), true, '$0 is a real price (a free promo box)');
});

test('custom price = a box priced off its game\'s price', () => {
  const g = G({ cost: 42 });
  assert.equal(isCustomPrice({ cost: 40, price_tbd: false }, g), true);
  assert.equal(isCustomPrice({ cost: 42, price_tbd: false }, g), false);
  assert.equal(isCustomPrice({ cost: 0, price_tbd: true }, g), false);
});

test('price spread across boxes of one game', () => {
  const g = G({ cost: 0 });
  const s = priceSpread([{ cost: 40, price_tbd: false }, { cost: 42, price_tbd: false }, { cost: 0, price_tbd: true }], g);
  assert.deepEqual(s, { min: 40, max: 42, mixed: true, unpriced: 1 });
  assert.equal(sumPrices([{ product_id: 'G1', cost: 40, price_tbd: false }, { product_id: 'G1', cost: 0, price_tbd: true }], { G1: G({ cost: 49 }) }), 89);
});

test('priceFields: a number sets the box\'s own price; null puts it back on the game', () => {
  assert.deepEqual(priceFields('41.5', G()), { cost: 41.5, price_tbd: false });
  assert.deepEqual(priceFields(null, G({ cost: 49 })), { cost: 49, price_tbd: false });
  assert.deepEqual(priceFields(null, G({ cost: 0 })), { cost: 0, price_tbd: true });
  assert.throws(() => priceFields('abc', G()));
  assert.throws(() => priceFields('-3', G()));
});

test('net profit follows the box: ideal profit − its price − non-cash prizes', () => {
  assert.equal(netProfitFor({ ideal_profit: 280, non_cash_prize_value: 0 }, 49), 231);
  assert.equal(netProfitFor({ ideal_profit: 280 }, null), null);
});

test('the report prints each box\'s own price and the net profit that follows from it', () => {
  const g = G({ id: 'G1', cost: 49 });
  const mk = (id, cost, tbd) => ({ id, product_id: 'G1', state: 'sold_out', serial: id, cost, price_tbd: tbd,
    opened_at: '2026-11-02T19:00:00Z', sold_out_at: '2026-11-02T22:00:00Z', closed_on: '2026-11-02', opened_on: '2026-11-02' });
  const r = buildReport({ boxes: [mk('a', 45, false), mk('b', 0, true)], products: [g], vendors, shipments: [],
    period: { from: '2026-11-02', to: '2026-11-02' } });
  const by = Object.fromEntries(r.closed.map((x) => [x.b.id, x]));
  assert.equal(by.a.cost, 45); assert.equal(by.a.net, 235);
  assert.equal(by.b.cost, 49, 'unpriced box falls back to the game price'); assert.equal(by.b.net, 231);
  assert.equal(r.summary.netProfit, 466);
});

test('store: setBoxPrice prices boxes one at a time or together, and logs it', async () => {
  const s = await freshStore();
  const g = await prod(s, 'CR3');
  const sh = await s.createShipment({ hall_id: 'bc', invoice_no: '1', received_on: localYmd() });
  const a = await s.receiveBox({ hallId: 'bc', shipmentId: sh.id, product: g, serial: 'A1' });
  const b = await s.receiveBox({ hallId: 'bc', shipmentId: sh.id, product: g, serial: 'A2' });
  await s.setBoxPrice([a.id, b.id], priceFields(40, g), { note: 'promo' });
  const bx = (await s.getBoxes('bc')).filter((x) => x.id === a.id || x.id === b.id);
  assert.ok(bx.every((x) => x.cost === 40 && x.price_tbd === false));
  assert.equal((await s.getProducts()).find((p) => p.id === g.id).cost, g.cost, 'the game price is untouched');
  const ev = (await s.getEvents(5)).find((e) => e.kind === 'box.price');
  assert.equal(ev.detail.note, 'promo');
});

// ---------------------------------------------------------------- bulk import
const { planImport, parseCsv, parseDate, gameByForm, matchGame } = await import('../src/lib/logic/importBoxes.js');
const HEAD = 'Game Serial #,Distributor,Invoice #,Invoice Date,Name of Game,Game Form #,Date put in play,Date removed from play,Ideal Gross Receits,Ideal Cash Prizes,Ideal Profit,Gross Receipts,Total Cash Prizes,Gross Profit,Cash in Hand,Short,Over,Cost of Game,Non Cash Prize Value,Net Profit';
const row = (serial, dist, inv, date, name, form, cost, { igr = 945, icp = 665, ip = 280, play = '', off = '' } = {}) =>
  [serial, dist, inv, date, name, form, play, off, `"$${igr}.00"`, `$${icp}.00`, `$${ip}.00`, '', '', '', '', '', '', `$${cost}`, '$0.00', '$0.00'].join(',');
const IMPORT_PRODUCTS = [
  G({ id: 'G1', name: '4 Corner - $500', form_number: 'CR3', cost: 0 }),
  G({ id: 'G2', name: 'Get the Rest', form_number: '53379', vendor_id: 'clk', cost: 0 }),
  G({ id: 'G3', name: '$599 Flashboard', form_number: 'BP53380', vendor_id: 'tm', cost: 0 }),
  G({ id: 'G4', name: 'Best Friends', form_number: 'BFR500', cost: 89 }),
  G({ id: 'G5', name: 'Be-Witched', form_number: '52395', vendor_id: 'tm', cost: 0 }),
];
const IMPORT_VENDORS = [{ id: 'lib', name: 'Liberty Gaming' }, { id: 'tm', name: 'T&M Merchandising, Inc.' }, { id: 'clk', name: 'Clarko' }, { id: 'lan', name: 'Lancaster' }];

test('csv: quotes, commas inside money, CRLF and a BOM', () => {
  const r = parseCsv('﻿a,b\r\n"x, y","$1,995.00"\r\n');
  assert.deepEqual(r, [['a', 'b'], ['x, y', '$1,995.00']]);
});

test('dates: a typo\'d year like 2206 is read as 2026, and says so', () => {
  assert.deepEqual(parseDate('8/31/2026', { thisYear: 2026 }), { ymd: '2026-08-31', fixed: null });
  assert.deepEqual(parseDate('10/12/2206', { thisYear: 2026 }), { ymd: '2026-10-12', fixed: '10/12/2206' });
  assert.ok(parseDate('13/40/2026').error);
  assert.equal(parseDate(''), null);
});

test('form numbers match with the manufacturer prefix on (IGCR3, GPSBFR500), never on a stripped stub', () => {
  assert.equal(gameByForm(IMPORT_PRODUCTS, 'igcr3').id, 'G1');
  assert.equal(gameByForm(IMPORT_PRODUCTS, 'GPSBFR500').id, 'G4');
  assert.equal(gameByForm(IMPORT_PRODUCTS, 'bp53379').id, 'G2');
  assert.equal(gameByForm(IMPORT_PRODUCTS, 'XX'), null);
});

test('a form number that names another game loses to a name that clearly names this one', () => {
  const m = matchGame(IMPORT_PRODUCTS, 'Get the Rest', 'BP53380');
  assert.equal(m.product.id, 'G2');
  assert.match(m.warning, /\$599 Flashboard/);
  assert.equal(matchGame(IMPORT_PRODUCTS, 'Four Corner Bingo $500', 'IGCR3').product.id, 'G1');
  assert.equal(matchGame(IMPORT_PRODUCTS, 'Rocket Ball', 'TC6517').product, null);
});

test('import plan: prices, auto-fill, duplicates, new games, already-there boxes', () => {
  const csv = [HEAD,
    row('2617829', 'liberty Gaming', '4265', '4/27/2026', '4 Corner $500', 'IGCR3', '49.00'),
    row('2617830', 'liberty Gaming', '4265', '4/27/2026', '4 Corner $500', 'IGCR3', '48.00'),
    row('g000GN', 'Clarko', 'I14082TR20', '10/19/2026', 'Get the Rest', 'bp53379', '55.00'),
    row('g000EJ', 'Clarko', 'I14082TR21', '10/20/2026', 'Get the Rest', 'bp53380', '55.00'),
    row('g000ES', 'Clarko', 'I14082TR24', '10/23/2026', 'Get the Rest', 'bp53383', '55.00'),
    row('0003g', '"T&M Merchandising, Inc"', '152238', '9/3/2026', 'Be Witched', 'bp52395', '18.00'),
    row('bew0003g', '"T&M Merchandising, Inc"', '152238', '9/3/2026', 'Be-witched', 'bp52395', '18.00'),
    row('0003g', '"T&M Merchandising, Inc"', '152238', '9/3/2026', 'Be Witched', 'bp52395', '18.00'),
    row('001639', 'liberty Gaming', '4265', '4/27/2026', 'Rocket Ball', 'tc6517', '15.50', { igr: 154, icp: 100, ip: 54 }),
    row('', 'liberty Gaming', '3768', '2/16/2026', '4 Corner $500', 'IGCR3', '49.00'),
    row('OLD1', 'liberty Gaming', '3768', '10/12/2206', '4 Corner $500', 'IGCR3', '1.00', { play: '11/1/2026' }),
  ].join('\n');
  const plan = planImport(csv, { products: IMPORT_PRODUCTS, vendors: IMPORT_VENDORS,
    boxes: [{ product_id: 'G1', serial: '2617830', state: 'in_inventory' }], shipments: [] }, { thisYear: 2026 });
  const at = (line) => plan.items.find((it) => it.line === line);
  assert.equal(at(2).include, true); assert.equal(at(2).cost, 49);
  assert.match(at(3).skip, /Already in the system/);
  // auto-fill put back to line 4's invoice, date and form
  assert.equal(at(5).invoiceNo, 'I14082TR20'); assert.equal(at(5).invoiceDate, '2026-10-19'); assert.equal(at(5).product.id, 'G2');
  assert.equal(at(6).invoiceNo, 'I14082TR20'); assert.equal(at(6).form, 'BP53379');
  assert.deepEqual(plan.autofillRows.sort(), [3, 4]);
  // Be-Witched: prefixed serial held back, exact repeat skipped
  assert.equal(at(7).include, true);
  assert.equal(at(8).include, false); assert.match(at(8).hold, /same box as line 7/);
  assert.match(at(9).skip, /Same box as line 7/);
  // a new game, at its own price
  assert.equal(at(10).how, 'new');
  assert.deepEqual(plan.newGames.map((g) => [g.name, g.form_number, g.vendor_id, g.cost, g.tickets]), [['Rocket Ball', 'TC6517', 'lib', 15.5, 154]]);
  // no serial: held back; bad year fixed; a price far off the usual flagged; opened state
  assert.equal(at(11).include, false);
  assert.equal(at(12).invoiceDate, '2026-10-12');
  assert.ok(at(12).warnings.some((w) => /2206/.test(w)) && at(12).warnings.some((w) => /far from the usual/.test(w)));
  assert.equal(at(12).state, 'opened');
  // blank game prices get the price most boxes cost
  assert.deepEqual(plan.gamePrices.map((g) => [g.id, g.cost]).sort(), [['G1', 49], ['G2', 55], ['G5', 18]]);
  // switching auto-fill correction off leaves the rows as typed
  const raw = planImport(csv, { products: IMPORT_PRODUCTS, vendors: IMPORT_VENDORS }, { thisYear: 2026, fixAutofill: false });
  assert.equal(raw.items.find((it) => it.line === 5).invoiceNo, 'I14082TR21');
  // a hand pick wins
  const picked = planImport(csv, { products: IMPORT_PRODUCTS, vendors: IMPORT_VENDORS }, { thisYear: 2026, overrides: { 8: 'G1' }, include: { 9: false } });
  assert.equal(picked.items[8].product.id, 'G1'); assert.equal(picked.newGames.length, 0);
});

test('store: importBoxes brings boxes in with their own prices, and a second run adds nothing', async () => {
  const s = await freshStore();
  const products = await s.getProducts();
  const csv = [HEAD,
    row('IMP1', 'liberty Gaming', '9001', '4/27/2026', '4 Corner $500', 'IGCR3', '49.00'),
    row('IMP2', 'liberty Gaming', '9001', '4/27/2026', '4 Corner $500', 'IGCR3', '45.00'),
    row('IMP3', 'liberty Gaming', '9002', '5/1/2026', 'Rocket Ball', 'tc6517', '15.50', { igr: 154, icp: 100, ip: 54 }),
  ].join('\n');
  const plan = planImport(csv, { products, vendors: await s.getVendors(), boxes: await s.getBoxes('bc'), shipments: await s.getShipments('bc') });
  const r = await s.importBoxes(plan, { hallId: 'bc', fileName: 't.csv' });
  assert.equal(r.boxes, 3); assert.equal(r.newGames, 1); assert.equal(r.deliveries, 2); assert.equal(r.value, 109.5);
  const all = await s.getBoxes('bc');
  const imp = all.filter((b) => b.serial.startsWith('IMP'));
  assert.deepEqual(imp.map((b) => [b.serial, b.cost, b.price_tbd, b.state]).sort(),
    [['IMP1', 49, false, 'in_inventory'], ['IMP2', 45, false, 'in_inventory'], ['IMP3', 15.5, false, 'in_inventory']]);
  const rocket = (await s.getProducts()).find((p) => p.name === 'Rocket Ball');
  assert.equal(rocket.form_number, 'TC6517'); assert.equal(rocket.tickets, 154);
  assert.equal(imp.find((b) => b.serial === 'IMP3').product_id, rocket.id);
  assert.equal(imp.find((b) => b.serial === 'IMP1').game_snapshot.ideal_gross_receipts, 945);
  // again: nothing new
  const again = planImport(csv, { products: await s.getProducts(), vendors: await s.getVendors(), boxes: await s.getBoxes('bc'), shipments: await s.getShipments('bc') });
  assert.equal(again.totals.importing, 0);
  const r2 = await s.importBoxes(plan, { hallId: 'bc', fileName: 't.csv' });
  assert.equal(r2.alreadyThere, 3);
  assert.equal((await s.getProducts()).filter((p) => p.name === 'Rocket Ball').length, 1, 'a stopped-then-rerun import never adds a game twice');
});
