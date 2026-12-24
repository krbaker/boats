// The left-hand panel: the clock, a NOAA tide station's predictions, an NDBC buoy and the
// NWS marine forecast with its watches, warnings and advisories. The same sources, parsing
// and units as the display (firmware/main/tide/tide.c, main/weather/weather.c,
// components/weather_parse/ndbc.c and nws.c).
"use strict";

var PANEL = { tide: null, hilo: null, tideName: "", buoy: null, forecast: null, alerts: null, errors: {} };
var TIDE_PAST_S = 6 * 3600, TIDE_FUTURE_S = 24 * 3600;
var EVERY = { tide: 6 * 3600, buoy: 10 * 60, forecast: 30 * 60, alerts: 5 * 60 }, RETRY_S = 5 * 60;
var due = {};

function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
function pad2(n) { return (n < 10 ? "0" : "") + n; }
function fmtClock(d) { return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
function compass(deg) { return ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"][Math.round(deg / 22.5) % 16]; }
function ago(s) {
  if (s < 90) return Math.max(0, Math.round(s)) + " s ago";
  if (s < 5400) return Math.round(s / 60) + " min ago";
  if (s < 48 * 3600) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " days ago";
}

function getText(url) {
  var timeout = new Promise(function (_, reject) { setTimeout(function () { reject(new Error("timed out")); }, 20000); });
  return Promise.race([fetch(url, { cache: "no-store" }), timeout]).then(function (r) {
    if (!r.ok) { var e = new Error(r.status === 404 ? "not found" : "HTTP " + r.status); e.status = r.status; throw e; }
    return r.text();
  });
}

// ---- Tides ----
function ymdUtc(t) { var d = new Date(t * 1000); return d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate()); }
function tideTime(s) { // "2026-12-23 04:30", UTC
  var m = /(\d+)-(\d+)-(\d+) (\d+):(\d+)/.exec(s);
  return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]) / 1000 : 0;
}
function tideUrl(station, interval, from, hours) {
  return "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=predictions&application=ais_tv" +
    "&begin_date=" + ymdUtc(from) + "&range=" + hours + "&datum=MLLW&station=" + encodeURIComponent(station) +
    "&time_zone=gmt&units=english&interval=" + interval + "&format=json";
}
// A curve through the highs and lows, a half cosine between each two: for NOAA's subordinate
// stations, which have no half-hourly predictions.
function curveFromHilo(ev) {
  var out = [];
  for (var i = 0; i < ev.length; i++) {
    out.push({ t: ev[i].t, h: ev[i].h });
    if (i + 1 === ev.length) break;
    var a = ev[i], b = ev[i + 1];
    for (var t = a.t + 1800; t < b.t; t += 1800) {
      out.push({ t: t, h: a.h + (b.h - a.h) * (1 - Math.cos(Math.PI * (t - a.t) / (b.t - a.t))) / 2 });
    }
  }
  return out;
}
function fetchTide() {
  var st = CFG.tide_station, now = Date.now() / 1000;
  if (!st) return Promise.resolve();
  var from = now - 12 * 3600;
  return Promise.all([
    getText("https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/" + encodeURIComponent(st) + ".json")
      .then(JSON.parse).catch(function () { return null; }),
    getText(tideUrl(st, "30", from, 72)).then(JSON.parse),
    getText(tideUrl(st, "hilo", from, 72)).then(JSON.parse),
  ]).then(function (r) {
    var bad = r[2].error || (!r[2].predictions && r[1].error);
    if (bad) throw new Error(bad.message || "no predictions");
    if (r[0] && r[0].stations && r[0].stations[0]) PANEL.tideName = r[0].stations[0].name;
    PANEL.hilo = (r[2].predictions || []).map(function (p) { return { t: tideTime(p.t), h: parseFloat(p.v), high: p.type === "H" }; });
    PANEL.tide = r[1].predictions ?
      r[1].predictions.map(function (p) { return { t: tideTime(p.t), h: parseFloat(p.v) }; }) : curveFromHilo(PANEL.hilo);
  });
}

