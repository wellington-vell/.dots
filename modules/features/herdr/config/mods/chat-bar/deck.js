// Where each alert card sits: a deck with one card in front and the next ones peeking out
// behind it, or, expanded, a list of all of them.

export const CARD_W = 380;
const PEEK = 9;   // how far each card behind shows
const INSET = 12; // and how much narrower it is, on each side
const LAYERS = 2; // cards behind that show; the rest wait, unseen, under the last one
const GAP = 8;
const GUESS = 132; // a card's height until it has been drawn

// `below`: the cards behind show under the front one instead of above it.
export function deckLayout({ order, front, heights, expanded, below }) {
  const spots = {};
  if (expanded) {
    let top = 0;
    for (const id of order) {
      const height = heights[id] ?? GUESS;
      spots[id] = { depth: 0, left: 0, top, width: CARD_W, height, opacity: 1 };
      top += height + GAP;
    }
    return { spots, height: Math.max(0, top - GAP) };
  }
  const first = Math.max(0, order.indexOf(front)), height = heights[order[first]] ?? GUESS;
  const behind = Math.min(LAYERS, order.length - 1);
  order.forEach((id, i) => {
    const depth = (i - first + order.length) % order.length, shown = Math.min(depth, behind);
    spots[id] = {
      depth, height, left: shown * INSET, width: CARD_W - 2 * shown * INSET,
      top: (below ? shown : behind - shown) * PEEK, opacity: depth <= behind ? 1 : 0,
    };
  });
  return { spots, height: height + behind * PEEK };
}

// Which card is in front now that `order` is the list. The one being answered stays, and so does
// everything while the pointer is over the deck (`held`), or a click would land on another card.
// `arrived`: an alert that was not there before, which comes to the front otherwise.
export function pickFront({ order, before, front, answering, arrived, held }) {
  if (order.includes(answering)) return answering;
  const was = before.indexOf(front);
  if (was < 0 || (arrived && !held)) return order[0];
  return order.includes(front) ? front : order[Math.min(was, order.length - 1)]; // closed: the next one takes its place
}
