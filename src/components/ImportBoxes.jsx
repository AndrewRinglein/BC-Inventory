import React, { useContext, useEffect, useMemo, useState } from 'react';
import { AppCtx } from '../App.jsx';
import { fmtMoney } from '../lib/logic/po.js';
import { fmtYmd } from '../lib/logic/bc.js';
import { planImport } from '../lib/logic/importBoxes.js';

const STATUS = {
  ok: ['ready', 'b-green'], warn: ['check', 'b-gold'], hold: ['held back', 'b-orange'],
  skip: ['skipped', 'b-gray'], error: ['problem', 'b-red'],
};
const STATE_LABEL = { in_inventory: 'in stock', opened: 'open', sold_out: 'sold out' };

/** One line of the preview. Module scope: it holds form fields (see tests/no-inner-components). */
function ImportRow({ it, products, onInclude, onGame }) {
  const [label, badge] = STATUS[it.status];
  const notes = [it.skip, it.hold, ...it.errors, ...it.warnings].filter(Boolean);
  return (
    <tr style={it.include ? {} : { opacity: 0.55 }}>
      <td className="first">
        <input type="checkbox" checked={it.include} disabled={!!it.skip || it.errors.length > 0}
          aria-label={'Import line ' + it.line} onChange={(e) => onInclude(it.index, e.target.checked)} />
      </td>
      <td className="mono dimmer">{it.line}</td>
      <td><span className={'badge ' + badge}>{label}</span></td>
      <td className="mono">{it.serial || <span className="dimmer">—</span>}</td>
      <td>
        <select value={it.game.id || 'new'} onChange={(e) => onGame(it.index, e.target.value)} style={{ maxWidth: 210 }}
          disabled={!!it.skip}>
          <option value="new">New game: {it.name || it.form}</option>
          {products.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.form_number})</option>)}
        </select>
        {it.name && it.product && it.product.name !== it.name && <div className="dimmer" style={{ fontSize: 11 }}>sheet: {it.name}</div>}
      </td>
      <td className="mono dim" style={{ fontSize: 12 }}>{it.form}</td>
      <td className="mono" style={{ fontSize: 12 }}>{it.invoiceNo}</td>
      <td style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{it.invoiceDate ? fmtYmd(it.invoiceDate) : ''}</td>
      <td className="r mono">{it.cost != null ? fmtMoney(it.cost) : <span className="dimmer">—</span>}</td>
      <td style={{ fontSize: 12 }}>{STATE_LABEL[it.state]}</td>
      <td className="last" style={{ fontSize: 12, maxWidth: 360 }}>{notes.map((n, i) => <div key={i}>{n}</div>)}</td>
    </tr>
  );
}

/**
 * Import boxes — bring in the boxes already on hand from the inventory spreadsheet.
 *
 * Pick the CSV, look over what it will do, untick or re-point anything that looks
 * wrong, then one button. Every row keeps its own price, invoice and ticket-sheet
 * figures. Games the catalog doesn't have are added; games with no price get the
 * price most of their boxes cost. Importing the same file twice adds nothing new.
 */
