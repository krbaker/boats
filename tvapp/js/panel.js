// The left-hand panel: the clock, a NOAA tide station's predictions, the current weather (the
// nearest NWS station and an NDBC buoy, whose wind and waves also go on the map's edge) and the
// NWS marine forecast with its watches, warnings and advisories. The same sources, parsing
// and units as the display (firmware/main/tide/tide.c, main/weather/weather.c,
// components/weather_parse/ndbc.c and nws.c).
"use strict";

var PANEL = { tide: null, hilo: null, tideName: "", buoy: null, wind: null, obs: null, obsStation: "", obsName: "", forecast: null, alerts: null, errors: {}, got: {} };
var TIDE_PAST_S = 6 * 3600, TIDE_FUTURE_S = 24 * 3600;
var EVERY = { tide: 6 * 3600, buoy: 10 * 60, wind: 6 * 60, obs: 15 * 60, forecast: 30 * 60, alerts: 5 * 60 }, RETRY_S = 5 * 60;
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
  // Room above the curve for the current height and the highs' times, and below the lows for their heights.
  var L = 34, B = 24, T = 40, BELOW = 22, base = H - B;
  var X = function (t) { return L + (t - t0) / (t1 - t0) * (W - L - 4); };
  var Y = function (h) { return T + (hmax - h) / (hmax - hmin) * (base - BELOW - T); };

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
    g.beginPath(); g.moveTo(X(t), T); g.lineTo(X(t), base); g.stroke();
    g.fillText(d.getHours() === 0 ? d.toLocaleDateString([], { weekday: "short" }) : d.toLocaleTimeString([], { hour: "numeric" }), X(t), base + 4);
  }

  // The curve, filled below.
  g.save(); g.beginPath(); g.rect(L, 0, W - L - 4, H); g.clip();
  g.fillStyle = "rgba(63,167,245,0.25)";
  polyFill(g, pts, X, Y, base);
  g.strokeStyle = "#3fa7f5"; g.lineWidth = 3;
  g.beginPath();
  pts.forEach(function (p, i) { if (i) g.lineTo(X(p.t), Y(p.h)); else g.moveTo(X(p.t), Y(p.h)); });
  g.stroke();
  g.restore();

  // Highs and lows: the time above the mark, the height in yellow below it.
  var clampX = function (x, w) { return Math.min(Math.max(x, L + w / 2), W - w / 2); };
  (PANEL.hilo || []).forEach(function (e) {
    if (e.t < t0 || e.t > t1) return;
    var x = X(e.t), y = Y(e.h), time = fmtClock(new Date(e.t * 1000)).replace(/\s/g, "").toLowerCase(), ht = e.h.toFixed(1) + "'";
    g.fillStyle = "#e8eef5";
    g.beginPath(); g.arc(x, y, 4, 0, 2 * Math.PI); g.fill();
    g.font = "bold 14px system-ui, sans-serif";
    g.textBaseline = "bottom";
    g.fillText(time, clampX(x, g.measureText(time).width), y - 6);
    g.fillStyle = "#f5b13f";
    g.textBaseline = "top";
    g.fillText(ht, clampX(x, g.measureText(ht).width), y + 6);
  });

  // Now: a yellow bar, with the height at its top.
  var hn = heightAt(now), xn = X(now);
  g.strokeStyle = "#f5b13f"; g.fillStyle = "#f5b13f"; g.lineWidth = 2;
  g.beginPath(); g.moveTo(xn, 22); g.lineTo(xn, base); g.stroke();
  if (hn !== undefined) {
    g.beginPath(); g.arc(xn, Y(hn), 6, 0, 2 * Math.PI); g.fill();
    var label = hn.toFixed(1) + " ft";
    g.font = "bold 17px system-ui, sans-serif";
    g.textBaseline = "top";
    g.fillText(label, clampX(xn, g.measureText(label).width), 2);
  }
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
  // Only a problem goes under the graph: everything else is on it.
  el.innerHTML = !PANEL.tide || PANEL.errors.tide ? '<div class="hint">' + esc(PANEL.errors.tide || "Loading…") + "</div>" : "";
  document.getElementById("tide_graph").hidden = !PANEL.tide;
  if (PANEL.tide) drawTide();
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
// ---- NOAA CO-OPS wind: a tide or met station's 6-minute wind, the freshest of the three ----
// It answers 200 with {"error": ...} for a station with no wind sensor.
var KN_MPH = 1.15078;
function fetchWind() {
  if (!CFG.wx_wind) return Promise.resolve();
  return getText("https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=wind&date=latest&application=ais_tv" +
                 "&station=" + encodeURIComponent(CFG.wx_wind) + "&time_zone=gmt&units=english&format=json")
    .then(JSON.parse).then(function (j) {
      var d = j.data && j.data[0];
      if (j.error || !d) throw new Error("no wind reported at station " + CFG.wx_wind);
      var kn = parseFloat(d.s), dir = parseFloat(d.d), g = parseFloat(d.g);
      if (!isFinite(kn) || !isFinite(dir)) throw new Error("no wind reported at station " + CFG.wx_wind);
      PANEL.wind = { name: (j.metadata && j.metadata.name) || CFG.wx_wind, when: tideTime(d.t),
                     mph: kn * KN_MPH, dir: dir, gust: isFinite(g) ? g * KN_MPH : 0 };
    });
}

