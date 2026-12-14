/* Marco phone app (formerly Bucko Phone) - runs entirely in the browser. Public market data only, no keys, no accounts, no trades. */
(function () {
'use strict';
var E = window.MarcoEngine || window.BuckoEngine, VERSION = '1.4.3';
var SYMS = { BTC: { bin: 'BTCUSDT', cb: 'BTC-USD', kr: 'XBTUSD', st: 'BTC.X' }, SPY: { stock: true, cnbc: 'SPY', st: 'SPY' }, QQQ: { stock: true, cnbc: 'QQQ', st: 'QQQ' }, NVDA: { stock: true, cnbc: 'NVDA', st: 'NVDA' } };
var TFM = { '1m': 60000, '5m': 300000, '15m': 900000, '1h': 3600000 };
var BINHOSTS = [['Binance (global mirror)', 'https://data-api.binance.vision'], ['Binance.US', 'https://api.binance.us']];
var CB = 'https://api.exchange.coinbase.com', KR = 'https://api.kraken.com';
var pref = {}; // remembered working source per kind

function jget(url, ms) {
  var ac = new AbortController(), t = setTimeout(function () { ac.abort(); }, ms || 8000);
  return fetch(url, { signal: ac.signal, cache: 'no-store' }).then(function (r) { clearTimeout(t); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }, function (e) { clearTimeout(t); throw e; });
}
function est(o, h, l, c, v, t) { var rng = h - l, clv = rng > 0 ? ((c - l) - (h - c)) / rng : 0, d = v * c, buy = d * (1 + clv) / 2; return { t: t, open: o, high: h, low: l, close: c, volume: v, quote: d, buy: buy, sell: d - buy, estimated_flow: true }; }

/* ---------- candles: Binance mirror -> Binance.US -> Coinbase -> Kraken ---------- */
function binBars(host, label, sym, tf, limit) {
  return jget(host + '/api/v3/klines?symbol=' + sym + '&interval=' + tf + '&limit=' + Math.min(limit, 1000)).then(function (rows) {
    return { source: label, real: true, bars: rows.map(function (k) { var q = +k[7], buy = +k[10]; return { t: +k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], quote: q, buy: buy, sell: Math.max(q - buy, 0), estimated_flow: false }; }) };
  });
}
function cbBars(sym, tf) {
  return jget(CB + '/products/' + sym.cb + '/candles?granularity=' + (TFM[tf] / 1000)).then(function (rows) {
    return { source: 'Coinbase', real: false, bars: rows.slice().reverse().map(function (k) { return est(+k[3], +k[2], +k[1], +k[4], +k[5], k[0] * 1000); }) };
  });
}
function krBars(sym, tf) {
  return jget(KR + '/0/public/OHLC?pair=' + sym.kr + '&interval=' + (TFM[tf] / 60000)).then(function (j) {
    if (j.error && j.error.length) throw new Error(j.error.join());
    var key = Object.keys(j.result).filter(function (k) { return k !== 'last'; })[0];
    return { source: 'Kraken', real: false, bars: j.result[key].map(function (k) { return est(+k[1], +k[2], +k[3], +k[4], +k[6], k[0] * 1000); }) };
  });
}
/* ---------- stocks: CNBC public chart feed (sends CORS headers, no key). Yahoo blocks browsers. ---------- */
var ETF = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, weekday: 'short', hour: '2-digit', minute: '2-digit' });
function etParts(t) { var o = {}; ETF.formatToParts(new Date(t)).forEach(function (p) { o[p.type] = p.value; }); return { wd: o.weekday, min: (+o.hour % 24) * 60 + (+o.minute) }; }
function inRegular(t) { var e = etParts(t); return ['Sat', 'Sun'].indexOf(e.wd) < 0 && e.min >= 570 && e.min < 960; }
function aggregate(bars, ms) { var out = [], cur = null; bars.forEach(function (b) { var k = Math.floor(b.t / ms) * ms;
  if (!cur || cur.t !== k) { if (cur) out.push(cur); cur = { t: k, open: b.open, high: b.high, low: b.low, close: b.close, volume: 0, quote: 0, buy: 0, sell: 0, estimated_flow: true }; }
  cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; cur.quote += b.quote; cur.buy += b.buy; cur.sell += b.sell; });
  if (cur) out.push(cur); return out; }
function cnbcBars(sym, tf, all) {
  var rng = tf === '1m' ? '1D' : '5D';
  return jget('https://ts-api.cnbc.com/harmony/app/charts/' + rng + '.json?symbol=' + sym.cnbc, 10000).then(function (j) {
    var rows = (j.barData && j.barData.priceBars) || [];
    var bars = rows.map(function (k) { return est(+k.open, +k.high, +k.low, +k.close, +k.volume, +k.tradeTimeinMills); }).filter(function (b) { return (all || inRegular(b.t)) && b.high >= b.low; });
    if (tf === '15m') bars = aggregate(bars, 900000); else if (tf === '1h') bars = aggregate(bars, 3600000);
    return { source: 'CNBC (regular session, ~15 min delayed may apply)', real: false, bars: bars };
  });
}
var ETDATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
function marketStatus(lastBarT, barMs) {
  // 1.4.3: judge freshness by when the last candle ENDS (start + its length), and treat candles from TODAY's session as live even
  // when the free CNBC feed runs ~15 min behind. Before, 15m/1h candles (stamped at their start) looked 20+ min old mid-session -> false "MARKET CLOSED".
  var now = Date.now(), e = etParts(now), wk = ['Sat', 'Sun'].indexOf(e.wd) < 0, inHours = wk && e.min >= 570 && e.min < 960;
  var fresh = lastBarT && now - (lastBarT + (barMs || 60000)) < 20 * 60000;
  var todaySession = lastBarT && ETDATE.format(new Date(lastBarT)) === ETDATE.format(new Date(now)) && inRegular(lastBarT);
  var justOpened = e.min < 570 + 30; // first 30 min: a delayed feed may still only show the previous session
  if (inHours && (fresh || todaySession)) return { open: true, label: (now - (lastBarT + (barMs || 60000)) > 5 * 60000) ? 'MARKET OPEN (CNBC data ~15 min delayed)' : 'MARKET OPEN' };
  if (inHours && justOpened && lastBarT && now - lastBarT < 4 * 86400000) return { open: true, label: 'MARKET OPEN (CNBC data ~15 min delayed)' };
  if (inHours) return { open: false, label: 'MARKET CLOSED (no fresh candles - holiday or data delay)' };
  return { open: false, label: 'MARKET CLOSED - regular hours 8:30 AM - 3:00 PM CT, Mon-Fri' };
}
async function fetchBars(symKey, tf, limit) {
  var sym = SYMS[symKey], tries = [];
  if (sym.stock) { var r0 = await cnbcBars(sym, tf); if (r0.bars.length < 60) throw new Error('only ' + r0.bars.length + ' regular-session ' + tf + ' candles from CNBC - not enough yet (try 5m/15m, or the PC app)'); return r0; }
  BINHOSTS.forEach(function (h) { tries.push([h[0], function () { return binBars(h[1], h[0], sym.bin, tf, limit); }]); });
  tries.push(['Coinbase', function () { return cbBars(sym, tf); }]);
  tries.push(['Kraken', function () { return krBars(sym, tf); }]);
  if (pref.bars) tries.sort(function (a, b) { return (a[0] === pref.bars ? -1 : 0) - (b[0] === pref.bars ? -1 : 0); });
  var errs = [];
  for (var i = 0; i < tries.length; i++) {
    try { var r = await tries[i][1](); if (!r.bars || r.bars.length < 60) throw new Error('too few candles'); pref.bars = r.source; return r; }
    catch (e) { errs.push(tries[i][0] + ': ' + (e && e.message)); }
  }
  throw new Error('No market data source reachable (' + errs.join('; ') + ')');
}