export default function ImportBoxes() {
  const { hall, products, vendors, boxes, store, reloadHall, reloadCatalog, setToast, setScreen, can } = useContext(AppCtx);
  const [file, setFile] = useState(null);           // { name, text }
  const [shipments, setShipments] = useState([]);
  const [overrides, setOverrides] = useState({});
  const [include, setInclude] = useState({});
  const [fixAutofill, setFixAutofill] = useState(true);
  const [fillGamePrices, setFillGamePrices] = useState(true);
  const [show, setShow] = useState('look');        // look | all
  const [busy, setBusy] = useState(null);           // progress text
  const [done, setDone] = useState(null);           // result

  useEffect(() => { store.getShipments(hall).then(setShipments).catch(() => setShipments([])); }, [hall, store, boxes]);

  const sorted = useMemo(() => [...products].sort((a, b) => a.name.localeCompare(b.name)), [products]);

  const planned = useMemo(() => {
    if (!file) return null;
    try {
      return { plan: planImport(file.text, { products, vendors, boxes, shipments }, { overrides, include, fixAutofill, fillGamePrices }) };
    } catch (e) { return { error: e.message }; }
  }, [file, products, vendors, boxes, shipments, overrides, include, fixAutofill, fillGamePrices]);
  const plan = planned?.plan;

  if (!can('settings')) {
    return <div><div className="page-head"><div className="h1">Import boxes</div></div>
      <div className="card pad dimmer">Importing is done from the admin link.</div></div>;
  }

  const pick = async (f) => {
    if (!f) return;
    const text = await f.text();
    setOverrides({}); setInclude({}); setDone(null);
    setFile({ name: f.name, text });
  };

  const run = async () => {
    if (!plan?.totals.importing) return;
    setBusy('Starting…');
    try {
      const r = await store.importBoxes(plan, {
        hallId: hall, fileName: file.name,
        onProgress: (step, n, of) => setBusy(step === 'boxes' ? `Saving boxes… ${n} of ${of}` : step === 'games' ? 'Adding games…' : 'Recording deliveries…'),
      });
      await Promise.all([reloadCatalog(), reloadHall()]);
      setDone(r);
      setToast(`Imported ${r.boxes} boxes`);
    } catch (e) {
      // re-read what did land, so the preview shows only what is still to do
      await Promise.all([reloadCatalog(), reloadHall()]).catch(() => {});
      setToast('Import stopped: ' + e.message + ' — what was saved stays saved; press Import again to finish the rest.', null, 9000);
    } finally { setBusy(null); }
  };

  // a row stays in "Needs a look" once you've touched it, even after it reads cleanly
  const touched = (i) => i in overrides || i in include;
  const items = plan ? plan.items.filter((it) => show === 'all' || it.status !== 'ok' || touched(it.index)) : [];
  const T = plan?.totals;

  return (
    <div>
      <div className="page-head">
        <div className="h1">Import boxes</div>
        <div className="grow" />
        <button className="btn ghost" onClick={() => setScreen('inventory')}>← Inventory</button>
      </div>

      {done ? (
        <div className="card pad" style={{ maxWidth: 640 }}>
          <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 6 }}>✓ Imported {done.boxes} box{done.boxes === 1 ? '' : 'es'} — {fmtMoney(done.value)}</div>
          <div className="dim" style={{ fontSize: 13, lineHeight: 1.6 }}>
            {done.newGames > 0 && <div>{done.newGames} new game{done.newGames === 1 ? '' : 's'} added to the catalog.</div>}
            {done.gamePrices > 0 && <div>{done.gamePrices} game{done.gamePrices === 1 ? '' : 's'} got a price.</div>}
            <div>{done.deliveries} invoice{done.deliveries === 1 ? '' : 's'} recorded as deliveries.</div>
            {done.alreadyThere > 0 && <div>{done.alreadyThere} were already in the system and were left alone.</div>}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            <button className="btn primary" onClick={() => setScreen('inventory')}>Go to Inventory</button>
            <button className="btn ghost" onClick={() => { setFile(null); setDone(null); }}>Import another file</button>
          </div>
        </div>
      ) : (
        <div className="card pad" style={{ marginBottom: 14 }}>
          <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
            <label className="btn primary" style={{ cursor: 'pointer' }}>
              {file ? 'Choose a different file…' : 'Choose the spreadsheet (CSV)…'}
              <input type="file" accept=".csv,text/csv" style={{ display: 'none' }}
                onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
            </label>
            {file && <span className="mono dim" style={{ fontSize: 12.5 }}>{file.name}</span>}
          </div>
          <p className="dimmer" style={{ fontSize: 12, margin: '10px 0 0' }}>
            One row per box, first row the headings: Game Serial #, Distributor, Invoice #, Invoice Date, Name of Game,
            Game Form #, Date put in play, Date removed from play, the ideal figures, and Cost of Game.
            From Excel: File → Save As → CSV. Nothing is saved until you press Import.
          </p>
          {planned?.error && <div className="demo-banner" style={{ marginTop: 10, background: '#f6e0dd', borderColor: '#e0b4ad' }}>{planned.error}</div>}
        </div>
      )}

      {plan && !done && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 14 }}>
            <div className="card pad stat"><label>Boxes to import</label><div className="v">{T.importing}</div><div className="s">of {T.rows} rows</div></div>
            <div className="card pad stat"><label>Value</label><div className="v">{fmtMoney(T.value)}</div><div className="s">at each box's own price</div></div>
            <div className="card pad stat"><label>New games</label><div className="v">{plan.newGames.length}</div><div className="s">added to the catalog</div></div>
            <div className="card pad stat"><label>Invoices</label><div className="v">{plan.deliveries.length}</div><div className="s">{plan.deliveries.filter((d) => d.existing_id).length} already on file</div></div>
            <div className="card pad stat"><label>Need a look</label><div className="v">{T.flagged + T.held}</div><div className="s">{T.held} held back · {T.skipped} skipped</div></div>
          </div>

          <div className="card pad" style={{ marginBottom: 14, fontSize: 13 }}>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
              <input type="checkbox" checked={fixAutofill} onChange={(e) => setFixAutofill(e.target.checked)} />
              <span>Undo spreadsheet auto-fill — rows whose invoice #, date and form # count up from the row above
                {plan.autofillRows.length ? <b> ({plan.autofillRows.length} row{plan.autofillRows.length === 1 ? '' : 's'})</b> : ' (none found)'}</span>
            </label>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={fillGamePrices} onChange={(e) => setFillGamePrices(e.target.checked)} />
              <span>Give games with no price the price most of their boxes cost
                {plan.gamePrices.length ? <b> ({plan.gamePrices.length} game{plan.gamePrices.length === 1 ? '' : 's'})</b> : ''}
                {' '}— so the next delivery is priced too. Each box keeps its own price either way.</span>
            </label>
            {plan.newGames.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>New games</div>
                <table className="tbl">
                  <thead><tr><th className="first">Name</th><th>Form #</th><th>Distributor</th><th className="r">Tickets</th><th className="r">Price</th><th className="r last">Boxes</th></tr></thead>
                  <tbody>
                    {plan.newGames.map((g) => (
                      <tr key={g.key}>
                        <td className="first">{g.name}</td><td className="mono">{g.form_number}</td>
                        <td>{vendors.find((v) => v.id === g.vendor_id)?.name || g.vendor_id}</td>
                        <td className="r mono">{g.tickets != null ? g.tickets.toLocaleString() : '—'}</td>
                        <td className="r mono">{fmtMoney(g.cost)}</td><td className="r mono last">{g.boxes}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="dimmer" style={{ fontSize: 11.5, marginTop: 4 }}>If one of these is really a game you already have, pick that game in the Game column below.</div>
              </div>
            )}
          </div>

          <div className="filter-bar">
            <button className={'btn sm ' + (show === 'look' ? 'primary' : 'ghost')} onClick={() => setShow('look')}>Needs a look ({plan.items.filter((it) => it.status !== 'ok' || touched(it.index)).length})</button>
            <button className={'btn sm ' + (show === 'all' ? 'primary' : 'ghost')} onClick={() => setShow('all')}>All rows ({plan.items.length})</button>
            <div style={{ flex: 1 }} />
            <button className="btn primary" disabled={!!busy || !T.importing} onClick={run}>
              {busy || `Import ${T.importing} box${T.importing === 1 ? '' : 'es'}`}
            </button>
          </div>
          <div className="card" style={{ overflow: 'auto' }}>
            <table className="tbl">
              <thead><tr>
                <th className="first" style={{ width: 28 }} /><th>Line</th><th>Status</th><th>Serial</th><th>Game</th><th>Form #</th>
                <th>Invoice</th><th>Date</th><th className="r">Price</th><th>Lands as</th><th className="last">Notes</th>
              </tr></thead>
              <tbody>
                {items.map((it) => (
                  <ImportRow key={it.index} it={it} products={sorted}
                    onInclude={(i, v) => setInclude((x) => ({ ...x, [i]: v }))}
                    onGame={(i, v) => setOverrides((x) => ({ ...x, [i]: v }))} />
                ))}
              </tbody>
            </table>
            {items.length === 0 && <div style={{ padding: 24, textAlign: 'center' }} className="dimmer">Every row reads cleanly.</div>}
          </div>
        </>
      )}
    </div>
  );
}