// ---- Current weather: the nearest NWS station (an airport, usually), and the buoy's water ----
// As the display does it (firmware/main/weather/weather.c): /points/<lat>,<lon> gives the list of
// nearby stations, the first is the nearest. Its recent observations give the latest values and
// the barometer's change over 3 hours.
// An NWS station reports once an hour, and its report can take a while to be published, so its wind
// is good for 2 hours; the buoy's (every 10 minutes) for 1, as the display's.
var OBS_STALE_S = 3 * 3600, CO_WIND_STALE_S = 30 * 60, OBS_WIND_STALE_S = 2 * 3600, WIND_STALE_S = 3600, WAVE_STALE_S = 3 * 3600;
var obsFor = ""; // the centre the station was looked up for
function haveCentre() { return !!(CFG.center_lat || CFG.center_lon); }

function cloudAmount(a) { return { CLR: 1, SKC: 1, FEW: 2, SCT: 3, BKN: 4, OVC: 5, VV: 5 }[a] || 0; }
function precipWord(w) {
  if (/snow|ice_pellets|ice_crystals|sleet|flurries/i.test(w)) return "snow";
  if (/rain|drizzle|thunderstorm|showers/i.test(w)) return "rain";
  return "";
}
// The station's recent observations (newest first) as one reading: each value from the newest one
// that has it, within 2 hours of the newest.
function parseObs(j) {
  var list = (j.features || []).map(function (f) { return f.properties || {}; })
    .map(function (p) { p.t = Date.parse(p.timestamp) / 1000; return p; })
    .filter(function (p) { return isFinite(p.t); })
    .sort(function (a, b) { return b.t - a.t; });
  if (!list.length) throw new Error("no recent observations");
  var o = { when: list[0].t, text: list[0].textDescription || "", cloud: 0, precip: "" };
  var val = function (k) {
    for (var i = 0; i < list.length && list[0].t - list[i].t < 7200; i++) {
      var q = list[i][k];
      if (q && q.value !== null && q.value !== undefined) return { v: q.value, when: list[i].t };
    }
    return null;
  };
  var t = val("temperature"), rh = val("relativeHumidity"), wd = val("windDirection"), ws = val("windSpeed"), wg = val("windGust");
  if (t) o.air_f = t.v * 9 / 5 + 32;
  if (rh) o.humidity = rh.v;
  if (ws) { o.wind_mph = ws.v * 0.621371; o.wind_when = ws.when; }
  if (wd) o.wind_dir = wd.v;
  if (wg) o.gust_mph = wg.v * 0.621371;
  (list[0].cloudLayers || []).forEach(function (l) { o.cloud = Math.max(o.cloud, cloudAmount(l.amount)); });
  (list[0].presentWeather || []).concat([{ weather: o.text }]).forEach(function (w) {
    var p = precipWord(w.weather || "");
    if (p === "snow" || (p === "rain" && o.precip !== "snow")) o.precip = p;
  });
  // The barometer, and its change over about 3 hours (scaled to 3 hours).
  var pres = function (p) {
    var q = p.barometricPressure && p.barometricPressure.value !== null ? p.barometricPressure : p.seaLevelPressure;
    return q && q.value !== null && q.value !== undefined ? q.value * 0.00029530 : undefined;
  };
  var withP = list.filter(function (p) { return pres(p) !== undefined; });
  if (withP.length && list[0].t - withP[0].t < 7200) {
    o.pressure_inhg = pres(withP[0]);
    var best = null;
    withP.forEach(function (p) {
      var dt = withP[0].t - p.t;
      if (dt >= 1.5 * 3600 && dt <= 4 * 3600 && (!best || Math.abs(dt - 10800) < Math.abs(withP[0].t - best.t - 10800))) best = p;
    });
    if (best) o.pressure_change = (o.pressure_inhg - pres(best)) * 10800 / (withP[0].t - best.t);
  }
  return o;
}