function heightAt(t) {
  var s = PANEL.tide;
  for (var i = 1; s && i < s.length; i++) {
    if (s[i].t >= t && s[i - 1].t <= t) {
      var f = s[i].t === s[i - 1].t ? 0 : (t - s[i - 1].t) / (s[i].t - s[i - 1].t);
      return s[i - 1].h + f * (s[i].h - s[i - 1].h);
    }
  }
  return undefined;
}

function drawTide() {
  var cv = document.getElementById("tide_graph"), g = cv.getContext("2d"), dpr = window.devicePixelRatio || 1;
  var W = cv.clientWidth, H = cv.clientHeight;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  var now = Date.now() / 1000, t0 = now - TIDE_PAST_S, t1 = now + TIDE_FUTURE_S;
  var pts = (PANEL.tide || []).filter(function (p) { return p.t >= t0 - 1800 && p.t <= t1 + 1800; });
  if (pts.length < 2) return;
  var hmin = Math.min.apply(null, pts.map(function (p) { return p.h; })), hmax = Math.max.apply(null, pts.map(function (p) { return p.h; }));
  hmin = Math.floor(hmin); hmax = Math.ceil(hmax);
  if (hmax - hmin < 2) hmax = hmin + 2;
  var L = 34, B = 24, T = 18;
  var X = function (t) { return L + (t - t0) / (t1 - t0) * (W - L - 4); };
  var Y = function (h) { return T + (hmax - h) / (hmax - hmin) * (H - T - B); };

  // Height grid and labels.
  g.font = "14px system-ui, sans-serif";
  g.fillStyle = "#8fa3b8"; g.strokeStyle = "#26384d"; g.lineWidth = 1;
  g.textAlign = "right"; g.textBaseline = "middle";
  var step = hmax - hmin > 8 ? 4 : hmax - hmin > 4 ? 2 : 1;
  for (var h = hmin; h <= hmax; h += step) {
    g.beginPath(); g.moveTo(L, Y(h)); g.lineTo(W - 4, Y(h)); g.stroke();
    g.fillText(h + "'", L - 4, Y(h));
  }
  // Every 6 hours along the bottom.
  g.textAlign = "center"; g.textBaseline = "top";
  var first = Math.ceil(t0 / 3600) * 3600;
  for (var t = first; t <= t1; t += 3600) {
    var d = new Date(t * 1000);
    if (d.getHours() % 6) continue;
    g.beginPath(); g.moveTo(X(t), T); g.lineTo(X(t), H - B); g.stroke();
    g.fillText(d.getHours() === 0 ? d.toLocaleDateString([], { weekday: "short" }) : d.toLocaleTimeString([], { hour: "numeric" }), X(t), H - B + 4);
  }

  // The curve, filled below.
  g.save(); g.beginPath(); g.rect(L, 0, W - L - 4, H); g.clip();
  g.fillStyle = "rgba(63,167,245,0.25)";
  polyFill(g, pts, X, Y, H - B);
  g.strokeStyle = "#3fa7f5"; g.lineWidth = 3;
  g.beginPath();
  pts.forEach(function (p, i) { if (i) g.lineTo(X(p.t), Y(p.h)); else g.moveTo(X(p.t), Y(p.h)); });
  g.stroke();
  g.restore();

  // Highs and lows.
  g.font = "bold 13px system-ui, sans-serif";
  (PANEL.hilo || []).forEach(function (e) {
    if (e.t < t0 || e.t > t1) return;
    var x = X(e.t), y = Y(e.h);
    g.fillStyle = "#e8eef5";
    g.beginPath(); g.arc(x, y, 4, 0, 2 * Math.PI); g.fill();
    g.textBaseline = "bottom"; // above the point: below a low it would run into the time axis
    g.fillText(fmtClock(new Date(e.t * 1000)).replace(/\s/g, "").toLowerCase(), x, y - 6);
  });

  // Now.
  var hn = heightAt(now);
  g.strokeStyle = "#f5b13f"; g.lineWidth = 2;
  g.beginPath(); g.moveTo(X(now), T); g.lineTo(X(now), H - B); g.stroke();
  if (hn !== undefined) { g.fillStyle = "#f5b13f"; g.beginPath(); g.arc(X(now), Y(hn), 6, 0, 2 * Math.PI); g.fill(); }
}
function polyFill(g, pts, X, Y, base) {
  g.beginPath();
  pts.forEach(function (p, i) { if (i) g.lineTo(X(p.t), Y(p.h)); else g.moveTo(X(p.t), Y(p.h)); });
  g.lineTo(X(pts[pts.length - 1].t), base); g.lineTo(X(pts[0].t), base); g.closePath();
  g.fill();
}

