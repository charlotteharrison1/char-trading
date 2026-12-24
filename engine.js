// Game rules, no drawing code. Plain JSON state.
// Backtesting principles: decisions only see candles up to now, and every order
// (yours or a card's) fills at the NEXT turn's open, never at a price you already saw.

const Engine = (() => {
  const TURNS = 30;                 // one candle per turn
  const CARD_EVERY = 5;             // you earn a card every 5 turns
  const STOCK_AT = [0, 5, 11, 17, 23];  // turns when you get a new stock to look at
  const START_CASH = 100, UNIT = 10;

  // Seeded random numbers: the same seed always gives the same market.
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const gauss = r => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

  const ARCHETYPES = {
    Stable:   { blurb: "Small, steady moves. Hard to lose much, hard to win much.", vol: 0.008, drift: 0.0008 },
    Volatile: { blurb: "Big swings both ways, every turn.", vol: 0.04, drift: 0.001 },
    Trending: { blurb: "Picks a direction and sticks with it for a while.", vol: 0.012, drift: 0, trend: 0.007 },
    Meme:     { blurb: "Usually bleeds. Sometimes rockets.", vol: 0.02, drift: -0.006, jump: 0.025 },
    Cyclical: { blurb: "Swings around a fair price. Buy low, sell high.", vol: 0.012, drift: 0, revert: 0.08 },
  };
  const NAMES = ["OAKR", "ZYPH", "MOLT", "BRIX", "KITE", "VANT", "LUMO", "QUIL", "FERN", "DOXA"];

  // A random walk from open to close in STEPS small moves (a Brownian bridge): it wanders, but always ends at the close.
  const STEPS = 12;
  function intraday(r, o, c, vol) {
    const w = [0];
    for (let k = 1; k <= STEPS; k++) w.push(w[k - 1] + vol / Math.sqrt(STEPS) * gauss(r));
    const lo = Math.log(o), lc = Math.log(c);
    const path = w.map((v, k) => Math.exp(lo + (lc - lo) * k / STEPS + v - w[STEPS] * k / STEPS));
    path[0] = o; path[STEPS] = c;   // exactly, not just within rounding
    return path;
  }

  // Five stocks, each a random type (a market can have three Stables). Every candle is generated
  // up front from the seed. Turn 0 is the first candle you see.
  function market(seed) {
    const r = rng(seed);
    const names = [...NAMES].sort(() => r() - 0.5).slice(0, 5);
    const kinds = Object.keys(ARCHETYPES);
    return names.map(name => {
      const arch = kinds[Math.floor(r() * kinds.length)], a = ARCHETYPES[arch];  // repeats allowed
      let p = 5 + r() * 35, regime = r() < 0.5 ? 1 : -1;
      const anchor = p, phase = r() * 6, candles = [];
      for (let t = 0; t <= TURNS; t++) {
        let mu = a.drift;
        if (a.trend) { if (r() < 0.05) regime = -regime; mu += regime * a.trend; }
        if (a.revert) mu += a.revert * Math.log(anchor / p) + 0.012 * Math.sin(t / 4 + phase);
        let ret = mu + a.vol * gauss(r);
        if (a.jump && r() < a.jump) ret += (r() < 0.75 ? 1 : -1) * (0.15 + 0.2 * r());
        const o = p * Math.exp(a.vol * 0.2 * gauss(r)), c = o * Math.exp(ret);  // small overnight gap
        // the price's path during the turn, from open to close; the wick is its highest and lowest point, as in a real candle
        const path = intraday(r, o, c, a.vol);
        candles.push({ o, c, h: Math.max(...path), l: Math.min(...path) });
        p = c;
      }
      return { name, arch, candles };
    });
  }

  // averages return null until there are enough turns, so cards stay quiet early on
  const sma = (x, n, back = 0) => x.length < n + back ? null : x.slice(x.length - n - back, x.length - back).reduce((a, b) => a + b, 0) / n;

  // Every card always does its own job. Some also change the OTHER cards on the same stock, in any order:
  //   condition: while it's false, the other cards can't buy (selling is never blocked)
  //   size:      multiplies what the other cards trade
  // Effects compound: two buy signals buy twice, two sizes multiply, every condition must be true.
  // A stock's cards make at most one trade a turn; if some want to buy and some to sell, selling wins.
  //
  // c = { closes, price, prev, t, sh, avg (your average buying price), peak, since, parked }
  const JOBS = { condition: "Condition", buy: "Buy signal", sell: "Sell signal", size: "Size" };
  const CARDS = {
    uptrend: { name: "Uptrend", job: "condition",
      does: "Sells everything when the price closes below its 10-turn average. When it closes back above, buys back in with the money it sold, or $10 if you hold none.",
      others: "Other cards on this stock can only buy while the price is above its 10-turn average.",
      note: "Needs 10 turns of prices.",
      on: x => { const a = sma(x, 10); return a === null ? null : x.at(-1) > a; } },
    calm: { name: "Calm", job: "condition",
      does: "Sells everything when the stock gets wild (a move of 3% or more in the last 4 turns). When it's calm again, buys back in with the money it sold, or $10 if you hold none.",
      others: "Other cards on this stock can only buy while every move in the last 4 turns was under 3%.",
      note: "Needs 5 turns of prices.",
      on: x => x.length < 5 ? null : x.slice(-5).every((v, k, w) => !k || Math.abs(v / w[k - 1] - 1) < 0.03) },

    high: { name: "New high", job: "buy",
      does: "Buys $10 when the price closes higher than any of the 4 turns before.",
      fire: c => c.closes.length >= 5 && c.price > Math.max(...c.closes.slice(-5, -1)) },
    dip: { name: "Dip", job: "buy",
      does: "Buys $10 when the price closes 3% or more below the turn before.",
      fire: c => c.prev != null && c.price <= 0.97 * c.prev },
    oversold: { name: "Oversold", job: "buy",
      does: "Buys $10 after the price has closed lower 3 turns in a row.",
      fire: c => c.closes.length >= 4 && c.closes.slice(-4).every((v, k, w) => !k || v < w[k - 1]) },
    steady: { name: "Steady buyer", job: "buy",
      does: "Buys $10 every third turn, whatever the price does.",
      fire: c => c.t > 0 && c.t % 3 === 0 },

    trail: { name: "Trailing stop", job: "sell",
      does: "Sells everything when the price closes 10% or more below its best close since you bought in.",
      fire: c => c.price <= 0.9 * c.peak },
    take: { name: "Take profit", job: "sell",
      does: "Sells everything when the price closes 15% or more above your average buying price.",
      fire: c => c.price >= 1.15 * c.avg },
    back: { name: "Back to average", job: "sell",
      does: "Sells everything when the price climbs back above its 10-turn average, having been below it the turn before.",
      note: "Needs 11 turns of prices.",
      fire: c => { const a = sma(c.closes, 10), b = sma(c.closes, 10, 1); return a !== null && b !== null && c.price > a && c.prev <= b; } },
    time: { name: "Time's up", job: "sell",
      does: "Sells everything 4 turns after you first bought in.",
      fire: c => c.t - c.since >= 4 },

    scale: { name: "Scale in", job: "size",
      does: "Buys $10 more whenever the price closes higher and you're in profit.",
      others: "Doubles what the other cards on this stock buy, while you're in profit.",
      own: c => c.sh && c.price > c.avg && c.prev != null && c.price > c.prev ? { buy: UNIT } : null,
      size: c => ({ buy: c.sh && c.price > c.avg ? 2 : 1, sell: 1 }) },
    half: { name: "Half measures", job: "size",
      does: "Sells half of what you hold when the price jumps 5% or more in a turn, locking in some gains.",
      others: "The other cards on this stock buy and sell half as much.",
      own: c => c.sh && c.prev != null && c.price >= 1.05 * c.prev ? { sell: 0.5 } : null,
      size: () => ({ buy: 0.5, sell: 0.5 }) },
  };
  for (const k in CARDS) { const d = CARDS[k]; d.text = `${d.does}${d.others ? " With other cards: " + d.others : ""}${d.note ? " " + d.note : ""}`; }

  // what one card wants to do by itself: { buy: $ } | { sell: fraction } | null
  function own(d, c) {
    if (d.job === "condition") {
      const now = d.on(c.closes), was = d.on(c.closes.slice(0, -1));
      if (now === null || was === null) return null;
      if (was && !now && c.sh) return { sell: 1 };
      if (!was && now && (c.parked > 0 || !c.sh)) return { buy: Math.max(c.parked, UNIT) };
      return null;
    }
    if (d.job === "size") return d.own(c);
    if (d.job === "sell") return c.sh && d.fire(c) ? { sell: 1 } : null;
    return d.fire(c) ? { buy: UNIT } : null;
  }

  // what one stock's cards want to do next turn, with every card's effect on the others applied
  function decide(ids, c) {
    let buy = 0, sell = 0;
    const buyers = [], sellers = [];
    ids.forEach((id, j) => {
      const d = CARDS[id], o = own(d, c);
      if (!o) return;
      let amt = o.buy ?? o.sell, ok = true;
      const who = [d.name];
      ids.forEach((id2, k) => {
        const e = CARDS[id2];
        if (k === j) return;
        if (e.job === "condition" && o.buy && e.on(c.closes) !== true) ok = false;
        if (e.job === "size") { const f = e.size(c)[o.buy ? "buy" : "sell"]; if (f !== 1) { amt *= f; who.push(e.name); } }
      });
      if (!ok) return;
      if (o.buy) { buy += amt; buyers.push(...who); } else { sell = Math.max(sell, Math.min(1, amt)); sellers.push(...who); }
    });
    const names = list => [...new Set(list)].join(" + ");
    return sell ? { sell, who: names(sellers) } : buy ? { buy, who: names(buyers) } : null;
  }

  const close = (m, s, i) => m[i].candles[s.turn].c;
  // what a stock has made or lost you overall: its value now, plus everything sold, minus everything bought
  const profit = (m, s, i) => s.pos[i].sh * close(m, s, i) - s.log.filter(l => l.stock === i).reduce((a, l) => a + l.dollars, 0);
  const worth = (m, s) => s.cash + s.pos.reduce((t, p, i) => t + p.sh * close(m, s, i), 0);

  // You start with all your money in the first stock, bought at turn 0's open, so moving money
  // into another stock means deciding to sell first.
  function newGame(seed) {
    const s = {
      seed, turn: 0, phase: "trade", cash: START_CASH, viewed: 0,
      unlocked: [0], left: [1, 2, 3, 4], inv: [], hand: null, log: [], equity: [],  // net worth at each turn's close
      // per stock: your shares, what they cost, its card stack, and cash its cards sold and may buy back with
      pos: [0, 1, 2, 3, 4].map(() => ({ sh: 0, cost: 0, cards: [], parked: 0, orders: [], since: 0, peak: 0 })),
    };
    const m = market(seed);
    fill(s, "you", 0, START_CASH, m[0].candles[0].o);
    s.equity.push(worth(m, s));
    return s;
  }

  // A new stock arrives on schedule. You don't choose it: types are random, so it's a surprise.
  // You look at it straight away (this doesn't use up your switch).
  function arrive(s) {
    if (!STOCK_AT.includes(s.turn) || !s.left.length) return;
    const i = s.left.shift();
    s.unlocked.push(i); s.viewed = i; s.pos[i].orders = [];
  }

  // Look at any stock you have, as often as you like. Your one action per turn is on the stock
  // you're looking at when you make it. Cards keep working on every stock, including that one.
  function view(s, i) {
    if (s.phase !== "trade" || i === s.viewed || !s.unlocked.includes(i)) return false;
    s.viewed = i;
    return true;
  }

  function choose(s, card) {
    if (s.phase !== "card" || !s.hand.includes(card)) return;
    s.inv.push(card); s.hand = null; s.phase = "trade";
    arrive(s);
  }

  // Move a card anywhere, any time: from / to are { at: "inv" | stockIndex, k: position }.
  // Leave out to.k to put it at the end.
  function move(m, s, from, to) {
    if (s.phase === "over") return false;
    const list = at => at === "inv" ? s.inv : s.unlocked.includes(at) ? s.pos[at].cards : null;
    const src = list(from.at), dst = list(to.at);
    if (!src || !dst || from.k < 0 || from.k >= src.length) return false;
    const card = src.splice(from.k, 1)[0];
    let k = to.k ?? dst.length;
    if (to.k != null && from.at === to.at && from.k < k) k--;  // the list shifted up when we took the card out
    dst.splice(Math.max(0, Math.min(k, dst.length)), 0, card);
    if (from.at !== "inv") s.pos[from.at].orders = [];
    if (to.at !== "inv") s.pos[to.at].orders = [];
    return true;
  }

  function fill(s, who, i, dollars, px) {
    const p = s.pos[i], byCard = who !== "you" && who !== "market close";
    if (dollars > 0) {
      dollars = Math.min(dollars, s.cash);
      if (dollars < 0.01) return;
      if (!p.sh) { p.since = s.turn; p.peak = px; }   // a fresh position: remember when, and start its best price here
      s.cash -= dollars; p.sh += dollars / px; p.cost += dollars;
      if (byCard) p.parked = Math.max(0, p.parked - dollars);
    } else {
      const all = p.sh * px, v = all + dollars < 1 ? all : -dollars;  // don't leave less than $1 of dust
      if (!v) return;
      p.cost *= v >= all ? 0 : 1 - v / all;
      p.sh = v >= all ? 0 : p.sh - v / px;
      s.cash += v; dollars = -v;
      if (byCard) p.parked += v;
    }
    s.log.push({ turn: s.turn, stock: i, dollars, price: px, who });
  }

  // Your action this turn, on the stock you're looking at: { buy: $ } | { sell: $ } | { sell: Infinity } | null to hold.
  function act(m, s, order) {
    if (s.phase !== "trade") return;
    if (order?.buy) order = { buy: Math.min(Math.floor(order.buy / UNIT) * UNIT, Math.floor(s.cash / UNIT + 1e-9) * UNIT) };
    s.turn++;
    const t = s.turn;
    // 1. fill orders at this turn's open
    if (order?.buy > 0) fill(s, "you", s.viewed, order.buy, m[s.viewed].candles[t].o);
    if (order?.sell && s.pos[s.viewed].sh) fill(s, "you", s.viewed, -order.sell, m[s.viewed].candles[t].o);
    s.pos.forEach((p, i) => {
      const o = m[i].candles[t].o;
      for (const d of p.orders) fill(s, d.who, i, d.buy ?? (d.sell >= 1 ? -Infinity : -d.sell * p.sh * o), o);
      p.orders = [];
    });
    // 2. at the close, every stock's card stack decides what to do next turn
    s.pos.forEach((p, i) => {
      const closes = m[i].candles.slice(0, t + 1).map(c => c.c), price = closes.at(-1);
      if (p.sh) p.peak = Math.max(p.peak, price);
      const d = decide(p.cards, { closes, price, prev: closes.at(-2), t, sh: p.sh, avg: p.sh ? p.cost / p.sh : 0, peak: p.peak, since: p.since, parked: p.parked });
      if (d) p.orders.push(d);
    });
    // 3. what happens next
    if (t === TURNS) {
      s.pos.forEach((p, i) => { if (p.sh) fill(s, "market close", i, -Infinity, close(m, s, i)); p.orders = []; });
      s.phase = "over";
    } else if (t % CARD_EVERY === 0) {
      const r = rng(s.seed ^ Math.imul(t, 2654435761));
      s.hand = Object.keys(CARDS).sort(() => r() - 0.5).slice(0, 3);
      s.phase = "card";
    } else arrive(s);
    s.equity.push(worth(m, s));
  }

  return { TURNS, CARD_EVERY, STOCK_AT, START_CASH, UNIT, ARCHETYPES, CARDS, JOBS, decide, rng, market, close, profit, worth, newGame, view, choose, move, act };
})();

if (typeof module !== "undefined") module.exports = Engine;