// The station set in Settings, or if none is set, the nearest to the centre (looked up once per centre).
function fetchObs() {
  if (CFG.wx_obs) {
    var id = CFG.wx_obs;
    var named = obsFor === "id:" + id ? Promise.resolve() :
      getText("https://api.weather.gov/stations/" + encodeURIComponent(id)).catch(function (e) {
        throw new Error(e.status === 404 ? "no such NWS station: " + id : e.message);
      }).then(JSON.parse).then(function (j) {
        var p = j.properties || {};
        PANEL.obsStation = p.stationIdentifier || id; PANEL.obsName = p.name || ""; PANEL.obsAuto = false; obsFor = "id:" + id;
      });
    return named.then(fetchObsLatest);
  }
  if (!haveCentre()) return Promise.resolve();
  var centre = CFG.center_lat.toFixed(4) + "," + CFG.center_lon.toFixed(4);
  var station = obsFor === centre && PANEL.obsStation ? Promise.resolve() :
    getText("https://api.weather.gov/points/" + centre).catch(function (e) {
      throw new Error(e.status === 404 ? "no NWS station: the centre is outside the US" : e.message);
    }).then(JSON.parse).then(function (j) {
      return getText(j.properties.observationStations + "?limit=1");
    }).then(JSON.parse).then(function (j) {
      var f = j.features && j.features[0] && j.features[0].properties;
      if (!f) throw new Error("no NWS station nearby");
      PANEL.obsStation = f.stationIdentifier; PANEL.obsName = f.name || ""; PANEL.obsAuto = true; obsFor = centre;
    });
  return station.then(fetchObsLatest);
}
function fetchObsLatest() {
  return getText("https://api.weather.gov/stations/" + encodeURIComponent(PANEL.obsStation) + "/observations?limit=12")
    .catch(function (e) { throw new Error(e.status === 404 ? PANEL.obsStation + " isn't reporting" : e.message); })
    .then(JSON.parse).then(function (j) { PANEL.obs = parseObs(j); });
}

// What the map's edge arrows show: the wind station's wind, or else the buoy's, or else the NWS
// station's (hourly, so the stalest); and the buoy's waves.
function wxMarkers() {
  var now = Date.now() / 1000, o = PANEL.obs, b = PANEL.buoy, w = PANEL.wind, out = { wind: null, wave: null };
  if (w && now - w.when < CO_WIND_STALE_S) {
    out.wind = { dir: w.dir, mph: w.mph, gust: w.gust, from: "wind" };
  } else if (b && b.wind_mph && b.wind_dir && now - b.wind_mph.when < WIND_STALE_S) {
    out.wind = { dir: b.wind_dir.v, mph: b.wind_mph.v, gust: b.gust_mph ? b.gust_mph.v : 0, from: "buoy" };
  } else if (o && o.wind_mph !== undefined && o.wind_dir !== undefined && now - o.wind_when < OBS_WIND_STALE_S) {
    out.wind = { dir: o.wind_dir, mph: o.wind_mph, gust: o.gust_mph || 0, from: "obs" };
  }
  var fresh = function (k) { return b && b[k] && now - b[k].when < WAVE_STALE_S; };
  if (fresh("wave_ft") && fresh("wave_dir")) {
    out.wave = { dir: b.wave_dir.v, ft: b.wave_ft.v, s: fresh("dom_period_s") ? b.dom_period_s.v : 0 };
  }
  return out;
}