function showTide() {
  var el = document.getElementById("tide_info"), sec = document.getElementById("tide_sec");
  sec.hidden = !CFG.tide_station;
  if (!CFG.tide_station) return;
  document.getElementById("tide_title").textContent = "Tide" + (PANEL.tideName ? " · " + PANEL.tideName : "");
  if (!PANEL.tide) { el.innerHTML = '<div class="hint">' + esc(PANEL.errors.tide || "Loading…") + "</div>"; return; }
  var now = Date.now() / 1000, hn = heightAt(now), next = (PANEL.hilo || []).filter(function (e) { return e.t > now; }).slice(0, 2);
  var prev = (PANEL.hilo || []).filter(function (e) { return e.t <= now; }).pop();
  var rising = next.length ? next[0].high : prev ? !prev.high : undefined;
  var html = hn !== undefined ? '<div class="big">' + hn.toFixed(1) + " ft" + (rising === undefined ? "" : rising ? " ↑ rising" : " ↓ falling") + "</div>" : "";
  html += next.map(function (e) {
    return '<div class="kv"><span>' + (e.high ? "High" : "Low") + "</span><b>" + esc(fmtClock(new Date(e.t * 1000))) + ", " + e.h.toFixed(1) + " ft</b></div>";
  }).join("");
  el.innerHTML = html;
  drawTide();
}

