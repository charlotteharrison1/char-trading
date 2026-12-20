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
        candles.push({ o, c, h: Math.max(o, c) * (1 + Math.abs(gauss(r)) * a.vol / 2), l: Math.min(o, c) * (1 - Math.abs(gauss(r)) * a.vol / 2) });
        p = c;
      }
      return { name, arch, candles };
    });
  }

  // averages return null until there are enough turns, so cards stay quiet early on
  const sma = (x, n, back = 0) => x.length < n + back ? null : x.slice(x.length - n - back, x.length - back).reduce((a, b) => a + b, 0) / n;
  const ema = (x, n) => { const k = 2 / (n + 1); return x.reduce((e, v, i) => i ? v * k + e * (1 - k) : v, 0); };
  const upTo = (x, back) => x.slice(0, x.length - back);
  // "up" when fast crossed above slow this turn, "down" when it crossed below
  const cross = (f, s) => {
    if (f(1) === null || s(1) === null) return null;
    const up = f(0) > s(0), was = f(1) > s(1);
    return up && !was ? "up" : !up && was ? "down" : null;
  };
  const rider = (signal, c) => signal === "down" && c.sh ? "sell" : signal === "up" && c.parked > 0 ? c.parked : null;

  // A card looks at one stock's closes and returns "sell" (everything), dollars to buy, or null.
  // Cards only run on stocks you are NOT looking at. A stack runs top to bottom.
  const CARDS = {
    trend: { name: "Trend rider", text: "Sells everything when the average price of the last 5 turns drops below the average of the last 15. When the 5-turn average rises back above, buys back in with the money it got from selling. Never buys unless it sold first. Starts working on turn 15.",
             run: c => rider(cross(b => sma(c.closes, 5, b), b => sma(c.closes, 15, b)), c) },
    quick: { name: "Quick trend", text: "Sells everything when a fast average price (last 5 turns, recent turns count most) drops below a slow one (last 12 turns). When the fast average rises back above, buys back in with the money it got from selling. Never buys unless it sold first. Quick to react, so it catches moves early but is fooled by noise. Starts working on turn 11.",
             run: c => c.closes.length < 12 ? null : rider(cross(b => ema(upTo(c.closes, b), 5), b => ema(upTo(c.closes, b), 12)), c) },
    net:   { name: "Safety net", text: "Sells everything once the price closes 20% higher or 10% lower than it was when you placed this card.",
             run: c => c.sh && (c.price >= 1.2 * c.base || c.price <= 0.9 * c.base) ? "sell" : null },
    trail: { name: "Trailing stop", text: "Sells everything once the price closes 10% or more below its highest close since you placed this card.",
             run: c => c.sh && c.price <= 0.9 * c.peak ? "sell" : null },
    dip:   { name: "Buy the dip", text: "Buys $10 of this stock with your cash whenever it closes 3% or more below the previous turn's close.",
             run: c => c.closes.length > 1 && c.price <= 0.97 * c.closes.at(-2) ? UNIT : null },
  };

  const close = (m, s, i) => m[i].candles[s.turn].c;
  // what a stock has made or lost you overall: its value now, plus everything sold, minus everything bought
  const profit = (m, s, i) => s.pos[i].sh * close(m, s, i) - s.log.filter(l => l.stock === i).reduce((a, l) => a + l.dollars, 0);
  const worth = (m, s) => s.cash + s.pos.reduce((t, p, i) => t + p.sh * close(m, s, i), 0);

  function newGame(seed) {
    return {
      seed, turn: 0, phase: "trade", cash: START_CASH, viewed: 0,
      unlocked: [0], left: [1, 2, 3, 4], inv: [], hand: null, log: [], equity: [START_CASH],  // net worth at each turn's close
      // per stock: your shares, what they cost, its card stack, and cash its cards sold and may buy back with
      pos: [0, 1, 2, 3, 4].map(() => ({ sh: 0, cost: 0, cards: [], parked: 0, orders: [] })),
    };
  }

  // A new stock arrives on schedule. You don't choose it: types are random, so it's a surprise.
  // You look at it straight away (this doesn't use up your switch).
  function arrive(s) {
    if (!STOCK_AT.includes(s.turn) || !s.left.length) return;
    const i = s.left.shift();
    s.unlocked.push(i); s.viewed = i; s.pos[i].orders = [];
  }

  // Look at any stock you have, as often as you like. Your one action per turn is on the stock
  // you're looking at when you make it, and that stock's cards sit the turn out.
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
  // Leave out to.k to put it at the end. A card placed on a stock starts measuring from today's price.
  function move(m, s, from, to) {
    if (s.phase === "over") return false;
    const list = at => at === "inv" ? s.inv : s.unlocked.includes(at) ? s.pos[at].cards : null;
    const src = list(from.at), dst = list(to.at);
    if (!src || !dst || from.k < 0 || from.k >= src.length) return false;
    let card = src.splice(from.k, 1)[0];
    if (to.at === "inv") card = card.id ?? card;
    else if (from.at !== to.at || from.at === "inv") { const px = close(m, s, to.at); card = { id: card.id ?? card, base: px, peak: px }; }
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
      if (i !== s.viewed) for (const o of p.orders) fill(s, o.who, i, o.order === "sell" ? -Infinity : o.order, m[i].candles[t].o);
      p.orders = [];
    });
    // 2. at the close, card stacks on stocks you're not looking at decide what to do next turn
    s.pos.forEach((p, i) => {
      if (i === s.viewed) return;
      const closes = m[i].candles.slice(0, t + 1).map(c => c.c), price = closes.at(-1);
      for (const c of p.cards) {
        if (p.sh) c.peak = Math.max(c.peak, price);
        const order = CARDS[c.id].run({ closes, price, sh: p.sh, base: c.base, peak: c.peak, parked: p.parked });
        if (order != null) p.orders.push({ who: CARDS[c.id].name, order });
      }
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

  return { TURNS, CARD_EVERY, STOCK_AT, START_CASH, UNIT, ARCHETYPES, CARDS, rng, market, close, profit, worth, newGame, view, choose, move, act };
})();

if (typeof module !== "undefined") module.exports = Engine;
