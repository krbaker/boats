// ADS-B aircraft from adsb.fi's open data API (no key; at most one request a second, personal use):
// every aircraft round the middle of the map's view, far enough out to cover it. Its replies are
// readsb's aircraft.json, which the firmware reads too (components/adsb_parse), so the kinds,
// emergencies and ages follow that: a position 20 s old is dimmed and one 60 s old dropped.
"use strict";

var ADSB = { list: [], state: "off", error: "", lastOk: 0, timer: null, gen: 0, busy: false, offsets: [] };
var ADSB_EVERY_MS = 5000, ADSB_STALE_S = 20, ADSB_EXPIRY_S = 60, ADSB_MAX_NM = 250;
// Between reports an aircraft is moved on along its track at its ground speed (dead reckoning), for
// at most this long past its position, and the map redrawn this often while any are shown.
var ADSB_PREDICT_MAX_S = 20, ADSB_REDRAW_MS = 500;

// adsb_kind_t: what the emitter category says it is, for its icon.
var ADSB_KIND = { UNKNOWN: 0, LIGHT: 1, SMALL: 2, LARGE: 3, HIGH_VORTEX: 4, HEAVY: 5, FAST: 6, ROTOR: 7, GLIDER: 8,
                  BALLOON: 9, PARACHUTE: 10, ULTRALIGHT: 11, UAV: 12, SURFACE: 13 };
function adsbKind(cat) {
  var m = /^([A-D])([0-7])$/.exec(cat || "");
  if (!m) return 0;
  var n = +m[2];
  if (m[1] === "A") return [0, 1, 2, 3, 4, 5, 6, 7][n];
  if (m[1] === "B") return [0, 8, 9, 10, 11, 0, 12, 0][n];
  if (m[1] === "C" && n) return ADSB_KIND.SURFACE;
  return 0;
}

// Squawking 7500 / 7600 / 7700, or broadcasting one of those emergencies.
function adsbEmergency(a) {
  var sq = a.squawk;
  if (sq === "7500" || sq === "7600" || sq === "7700") return true;
  return a.emergency === "general" || a.emergency === "nordo" || a.emergency === "unlawful" || a.emergency === "downed";
}

// One aircraft of the reply, or null if it has no position, an old one, or isn't an aircraft.
function adsbFrom(a, nowMs) {
  if (typeof a.lat !== "number" || typeof a.lon !== "number") return null;
  var age = typeof a.seen_pos === "number" ? a.seen_pos : a.seen || 0, kind = adsbKind(a.category);
  if (age > ADSB_EXPIRY_S || kind === ADSB_KIND.SURFACE) return null;
  var o = { hex: String(a.hex || "").replace(/^~/, ""), flight: String(a.flight || "").trim(), reg: a.r || "", type: a.t || "",
            kind: kind, lat: a.lat, lon: a.lon, rlat: a.lat, rlon: a.lon, pos_ms: nowMs - age * 1000, emergency: adsbEmergency(a), squawk: a.squawk };
  if (a.alt_baro === "ground") o.ground = true;
  else if (typeof a.alt_baro === "number") o.alt_ft = a.alt_baro;
  else if (typeof a.alt_geom === "number") o.alt_ft = a.alt_geom;
  if (typeof a.gs === "number") o.gs_kn = a.gs;
  if (typeof a.track === "number") o.track = a.track;
  else if (typeof a.true_heading === "number") o.track = a.true_heading;
  return o;
}

// Where it should be now: the reported position moved on along its track (not on the ground, not
// under 1 kn, and no further than ADSB_PREDICT_MAX_S past the report: a turn isn't foreseen).
function adsbPredict(a, nowMs) {
  a.lat = a.rlat; a.lon = a.rlon;
  if (a.ground || a.track === undefined || !(a.gs_kn >= 1)) return;
  var dt = Math.min(Math.max(0, (nowMs - a.pos_ms) / 1000), ADSB_PREDICT_MAX_S), nm = a.gs_kn * dt / 3600, t = a.track * Math.PI / 180;
  a.lat = a.rlat + nm * Math.cos(t) / 60;
  a.lon = a.rlon + nm * Math.sin(t) / (60 * Math.cos(a.rlat * Math.PI / 180));
}