// ---- NDBC buoy ----
function parseBuoy(text) {
  var fields = { WVHT: ["wave_ft", 3.28084], DPD: ["dom_period_s", 1], APD: ["avg_period_s", 1], MWD: ["wave_dir", 1],
    WDIR: ["wind_dir", 1], WSPD: ["wind_mph", 2.23694], GST: ["gust_mph", 2.23694], PRES: ["pressure_inhg", 0.02953],
    PTDY: ["pressure_trend_inhg", 0.02953], ATMP: ["air_f", "t"], WTMP: ["water_f", "t"], DEWP: ["dew_f", "t"] };
  var out = {}, cols = null, rows = 0;
  text.split("\n").forEach(function (line) {
    var tok = line.trim().split(/\s+/);
    if (!tok[0]) return;
    if (!cols) { if (tok[0] === "#YY") cols = tok; return; }
    if (tok[0].charAt(0) === "#" || tok.length < 5 || tok.length > cols.length) return;
    var when = Date.UTC(+tok[0], tok[1] - 1, +tok[2], +tok[3], +tok[4]) / 1000;
    if (!rows++) out.latest = when;
    for (var c = 5; c < tok.length; c++) {
      var f = fields[cols[c]];
      if (!f || tok[c] === "MM" || out[f[0]] !== undefined) continue; // a newer row had it
      var x = parseFloat(tok[c]);
      out[f[0]] = { v: f[1] === "t" ? x * 9 / 5 + 32 : x * f[1], when: when };
    }
  });
  if (!cols || !rows) throw new Error("couldn't read the buoy's data");
  return out;
}
function fetchBuoy() {
  if (!CFG.wx_buoy) return Promise.resolve();
  return getText("https://www.ndbc.noaa.gov/data/realtime2/" + encodeURIComponent(CFG.wx_buoy.toUpperCase()) + ".txt")
    .then(function (t) { PANEL.buoy = parseBuoy(t); });
}
function showBuoy() {
  var sec = document.getElementById("buoy_sec"), el = document.getElementById("buoy_info"), b = PANEL.buoy;
  sec.hidden = !CFG.wx_buoy;
  if (!CFG.wx_buoy) return;
  document.getElementById("buoy_title").textContent = "Buoy " + CFG.wx_buoy.toUpperCase();
  if (!b) { el.innerHTML = '<div class="hint">' + esc(PANEL.errors.buoy || "Loading…") + "</div>"; return; }
  var rows = [], v = function (k) { return b[k] ? b[k].v : undefined; };
  if (v("wave_ft") !== undefined) {
    var per = v("dom_period_s") !== undefined ? v("dom_period_s") : v("avg_period_s");
    rows.push(["Waves", v("wave_ft").toFixed(1) + " ft" + (per !== undefined ? " @ " + Math.round(per) + " s" : "") +
      (v("wave_dir") !== undefined ? " from " + compass(v("wave_dir")) : "")]);
  }
  if (v("wind_mph") !== undefined)
    rows.push(["Wind", (v("wind_dir") !== undefined ? compass(v("wind_dir")) + " " : "") + Math.round(v("wind_mph")) + " mph" +
      (v("gust_mph") !== undefined ? ", gusts " + Math.round(v("gust_mph")) : "")]);
  if (v("pressure_inhg") !== undefined) {
    var tr = v("pressure_trend_inhg");
    rows.push(["Pressure", v("pressure_inhg").toFixed(2) + " inHg" + (tr === undefined ? "" : tr > 0.005 ? " ↑" : tr < -0.005 ? " ↓" : " steady")]);
  }
  if (v("air_f") !== undefined) rows.push(["Air", Math.round(v("air_f")) + " °F"]);
  if (v("water_f") !== undefined) rows.push(["Water", Math.round(v("water_f")) + " °F"]);
  el.innerHTML = rows.map(function (r) { return '<div class="kv"><span>' + r[0] + "</span><b>" + esc(r[1]) + "</b></div>"; }).join("") +
    '<div class="hint">' + (b.latest ? "Reported " + ago(Date.now() / 1000 - b.latest) : "") + "</div>";
}

