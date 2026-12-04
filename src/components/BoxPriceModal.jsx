import React, { useContext, useState } from 'react';
import { AppCtx } from '../App.jsx';
import { fmtMoney } from '../lib/logic/po.js';
import { boxPrice, hasOwnPrice, isPriced, priceFields, priceSpread } from '../lib/logic/boxPrice.js';

/**
 * Set a custom price on one box, or on several boxes of one game at once.
 *
 * The game's catalog price is only what a new box starts at; this is for the box
 * that came in at something else — another distributor's price, a promotion, a
 * price change on one invoice. "Use the game's price" puts a box back.
 *
 *   boxes    the boxes (all of one game)
 *   product  their game
 *   pin      ask for the admin PIN before changing a price that is already set
 *            (as changing a game's price does). Receive passes false for the
 *            delivery being scanned — pricing it off the invoice is part of the job.
 *   onSaved  (updatedRows) => void
 */
export default function BoxPriceModal({ boxes, product, pin = true, onClose, onSaved }) {
  const { store, reloadHall, setToast, requirePin } = useContext(AppCtx);
  const spread = priceSpread(boxes, product);
  const same = !spread.mixed && !spread.unpriced && spread.max > 0;
  const [price, setPrice] = useState(same ? String(spread.max) : '');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const gamePrice = Number(product?.cost) || 0;
  const n = boxes.length;
  const serials = boxes.map((b) => b.serial || '(no serial)');
  const someOwn = boxes.some((b) => hasOwnPrice(b));

  const save = async (value) => {
    if (value !== null && String(value).trim() === '') { setToast('Type the price this box cost'); return; }
    let fields;
    try { fields = priceFields(value, product); } catch (e) { setToast(e.message); return; }
    if (pin && someOwn && !(await requirePin())) return;
    setSaving(true);
    try {
      const shown = serials.length <= 3 ? serials.map((s) => '#' + s).join(', ') : `${n} boxes`;
      const label = value === null
        ? `${product.name} ${shown}: back to the game's price${gamePrice ? ' ' + fmtMoney(gamePrice) : ''}`
        : `${product.name} ${shown}: price set to ${fmtMoney(fields.cost)}`;
      const rows = await store.setBoxPrice(boxes.map((b) => b.id), fields, { label, note: note.trim() });
      await reloadHall();
      onSaved?.(rows);
      setToast(label);
      onClose();
    } catch (e) {
      setToast('Could not save the price: ' + e.message, null, 6000);
    } finally { setSaving(false); }
  };

  return (
    <div className="modal-bg" onClick={() => !saving && onClose()}>
      <form className="modal" style={{ width: 440 }} onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => { e.preventDefault(); save(price); }}>
        <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 2 }}>Set price — {product?.name}</div>
        <div className="dim" style={{ fontSize: 12.5, marginBottom: 12 }}>
          {n === 1 ? <>Box <span className="mono">#{serials[0]}</span></> : <>{n} boxes: <span className="mono">{serials.slice(0, 8).join(', ')}{n > 8 ? ` +${n - 8} more` : ''}</span></>}
          <br />
          Now: {spread.unpriced === n ? <span className="dimmer">no price yet</span>
            : spread.mixed ? <>{fmtMoney(spread.min)} – {fmtMoney(spread.max)}</>
            : <>{fmtMoney(spread.max)}{spread.unpriced ? <span className="dimmer"> ({spread.unpriced} with no price)</span> : null}</>}
          {' · '}Game price: {gamePrice ? fmtMoney(gamePrice) : <span className="dimmer">not set</span>}
        </div>
        <div className="field" style={{ margin: 0 }}>
          <label>What {n === 1 ? 'this box' : 'each box'} cost ($)</label>
          <input type="number" min="0" step="0.01" autoFocus value={price} placeholder="e.g. 42.00"
            onChange={(e) => setPrice(e.target.value)} style={{ width: 160, fontSize: 16 }} />
        </div>
        <div className="field" style={{ marginTop: 12 }}>
          <label>Note (optional) — e.g. "promo box", "T&amp;M price"</label>
          <input type="text" value={note} onChange={(e) => setNote(e.target.value)} style={{ width: '100%' }} />
        </div>
        <p className="dimmer" style={{ fontSize: 11.5 }}>
          Only {n === 1 ? 'this box changes' : 'these boxes change'} — the game's price, and every other box, stay as they are.
          It shows in Inventory value, Reports and History.
        </p>
        <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
          <button className="btn primary" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save price'}</button>
          {gamePrice > 0 && boxes.some((b) => boxPrice(b, product) !== gamePrice || !isPriced(b, product)) && (
            <button className="btn ghost" type="button" disabled={saving} onClick={() => save(null)}>
              Use the game's price ({fmtMoney(gamePrice)})
            </button>
          )}
          <div style={{ flex: 1 }} />
          <button className="btn ghost" type="button" disabled={saving} onClick={onClose}>Cancel</button>
        </div>
      </form>
    </div>
  );
}
