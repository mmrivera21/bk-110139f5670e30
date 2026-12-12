/* Bucko Phone - analysis engine (client-side port of the Python Bucko Clone).
   Independent re-creation from public descriptions; not Bucko's code. Analysis only, not advice. */
(function (root) {
  'use strict';
  var DEF = { minGrade: 'B', minEdge: 2, requireVolume: true, requireBias: false, htfMult: 4, spikeMult: 1.8, stopAtr: 1.0, targetAtr: 1.5 };
  var GRADE_MIN = { A: 7, B: 5, C: 3 };
  function gradeFor(n) { return n >= 7 ? 'A' : n >= 5 ? 'B' : n >= 3 ? 'C' : '-'; }
  function fmtUsd(x) { var a = Math.abs(x), s = a >= 1e6 ? '$' + (a / 1e6).toFixed(1) + 'M' : a >= 1e3 ? '$' + (a / 1e3).toFixed(0) + 'k' : '$' + a.toFixed(0); return (x < 0 ? '-' : '') + s; }
  function f2(x) { return x.toFixed(2); }
  function f2p(x) { return x >= 1000 ? x.toFixed(2) : x.toFixed(4); }
  var T = Math.trunc;

  /* ---------- indicators (causal) ---------- */
  function ema(v, n) { var o = [], k = 2 / (n + 1), e = null; for (var i = 0; i < v.length; i++) { e = e === null ? v[i] : e + k * (v[i] - e); o.push(e); } return o; }
  function sma(v, n) { var o = [], s = 0; for (var i = 0; i < v.length; i++) { s += v[i]; if (i >= n) s -= v[i - n]; o.push(s / Math.min(i + 1, n)); } return o; }
  function rsi(c, n) { var o = [50], ag = 0, al = 0; for (var i = 1; i < c.length; i++) { var ch = c[i] - c[i - 1], g = Math.max(ch, 0), l = Math.max(-ch, 0); if (i <= n) { ag += g / n; al += l / n; } else { ag = (ag * (n - 1) + g) / n; al = (al * (n - 1) + l) / n; } o.push(al === 0 ? 100 : 100 - 100 / (1 + ag / al)); } return o; }
  function atr(bars, n) { var t = []; for (var i = 0; i < bars.length; i++) { var b = bars[i], pc = i ? bars[i - 1].close : b.close; t.push(Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc))); } return ema(t, n); }
  function macdHist(c) { var a = ema(c, 12), b = ema(c, 26), m = a.map(function (x, i) { return x - b[i]; }), s = ema(m, 9); return m.map(function (x, i) { return x - s[i]; }); }
  function sessionVwap(bars) { var o = [], pv = 0, vv = 0, day = null; bars.forEach(function (b) { var d = Math.floor(b.t / 86400000); if (d !== day) { pv = 0; vv = 0; day = d; } var tp = (b.high + b.low + b.close) / 3; pv += tp * b.quote; vv += b.quote; o.push(vv ? pv / vv : b.close); }); return o; }
  function sessionName(t) { var m = Math.floor(t / 60000) % 1440; return m < 480 ? 'Asia' : m < 810 ? 'London' : m < 1260 ? 'New York' : 'After hours'; }

  /* ---------- supply / demand zones: base then strong volume-backed move ---------- */
  function Zone(kind, bottom, top, born, strength) { this.kind = kind; this.bottom = bottom; this.top = top; this.born = born; this.tests = 0; this.inside = true; this.strength = strength; }
  Zone.prototype.status = function () { return this.tests === 0 ? 'fresh' : 'tested x' + this.tests; };
  Zone.prototype.dict = function (bars) { return { kind: this.kind, bottom: this.bottom, top: this.top, status: this.status(), tests: this.tests, strength: this.strength, born_index: this.born, born_time: bars[this.born].t }; };
  function ZoneTracker(bars, atrA, volAvg) { this.bars = bars; this.atr = atrA; this.volAvg = volAvg; this.keep = 4; this.baseMax = 3; this.upto = -1; this.zones = []; this.events = {}; }
  ZoneTracker.prototype.detect = function (j) {
    var bars = this.bars, a = j ? this.atr[j - 1] : this.atr[j], imp = bars[j], rng = imp.high - imp.low, body = Math.abs(imp.close - imp.open);
    if (a <= 0 || rng < 1.2 * a || body < 0.55 * rng) return;
    if (j < 21 || imp.quote < 1.2 * this.volAvg[j - 1]) return;
    var up = imp.close > imp.open, delta = imp.buy - imp.sell;
    if ((up && delta <= 0) || (!up && delta >= 0)) return;
    for (var n = this.baseMax; n >= 1; n--) {
      var base = bars.slice(j - n, j), bad = false, sb = 0, sr = 0;
      base.forEach(function (b) { if ((b.high - b.low) > Math.min(1.2 * a, 0.8 * rng)) bad = true; sb += Math.abs(b.close - b.open); sr += b.high - b.low; });
      if (bad) continue;
      if (sb > 0.6 * sr + 1e-12) continue;
      var strength = (rng / a) * (imp.quote / Math.max(this.volAvg[j - 1], 1e-9)), z;
      if (up) z = new Zone('demand', Math.min.apply(null, base.map(function (b) { return b.low; })), Math.max.apply(null, base.map(function (b) { return Math.max(b.open, b.close); })), j - n, strength);
      else z = new Zone('supply', Math.min.apply(null, base.map(function (b) { return Math.min(b.open, b.close); })), Math.max.apply(null, base.map(function (b) { return b.high; })), j - n, strength);
      if (z.top > z.bottom) { z.inside = false; this.zones.push(z); }
      return;
    }
  };
  ZoneTracker.prototype.advance = function (i) {
    for (var j = this.upto + 1; j <= i; j++) {
      var b = this.bars[j], ev = [], alive = [];
      for (var k = 0; k < this.zones.length; k++) {
        var z = this.zones[k];
        if (z.kind === 'demand' && b.close < z.bottom) { ev.push(['break', z.dict(this.bars)]); continue; }
        if (z.kind === 'supply' && b.close > z.top) { ev.push(['break', z.dict(this.bars)]); continue; }
        var touching = b.low <= z.top && b.high >= z.bottom;
        if (touching && !z.inside) { z.tests++; ev.push(['touch', z.dict(this.bars)]); }
        z.inside = touching; alive.push(z);
      }
      this.zones = alive;
      if (j >= 1) this.detect(j);
      var dem = this.zones.filter(function (z) { return z.kind === 'demand'; }).slice(-this.keep);
      var sup = this.zones.filter(function (z) { return z.kind === 'supply'; }).slice(-this.keep);
      this.zones = dem.concat(sup).sort(function (a, b) { return a.born - b.born; });
      if (ev.length) this.events[j] = ev;
    }
    this.upto = Math.max(this.upto, i);
    return this.zones;
  };

  /* ---------- the 11 confluences + call ---------- */
  function Engine(bars, params) {
    var p = this.p = Object.assign({}, DEF, params || {});
    this.bars = bars;
    var c = this.c = bars.map(function (b) { return b.close; });
    this.ema9 = ema(c, 9); this.ema21 = ema(c, 21); this.htf = ema(c, 21 * p.htfMult);
    this.rsi = rsi(c, 14); this.atr = atr(bars, 14); this.hist = macdHist(c); this.vwap = sessionVwap(bars);
    this.delta = bars.map(function (b) { return b.buy - b.sell; });
    this.volAvg = sma(bars.map(function (b) { return b.quote; }), 20);
    var s = 0; this.cvd = this.delta.map(function (d) { s += d; return s; });
    this.zt = new ZoneTracker(bars, this.atr, this.volAvg);
  }
  Engine.prototype.sessionBias = function (i) {
    var bars = this.bars, name = sessionName(bars[i].t), j = i;
    while (j > 0 && sessionName(bars[j - 1].t) === name && i - j < 600) j--;
    var o = bars[j].open, c = bars[i].close;
    return [name, c > o ? 'bullish' : c < o ? 'bearish' : 'flat', o];
  };
  Engine.prototype.evaluate = function (i) {
    var p = this.p, b = this.bars[i], c = b.close, a = this.atr[i] || 1e-9, checks = [];
    function add(name, vote, why, vol) { checks.push({ name: name, vote: vote, why: why, volume: !!vol }); }
    var tot = b.buy + b.sell, bp = tot ? b.buy / tot * 100 : 50;
    add('Bar buy/sell volume', bp >= 55 ? 1 : bp <= 45 ? -1 : 0, 'last candle ' + T(bp) + '% buy / ' + T(100 - bp) + '% sell (' + fmtUsd(b.buy) + ' buy vs ' + fmtUsd(b.sell) + ' sell, delta ' + fmtUsd(this.delta[i]) + ')', true);
    var n = 10, cvdCh = this.cvd[i] - (i >= n ? this.cvd[i - n] : 0);
    add('CVD trend (10 bars)', cvdCh > 0 ? 1 : cvdCh < 0 ? -1 : 0, 'cumulative delta over last ' + n + ' candles ' + fmtUsd(cvdCh), true);
    var va = i ? this.volAvg[i - 1] : b.quote;
    var spike = b.quote >= p.spikeMult * va && i > 20, sv = spike ? (this.delta[i] > 0 ? 1 : -1) : 0;
    add('Volume spike', sv, spike ? 'volume spike ' + (b.quote / Math.max(this.volAvg[i - 1], 1e-9)).toFixed(1) + 'x average, ' + (sv > 0 ? 'buy' : 'sell') + '-side' : 'no volume spike', true);
    function sumd(d, lo, hi) { var s = 0; for (var k = lo; k < hi; k++) s += d[k]; return s; }
    var d3 = sumd(this.delta, Math.max(0, i - 2), i + 1), d3p = sumd(this.delta, Math.max(0, i - 5), Math.max(0, i - 2));
    var fm = d3 > 0 && d3 > d3p ? 1 : d3 < 0 && d3 < d3p ? -1 : 0;
    add('Flow momentum (3 vs prior 3)', fm, 'last 3 candles delta ' + fmtUsd(d3) + ' vs prior 3 ' + fmtUsd(d3p), true);
    add('VWAP', c > this.vwap[i] ? 1 : c < this.vwap[i] ? -1 : 0, 'price ' + (c > this.vwap[i] ? 'above' : 'below') + ' day VWAP ' + f2(this.vwap[i]));
    add('EMA 9/21', this.ema9[i] > this.ema21[i] ? 1 : -1, 'fast EMA ' + (this.ema9[i] > this.ema21[i] ? 'above' : 'below') + ' slow EMA');
    var k = p.htfMult, hPrev = this.htf[Math.max(0, i - k)];
    var hUp = c > this.htf[i] && this.htf[i] >= hPrev, hDn = c < this.htf[i] && this.htf[i] <= hPrev;
    add('Higher-timeframe trend', hUp ? 1 : hDn ? -1 : 0, 'higher timeframe trend ' + (hUp ? 'up' : hDn ? 'down' : 'mixed'));
    var r = this.rsi[i];
    add('RSI momentum', r >= 55 && r < 75 ? 1 : r > 25 && r <= 45 ? -1 : 0, 'RSI ' + r.toFixed(0));
    var hv = this.hist[i], hp = i ? this.hist[i - 1] : 0;
    add('MACD', hv > 0 && hv > hp ? 1 : hv < 0 && hv < hp ? -1 : 0, 'MACD histogram ' + (hv > 0 ? 'positive' : 'negative') + ' and ' + (hv > hp ? 'rising' : 'falling'));
    var lb = this.bars.slice(Math.max(0, i - 10), i), bos = 0;
    if (lb.length) { if (c > Math.max.apply(null, lb.map(function (x) { return x.high; }))) bos = 1; else if (c < Math.min.apply(null, lb.map(function (x) { return x.low; }))) bos = -1; }
    add('Break of structure', bos, bos === 1 ? 'closed above the 10-candle high' : bos === -1 ? 'closed below the 10-candle low' : 'no break of structure');

    var zones = this.zt.advance(i);
    var dem = zones.filter(function (z) { return z.kind === 'demand'; }).sort(function (x, y) { return y.top - x.top; });
    var sup = zones.filter(function (z) { return z.kind === 'supply'; }).sort(function (x, y) { return x.bottom - y.bottom; });
    var zv = 0, zwhy = '', zoneHit = null, vr = b.quote / Math.max(i ? this.volAvg[i - 1] : b.quote, 1e-9), nxt, z, q;
    var evs = this.zt.events[i] || [];
    for (q = 0; q < evs.length; q++) {
      if (evs[q][0] !== 'break') continue; var zd = evs[q][1];
      if (zd.kind === 'demand' && bp <= 45 && vr >= 1.2) {
        nxt = dem.filter(function (x) { return x.top < c; })[0];
        zv = -1; zwhy = 'broke DOWN through demand zone ' + f2(zd.bottom) + '-' + f2(zd.top) + ' on sell volume (' + T(100 - bp) + '% sell, ' + vr.toFixed(1) + 'x avg)' + (nxt ? '; next demand ' + f2(nxt.bottom) + '-' + f2(nxt.top) : '');
      }
      if (zd.kind === 'supply' && bp >= 55 && vr >= 1.2) {
        nxt = sup.filter(function (x) { return x.bottom > c; })[0];
        zv = 1; zwhy = 'broke UP through supply zone ' + f2(zd.bottom) + '-' + f2(zd.top) + ' on buy volume (' + T(bp) + '% buy, ' + vr.toFixed(1) + 'x avg)' + (nxt ? '; next supply ' + f2(nxt.bottom) + '-' + f2(nxt.top) : '');
      }
    }
    if (zv === 0) for (q = 0; q < dem.length; q++) { z = dem[q];
      if (z.bottom - 0.3 * a <= b.low && b.low <= z.top + 0.1 * a && c > b.open && c >= z.bottom) {
        if (z.tests >= 3) zwhy = 'at demand ' + f2(z.bottom) + '-' + f2(z.top) + ' but it is worn out (tested ' + z.tests + ' times)';
        else if (bp >= 52) { zv = 1; zoneHit = z; zwhy = 'bounced off ' + z.status().toUpperCase() + ' demand zone ' + f2(z.bottom) + '-' + f2(z.top) + ' with buyers stepping in (' + T(bp) + '% buy)'; }
        else zwhy = 'at demand ' + f2(z.bottom) + '-' + f2(z.top) + ' but buyers not showing up (' + T(bp) + '% buy)';
        break; } }
    if (zv === 0 && zwhy.indexOf('at demand') !== 0) for (q = 0; q < sup.length; q++) { z = sup[q];
      if (z.bottom - 0.1 * a <= b.high && b.high <= z.top + 0.3 * a && c < b.open && c <= z.top) {
        if (z.tests >= 3) zwhy = 'at supply ' + f2(z.bottom) + '-' + f2(z.top) + ' but it is worn out (tested ' + z.tests + ' times)';
        else if (bp <= 48) { zv = -1; zoneHit = z; zwhy = 'rejected from ' + z.status().toUpperCase() + ' supply zone ' + f2(z.bottom) + '-' + f2(z.top) + ' with sellers stepping in (' + T(100 - bp) + '% sell)'; }
        else zwhy = 'at supply ' + f2(z.bottom) + '-' + f2(z.top) + ' but sellers not showing up (' + T(100 - bp) + '% sell)';
        break; } }
    if (!zwhy) {
      var below = dem.filter(function (x) { return x.top <= c; })[0], above = sup.filter(function (x) { return x.bottom >= c; })[0];
      zwhy = 'between zones (demand ' + (below ? f2(below.bottom) + '-' + f2(below.top) : 'none') + ', supply ' + (above ? f2(above.bottom) + '-' + f2(above.top) : 'none') + ')';
    }
    add('Supply/demand zone + volume', zv, zwhy);

    var longs = checks.filter(function (x) { return x.vote > 0; }).length, shorts = checks.filter(function (x) { return x.vote < 0; }).length;
    var side = longs > shorts ? 1 : shorts > longs ? -1 : 0, hits = Math.max(longs, shorts), grade = gradeFor(hits);
    var sb = this.sessionBias(i), sess = sb[0], bias = sb[1];
    var volFor = side ? checks.filter(function (x) { return x.volume && x.vote === side; }).length : 0;
    var volAgainst = side ? checks.some(function (x) { return x.volume && x.vote === -side && (x.name === 'Bar buy/sell volume' || x.name === 'CVD trend (10 bars)'); }) : false;
    var call = 'NO TRADE', why = [];
    if (side === 0) why.push('longs and shorts are tied');
    else {
      if (hits < GRADE_MIN[p.minGrade]) why.push('only ' + hits + '/11 confluences (needs ' + GRADE_MIN[p.minGrade] + ' for ' + p.minGrade + ' grade)');
      if (Math.abs(longs - shorts) < p.minEdge) why.push('longs ' + longs + ' vs shorts ' + shorts + ' is too close');
      if (p.requireVolume && (volFor < 2 || volAgainst)) why.push('volume flow does not confirm (' + volFor + '/4 flow checks agree' + (volAgainst ? ', candle delta or CVD disagrees' : '') + ')');
      if (p.requireBias && ((side > 0 && bias === 'bearish') || (side < 0 && bias === 'bullish'))) why.push(sess + ' session bias is ' + bias);
      if (!why.length) call = side > 0 ? 'LONG' : 'SHORT';
    }
    var res = { time: b.t, price: c, call: call, option: call === 'LONG' ? 'CALL' : call === 'SHORT' ? 'PUT' : '-', up_down: call === 'LONG' ? 'UP' : call === 'SHORT' ? 'DOWN' : '-',
      lean: side > 0 ? 'LONG' : side < 0 ? 'SHORT' : 'NONE', grade: grade, long_hits: longs, short_hits: shorts, session: sess, session_bias: bias,
      reasons_for: side ? checks.filter(function (x) { return x.vote === side; }).map(function (x) { return x.why; }) : [],
      reasons_against: side ? checks.filter(function (x) { return x.vote === -side; }).map(function (x) { return x.why; }) : [],
      why_no_trade: why, checks: checks, zones: zones.map(function (zz) { return zz.dict(this.bars); }, this), atr: a, estimated_flow: !!b.estimated_flow };
    if (call !== 'NO TRADE') {
      var s = call === 'LONG' ? 1 : -1;
      res.stop = c - s * p.stopAtr * a; res.target = c + s * p.targetAtr * a;
      if (zoneHit) res.stop = s > 0 ? zoneHit.bottom - 0.2 * a : zoneHit.top + 0.2 * a;
      var opp = s > 0 ? sup.filter(function (x) { return x.bottom > c; })[0] : dem.filter(function (x) { return x.top < c; })[0];
      if (opp) res.next_zone_target = s > 0 ? opp.bottom : opp.top;
    }
    return res;
  };

  root.BuckoEngine = { Engine: Engine, fmtUsd: fmtUsd, f2p: f2p, sessionName: sessionName, DEF: DEF };
  if (typeof module !== 'undefined') module.exports = root.BuckoEngine;
})(typeof window !== 'undefined' ? window : globalThis);
