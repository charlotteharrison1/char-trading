// node test.js: fails loudly if the core rules break
const assert = require("node:assert");
const E = require("./engine.js");
const near = (a, b) => Math.abs(a - b) < 1e-9;
const ids = list => list.map(c => c.id ?? c);

const m = E.market(42);
assert.deepStrictEqual(E.market(42), m, "same seed, same market");
const kinds = new Set(); for (let k = 0; k < 50; k++) E.market(k).forEach(q => kinds.add(q.arch));
assert.equal(kinds.size, 5, "every type shows up across markets");
assert(Array.from({ length: 50 }, (_, k) => new Set(E.market(k).map(q => q.arch)).size).some(n => n < 5), "types can repeat within a market");
m.forEach(st => { assert.equal(st.candles.length, E.TURNS + 1); st.candles.forEach(c => assert(c.l <= Math.min(c.o, c.c) && c.h >= Math.max(c.o, c.c) && c.l > 0)); });

// start: straight into turn 0 with one stock you didn't choose
const s = E.newGame(42);
assert.equal(s.turn, 0); assert.equal(s.phase, "trade"); assert.equal(s.viewed, 0); assert.deepStrictEqual(s.unlocked, [0]);

E.act(m, s, { buy: 37 });                                      // rounds down to $30
assert.equal(s.cash, E.START_CASH - 30);
assert.equal(s.log[0].price, m[0].candles[1].o, "orders fill at the NEXT turn's open");
E.act(m, s, { sell: Infinity }); assert.equal(s.pos[0].sh, 0); assert.equal(s.pos[0].cost, 0);
E.act(m, s, { buy: 500 }); assert(s.cash < 10, "buy is capped to cash in $10 units");
while (s.phase === "trade") E.act(m, s, null);

// turn 5: first card, then second stock
assert.equal(s.turn, E.CARD_EVERY); assert.equal(s.phase, "card");
E.choose(s, s.hand[0]); assert.equal(s.inv.length, 1); assert.equal(s.phase, "trade");
assert.deepStrictEqual(s.unlocked, [0, 1], "a new stock arrives with the first card"); assert.equal(s.viewed, 1, "and you look at it");
assert(E.view(s, 0) && E.view(s, 1) && E.view(s, 0), "look around as much as you like");
assert.equal(s.turn, 5, "looking doesn't use your turn");
E.act(m, s, { buy: 10 });
assert.equal(s.log.at(-1).stock, 0, "your action is on the stock you're looking at");
assert.equal(s.turn, 6, "one action per turn");
E.view(s, 1);

// cards: stack, reorder, move between stocks and inventory, any time, for free
s.inv.push("net", "trail");                                     // pretend we've earned more
const w = E.worth(m, s);
E.move(m, s, { at: "inv", k: 0 }, { at: 0 });
E.move(m, s, { at: "inv", k: 0 }, { at: 0 });
E.move(m, s, { at: "inv", k: 0 }, { at: 0, k: 0 });             // put on top
assert.equal(s.inv.length, 0); assert.equal(s.pos[0].cards.length, 3);
assert.equal(ids(s.pos[0].cards)[0], "trail");
E.move(m, s, { at: 0, k: 0 }, { at: 0 });                       // top to bottom
assert.equal(ids(s.pos[0].cards)[2], "trail");
E.move(m, s, { at: 0, k: 2 }, { at: 1 });                       // to another stock
assert.deepStrictEqual(ids(s.pos[1].cards), ["trail"]);
E.move(m, s, { at: 1, k: 0 }, { at: "inv" });
assert.deepStrictEqual(s.inv, ["trail"]);
assert(!E.move(m, s, { at: "inv", k: 0 }, { at: 3 }), "not on a stock you don't have yet");
assert(near(E.worth(m, s), w), "moving cards is free");

// the next stocks arrive on schedule
while (s.phase !== "over") {
  const had = s.unlocked.length;
  if (s.phase === "card") E.choose(s, s.hand[0]); else E.act(m, s, null);
  if (s.unlocked.length > had) assert(E.STOCK_AT.includes(s.turn), "stocks only arrive on schedule");
}
assert.equal(s.unlocked.length, 5);

// a card acts even on the stock you're looking at, and fills at the next open
let seed = 1; while (E.market(seed)[0].arch !== "Volatile") seed++;   // start on a Volatile stock: 3% drops are common
const u = E.newGame(seed), m5 = E.market(seed), v = 0;
E.act(m5, u, { buy: 50 });
while (u.phase === "trade") E.act(m5, u, null);
E.choose(u, u.hand[0]);                                              // stock 1 arrives, so we stop looking at stock 0
u.inv = ["dip"]; E.move(m5, u, { at: "inv", k: 0 }, { at: v });
E.act(m5, u, null);
let saw = false;
while (u.turn < 25) {
  if (u.phase === "card") { E.choose(u, u.hand[0]); continue; }
  E.view(u, v);                                                      // look at the card's stock
  if (u.pos[v].orders.length) {
    const before = u.log.length; E.act(m5, u, null);
    const f = u.log.slice(before).find(l => l.stock === v);
    assert(f && f.who === "Buy the dip" && f.price === m5[v].candles[u.turn].o, "card orders fill at the next open");
    saw = true; break;
  }
  E.act(m5, u, null);
}
while (u.phase !== "over") {
  if (u.phase === "card") E.choose(u, u.hand[0]);
  else E.act(m5, u, { buy: 10 });
}
assert(u.pos.every(p => p.sh === 0), "everything is sold at market close");
assert(near(E.worth(m5, u), u.cash));
assert.equal(u.equity.length, E.TURNS + 1, "one net worth point per turn");
assert(near(u.equity.at(-1), u.cash) && u.equity[0] === E.START_CASH);
assert(near(u.unlocked.reduce((a, i) => a + E.profit(m5, u, i), 0), u.cash - E.START_CASH), "per-stock profits add up to your total");
assert(saw, "the dip card should have traded on a volatile stock");
console.log("ok");