// ---- NWS marine forecast and alerts ----
function parseForecast(text) {
  var out = { zone: "", name: "", issued: "", headlines: [], periods: [] }, stage = "header", inPart = null;
  var lines = text.replace(/\r/g, "").split("\n");
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].replace(/\s+$/, "");
    if (stage === "header") {
      if (/^[A-Z]{2}Z\d{3}-/.test(l)) { out.zone = l.substr(0, 6); stage = "name"; }
    } else if (stage === "name") {
      out.name += (out.name ? " " : "") + l.trim();
      if (/-$/.test(l)) { out.name = out.name.replace(/[-\s]+$/, ""); stage = "issued"; }
    } else if (stage === "issued") {
      if (l) { out.issued = l; stage = "body"; }
    } else {
      if (l.indexOf("$$") === 0) break;
      if (!l) { inPart = null; continue; }
      if (l.indexOf("...") === 0 && !(inPart && inPart.headline)) {
        inPart = { headline: true, text: "" };
        out.headlines.push(inPart);
        l = l.substr(3);
      } else if (l.charAt(0) === "." && l.charAt(1) !== ".") {
        var dots = l.indexOf("...");
        if (dots < 0) continue;
        inPart = { name: l.substring(1, dots), text: "" };
        out.periods.push(inPart);
        l = l.substr(dots + 3);
      }
      if (inPart) {
        inPart.text = (inPart.text + " " + l.trim()).replace(/\s+/g, " ").trim();
        if (inPart.headline && /\.\.\.$/.test(inPart.text)) { inPart.text = inPart.text.replace(/\.+$/, ""); inPart = null; }
      }
    }
  }
  if (!out.zone || !out.periods.length) throw new Error("couldn't read the forecast");
  out.headlines = out.headlines.map(function (h) { return h.text; });
  return out;
}
var forecastDir = "coastal";
function fetchForecast() {
  if (!CFG.wx_zone) return Promise.resolve();
  var z = CFG.wx_zone.toLowerCase(), dirs = [forecastDir].concat(["coastal", "near_shore", "offshore"].filter(function (d) { return d !== forecastDir; }));
  // A zone's forecast is under coastal/, near_shore/ (Great Lakes) or offshore/.
  var attempt = function (i) {
    if (i >= dirs.length) return Promise.reject(new Error("no forecast for this zone"));
    return getText("https://tgftp.nws.noaa.gov/data/forecasts/marine/" + dirs[i] + "/" + z.substr(0, 2) + "/" + z + ".txt")
      .then(function (t) { PANEL.forecast = parseForecast(t); forecastDir = dirs[i]; })
      .catch(function () { return attempt(i + 1); });
  };
  return attempt(0);
}
function fetchAlerts() {
  if (!CFG.wx_zone) return Promise.resolve();
  return getText("https://api.weather.gov/alerts/active/zone/" + encodeURIComponent(CFG.wx_zone.toUpperCase()))
    .then(JSON.parse).then(function (j) {
      PANEL.alerts = (j.features || []).map(function (f) { return f.properties || {}; })
        .filter(function (p) { return p.status === "Actual" && p.messageType !== "Cancel"; })
        .map(function (p) { return { event: p.event || "", headline: p.headline || "", ends: Date.parse(p.ends || p.expires || "") / 1000 }; });
    });
}
function showForecast() {
  var sec = document.getElementById("fc_sec"), el = document.getElementById("fc_info"), f = PANEL.forecast;
  sec.hidden = !CFG.wx_zone;
  if (!CFG.wx_zone) return;
  document.getElementById("fc_title").textContent = "Marine forecast" + (f ? " · " + f.name : "");
  var html = (PANEL.alerts || []).map(function (a) {
    var bad = /warning/i.test(a.event);
    return '<div class="alert ' + (bad ? "bad" : "warn") + '"><b>' + esc(a.event) + "</b>" +
      (isFinite(a.ends) && a.ends ? " until " + esc(new Date(a.ends * 1000).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })) : "") + "</div>";
  }).join("");
  if (!f) { el.innerHTML = html + '<div class="hint">' + esc(PANEL.errors.forecast || "Loading…") + "</div>"; return; }
  if (!(PANEL.alerts || []).length) html += f.headlines.map(function (h) { return '<div class="alert warn">' + esc(h) + "</div>"; }).join("");
  html += f.periods.map(function (p) { return '<p><b>' + esc(p.name) + "</b> " + esc(p.text) + "</p>"; }).join("");
  html += '<div class="hint">Issued ' + esc(f.issued) + "</div>";
  el.innerHTML = html;
}

// ---- Scheduling ----
var SOURCES = { tide: [fetchTide, showTide], buoy: [fetchBuoy, showBuoy], forecast: [fetchForecast, showForecast], alerts: [fetchAlerts, showForecast] };

function panelTick() {
  var now = Date.now() / 1000;
  var d = new Date();
  document.getElementById("clock").textContent = fmtClock(d);
  document.getElementById("date").textContent = d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
  Object.keys(SOURCES).forEach(function (k) {
    if (due[k] && now < due[k]) return;
    due[k] = now + RETRY_S; // until it answers
    SOURCES[k][0]().then(function () {
      delete PANEL.errors[k];
      due[k] = Date.now() / 1000 + EVERY[k];
      SOURCES[k][1]();
    }).catch(function (e) {
      PANEL.errors[k] = (k === "alerts" ? "Alerts: " : "") + (e.message || "failed") + "; trying again in 5 minutes";
      SOURCES[k][1]();
    });
  });
}

// Settings changed: start again.
function panelReset() {
  PANEL.tide = PANEL.hilo = PANEL.buoy = PANEL.forecast = PANEL.alerts = null;
  PANEL.tideName = "";
  PANEL.errors = {};
  due = {};
  showTide(); showBuoy(); showForecast();
  panelTick();
}

function panelInit() {
  panelReset();
  setInterval(panelTick, 15000);
  setInterval(showTide, 60000); // the "now" line moves
}