var SUN_SVG = '<svg viewBox="0 0 24 24" class="sun"><circle cx="12" cy="12" r="5"/><g stroke-width="2.2" stroke-linecap="round">' +
  [0, 45, 90, 135, 180, 225, 270, 315].map(function (a) {
    var c = Math.cos(a * Math.PI / 180), s = Math.sin(a * Math.PI / 180);
    return '<line x1="' + (12 + 8 * c).toFixed(1) + '" y1="' + (12 + 8 * s).toFixed(1) + '" x2="' + (12 + 11 * c).toFixed(1) + '" y2="' + (12 + 11 * s).toFixed(1) + '"/>';
  }).join("") + "</g></svg>";

// An arrow tilted by the barometer's 3-hour change: level when steady (under 0.02 inHg), steepest
// at 0.06 inHg or more ("rapidly", as the display says it).
function trendArrow(change) {
  var tilt = Math.abs(change) < 0.02 ? 0 : Math.max(-1, Math.min(1, change / 0.06)) * 75;
  var cls = Math.abs(change) >= 0.06 ? "fast" : Math.abs(change) >= 0.02 ? "" : "steady";
  return '<svg viewBox="0 0 24 24" class="trend ' + cls + '" style="transform:rotate(' + (-tilt).toFixed(0) + 'deg)">' +
    '<path d="M3 12h15M13 6l6 6-6 6" fill="none" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

var iconKey = "";
function showWeather() {
  var sec = document.getElementById("wx_sec"), el = document.getElementById("wx_info");
  sec.hidden = !haveCentre() && !CFG.wx_buoy && !CFG.wx_obs && !CFG.wx_wind;
  if (sec.hidden) return;
  var now = Date.now() / 1000, o = PANEL.obs, b = PANEL.buoy, v = function (k) { return b && b[k] ? b[k].v : undefined; };
  // "Boeing Field - King County International Airport": the first part is enough.
  document.getElementById("wx_title").textContent = "Weather" + (PANEL.obsName ? " · " + PANEL.obsName.split(" - ")[0] : "");

  // The icon: sun or moon, cloud, rain or snow, grey when the observation is old.
  var ic = haveCentre() ? SKY.decide(CFG.center_lat, CFG.center_lon, now, o) : null, grey = !!o && now - o.when > OBS_STALE_S;
  var cv = document.getElementById("wx_icon");
  cv.hidden = !ic;
  if (ic) {
    ic.moon_illum = Math.round(ic.moon_illum * 50) / 50; // redraw in 2% steps, not every minute
    var key = JSON.stringify(ic) + grey;
    if (key !== iconKey) { SKY.render(cv, ic, grey); iconKey = key; }
  }
  document.getElementById("wx_temp").textContent = o && o.air_f !== undefined ? Math.round(o.air_f) + "°F" : "";

  var rows = [];
  if (v("water_f") !== undefined) rows.push(["Water", Math.round(v("water_f")) + " °F"]);
  if (o && o.humidity !== undefined) rows.push(["Humidity", Math.round(o.humidity) + " %"]);
  if (o && o.pressure_inhg !== undefined) {
    // The reading, then the arrow (its tilt is the rate) and the change over 3 hours.
    rows.push(["Barometer", o.pressure_inhg.toFixed(2) + " inHg" + (o.pressure_change !== undefined ? " " + trendArrow(o.pressure_change) +
      '<small>' + (o.pressure_change >= 0 ? "+" : "−") + Math.abs(o.pressure_change).toFixed(2) + "</small>" : ""), true]);
  }
  // Waves without a direction can't have an arrow on the map: as the display, they're shown as figures.
  var m = wxMarkers();
  if (!m.wave && v("wave_ft") !== undefined && now - b.wave_ft.when < WAVE_STALE_S)
    rows.push(["Waves", v("wave_ft").toFixed(1) + " ft" + (v("dom_period_s") !== undefined ? " " + Math.round(v("dom_period_s")) + " s" : "")]);
  var html = rows.map(function (r) { return '<div class="kv"><span>' + r[0] + "</span><b>" + (r[2] ? r[1] : esc(r[1])) + "</b></div>"; }).join("");

  if (haveCentre()) { // today's sunrise and sunset at the centre
    var d = new Date(); d.setHours(0, 0, 0, 0);
    var t0 = d.getTime() / 1000, rise = SKY.sunEvent(CFG.center_lat, CFG.center_lon, t0, t0 + 86400, true),
        set = SKY.sunEvent(CFG.center_lat, CFG.center_lon, t0, t0 + 86400, false);
    var f = function (t) { return t ? fmtClock(new Date(t * 1000)) : "–"; };
    html += '<div class="sunline">' + SUN_SVG + "<span>↑ " + esc(f(rise)) + "</span><span>↓ " + esc(f(set)) + "</span></div>";
  }
  var notes = [];
  if (PANEL.errors.obs) notes.push(PANEL.errors.obs);
  if (PANEL.errors.wind) notes.push("Wind station " + CFG.wx_wind + ": " + PANEL.errors.wind);
  if (PANEL.errors.buoy) notes.push("Buoy " + CFG.wx_buoy + ": " + PANEL.errors.buoy);
  if (!o && !PANEL.errors.obs && (haveCentre() || CFG.wx_obs)) notes.push("Loading…");
  if (notes.length) html += '<div class="hint">' + esc(notes.join(" · ")) + "</div>"; // only errors, or loading
  el.innerHTML = html;
  if (typeof mapRedraw === "function") mapRedraw(); // the edge arrows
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
// "Mon 7 PM", or "Mon 7:30 PM": short, so an advisory fits its line.
function untilText(t) {
  var d = new Date(t * 1000);
  return d.toLocaleString([], d.getMinutes() ? { weekday: "short", hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric" });
}
function showForecast() {
  var sec = document.getElementById("fc_sec"), el = document.getElementById("fc_info"), f = PANEL.forecast;
  sec.hidden = !CFG.wx_zone;
  if (!CFG.wx_zone) return;
  document.getElementById("fc_title").textContent = f && f.name ? f.name : CFG.wx_zone; // the zone's ID until it loads
  document.getElementById("fc_alert").hidden = !(PANEL.alerts || []).some(function (a) { return /Warning|Watch|Advisory/.test(a.event); });
  var html = (PANEL.alerts || []).map(function (a) {
    var bad = /warning/i.test(a.event);
    return '<div class="alert ' + (bad ? "bad" : "warn") + '"><b>' + esc(a.event) + "</b>" +
      (isFinite(a.ends) && a.ends ? " until " + esc(untilText(a.ends)) : "") + "</div>";
  }).join("");
  if (!f) { el.innerHTML = html + '<div class="hint">' + esc(PANEL.errors.forecast || "Loading…") + "</div>"; return; }
  if (!(PANEL.alerts || []).length) html += f.headlines.map(function (h) { return '<div class="alert warn">' + esc(h) + "</div>"; }).join("");
  html += f.periods.map(function (p) { return '<p><b>' + esc(p.name) + "</b> " + esc(p.text) + "</p>"; }).join("");
  html += '<div class="hint">Issued ' + esc(f.issued) + "</div>";
  el.innerHTML = html;
}

// ---- Scheduling ----
var SOURCES = { tide: [fetchTide, showTide], buoy: [fetchBuoy, showWeather], wind: [fetchWind, showWeather], obs: [fetchObs, showWeather], forecast: [fetchForecast, showForecast],
                alerts: [fetchAlerts, showForecast] };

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
      PANEL.got[k] = Date.now() / 1000; // for the status tiles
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
  PANEL.tide = PANEL.hilo = PANEL.buoy = PANEL.wind = PANEL.obs = PANEL.forecast = PANEL.alerts = null;
  PANEL.tideName = PANEL.obsStation = PANEL.obsName = "";
  PANEL.obsAuto = false;
  obsFor = "";
  PANEL.errors = {};
  PANEL.got = {};
  due = {};
  showTide(); showWeather(); showForecast();
  panelTick();
}

function panelInit() {
  panelReset();
  setInterval(panelTick, 15000);
  setInterval(function () { showTide(); showWeather(); }, 60000); // the "now" line, ages and the icon move on
}
