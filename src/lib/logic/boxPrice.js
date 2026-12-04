// What one box cost. Every box carries its own price, because the same game is not
// always bought at the same price: Cow Jockeys is $40 from Clarko and $42 from T&M,
// a distributor promotion can bring a box in at $1, and prices move between
// invoices. The game's catalog price is only the default a new box starts from.
//
//   box.cost       what this box cost
//   box.price_tbd  true when nobody knew the price yet (received while the game had
//                  no price). Such a box is worth the game's price, whatever it is
//                  now, until someone sets its own.

import { round2 } from './pricing.js';

const num = (v) => Number(v) || 0;

/** Does this box have a price of its own (rather than waiting on the game's)?
 *  $0 is a real price — a free box from a distributor promotion. */
export const hasOwnPrice = (box) => !!box && !box.price_tbd;

/** What the box is worth: its own price, else the game's current price, else 0. */
export function boxPrice(box, product) {
  if (hasOwnPrice(box)) return round2(num(box.cost));
  return round2(num(product?.cost));
}

/** Is the price known at all — the box's own, or the game's? */
export const isPriced = (box, product) => hasOwnPrice(box) || num(product?.cost) > 0;

/** A box priced differently from its game's catalog price. */
export function isCustomPrice(box, product) {
  return hasOwnPrice(box) && round2(num(box.cost)) !== round2(num(product?.cost));
}

/** Sum of box prices. */
export const sumPrices = (boxes, pmap) =>
  round2((boxes || []).reduce((a, b) => a + boxPrice(b, pmap[b.product_id]), 0));

/**
 * The prices across a set of boxes of one game: { min, max, mixed, unpriced }.
 * Unpriced boxes (no price of their own and none on the game) are counted, not
 * folded into the min.
 */
export function priceSpread(boxes, product) {
  const all = boxes || [];
  const priced = all.filter((b) => isPriced(b, product)).map((b) => boxPrice(b, product));
  if (!priced.length) return { min: 0, max: 0, mixed: false, unpriced: all.length };
  const min = Math.min(...priced), max = Math.max(...priced);
  return { min, max, mixed: min !== max, unpriced: all.length - priced.length };
}

/**
 * The fields to write when a box gets a price.
 *   price  a number > 0 → that price, the box's own from now on
 *   null             → back to the game's price (still waiting if the game has none)
 */
export function priceFields(price, product) {
  if (price == null || price === '') {
    const g = num(product?.cost);
    return { cost: round2(g), price_tbd: !(g > 0) };
  }
  const n = Number(price);
  if (!Number.isFinite(n) || n < 0) throw new Error('Enter the price as a number, like 42 or 42.50.');
  return { cost: round2(n), price_tbd: false };
}

/**
 * Net profit on a box, the way the instant-ticket inventory sheet works it out:
 * ideal profit − cost of the game − non-cash prizes. Null when the price is unknown,
 * so the report can fall back to the figure on the ticket sheet.
 */
export function netProfitFor(game, price) {
  if (price == null || game?.ideal_profit == null || game.ideal_profit === '') return null;
  return round2(num(game.ideal_profit) - price - num(game.non_cash_prize_value));
}