/* ---------- recent trades (aggressor side) for the Oracle pressure meter ---------- */
function binTrades(host, sym, since) {
  var out = [], cur = since;
  function page(n) {
    return jget(host + '/api/v3/aggTrades?symbol=' + sym + '&startTime=' + cur + '&limit=1000').then(function (rows) {
      rows.forEach(function (a) { var px = +a.p; out.push({ t: a.T, price: px, usd: px * +a.q, side: a.m ? 'SELL' : 'BUY' }); });
      if (rows.length === 1000 && n < 6) { cur = rows[rows.length - 1].T + 1; return page(n + 1); }
      return out;
    });
  }
  return page(0);
}
async function fetchTrades(symKey, since) {
  var sym = SYMS[symKey];
  var tries = [
    ['Binance (global mirror)', function () { return binTrades(BINHOSTS[0][1], sym.bin, since); }],
    ['Binance.US', function () { return binTrades(BINHOSTS[1][1], sym.bin, since); }],
    ['Coinbase', function () { return jget(CB + '/products/' + sym.cb + '/trades?limit=1000').then(function (rows) { return rows.map(function (x) { var px = +x.price; return { t: Date.parse(x.time), price: px, usd: px * +x.size, side: x.side === 'buy' ? 'SELL' : 'BUY' }; }).filter(function (x) { return x.t >= since; }).sort(function (a, b) { return a.t - b.t; }); }); }],
    ['Kraken', function () { return jget(KR + '/0/public/Trades?pair=' + sym.kr + '&since=' + since + '000000').then(function (j) { var key = Object.keys(j.result).filter(function (k) { return k !== 'last'; })[0]; return j.result[key].map(function (x) { var px = +x[0]; return { t: Math.round(x[2] * 1000), price: px, usd: px * +x[1], side: x[3] === 'b' ? 'BUY' : 'SELL' }; }); }); }]
  ];
  if (pref.trades) tries.sort(function (a, b) { return (a[0] === pref.trades ? -1 : 0) - (b[0] === pref.trades ? -1 : 0); });
  for (var i = 0; i < tries.length; i++) {
    try { var r = await tries[i][1](); if (!r.length) throw new Error('no trades'); pref.trades = tries[i][0]; return { source: tries[i][0], trades: r }; } catch (e) {}
  }
  throw new Error('no trade feed');
}

function flow(trades) { var buy = 0, sell = 0; trades.forEach(function (t) { if (t.side === 'BUY') buy += t.usd; else sell += t.usd; }); var tot = buy + sell; return { buy: buy, sell: sell, delta: buy - sell, buy_pct: tot ? buy / tot * 100 : 50, n: trades.length }; }

/* ---------- Oracle: BTC 15-minute UP/DOWN window ---------- */
function oracleRead(params) {
  var now = Date.now(), since = now - 60000;
  return Promise.all([fetchBars('BTC', '15m', 400), fetchBars('BTC', '1m', 500), fetchTrades('BTC', since).catch(function () { return null; })]).then(function (res) {
    var b15 = res[0], b1 = res[1], tr = res[2], ws = Math.floor(now / 900000) * 900000;
    var forming = b15.bars[b15.bars.length - 1], w = b15.bars.filter(function (b) { return b.t === ws; })[0] || forming;
    var ptb = w.open, secs = Math.max(0, Math.floor((ws + 900000 - now) / 1000));
    var f30, f60, pressureSrc, price;
    if (tr) { f30 = flow(tr.trades.filter(function (t) { return t.t >= now - 30000; })); f60 = flow(tr.trades); pressureSrc = tr.source + ' trades'; price = tr.trades[tr.trades.length - 1].price; }
    else { var lb = b1.bars[b1.bars.length - 1]; f60 = f30 = flow([{ side: 'BUY', usd: lb.buy }, { side: 'SELL', usd: lb.sell }]); f60.n = f30.n = 0; pressureSrc = 'last 1m candle (live trades unavailable)'; price = lb.close; }
    var win = b1.bars.filter(function (b) { return b.t >= ws; }), wbuy = 0, wsell = 0; win.forEach(function (b) { wbuy += b.buy; wsell += b.sell; });
    var c1 = b1.bars.slice(0, -1), c15 = b15.bars.slice(0, -1);
    var r1 = new E.Engine(c1, params).evaluate(c1.length - 1), r15 = new E.Engine(c15, params).evaluate(c15.length - 1);
    var dist = price - ptb, score = 0, why = [], atr1 = r1.atr || 1;
    score += Math.max(-3, Math.min(3, dist / atr1));
    why.push('price ' + (dist >= 0 ? 'above' : 'below') + ' the price to beat by $' + Math.abs(dist).toFixed(0) + ' (' + (dist / atr1).toFixed(1) + ' x 1m ATR)');
    if (tr && f60.n) { score += Math.max(-1.5, Math.min(1.5, (f60.buy_pct - 50) / 10)); why.push('last 60s: ' + E.fmtUsd(f60.buy) + ' buy vs ' + E.fmtUsd(f60.sell) + ' sell (' + f60.buy_pct.toFixed(0) + '% buy)'); }
    [[r1, '1m'], [r15, '15m']].forEach(function (x) { if (x[0].call !== 'NO TRADE') { score += x[0].call === 'LONG' ? 1 : -1; why.push(x[1] + ' chart calls ' + x[0].call + ' (grade ' + x[0].grade + ')'); } });
    var lean = score >= 1.5 ? 'UP' : score <= -1.5 ? 'DOWN' : 'MIXED / WAIT';
    return { price: price, price_to_beat: ptb, distance: dist, seconds_left: secs, window_flow: { buy: wbuy, sell: wsell, delta: wbuy - wsell }, flow_30s: f30, flow_60s: f60,
      lean: lean, lean_score: score, lean_reasons: why, read_1m: r1, read_15m: r15, pressure_source: pressureSrc, bar_source: b15.source, real: b15.real && !!tr,
      pressure_label: f30.buy_pct >= 55 ? 'Buyers pressing' : f30.buy_pct <= 45 ? 'Sellers pressing' : 'Balanced' };
  });
}

