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

assert.equal(s.cash, 0, "you start with all your money in the first stock");
assert.deepStrictEqual([s.log[0].turn, s.log[0].dollars, s.log[0].price], [0, E.START_CASH, m[0].candles[0].o], "bought at turn 0's open");
assert(near(s.equity[0], E.worth(m, s)), "net worth starts at what that stock is worth at turn 0's close");
E.act(m, s, { buy: 10 }); assert.equal(s.log.length, 1, "no cash, so nothing to buy with");
E.act(m, s, { sell: 30 });
assert(near(s.cash, 30));
assert.equal(s.log[1].price, m[0].candles[2].o, "orders fill at the NEXT turn's open");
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
s.inv.push("take", "trail");                                     // pretend we've earned more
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
E.act(m5, u, { sell: 50 });                                         // free up cash for the card to buy with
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
    assert(f && f.who === "Dip" && f.price === m5[v].candles[u.turn].o, "card orders fill at the next open");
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
assert(near(u.equity.at(-1), u.cash) && near(u.equity[0], E.worth(m5, E.newGame(seed))));
assert(near(u.unlocked.reduce((a, i) => a + E.profit(m5, u, i), 0), u.cash - E.START_CASH), "per-stock profits add up to your total");
assert(saw, "the dip card should have traded on a volatile stock");

// combining rules, checked directly on made-up prices
const mk = (closes, extra = {}) => ({ closes, price: closes.at(-1), prev: closes.at(-2), t: closes.length - 1, sh: 0, avg: 0, peak: 0, since: 0, parked: 0, ...extra });
const up = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 19];      // above its 10-turn average, and a 5% dip today
const down = [20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9.5];    // below its average, and a 5% dip today
const hold = { sh: 1, avg: 10, peak: 30, since: 0 };               // in profit, but 10%+ off its best close
const inProfit = { ...hold, peak: 19 };
assert.deepStrictEqual(E.decide(["dip"], mk(down)), { buy: 10, who: "Dip" }, "a buy signal works alone");
assert.equal(E.decide(["uptrend", "dip"], mk(down)), null, "a false condition stops other cards buying");
assert.equal(E.decide(["dip", "uptrend"], mk(down)), null, "whatever order the cards are in");
assert.deepStrictEqual(E.decide(["uptrend", "dip"], mk(up)), { buy: 10, who: "Dip" }, "a true condition lets them buy");
assert.equal(E.decide(["uptrend", "calm", "dip"], mk(up)), null, "every condition has to be true");
assert.equal(E.decide(["uptrend", "trail"], mk(down, hold)).sell, 1, "conditions never block selling");
assert.deepStrictEqual(E.decide(["scale", "dip"], mk(up, inProfit)), { buy: 20, who: "Dip + Scale in" }, "Scale in doubles other cards' buys while in profit");
assert.deepStrictEqual(E.decide(["dip", "scale"], mk(up, inProfit)), E.decide(["scale", "dip"], mk(up, inProfit)), "in any order");
assert.equal(E.decide(["scale", "dip"], mk(up)).buy, 10, "but not when you hold nothing");
assert.equal(E.decide(["half", "dip"], mk(up)).buy, 5, "Half measures halves other cards' buys");
assert.equal(E.decide(["half", "trail"], mk(up, hold)).sell, 0.5, "and sells");
assert.equal(E.decide(["half", "scale", "dip"], mk(up, inProfit)).buy, 10, "sizes multiply together");
assert.equal(E.decide(["dip", "dip"], mk(down)).buy, 20, "two buy signals buy twice");
assert.equal(E.decide(["dip", "trail"], mk(up, hold)).sell, 1, "when cards disagree, selling wins");
const turnsDown = [...up.slice(0, 11), 13];                         // drops below its average this turn
assert.deepStrictEqual(E.decide(["uptrend"], mk(turnsDown, { sh: 1 })), { sell: 1, who: "Uptrend" }, "a condition alone sells when it turns off");
assert.equal(E.decide(["uptrend"], mk(up, { sh: 1 })), null, "and does nothing while it stays on");
const turnsUp = [...down.slice(0, 11), 30];
assert.equal(E.decide(["uptrend"], mk(turnsUp, { parked: 25 })).buy, 25, "and buys back with what it sold when it turns on");
assert.equal(E.decide(["uptrend"], mk(turnsUp)).buy, 10, "or $10 if you hold none");
for (const [id, d] of Object.entries(E.CARDS)) assert(d.name && E.JOBS[d.job] && d.does && (!!d.others === (d.job === "condition" || d.job === "size")), `${id} is complete`);
console.log("ok");