// The aircraft now, with their ages and estimated positions: those over a minute old go.
function adsbList(nowMs) {
  return ADSB.list.filter(function (a) { return nowMs - a.pos_ms < ADSB_EXPIRY_S * 1000; }).map(function (a) {
    a.age_s = (nowMs - a.pos_ms) / 1000;
    a.stale = a.age_s > ADSB_STALE_S;
    adsbPredict(a, nowMs);
    return a;
  });
}

// Moves the aircraft on the map between the list's refreshes.
setInterval(function () {
  if (!CFG.adsb || !ADSB.list.length || typeof MAP === "undefined" || !MAP.ctx) return;
  if (document.getElementById("settings") && !document.getElementById("settings").hidden) return;
  MAP.aircraft = adsbList(Date.now());
  mapRedraw();
}, ADSB_REDRAW_MS);

// The view's middle and the distance to its corners, in nm.
function adsbArea() {
  if (!MAP.w) return null;
  var c = unmercator(MAP.cx, MAP.cy), r = Math.sqrt(MAP.w * MAP.w + MAP.h * MAP.h) / 2 * mPerPx() / 1852;
  return { lat: c[0], lon: c[1], nm: Math.min(ADSB_MAX_NM, Math.max(1, Math.ceil(r))) };
}

function adsbFetch() {
  clearTimeout(ADSB.timer);
  var gen = ADSB.gen, area = adsbArea();
  if (!CFG.adsb) return;
  if (!area || ADSB.busy) { ADSB.timer = setTimeout(adsbFetch, 1000); return; }
  ADSB.busy = true;
  getText("https://opendata.adsb.fi/api/v2/lat/" + area.lat.toFixed(4) + "/lon/" + area.lon.toFixed(4) + "/dist/" + area.nm)
    .then(JSON.parse).then(function (j) {
      if (gen !== ADSB.gen) return;
      var now = Date.now(), snap = snapshotMs(j, now);
      ADSB.list = (j.ac || j.aircraft || []).map(function (a) { return adsbFrom(a, snap); }).filter(Boolean);
      ADSB.state = "ok"; ADSB.error = ""; ADSB.lastOk = now;
    }).catch(function (e) {
      if (gen !== ADSB.gen) return;
      ADSB.state = "error"; ADSB.error = e.message || "failed";
    }).then(function () {
      ADSB.busy = false;
      if (gen !== ADSB.gen) return;
      if (typeof refresh === "function") refresh();
      ADSB.timer = setTimeout(adsbFetch, ADSB_EVERY_MS);
    });
}

// When the reply's snapshot was made, on our clock. Its positions' ages (seen_pos) count from then,
// and adsb.fi's snapshots are already 0.2-2 s old when they arrive, by a different amount each time;
// taken from our arrival time instead, aircraft lurch forward and back by up to ~150 m a poll. Our
// clock and theirs differ too, so: the smallest arrival-minus-snapshot gap of the last 20 replies
// is the clocks' offset (plus the quickest delivery), and each snapshot is as much older as it
// arrived later than that.
function snapshotMs(j, nowMs) {
  if (typeof j.now !== "number") return nowMs;
  var serverMs = j.now > 1e11 ? j.now : j.now * 1000; // seconds (adsb.fi) or milliseconds (adsb.lol)
  ADSB.offsets.push(nowMs - serverMs);
  if (ADSB.offsets.length > 20) ADSB.offsets.shift();
  return serverMs + Math.min.apply(null, ADSB.offsets);
}

// The view moved: ask again soon for the new area (but not more than once a second).
function adsbSoon() {
  if (!CFG.adsb) return;
  clearTimeout(ADSB.timer);
  ADSB.timer = setTimeout(adsbFetch, 1000);
}

// Started, stopped or the setting changed.
function adsbRestart() {
  clearTimeout(ADSB.timer);
  ADSB.gen++;
  ADSB.busy = false;
  ADSB.offsets = [];
  if (!CFG.adsb) { ADSB.list = []; ADSB.state = "off"; ADSB.lastOk = 0; return; }
  ADSB.state = "connecting";
  ADSB.timer = setTimeout(adsbFetch, 500);
}