/* ---------- Kalshi / Polymarket odds (CORS ok for Polymarket; Kalshi is blocked from browsers - show "open on PC") ---------- */
var GAMMA = 'https://gamma-api.polymarket.com', CLOB = 'https://clob.polymarket.com', MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
function etDate() { var f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric' }); var o = {}; f.formatToParts(new Date()).forEach(function (p) { o[p.type] = p.value; }); return { y: +o.year, m: +o.month, d: +o.day }; }
function pmBtc() {
  var ws = Math.floor(Date.now() / 900000) * 900;
  return jget(GAMMA + '/events?slug=btc-updown-15m-' + ws).then(function (ev) {
    if (!ev || !ev.length) return { source: 'Polymarket', status: 'no market' };
    var e = ev[0], m = e.markets[0], names = JSON.parse(m.outcomes || '["Up","Down"]'), prices = JSON.parse(m.outcomePrices || '[]').map(Number), toks = JSON.parse(m.clobTokenIds || '[]');
    return Promise.all(toks.map(function (t) { return jget(CLOB + '/midpoint?token_id=' + t, 5000).then(function (x) { return +x.mid; }).catch(function () { return null; }); })).then(function (live) {
      if (live.every(function (v) { return v != null; })) prices = live;
      return { source: 'Polymarket', status: 'ok', title: e.title, outcomes: Object.fromEntries(names.map(function (n, i) { return [n, prices[i]]; })), reference_price: (e.eventMetadata || {}).priceToBeat || null, url: 'https://polymarket.com/event/' + e.slug };
    });
  }).catch(function (e) { return { source: 'Polymarket', status: 'unavailable', error: e.message }; });
}
function pmStock(sym) {
  var d = etDate(), slug = sym.toLowerCase() + '-up-or-down-on-' + MONTHS[d.m - 1] + '-' + d.d + '-' + d.y;
  return jget(GAMMA + '/events?slug=' + slug).then(function (ev) {
    if (!ev || !ev.length) return { source: 'Polymarket', status: 'no market', tried_slug: slug };
    var e = ev[0], m = e.markets[0], names = JSON.parse(m.outcomes || '["Up","Down"]'), prices = JSON.parse(m.outcomePrices || '[]').map(Number);
    return { source: 'Polymarket', status: 'ok', title: e.title, outcomes: Object.fromEntries(names.map(function (n, i) { return [n, prices[i]]; })), url: 'https://polymarket.com/event/' + e.slug };
  }).catch(function (e) { return { source: 'Polymarket', status: 'unavailable', error: e.message }; });
}
function pmEvent(e, kind, upcoming) {
  var m = e.markets[0], names = JSON.parse(m.outcomes || '["Up","Down"]'), prices = JSON.parse(m.outcomePrices || '[]').map(Number), toks = JSON.parse(m.clobTokenIds || '[]');
  return Promise.all(toks.map(function (t) { return jget(CLOB + '/midpoint?token_id=' + t, 5000).then(function (x) { return +x.mid; }).catch(function () { return null; }); })).then(function (live) {
    if (live.length && live.every(function (v) { return v != null; })) prices = live;
    return { source: 'Polymarket', status: 'ok', kind: kind, upcoming: !!upcoming, title: e.title, outcomes: Object.fromEntries(names.map(function (n, i) { return [n, prices[i]]; })), url: 'https://polymarket.com/event/' + e.slug };
  });
}
function pmStock15m(sym) {
  var s = sym.toLowerCase(), ws = Math.floor(Date.now() / 900000) * 900;
  return jget(GAMMA + '/events?slug=' + s + '-updown-15m-' + ws).then(function (ev) {
    if (ev && ev.length && !ev[0].closed) return pmEvent(ev[0], '15m', false);
    return jget(GAMMA + '/public-search?q=' + encodeURIComponent(sym + ' up or down') + '&limit_per_type=50&events_status=active').then(function (q) {
      var nxt = (q.events || []).filter(function (e) { var sl = e.slug || ''; return sl.indexOf(s + '-updown-15m-') === 0 && !e.closed && +sl.split('-').pop() >= ws; })
        .sort(function (a, b) { return (+a.slug.split('-').pop()) - (+b.slug.split('-').pop()); });
      if (!nxt.length) return { source: 'Polymarket', status: 'no market' };
      return pmEvent(nxt[0], '15m', +nxt[0].slug.split('-').pop() > ws);
    });
  }).catch(function (e) { return { source: 'Polymarket', status: 'unavailable', error: e.message }; });
}
var KNOTE = { status: 'open on PC', note: 'Kalshi blocks browsers (CORS). Open the PC dashboard for Kalshi odds.' };
function oddsRead(symKey) {
  return (symKey === 'BTC' ? pmBtc() : pmStock(symKey)).then(function (pm) {
    var o = { symbol: symKey, polymarket: pm, kalshi: KNOTE };
    if (symKey === 'BTC' || !SYMS[symKey].stock) return o;
    return pmStock15m(symKey).then(function (m15) { if (m15.status === 'ok' || symKey === 'NVDA') o.polymarket_15m = m15; return o; });
  });
}
function stocktwits(symKey) {
  var st = SYMS[symKey].st;
  return jget('https://api.stocktwits.com/api/2/streams/symbol/' + st + '.json').then(function (d) {
    var msgs = d.messages || [], bull = 0, bear = 0;
    msgs.forEach(function (m) { var s = ((m.entities || {}).sentiment || {}).basic; if (s === 'Bullish') bull++; else if (s === 'Bearish') bear++; });
    var tagged = bull + bear, span = msgs.length > 1 ? (Date.parse(msgs[0].created_at) - Date.parse(msgs[msgs.length - 1].created_at)) / 3600000 : 0;
    return { source: 'StockTwits (X API needs paid keys)', status: 'ok', messages: msgs.length, bullish: bull, bearish: bear, untagged: msgs.length - tagged, bullish_pct: tagged ? 100 * bull / tagged : null, span_hours: +span.toFixed(2), msgs_per_hour: span > 0 ? +(msgs.length / span).toFixed(1) : null };
  }).catch(function (e) { return { status: 'unavailable on phone (StockTwits blocks browsers) - see PC dashboard', error: e.message }; });
}
function okxPos() {
  return jget('https://www.okx.com/api/v5/public/funding-rate?instId=BTC-USDT-SWAP').then(function (fr) {
    var out = { status: 'ok', source: 'OKX funding (long/short ratio and OI are blocked from browsers - see PC)', long_short_accounts: null, funding_rate_pct: +(100 * +fr.data[0].fundingRate).toFixed(4), oi_change_1h_pct: null };
    return jget('https://www.okx.com/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy=BTC&period=5m').then(function (ls) {
      var r = +ls.data[0][1]; out.long_short_accounts = r; out.long_pct_accounts = +(100 * r / (1 + r)).toFixed(1); out.source = 'OKX'; return out; }).catch(function () { return out; });
  }).catch(function (e) { return { status: 'unavailable on phone - see PC dashboard', error: e.message }; });
}
function sentimentRead(symKey) {
  return Promise.all([stocktwits(symKey), symKey === 'BTC' ? okxPos() : Promise.resolve({ status: 'n/a' })]).then(function (x) {
    return { symbol: symKey, is_vote: false, social: x[0], positioning: x[1], put_call: symKey === 'BTC' ? { status: 'n/a' } : { status: 'open on PC', note: 'CBOE put/call is blocked from browsers; open the PC dashboard.' } }; });
}

/* ---------- chart read for the selected symbol / timeframe ---------- */
function chartRead(symKey, tf, params) {
  return Promise.all([fetchBars(symKey, tf, 600), consFetch()]).then(function (x) {
    var r = x[0]; params = Object.assign({}, params, { consensus: consVote(symKey, x[1]) });
    var closed = r.bars.slice(0, -1), res = new E.Engine(closed, params).evaluate(closed.length - 1);
    res.bars = closed.slice(-120).map(function (x) { return { t: x.t, open: x.open, high: x.high, low: x.low, close: x.close, buy: x.buy, sell: x.sell }; });
    res.source = r.source; res.real = r.real;
    if (SYMS[symKey].stock) res.market = { market: marketStatus(r.bars[r.bars.length - 1].t, TFM[tf] || 60000) };
    return res;
  });
}

/* ---------- sentiment consensus (published by the box scanner on this same site - no CORS) ---------- */
var CONS = { d: null, t: 0 };
function consFetch() { if (CONS.d && Date.now() - CONS.t < 60000) return Promise.resolve(CONS.d);
  return jget('sentiment/consensus.json?t=' + Math.floor(Date.now() / 60000), 8000).then(function (d) { CONS.d = d; CONS.t = Date.now(); return d; }).catch(function () { return CONS.d; }); }
function consVote(symKey, d) { var s = d && d.symbols && d.symbols[symKey]; if (!s) return { vote: 0, why: 'sentiment consensus unavailable' };
  var age = (Date.now() / 1000 - (d.updated_ts || 0)) / 3600, c = s.counts || {}, base = s.n_live + ' sources: ' + (c.bullish || 0) + ' bull / ' + (c.neutral || 0) + ' neutral / ' + (c.bearish || 0) + ' bear, consensus ' + (s.consensus >= 0 ? '+' : '') + s.consensus.toFixed(2);
  if (age > 3) return { vote: 0, why: 'sentiment consensus is stale (' + age.toFixed(0) + ' h old) - no vote; ' + base };
  if (s.n_live < 5) return { vote: 0, why: 'too few live sentiment sources - no vote; ' + base };
  return { vote: s.vote || 0, why: 'crowd+institution consensus ' + s.stance + '; ' + base }; }
/* ---------- UI ---------- */
function usd(x){var a=Math.abs(x);return(x<0?'-':'')+(a>=1e6?'$'+(a/1e6).toFixed(1)+'M':a>=1e3?'$'+(a/1e3).toFixed(0)+'k':'$'+a.toFixed(0))}
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;')}
function px(v){return v>=1000?v.toFixed(2):v.toFixed(4)}
function readHtml(r){
 var CL=r.market&&!(r.market.market||r.market).open;if(CL){r=Object.assign({},r,{_c:r.call,_o:r.option});}
 var h=(CL?'<div class="call WAIT">MARKET CLOSED</div><div class="sub muted">Last session read: '+r.call+' (grade '+r.grade+')</div>':'<div class="call '+(r.call=='NO TRADE'?'':r.call)+'">'+(r.call=='LONG'?'LONG / CALL':r.call=='SHORT'?'SHORT / PUT':'NO TRADE')+'</div>');
 if(CL){}else if(r.call!='NO TRADE')h+='<div class="sub">Options: buy a <b class="'+r.option+'">'+r.option+'</b> &middot; 15m market: <b class="'+r.up_down+'">'+r.up_down+'</b></div>';
 else h+='<div class="sub muted">Leaning '+r.lean+' but not enough to call it</div>';
 h+=mktHtml(r); if(r.liquidity)h+=liqHtml(r); h+='<div class="pills"><span class="pill">Grade <b>'+r.grade+'</b></span><span class="pill">'+r.long_hits+'/'+(r.n_confluences||11)+' long</span><span class="pill">'+r.short_hits+'/'+(r.n_confluences||11)+' short</span><span class="pill">'+r.session+' '+r.session_bias+'</span>'+(r.stop?'<span class="pill">Stop '+px(r.stop)+'</span><span class="pill">Target '+px(r.target)+'</span>':'')+'</div>';
 if(r.next_zone_target)h+='<div class="muted">Next opposing zone near '+px(r.next_zone_target)+' (move may stall)</div>';
 if(r.why_no_trade&&r.why_no_trade.length)h+='<b>Why no trade</b><ul>'+r.why_no_trade.map(function(x){return'<li class="w">'+esc(x)+'</li>'}).join('')+'</ul>';
 if(r.reasons_for.length)h+='<b>For the '+r.lean+'</b><ul>'+r.reasons_for.map(function(x){return'<li class="p">'+esc(x)+'</li>'}).join('')+'</ul>';
 if(r.reasons_against.length)h+='<b>Against</b><ul>'+r.reasons_against.map(function(x){return'<li class="n">'+esc(x)+'</li>'}).join('')+'</ul>';
 if(r.stock_mode)h+='<div class="muted">Stock mode: no free trade tape, so the 4 buy/sell flow votes are dropped -> '+r.n_confluences+' votes (grades A '+r.grade_thresholds.A+'+ / B '+r.grade_thresholds.B+'+ / C '+r.grade_thresholds.C+'+). Candles: CNBC.</div>';
 else if(r.estimated_flow)h+='<div class="muted">Buy/sell volume is estimated for this symbol (no real taker data).</div>';
 return h}
function mktHtml(r){var m=r.market;if(!m)return'';var st=m.market||m;if(st.open)return'<div class="muted">'+esc(st.label)+'</div>';return'<div class="closed">'+esc(st.label)+'<div class="muted" style="font-weight:400">Read below uses the last closed candles of the previous session - not live.</div></div>'}
function liqHtml(r){var q=r.liquidity;if(!q||!q.up||!q.down)return q?'<div class="muted">'+esc(q.why)+'</div>':'';var pu=Math.round(q.p_up_first*100);return'<div class="kr"><b>Liquidity magnet</b> &middot; which level first?<br><span class="pos">&#9650; '+px(q.up.price)+'</span> <span class="muted">('+q.up.source+', '+(q.up.pct>=0?'+':'')+q.up.pct.toFixed(2)+'%)</span><br><span class="neg">&#9660; '+px(q.down.price)+'</span> <span class="muted">('+q.down.source+', '+q.down.pct.toFixed(2)+'%)</span><div class="bar"><div style="width:'+pu+'%"></div></div><div class="kv"><span>P(up first) <b>'+pu+'%</b></span><span>P(down first) <b>'+(100-pu)+'%</b></span></div><div class="muted">'+(q.vote>0?'Votes LONG':q.vote<0?'Votes SHORT':'No vote')+' &middot; random-walk odds from distance only</div></div>'}
/* ---------- sentiment consensus panel (13th vote) ---------- */
var CONS_GL={inst:'Institutions',crowd:'Crowd / online',pos:'Positioning',odds:'Prediction mkts'};
function consCol(s){return s>=0.2?'#3fb950':s<=-0.2?'#f85149':'#8b949e'}
function consGauge(v){var W=260,H=150,cx=130,cy=135,R=110,seg='';
 function pt(val,r){var a=Math.PI*(1-(val+1)/2);return[cx+r*Math.cos(a),cy-r*Math.sin(a)]}
 [[-1,-0.2,'#f85149'],[-0.2,0.2,'#6e7681'],[0.2,1,'#3fb950']].forEach(function(z){var a=pt(z[0],R),b=pt(z[1],R);seg+='<path d="M'+a[0].toFixed(1)+' '+a[1].toFixed(1)+' A'+R+' '+R+' 0 0 1 '+b[0].toFixed(1)+' '+b[1].toFixed(1)+'" stroke="'+z[2]+'" stroke-width="18" fill="none" opacity="0.85"/>'});
 var n=pt(Math.max(-1,Math.min(1,v||0)),R-22);
 return'<svg viewBox="0 0 '+W+' '+H+'" style="width:100%;max-width:300px;display:block;margin:0 auto">'+seg+'<line x1="'+cx+'" y1="'+cy+'" x2="'+n[0].toFixed(1)+'" y2="'+n[1].toFixed(1)+'" stroke="#e6edf3" stroke-width="5" stroke-linecap="round"/><circle cx="'+cx+'" cy="'+cy+'" r="8" fill="#e6edf3"/>'+
 '<text x="16" y="'+(H-2)+'" font-size="12" fill="#f85149">BEARISH</text><text x="'+(W-16)+'" y="'+(H-2)+'" font-size="12" fill="#3fb950" text-anchor="end">BULLISH</text></svg>'}
function consHtml(d,symKey,nVotes){
 if(!d||!d.symbols)return'<div class="muted">SENTIMENT CONSENSUS</div><div class="err">Consensus data not reachable yet.</div>';
 var k=symKey.indexOf('BTC')===0?'BTC':symKey,s=d.symbols[k];if(!s)return'<div class="muted">No consensus for '+esc(k)+'</div>';
 var age=(Date.now()/1000-(d.updated_ts||0))/3600,stale=age>3,c=s.counts||{};
 var vt=stale||s.n_live<5?'NO VOTE':(s.vote>0?'VOTES LONG':s.vote<0?'VOTES SHORT':'NO VOTE');
 var h='<div class="muted">SENTIMENT CONSENSUS &middot; vote #'+nVotes+' &middot; '+s.n_live+' live sources</div>'+consGauge(s.consensus)+
 '<div style="text-align:center;margin-top:-4px"><span style="font-size:30px;font-weight:800;color:'+consCol(s.consensus)+'">'+(s.consensus>=0?'+':'')+s.consensus.toFixed(2)+' '+s.stance.toUpperCase()+'</span><br><b class="'+(vt=='VOTES LONG'?'LONG':vt=='VOTES SHORT'?'SHORT':'muted')+'">'+vt+'</b>'+(stale?' <span class="err">(data '+age.toFixed(1)+'h old)</span>':'')+'</div>'+
 '<div class="kv" style="justify-content:center;gap:14px"><span class="pos">'+(c.bullish||0)+' bull</span><span class="muted">'+(c.neutral||0)+' neutral</span><span class="neg">'+(c.bearish||0)+' bear</span><span class="muted">spread '+s.dispersion.toFixed(2)+'</span></div>';
 Object.keys(s.groups||{}).forEach(function(g){var v=s.groups[g],w=Math.abs(v)*50;h+='<div class="kv" style="align-items:center"><span style="width:118px;font-size:13px">'+(CONS_GL[g]||g)+'</span><span style="flex:1;height:10px;background:#21262d;border-radius:5px;position:relative"><span style="position:absolute;top:0;height:10px;border-radius:5px;background:'+consCol(v)+';'+(v>=0?'left:50%':'right:50%')+';width:'+w+'%"></span><span style="position:absolute;left:50%;top:-2px;width:1px;height:14px;background:#8b949e"></span></span><b style="width:44px;text-align:right;font-size:13px;color:'+consCol(v)+'">'+(v>=0?'+':'')+v.toFixed(2)+'</b></div>'});
 var div=s.sources.filter(function(x){return x.diverging});
 if(div.length)h+='<div class="kr" style="border:1px solid #d29922"><b style="color:#e3b341">&#9888; Breaking from the pack:</b> '+div.map(function(x){return esc(x.name)+' ('+x.stance+' '+(x.score>=0?'+':'')+x.score.toFixed(2)+' vs others '+(x.others>=0?'+':'')+x.others.toFixed(2)+')'}).join('; ')+'</div>';
 h+='<div style="display:flex;flex-wrap:wrap;gap:5px;margin:8px 0">'+s.sources.map(function(x){var col=consCol(x.score),op=0.25+0.6*Math.min(1,Math.abs(x.score));
  return'<span title="'+esc(x.detail)+'" style="font-size:12px;padding:4px 7px;border-radius:8px;background:'+col+Math.round(op*255).toString(16).padStart(2,'0')+';color:#fff;'+(x.diverging?'border:2px solid #e3b341;':'border:1px solid #30363d;')+(x.stale?'opacity:.6;':'')+'">'+(x.diverging?'&#9888; ':'')+esc(x.name.replace(/ \(.*\)/,'').replace('Yahoo Finance analyst consensus','Yahoo consensus'))+' '+(x.score>=0?'+':'')+x.score.toFixed(1)+'</span>'}).join('')+'</div>';
 var feed=(d.alerts||[]).filter(function(e){return e.symbol==k}).slice(0,8);
 var IC={DIVERGENCE:['&#9889;','#e3b341','BROKE AWAY'],REJOIN:['&#8617;','#58a6ff','CAME BACK'],STATUS_CHANGE:['&#9679;','#e6edf3','CHANGED'],CONVERGENCE:['&middot;','#8b949e','tightening']};
 h+='<div class="muted" style="margin-top:6px">RECENT CHANGES &middot; BREAKAWAYS &middot; RETURNS</div>';
 h+=feed.length?'<ul>'+feed.map(function(e){var ic=IC[e.kind]||['&middot;','#8b949e',''];return'<li style="'+(e.kind=='CONVERGENCE'?'opacity:.6':'')+'"><span style="color:'+ic[1]+'">'+ic[0]+' <b>'+ic[2]+'</b></span> <span class="muted">'+esc(e.time_ct||'')+'</span><br>'+esc(e.summary.slice(0,220))+((e.kind=='DIVERGENCE'||e.kind=='REJOIN')?'<br><i class="muted">Why: '+esc(e.explanation||'being looked into...')+'</i>':'')+'</li>'}).join('')+'</ul>':'<div class="muted">No changes yet since tracking began.</div>';
 h+='<details><summary>All '+s.n_live+' sources</summary><table>'+s.sources.map(function(x){return'<tr><td>'+(x.diverging?'&#9888; ':'')+'<a style="color:#58a6ff" href="'+esc(x.url)+'" target="_blank" rel="noopener">'+esc(x.name)+'</a></td><td style="color:'+consCol(x.score)+'">'+x.stance+' '+(x.score>=0?'+':'')+x.score.toFixed(2)+'</td><td class="muted">'+esc(x.detail.slice(0,160))+'</td></tr>'}).join('')+'</table>'+
 '<div class="muted">Not available: '+(d.unavailable_sources||[]).map(function(u){return esc(u.name)+' ('+esc(u.why)+')'}).join('; ')+'</div></details>';
 return h+'<div class="muted">Updated '+esc(d.updated_ct||'')+'. Votes LONG at +0.20, SHORT at -0.20. No backtest shows an edge - treat as context.</div>'}
function pct(v){return v==null?'-':Math.round(v*100)+'%'}
function oddsHtml(o){var h='<div class="muted">CROWD ODDS &middot; KALSHI + POLYMARKET &middot; display only</div>',pm=o.polymarket||{},k=o.kalshi||{};
 h+='<b>Polymarket</b> ';if(pm.status=='ok'){h+='<span class="muted">'+esc(pm.title||'')+'</span><table>'+Object.keys(pm.outcomes).map(function(n){return'<tr><td>'+esc(n)+'</td><td><b class="'+(n=='Up'?'pos':n=='Down'?'neg':'')+'">'+pct(pm.outcomes[n])+'</b></td></tr>'}).join('')+'</table>'+(pm.reference_price?'<div class="kv"><span>Polymarket price to beat</span><b>'+(+pm.reference_price).toFixed(2)+'</b></div>':'')}else h+='<span class="muted">'+esc(pm.status||'no market')+'</span>';
 var p15=o.polymarket_15m;if(p15){h+='<br><b>Polymarket 15m</b> ';if(p15.status=='ok'){h+='<span class="muted">'+(p15.upcoming?'upcoming: ':'')+esc(p15.title||'')+'</span><table>'+Object.keys(p15.outcomes).map(function(n){return'<tr><td>'+esc(n)+'</td><td><b class="'+(n=='Up'?'pos':n=='Down'?'neg':'')+'">'+pct(p15.outcomes[n])+'</b></td></tr>'}).join('')+'</table>'}else h+='<span class="muted">'+esc(p15.status||'no market')+'</span>'}
 h+='<br><b>Kalshi</b> <span class="muted">'+esc(k.note||k.status||'no market')+'</span>';
 return h+'<div class="muted">Crowd prices from public markets. Not Marco\'s odds; no edge claimed.</div>'}
function sentHtml(s){var h='<div class="muted">CROWD SENTIMENT &middot; display only, not a vote</div>',so=s.social||{},po=s.positioning||{},pc=s.put_call||{};
 if(so.status=='ok'){var bp=so.bullish_pct==null?50:so.bullish_pct;h+='<b>'+esc(so.source)+'</b><div class="bar"><div style="width:'+bp+'%"></div></div><div class="kv"><span>'+(so.bullish_pct==null?'-':Math.round(bp)+'% bullish')+' of tagged</span><span>'+so.bullish+' bull &middot; '+so.bearish+' bear &middot; '+so.untagged+' untagged</span></div><div class="kv"><span>Message volume</span><span>'+so.messages+' msgs in '+so.span_hours+'h ('+so.msgs_per_hour+'/h)</span></div>'}else h+='<div class="muted">StockTwits: '+esc(so.status||'unavailable')+'</div>';
 if(po.status=='ok')h+='<b>Futures</b> <span class="muted">'+esc(po.source)+'</span>'+(po.long_short_accounts!=null?'<div class="kv"><span>Long/short accounts</span><b>'+po.long_short_accounts.toFixed(2)+' ('+po.long_pct_accounts+'% long)</b></div>':'')+'<div class="kv"><span>Funding</span><b>'+po.funding_rate_pct.toFixed(4)+'%</b></div>';
 else h+='<div class="kv"><span>Futures long/short</span><span class="muted">'+esc(po.status||'n/a')+'</span></div>';
 if(pc.status&&pc.status!='n/a')h+='<div class="muted">Put/call: '+esc(pc.note||pc.status)+'</div>';
 return h}
function checksHtml(r){return'<table>'+r.checks.map(function(c){return'<tr><td>'+(c.volume?'<b>VOL</b> ':'')+esc(c.name)+'</td><td class="'+(c.vote>0?'LONG':c.vote<0?'SHORT':'muted')+'">'+(c.vote>0?'LONG':c.vote<0?'SHORT':'-')+'</td><td class="muted">'+esc(c.why)+'</td></tr>'}).join('')+'</table>'}
function drawChart(r){var B=r.bars;if(!B||!B.length)return'';var W=760,H=300,VH=70;var cnt=window.innerWidth<600?60:110;B=B.slice(-cnt);var n=B.length,cw=W/n;
 var lo=Math.min.apply(null,B.map(function(b){return b.low})),hi=Math.max.apply(null,B.map(function(b){return b.high}));var span=hi-lo,l0=lo,h0=hi;
 (r.zones||[]).forEach(function(z){if(z.top>l0-span*0.4&&z.bottom<h0+span*0.4){lo=Math.min(lo,z.bottom);hi=Math.max(hi,z.top)}});
 function y(v){return H-(v-lo)/(hi-lo||1)*(H-10)-5}
 var s='<svg viewBox="0 0 '+W+' '+(H+VH)+'" preserveAspectRatio="xMidYMid meet"><rect width="'+W+'" height="'+(H+VH)+'" fill="#0d1117"/>';
 (r.zones||[]).forEach(function(z){var bi=0;for(var i=0;i<B.length;i++){if(B[i].t>=z.born_time){bi=i;break}if(i==B.length-1)bi=-1}if(bi<0)return;var x0=bi*cw,dem=z.kind=='demand',col=dem?'#3fb950':'#f85149';
  s+='<rect x="'+x0+'" y="'+y(z.top)+'" width="'+(W-x0)+'" height="'+Math.max(3,y(z.bottom)-y(z.top))+'" fill="'+col+'" fill-opacity="'+(z.tests?0.13:0.28)+'" stroke="'+col+'"'+(z.tests?' stroke-dasharray="5 4"':'')+'/>';
  s+='<text x="'+(W-4)+'" y="'+(y(z.top)+13)+'" text-anchor="end" font-size="13" fill="'+col+'">'+(dem?'DEMAND ':'SUPPLY ')+z.status+'</text>'});
 var mx=Math.max.apply(null,B.map(function(b){return Math.abs(b.buy-b.sell)}))||1;
 B.forEach(function(b,i){var x=i*cw+cw/2,up=b.close>=b.open,col=up?'#3fb950':'#f85149';
  s+='<line x1="'+x+'" x2="'+x+'" y1="'+y(b.high)+'" y2="'+y(b.low)+'" stroke="'+col+'"/>';
  s+='<rect x="'+(x-cw*0.36)+'" y="'+y(Math.max(b.open,b.close))+'" width="'+cw*0.72+'" height="'+Math.max(1,Math.abs(y(b.open)-y(b.close)))+'" fill="'+col+'"/>';
  var d=b.buy-b.sell,h=Math.abs(d)/mx*(VH/2-3),mid=H+VH/2;
  s+='<rect x="'+(x-cw*0.36)+'" y="'+(d>=0?mid-h:mid)+'" width="'+cw*0.72+'" height="'+h+'" fill="'+(d>=0?'#3fb950':'#f85149')+'" fill-opacity="0.75"/>'});
 s+='<text x="6" y="'+(H+13)+'" font-size="12" fill="#8b949e">buy minus sell volume per candle</text>';
 if(r.call!='NO TRADE'){var L=B[B.length-1];s+='<text x="'+(W-6)+'" y="'+Math.max(18,y(L.close)-8)+'" text-anchor="end" font-size="20" font-weight="700" fill="'+(r.call=='LONG'?'#3fb950':'#f85149')+'">'+r.call+' '+r.grade+'</text>'}
 return s+'</svg>'}

function $(id) { return document.getElementById(id); }
var settings = { sym: 'BTC', tf: '15m', grade: 'B' };
try { Object.assign(settings, JSON.parse(localStorage.getItem('bp_settings') || '{}')); } catch (e) {}
function params() { return { minGrade: settings.grade }; }
function stamp() { var d = new Date(); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2); }
function srcLabel(name, real) { return name + (real ? ' \u00b7 real buy/sell volume' : ' \u00b7 buy/sell ESTIMATED from candles'); }
var busyRead = false, busyOr = false;
function loadRead() {
  if (busyRead) return; busyRead = true;
  return chartRead(settings.sym, settings.tf, params()).then(function (r) {
    $('read').innerHTML = readHtml(r); $('chart').innerHTML = drawChart(r);
    $('legend').textContent = 'Green boxes = demand (buyers waiting), red = supply (sellers waiting). Solid = fresh, dashed = tested.';
    $('checks').innerHTML = checksHtml(r); $('src').textContent = 'Data: ' + srcLabel(r.source, r.real) + ' \u00b7 updated ' + stamp(); $('dot').style.color = '#3fb950';
  }).catch(function (e) { $('read').innerHTML = '<div class="err">' + esc(e.message) + '<br><span class="muted">Check your connection (turn off VPN) and tap Refresh.</span></div>'; $('dot').style.color = '#f85149'; }).then(function () { busyRead = false; });
}
function loadOdds(){return oddsRead(settings.sym).then(function(o){$('odds').innerHTML=oddsHtml(o)}).catch(function(e){$('odds').innerHTML='<div class="err">Odds: '+esc(e.message)+'</div>'})}
function loadCons(){return consFetch().then(function(d){$('cons').innerHTML=consHtml(d,settings.sym,SYMS[settings.sym].stock?10:13)})}
function loadSent(){return sentimentRead(settings.sym).then(function(o){$('sent').innerHTML=sentHtml(o)}).catch(function(e){$('sent').innerHTML='<div class="err">Sentiment: '+esc(e.message)+'</div>'})}
function loadOracle() {
  if (busyOr) return; busyOr = true;
  if (settings.sym !== 'BTC') { busyOr = false; return stockWindow(settings.sym); }
  return oracleRead(params()).then(function (o) {
    var f = o.flow_30s, m = Math.floor(o.seconds_left / 60), s = o.seconds_left % 60, lc = o.lean.split(' ')[0];
    $('oracle').innerHTML = '<div class="muted">ORACLE &middot; BTC 15-MIN UP / DOWN &middot; ' + m + ':' + ('0' + s).slice(-2) + ' left</div>' +
      '<div class="call ' + (lc === 'MIXED' ? 'WAIT' : lc) + '">' + (lc === 'MIXED' ? 'WAIT' : lc) + '</div>' +
      '<div class="kv"><span>Price</span><b>' + o.price.toFixed(2) + '</b></div><div class="kv"><span>Price to beat (window open)</span><b>' + o.price_to_beat.toFixed(2) + ' <span class="' + (o.distance >= 0 ? 'pos' : 'neg') + '">(' + (o.distance >= 0 ? '+' : '') + o.distance.toFixed(0) + ')</span></b></div>' +
      '<h3 style="margin:10px 0 0">' + o.pressure_label + ' <span class="muted">last 30s</span></h3><div class="bar"><div style="width:' + f.buy_pct.toFixed(0) + '%"></div></div>' +
      '<div class="kv"><span>' + f.buy_pct.toFixed(0) + '% buy</span><span>Buy ' + usd(f.buy) + ' &middot; Sell ' + usd(f.sell) + '</span></div><div class="kv"><span>Delta</span><b class="' + (f.delta >= 0 ? 'pos' : 'neg') + '">' + usd(f.delta) + '</b></div>' +
      '<div class="kv"><span>This window</span><span>Buy ' + usd(o.window_flow.buy) + ' &middot; Sell ' + usd(o.window_flow.sell) + '</span></div>' +
      '<div class="kv"><span>1m chart</span><b class="' + o.read_1m.call + '">' + o.read_1m.call + ' (' + o.read_1m.grade + ')</b></div><div class="kv"><span>15m chart</span><b class="' + o.read_15m.call + '">' + o.read_15m.call + ' (' + o.read_15m.grade + ')</b></div>' +
      '<ul>' + o.lean_reasons.map(function (x) { return '<li class="w">' + esc(x) + '</li>'; }).join('') + '</ul>' +
      '<div class="muted">Pressure: ' + esc(o.pressure_source) + '. Percentages are shares of executed volume, not odds. Price to beat here is this exchange\u2019s window open; Polymarket uses its own reference price.</div>';
  }).catch(function (e) { $('oracle').innerHTML = '<div class="err">Oracle: ' + esc(e.message) + '</div>'; }).then(function () { busyOr = false; });
}
function stockWindow(symKey) {
  return cnbcBars(SYMS[symKey], '1m', true).then(function (r) {
    var b = r.bars, reg = b.filter(function (x) { return inRegular(x.t); }), st = marketStatus(reg.length ? reg[reg.length - 1].t : 0, 60000), now = Date.now(), ws = Math.floor(now / 900000) * 900000, secs = Math.floor((ws + 900000 - now) / 1000);
    var h = '<div class="muted">' + symKey + ' 15-MIN WINDOW' + (st.open ? ' &middot; ' + Math.floor(secs / 60) + ':' + ('0' + secs % 60).slice(-2) + ' left' : '') + '</div>';
    var last = b.length ? b[b.length - 1].close : null, first = reg.filter(function (x) { return x.t >= ws; })[0];
    // 1.4.3: market OPEN but the window's first 1m candle not published yet (feed lag right after a 15m boundary)
    // -> the window is still open; price to beat ~= close of the last candle before the window. Never show CLOSED while open.
    if (st.open && !first && reg.length) { var prev = reg.filter(function (x) { return x.t < ws; }); if (prev.length) first = { open: prev[prev.length - 1].close, approx: true }; }
    if (!st.open) h += '<div class="call WAIT">CLOSED</div><div class="closed">' + esc(st.label) + '</div><div class="kv"><span>Last price</span><b>' + (last ? last.toFixed(2) : '-') + '</b></div>';
    else if (!first || last == null) h += '<div class="call WAIT">OPEN</div><div class="kv"><span>Price</span><b>' + (last ? last.toFixed(2) : '-') + '</b></div><div class="kv"><span>Price to beat (15m window open)</span><b>waiting for the window\'s first candle</b></div>';
    else { var d = last - first.open; h += '<div class="call ' + (d > 0 ? 'UP' : d < 0 ? 'DOWN' : 'WAIT') + '">' + (d > 0 ? 'ABOVE' : d < 0 ? 'BELOW' : 'AT') + '</div><div class="kv"><span>Price</span><b>' + last.toFixed(2) + '</b></div><div class="kv"><span>Price to beat (15m window open)</span><b>' + (first.approx ? '~' : '') + first.open.toFixed(2) + ' <span class="' + (d >= 0 ? 'pos' : 'neg') + '">(' + (d >= 0 ? '+' : '') + d.toFixed(2) + ')</span></b></div>'; }
    h += '<div class="muted">No free trade tape for stocks, so no buy/sell pressure meter. CNBC candles.</div>';
    $('oracle').innerHTML = h;
  }).catch(function (e) { $('oracle').innerHTML = '<div class="err">' + symKey + ' window: ' + esc(e.message) + '</div>'; });
}
function save() { localStorage.setItem('bp_settings', JSON.stringify(settings)); }
$('sym').value = settings.sym; $('tf').value = settings.tf; $('grade').value = settings.grade;
$('sym').onchange = function () { settings.sym = this.value; save(); loadRead(); loadOracle(); loadOdds(); loadSent(); loadCons(); };
$('tf').onchange = function () { settings.tf = this.value; save(); loadRead(); };
$('grade').onchange = function () { settings.grade = this.value; save(); loadRead(); loadOracle(); };
$('refresh').onclick = function () { loadRead(); loadOracle(); loadOdds(); loadSent(); loadCons(); };
if (!SYMS[settings.sym]) settings.sym = 'BTC';
(function () { var P = new URLSearchParams(location.search); if (P.get('sym') && SYMS[P.get('sym')]) settings.sym = P.get('sym'); if (P.get('tf')) settings.tf = P.get('tf'); $('sym').value = settings.sym; $('tf').value = settings.tf; })();
loadRead(); loadOracle(); loadOdds(); loadSent(); loadCons();
setInterval(function () { if (!document.hidden) loadCons(); }, 120000);
setInterval(function () { if (!document.hidden) loadOdds(); }, 15000);
setInterval(function () { if (!document.hidden) loadSent(); }, 60000);
setInterval(function () { if (!document.hidden) loadOracle(); }, 6000);
setInterval(function () { if (!document.hidden) loadRead(); }, 20000);
document.addEventListener('visibilitychange', function () { if (!document.hidden) { loadOracle(); loadRead(); loadOdds(); loadSent(); } });
var f = document.getElementById('foot'); if (f) f.textContent = 'Marco Phone v' + VERSION + ' \u00b7 updates itself: this page always loads the newest version when you are online';
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').then(function (reg) { reg.update(); }).catch(function () {});
  var reloaded = false; navigator.serviceWorker.addEventListener('controllerchange', function () { if (reloaded) return; reloaded = true; if (window.__hadController) location.reload(); });
  window.__hadController = !!navigator.serviceWorker.controller;
}
})();
