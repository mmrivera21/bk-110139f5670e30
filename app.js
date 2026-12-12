/* Bucko Phone - runs entirely in the browser. Public market data only, no keys, no accounts. */
(function () {
'use strict';
var E = window.BuckoEngine, VERSION = '1.0.1';
var SYMS = { BTC: { bin: 'BTCUSDT', cb: 'BTC-USD', kr: 'XBTUSD' }, ETH: { bin: 'ETHUSDT', cb: 'ETH-USD', kr: 'ETHUSD' }, SOL: { bin: 'SOLUSDT', cb: 'SOL-USD', kr: 'SOLUSD' } };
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
async function fetchBars(symKey, tf, limit) {
  var sym = SYMS[symKey], tries = [];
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

/* ---------- chart read for the selected symbol / timeframe ---------- */
function chartRead(symKey, tf, params) {
  return fetchBars(symKey, tf, 600).then(function (r) {
    var closed = r.bars.slice(0, -1), res = new E.Engine(closed, params).evaluate(closed.length - 1);
    res.bars = closed.slice(-120).map(function (x) { return { t: x.t, open: x.open, high: x.high, low: x.low, close: x.close, buy: x.buy, sell: x.sell }; });
    res.source = r.source; res.real = r.real; return res;
  });
}

/* ---------- UI ---------- */
function usd(x){var a=Math.abs(x);return(x<0?'-':'')+(a>=1e6?'$'+(a/1e6).toFixed(1)+'M':a>=1e3?'$'+(a/1e3).toFixed(0)+'k':'$'+a.toFixed(0))}
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;')}
function px(v){return v>=1000?v.toFixed(2):v.toFixed(4)}
function readHtml(r){
 var h='<div class="call '+(r.call=='NO TRADE'?'':r.call)+'">'+(r.call=='LONG'?'LONG / CALL':r.call=='SHORT'?'SHORT / PUT':'NO TRADE')+'</div>';
 if(r.call!='NO TRADE')h+='<div class="sub">Options: buy a <b class="'+r.option+'">'+r.option+'</b> &middot; 15m market: <b class="'+r.up_down+'">'+r.up_down+'</b></div>';
 else h+='<div class="sub muted">Leaning '+r.lean+' but not enough to call it</div>';
 h+='<div class="pills"><span class="pill">Grade <b>'+r.grade+'</b></span><span class="pill">'+r.long_hits+'/11 long</span><span class="pill">'+r.short_hits+'/11 short</span><span class="pill">'+r.session+' '+r.session_bias+'</span>'+(r.stop?'<span class="pill">Stop '+px(r.stop)+'</span><span class="pill">Target '+px(r.target)+'</span>':'')+'</div>';
 if(r.next_zone_target)h+='<div class="muted">Next opposing zone near '+px(r.next_zone_target)+' (move may stall)</div>';
 if(r.why_no_trade&&r.why_no_trade.length)h+='<b>Why no trade</b><ul>'+r.why_no_trade.map(function(x){return'<li class="w">'+esc(x)+'</li>'}).join('')+'</ul>';
 if(r.reasons_for.length)h+='<b>For the '+r.lean+'</b><ul>'+r.reasons_for.map(function(x){return'<li class="p">'+esc(x)+'</li>'}).join('')+'</ul>';
 if(r.reasons_against.length)h+='<b>Against</b><ul>'+r.reasons_against.map(function(x){return'<li class="n">'+esc(x)+'</li>'}).join('')+'</ul>';
 if(r.estimated_flow)h+='<div class="muted">Buy/sell volume is estimated for this symbol (no real taker data).</div>';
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
function loadOracle() {
  if (busyOr) return; busyOr = true;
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
function save() { localStorage.setItem('bp_settings', JSON.stringify(settings)); }
$('sym').value = settings.sym; $('tf').value = settings.tf; $('grade').value = settings.grade;
$('sym').onchange = function () { settings.sym = this.value; save(); loadRead(); };
$('tf').onchange = function () { settings.tf = this.value; save(); loadRead(); };
$('grade').onchange = function () { settings.grade = this.value; save(); loadRead(); loadOracle(); };
$('refresh').onclick = function () { loadRead(); loadOracle(); };
loadRead(); loadOracle();
setInterval(function () { if (!document.hidden) loadOracle(); }, 6000);
setInterval(function () { if (!document.hidden) loadRead(); }, 20000);
document.addEventListener('visibilitychange', function () { if (!document.hidden) { loadOracle(); loadRead(); } });
var f = document.getElementById('foot'); if (f) f.textContent = 'Bucko Phone v' + VERSION + ' \u00b7 updates itself: this page always loads the newest version when you are online';
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').then(function (reg) { reg.update(); }).catch(function () {});
  var reloaded = false; navigator.serviceWorker.addEventListener('controllerchange', function () { if (reloaded) return; reloaded = true; if (window.__hadController) location.reload(); });
  window.__hadController = !!navigator.serviceWorker.controller;
}
})();
