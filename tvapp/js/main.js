// Settings, the AIS sources (a WebSocket and AISHub), the vessel list and the remote control.
"use strict";

var SETTINGS_KEY = "ais_tv_settings_v1";
var SEAMARK_URL = "https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png";
var DEFAULTS = {
  ws_url: "", aishub_key: "", center_lat: 0, center_lon: 0, zoom: 13,
  tide_station: "", wx_zone: "", wx_buoy: "", wx_obs: "", wx_wind: "",
  tile_url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", seamarks: true, adsb: true, adsblol_key: "",
  // As the display's defaults (firmware/main/config/settings.c).
  filter: { label_name: true, label_speed: true, min_len_ft: 0, min_speed_kn: 0, mode: "label", order: "size", include_unknown: true },
};
var CFG = loadSettings();

function loadSettings() {
  var c = JSON.parse(JSON.stringify(DEFAULTS));
  try {
    var s = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    if (s) {
      Object.keys(s).forEach(function (k) { if (k !== "filter") c[k] = s[k]; });
      if (s.filter) Object.keys(s.filter).forEach(function (k) { c.filter[k] = s.filter[k]; });
    }
  } catch (e) { /* the defaults */ }
  return c;
}
function saveSettings() { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(CFG)); } catch (e) { /* ignore */ } }
function $(id) { return document.getElementById(id); }

// ---- The WebSocket ----
var FEED = { ws: null, state: "off", error: "", retryMs: 5000, timer: null, partial: "", lastMs: 0, tiles: "" };

function feedConnect() {
  clearTimeout(FEED.timer);
  if (FEED.ws) { FEED.ws.onclose = FEED.ws.onerror = FEED.ws.onmessage = null; try { FEED.ws.close(); } catch (e) { /* gone */ } }
  FEED.ws = null;
  if (!CFG.ws_url) { FEED.state = "off"; showFeed(); return; }
  var ws;
  try { ws = new WebSocket(CFG.ws_url); } catch (e) {
    FEED.state = "error"; FEED.error = "not a WebSocket address"; showFeed(); return;
  }
  ws.binaryType = "arraybuffer";
  FEED.ws = ws;
  FEED.state = "connecting";
  showFeed();
  ws.onopen = function () { FEED.state = "connected"; FEED.error = ""; FEED.partial = ""; FEED.retryMs = 5000; showFeed(); };
  ws.onmessage = function (e) {
    var text = typeof e.data === "string" ? e.data : new TextDecoder().decode(new Uint8Array(e.data));
    var now = Date.now(), lines = (FEED.partial + text).split(/\r?\n/), last = lines.pop();
    FEED.lastMs = now;
    // A bridge from a TCP feed may split a sentence between messages: keep an unfinished one for the next.
    // (A server that sends one sentence a message, with no newline, has its last line finished.)
    if (/![A-Z]{2}VD[MO],[^*]*\*[0-9A-Fa-f]{2}/.test(last)) { lines.push(last); last = ""; }
    FEED.partial = last.length < 1000 ? last : "";
    lines.forEach(function (l) {
      if (!l) return;
      var r = AIS.parseLine(l, now);
      if (r) AIS.update(r, now);
    });
  };
  ws.onerror = function () { FEED.error = "can't connect"; };
  ws.onclose = function () {
    FEED.ws = null;
    FEED.state = "error";
    if (!FEED.error) FEED.error = "disconnected";
    showFeed();
    FEED.timer = setTimeout(feedConnect, FEED.retryMs);
    FEED.retryMs = Math.min(FEED.retryMs * 2, 60000);
  };
}

// ---- AISHub (data.aishub.net, for stations that share their data) ----
// Polled for the vessels within HUB_BOX_NM of the centre heard in the last 10 minutes. AISHub answers
// once a minute at most ("Too frequent requests!" otherwise), so a little over that.
var HUB_EVERY_MS = 65000, HUB_BOX_NM = 10;
var HUB = { state: "off", error: "", timer: null, gen: 0, lastFetch: 0, lastOk: 0, count: 0 };

function hubUrl() {
  var dlat = HUB_BOX_NM / 60, dlon = HUB_BOX_NM / (60 * Math.max(Math.cos(CFG.center_lat * Math.PI / 180), 0.05));
  var f = function (x) { return x.toFixed(4); };
  return "https://data.aishub.net/ws.php?username=" + encodeURIComponent(CFG.aishub_key) +
    "&format=0&output=json&compress=0&interval=10" +
    "&latmin=" + f(Math.max(CFG.center_lat - dlat, -90)) + "&latmax=" + f(Math.min(CFG.center_lat + dlat, 90)) +
    "&lonmin=" + f(Math.max(CFG.center_lon - dlon, -180)) + "&lonmax=" + f(Math.min(CFG.center_lon + dlon, 180));
}

function hubFetch() {
  var gen = HUB.gen;
  HUB.lastFetch = Date.now();
  getText(hubUrl()).then(JSON.parse).then(function (j) {
    if (gen !== HUB.gen) return;
    var head = j && j[0];
    if (!head || head.ERROR) throw new Error(head && head.ERROR_MESSAGE ? head.ERROR_MESSAGE : "no answer");
    var now = Date.now(), list = j[1] || [];
    list.forEach(function (rec) { var r = AIS.fromAishub(rec); if (r) AIS.update(r, now); });
    HUB.state = "ok"; HUB.error = ""; HUB.lastOk = now; HUB.count = list.length;
  }).catch(function (e) {
    if (gen !== HUB.gen) return;
    HUB.state = "error"; HUB.error = e.message || "failed";
  }).then(function () {
    if (gen !== HUB.gen) return;
    showFeed();
    refresh();
    HUB.timer = setTimeout(hubFetch, HUB_EVERY_MS);
  });
}

// Start (again) with the current key and centre, no sooner than AISHub allows.
function hubRestart() {
  clearTimeout(HUB.timer);
  HUB.gen++;
  if (!CFG.aishub_key) { HUB.state = "off"; showFeed(); return; }
  if (HUB.state === "off") HUB.state = "connecting";
  HUB.timer = setTimeout(hubFetch, Math.max(0, HUB.lastFetch + HUB_EVERY_MS - Date.now()));
  showFeed();
}

// ---- The sources' status tiles, at the foot of the vessel list ----
// Each shows its data's age; green while it's as fresh as that source ever is, orange when it's late,
// red when it's old (or the source has failed and has nothing). Grey while it's first loading.
var SRC_ICON = {
  ais: '<path d="M12 11v10M8 21h8"/><circle cx="12" cy="9" r="2"/><path d="M8 5a6 6 0 0 0 0 8M16 5a6 6 0 0 1 0 8M5 2a10 10 0 0 0 0 14M19 2a10 10 0 0 1 0 14"/>',
  hub: '<path d="M7 18h10a4 4 0 0 0 .6-7.95A6 6 0 0 0 6.2 9.1 4.5 4.5 0 0 0 7 18z"/>',
  tide: '<path d="M2 9c2.5-3 4.5-3 7 0s4.5 3 7 0 4.5-3 6 -1M2 16c2.5-3 4.5-3 7 0s4.5 3 7 0 4.5-3 6-1"/>',
  buoy: '<path d="M12 2v4M9 6h6l2 9H7zM4 19c2.5-2 5-2 8 0s5.5 2 8 0"/>',
  wind: '<path d="M3 8h11a3 3 0 1 0-3-3M3 12h16a3 3 0 1 1-3 3M3 16h8"/>',
  wx: '<path d="M10 14.5V4a2 2 0 1 1 4 0v10.5a4 4 0 1 1-4 0z"/><path d="M12 9v7"/>',
  fc: '<path d="M6 2h9l4 4v16H6z"/><path d="M14 2v5h5M9 12h7M9 16h7"/>',
  adsb: '<path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/>'
};
function shortAge(s) {
  if (s < 60) return Math.max(0, Math.round(s)) + "s";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}
function srcTile(icon, age, okS, lateS, failed) {
  var cls = age === null ? (failed ? "old" : "") : age < okS ? "ok" : age < lateS ? "late" : "old";
  if (failed && cls === "ok") cls = "late"; // has data, but the last asks failed
  return '<div class="src ' + cls + '" data-src="' + icon + '"><svg viewBox="0 0 24 24">' + SRC_ICON[icon] + "</svg><span>" +
    (age === null ? (failed ? "!" : "…") : shortAge(age)) + "</span></div>";
}
function showFeed() {
  var now = Date.now(), s = now / 1000, P = PANEL, got = P.got || {}, err = P.errors || {}, html = "";
  var since = function (t) { return t ? Math.max(0, s - t) : null; };
  if (CFG.ws_url) { // the local feed: a line a few seconds apart; red, too, while it's disconnected
    var down = FEED.state === "error";
    html += srcTile("ais", since(FEED.lastMs / 1000), 60, 300, down);
  }
  if (CFG.aishub_key) // asked every 65 s
    html += srcTile("hub", since(HUB.lastOk / 1000), 150, 330, HUB.state === "error");
  if (CFG.tide_station) // predictions, fetched every 6 hours
    html += srcTile("tide", since(got.tide), 7 * 3600, 24 * 3600, !!err.tide);
  if (CFG.wx_buoy) { // NDBC posts each hour's reports 20 to 50 minutes on
    var b = P.buoy;
    html += srcTile("buoy", since(b && b.latest), 75 * 60, 3 * 3600, !!err.buoy);
  }
  if (CFG.wx_wind) // 6-minute data
    html += srcTile("wind", since(P.wind && P.wind.when), 15 * 60, 30 * 60, !!err.wind);
  if (haveCentre() || CFG.wx_obs) // hourly observations
    html += srcTile("wx", since(P.obs && P.obs.when), 90 * 60, 3 * 3600, !!err.obs);
  if (CFG.wx_zone) // fetched every 30 minutes
    html += srcTile("fc", since(got.forecast), 60 * 60, 3 * 3600, !!err.forecast);
  if (CFG.adsb) // asked every 5 s
    html += srcTile("adsb", since(ADSB.lastOk / 1000), 15, 60, ADSB.state === "error");
  if (html !== FEED.tiles) { $("feeds").innerHTML = html; FEED.tiles = html; }
}

// ---- The vessel list (as the web page's AIS Data tab) ----
function nmFrom(lat, lon) {
  if (lat === undefined) return Infinity;
  var r = Math.PI / 180, dlat = (lat - CFG.center_lat) * r, dlon = (lon - CFG.center_lon) * r;
  var a = Math.pow(Math.sin(dlat / 2), 2) + Math.cos(CFG.center_lat * r) * Math.cos(lat * r) * Math.pow(Math.sin(dlon / 2), 2);
  return 2 * 3440.065 * Math.asin(Math.sqrt(a));
}

// ---- The vessel list: a line each, flag, type, name, speed and distance ----
// A white pictogram for the type on the map's colour for it (SAR aircraft and AIS-SART/MOB/EPIRB their own).
// Side views, bow to the right, white on the type's colour. Even-odd fill cuts the windows.
var TYPE_ICON = {
  // Container ship: long hull, raked bow, containers stacked high, bridge tower aft.
  cargo: '<path d="M1 14h22l-2.6 5H3.2z"/><path d="M2.2 4.5h3.6v1.4H2.2zM2.8 5.9h2.4V14H2.8z"/>' +
         '<path d="M6.6 10h4v3.6h-4zM11.2 10h4v3.6h-4zM15.8 10h4v3.6h-4zM6.6 6.2h4v3.3h-4zM11.2 6.2h4v3.3h-4zM15.8 7.8h4v1.7h-4z"/>',
  // Tanker: deep hull, flat deck with a pipe run and manifold mast, small bridge and funnel aft.
  tanker: '<path d="M1 11.5h22l-2.2 7.5H3z"/><path d="M2.2 6h4v5.5h-4zM3 3.8h1.6V6H3z"/><path d="M7.5 9.8h13.5v1.2H7.5zM13.4 7h1.2v2.8h-1.2z"/>',
  // Ferry: high boxy superstructure the length of the ship, rows of windows, a funnel.
  passenger: '<path d="M1.5 14h21l-2.4 5H3.8z"/>' +
    '<path fill-rule="evenodd" d="M3 9.2h16.5l2 4.8H3zM5 10.6h2v1.6H5zM8.2 10.6h2v1.6H8.2zM11.4 10.6h2v1.6h-2zM14.6 10.6h2v1.6h-2z"/>' +
    '<path fill-rule="evenodd" d="M5 5.6h12.5l1.4 3.6H5zM7 6.8h1.8v1.3H7zM10 6.8h1.8v1.3H10zM13 6.8h1.8v1.3H13z"/><path d="M9.5 2.4h2.8v3.2H9.5z"/>',
  // Sloop: a tall mast, mainsail and jib, a short hull.
  sailing: '<path d="M11.2 1.5h1.3v13.2h-1.3zM10.4 3L4 13.8h6.4zM13.3 4l6.9 9.8h-6.9z"/><path d="M3 15.2h18.5l-3 4H6.2z"/>',
  // Motor yacht, bow up as it planes: sleek hull, swept cabin and windscreen.
  pleasure: '<g transform="rotate(-10 12 15)"><path d="M1.5 14h21.5l-3.5 4.5H4z"/><path fill-rule="evenodd" d="M5 14l1.5-3.6h7.5l4.5 3.6zM8 11.4h4.5l2.3 1.8H8z"/></g>',
  // Trawler: wheelhouse forward, a mast with outrigger booms, gallows aft.
  fishing: '<path d="M2 13.5h19.5l1.5-2-1.5 7.5H4.5z"/><path fill-rule="evenodd" d="M14 8.5h5v5h-5zM15.2 9.6h2.6v1.6h-2.6z"/>' +
           '<path d="M9.8 2.5h1.3v11H9.8zM3.5 10h1.2v3.5H3.5z"/><path d="M10.4 3.5L3 9M10.4 3.5L18 2.2" fill="none" stroke="#fff" stroke-width="1.2"/>',
  // Tug: short and high, a big wheelhouse with wide windows, low towing deck aft, fendered bow.
  tug: '<path d="M4 13.5h15c2 0 3.5.6 3.5 2l-1.8 3.5H7z"/><path d="M8.5 9h9.5v4.5H8.5z"/>' +
       '<path fill-rule="evenodd" d="M10 4.8h7v4.2h-7zM11 5.8h2.2v1.8H11zM13.8 5.8h2.2v1.8h-2.2z"/><path d="M11.5 2.2h2v2.6h-2zM5 10.8h1.2v2.7H5z"/>',
  // Fast ferry / catamaran, bow up, spray lines astern.
  hsc: '<g transform="rotate(-5 13 14)"><path fill-rule="evenodd" d="M6 8.5h10.5l5.5 4.5H5zM8 9.8h2.4v1.6H8zM11.2 9.8h2.4v1.6h-2.4zM14.4 9.8h2.2l1.8 1.6h-4z"/>' +
       '<path d="M4 13.5h19l-2.2 2.5H5.2zM5.5 16h5.5l-.8 2.8H6.2zM15.5 16h5.5l-.8 2.8h-4z"/></g>' +
       '<path d="M1 10.5h3M.8 13.5h2.4M1 16.5h3" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>',
  // Pilot, port tender, law enforcement: a patrol boat with a radar mast and light.
  service: '<path d="M1.5 14h21l-3 4.5H4z"/><path fill-rule="evenodd" d="M8 9.5h8.5l2.5 4.5H7zM9.3 10.6h2.2v1.6H9.3zM12.3 10.6h2.2v1.6h-2.2z"/>' +
           '<path d="M11.4 5h1.2v4.5h-1.2zM8.8 6h6.4v1H8.8zM10.9 3h2.2v1.9h-2.2z"/><path d="M3 12.2h2.6v1.8H3z"/>',
  // Search and rescue: a lifebuoy.
  sar: '<path fill-rule="evenodd" d="M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18zm0 4.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z"/>' +
       '<path d="M10.6 3.1h2.8v4.6h-2.8zM10.6 16.3h2.8v4.6h-2.8zM3.1 10.6h4.6v2.8H3.1zM16.3 10.6h4.6v2.8h-4.6z" fill="#000" fill-opacity=".35"/>',
  // Warship: sharp raked hull, stepped grey superstructure, a gun turret forward with its barrel.
  military: '<path d="M1 14h22.5l-4.5 4.5H3z"/><path d="M6 10.5h8v3.5H6zM8 7.5h4.5v3H8zM10 3h1v4.5h-1zM8.6 4.6h3.8v.9H8.6z"/>' +
            '<path d="M15.5 11.6h3.2l.8 2.4h-4.8z"/><path d="M18.5 12.2l4-1.4" fill="none" stroke="#fff" stroke-width="1.1"/>',
  // Dredger / diving / other working vessels: a crane on deck.
  work: '<path d="M1.5 14h21l-2.5 4.5H4z"/><path d="M3 9h5v5H3z"/><path d="M11 14V6.5M11 6.5l9.5 3M20.5 9.5v3" fill="none" stroke="#fff" stroke-width="1.5"/><path d="M9.6 12.5h2.8V14H9.6z"/>',
  aircraft: '<path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/>',
  beacon: '<circle cx="12" cy="12" r="8" fill="none" stroke="#fff" stroke-width="2.4"/><path d="M6.3 6.3l11.4 11.4M17.7 6.3L6.3 17.7" fill="none" stroke="#fff" stroke-width="2.4"/>',
  // Unknown: a plain small boat.
  other: '<path d="M2 14h20l-3.5 4.5H5.5z"/><path d="M8 14V10h6.5l1.5 4z"/>'
};
function typeIcon(v) {
  var t = v.ship_type || 0;
  if (isBeacon(v)) return ["beacon", "#d42020"];
  if (isAircraft(v)) return ["aircraft", SAR_COLOR];
  var k = t >= 70 && t <= 79 ? "cargo" : t >= 80 && t <= 89 ? "tanker" : t >= 60 && t <= 69 ? "passenger" : t === 36 ? "sailing" :
          t === 37 ? "pleasure" : t === 30 ? "fishing" : t === 31 || t === 32 || t === 52 ? "tug" : t >= 40 && t <= 49 ? "hsc" :
          t === 51 ? "sar" : t === 35 ? "military" : t === 33 || t === 34 ? "work" : t >= 50 && t <= 59 ? "service" : "other";
  return [k, shipColor(t)];
}
// Flags from flagcdn.com, as mapbuilder/make_flags.py takes them for the display's card; none for an unknown MID.
// The list is rebuilt every 2 s: an image that failed (no such flag or logo) is remembered, not asked for again.
var IMG_MISSING = {};
function imgMissing(el) { IMG_MISSING[el.getAttribute("src")] = true; el.style.visibility = "hidden"; }
function flagImg(v) {
  var src = v.flag ? "https://flagcdn.com/32x24/" + encodeURIComponent(v.flag) + ".png" : "";
  return src && !IMG_MISSING[src] ? '<img class="fl" src="' + src + '" alt="" onerror="imgMissing(this)">' : '<span class="fl"></span>';
}
function vesselRow(v) {
  var ic = typeIcon(v);
  return '<div class="v">' + flagImg(v) + '<span class="ty" style="background:' + ic[1] + '" title="' + esc(v.type || "") + '">' +
    '<svg viewBox="0 0 24 24">' + TYPE_ICON[ic[0]] + "</svg></span><b>" + esc(v.name || v.mmsi) + '</b><span class="kn">' +
    (v.sog >= 0.5 ? v.sog.toFixed(v.sog < 100 ? 1 : 0) + " kn" : "") + '</span><span class="nm">' + (isFinite(v.nm) ? v.nm.toFixed(v.nm < 10 ? 2 : 1) + " nm" : "—") + "</span></div>";
}

// Every name in one size, the one that fits AIS's longest (20 characters) in the name column: 20 of
// the average capital, measured in the list's own font. A name of unusually wide letters (WWW...) that
// still doesn't fit is taken down a little more on its own, so none is ever cut off.
var NAME_FIT = { col: 0, px: 20 };
function fitNames() {
  var names = $("vessel_list").querySelectorAll(".v b"), ship = $("vessel_list").querySelector(".v:not(.ac) b");
  if (!names.length) return;
  var col = ship ? ship.clientWidth : 0; // an aircraft's name column is narrower (its altitude has one)
  if (col && col !== NAME_FIT.col) {
    var cs = getComputedStyle(ship), g = document.createElement("canvas").getContext("2d");
    g.font = "bold 100px " + cs.fontFamily;
    var perChar = g.measureText("ABCDEFGHIJKLMNOPQRSTUVWXYZ").width / 26 / 100; // in ems
    NAME_FIT.col = col;
    NAME_FIT.px = Math.max(10, Math.min(20, Math.floor(col / (20 * perChar) * 10) / 10));
    document.getElementById("name_fit").textContent = ".v b { font-size:" + NAME_FIT.px + "px; }";
  }
  for (var i = 0; i < names.length; i++) {
    var b = names[i];
    b.style.fontSize = "";
    if (b.scrollWidth > b.clientWidth) b.style.fontSize = Math.floor(NAME_FIT.px * b.clientWidth / b.scrollWidth * 10) / 10 + "px";
  }
}

// ---- Aircraft in the list: top-view pictograms by kind (adsb_kind_t), on blue, or red in an emergency ----
var AC_ICON = {
  jet: TYPE_ICON.aircraft,
  light: '<path d="M11 3h2v4.5h8.5v3H13v5.8l3 1.4V20H8v-2.3l3-1.4v-5.8H2.5v-3H11z"/>',
  fast: '<path d="M12 2l2 6 7.5 8.5V19L14 17v2l2 1.5V22h-8v-1.5l2-1.5v-2l-7.5 2v-2.5L10 8z"/>',
  rotor: '<circle cx="12" cy="11" r="3.6"/><path d="M11 13h2v8h-2zM8.5 20h7v1.6h-7z"/><path d="M4 3l16 16M20 3L4 19" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/>',
  glider: '<path d="M11.2 4h1.6v6h10.2v1.6H12.8V18l2.6 1.2V21H8.6v-1.8l2.6-1.2v-6.4H1V10h10.2z"/>',
  balloon: '<path d="M12 2a7 7 0 0 1 7 7c0 3.5-3 6-5 7.5h-4C8 15 5 12.5 5 9a7 7 0 0 1 7-7z"/><path d="M9.5 18h5v3.5h-5z"/>',
  parachute: '<path d="M2 11a10 8 0 0 1 20 0z"/><path d="M2.5 11l9.5 8M21.5 11L12 19M12 11v8" fill="none" stroke="#fff" stroke-width="1.3"/><circle cx="12" cy="20" r="2"/>',
  uav: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" fill="none" stroke="#fff" stroke-width="2.2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/>' +
       '<circle cx="6" cy="6" r="3.2"/><circle cx="18" cy="6" r="3.2"/><circle cx="6" cy="18" r="3.2"/><circle cx="18" cy="18" r="3.2"/>'
};
function acIcon(kind) {
  return kind === 1 ? "light" : kind === 6 ? "fast" : kind === 7 ? "rotor" : kind === 8 || kind === 11 ? "glider" :
         kind === 9 ? "balloon" : kind === 10 ? "parachute" : kind === 12 ? "uav" : "jet";
}
function thousands(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ","); }
// An airline's logo by the ICAO designator its callsign starts with (UAL452: United), from the
// Jxck-S/airline-logos collection (FlightAware's); none for a registration (N911HC) or an unknown one.
var LOGO_URL = "https://cdn.jsdelivr.net/gh/Jxck-S/airline-logos@main/flightaware_logos/";
function airlineLogo(a) {
  var m = /^([A-Z]{3})[0-9]/.exec(a.flight || "");
  var src = m ? LOGO_URL + m[1] + ".png" : "";
  return '<span class="lg">' + (src && !IMG_MISSING[src] ? '<img src="' + src + '" alt="" onerror="imgMissing(this); this.parentNode.style.visibility=\'hidden\'">' : "") + "</span>";
}
// "→DEN" after the callsign once its route is known.
function destTag(a) {
  var r = CFG.adsblol_key ? routeOf(a) : null;
  return r && r.to.code ? '<span class="dst"> →' + esc(r.to.code) + "</span>" : "";
}
function aircraftRow(a) {
  var c = icaoCountry(a.hex);
  return '<div class="v ac">' + flagImg({ flag: c ? c.cc : "" }) + '<span class="ty" style="background:' + (a.emergency ? ADSB_EMERG_COLOR : ADSB_COLOR) + '">' +
    '<svg viewBox="0 0 24 24">' + AC_ICON[acIcon(a.kind)] + "</svg></span>" + airlineLogo(a) + "<b>" + esc(a.flight || a.reg || a.hex.toUpperCase()) + destTag(a) + "</b>" +
    '<span class="alt">' + (a.ground ? "GND" : a.alt_ft !== undefined ? thousands(a.alt_ft) + " ft" : "") + '</span><span class="kn">' +
    (a.gs_kn >= 0.5 ? Math.round(a.gs_kn) + " kn" : "") + '</span><span class="nm">' + (isFinite(a.nm) ? a.nm.toFixed(a.nm < 10 ? 2 : 1) + " nm" : "—") + "</span></div>";
}
// Inside the map's view (not merely near it): only those go in the list.
function inView(lat, lon) {
  var p = mapProject(lat, lon);
  return p[0] >= 0 && p[1] >= 0 && p[0] <= MAP.w && p[1] <= MAP.h;
}

// ---- Picking from the list: short OK on the map starts it, ▲ ▼ move, OK shows the details in the
// row, Back or ◀ ends it. The picked one gets a ring on the map, which centres on it and follows. ----
var PICK = { on: false, key: "", idx: 0, open: false, saved: null, idle: null, rows: [], target: null };
var PICK_IDLE_MS = 2 * 60000; // left alone this long, it goes back to the map as it was
var NAV_STATUS = ["Under way (engine)", "At anchor", "Not under command", "Restricted manoeuvrability", "Constrained by draught",
  "Moored", "Aground", "Fishing", "Under way (sailing)", "Reserved", "Reserved", "Towing astern", "Pushing / towing", "Reserved",
  "AIS-SART", "Not defined"];
var AC_CATEGORY = { A1: "Light", A2: "Small", A3: "Large", A4: "Large (B757)", A5: "Heavy", A6: "High performance", A7: "Rotorcraft",
  B1: "Glider", B2: "Lighter than air", B3: "Parachutist", B4: "Ultralight", B6: "Drone", B7: "Space vehicle" };
// An emergency: an aircraft squawking 7500 / 7600 / 7700 (or broadcasting an emergency); an active
// AIS-SART, MOB or EPIRB, a vessel whose status is "AIS-SART active", or one that sent a MAYDAY in the
// last hour. They go first in the list, in red, with their details open.
function isEmergency(v) { return alertLevel(v) === 2; }
function warningText(v) { return v.panpan ? "PAN PAN: " + v.panpan : "Aground"; }
var SQUAWK_MEANS = { "7500": "Hijack", "7600": "Radio failure", "7700": "Emergency" };
var ADSB_EMERG_MEANS = { general: "Emergency", nordo: "Radio failure", unlawful: "Unlawful interference", downed: "Aircraft down" };
function emergencyText(v) {
  if (!v.mmsi) return (SQUAWK_MEANS[v.squawk] || ADSB_EMERG_MEANS[v.emergencyKind] || "Emergency") + (v.squawk ? " · squawk " + v.squawk : "");
  if (v.distress) return "MAYDAY: " + v.distress;
  if (isBeacon(v)) { var p = Math.floor(v.mmsi / 1e6); return (p === 970 ? "AIS-SART" : p === 972 ? "MOB" : "EPIRB") + " active"; }
  return "AIS-SART active";
}
function rowKey(v) { return v.mmsi ? "v" + v.mmsi : "a" + v.hex; }
function pickStart() {
  PICK.on = true; PICK.open = false; PICK.idx = 0; PICK.key = "";
  PICK.saved = { cx: MAP.cx, cy: MAP.cy };
  pickTouch();
  refresh();
}
function pickEnd() {
  if (!PICK.on) return;
  PICK.on = false; PICK.open = false; PICK.target = null; MAP.sel = null;
  clearTimeout(PICK.idle);
  if (PICK.saved) { MAP.cx = PICK.saved.cx; MAP.cy = PICK.saved.cy; mapView(); }
  $("vessel_list").scrollTop = 0;
  showKeys();
  refresh();
}
function pickTouch() { clearTimeout(PICK.idle); PICK.idle = setTimeout(pickEnd, PICK_IDLE_MS); showKeys(); }
function pickMove(d) {
  if (!PICK.rows.length) return;
  PICK.idx = Math.max(0, Math.min(PICK.rows.length - 1, PICK.idx + d));
  PICK.key = rowKey(PICK.rows[PICK.idx]);
  PICK.open = false;
  refresh();
}
// The map in the middle of the picked one: on each refresh and, for an aircraft, each redraw.
function pickFollow() {
  if (!PICK.on || !PICK.target) return;
  var t = PICK.target;
  if (t.mmsi === undefined) { // an aircraft: its newest estimated position
    for (var i = 0; i < MAP.aircraft.length; i++) if (MAP.aircraft[i].hex === t.hex) { t = MAP.aircraft[i]; break; }
  }
  if (t.lat === undefined) return;
  var p = mercator(t.lat, t.lon);
  if (Math.abs(p[0] - MAP.cx) < 1 && Math.abs(p[1] - MAP.cy) < 1) return;
  MAP.cx = p[0]; MAP.cy = p[1];
  mapView();
}
function showKeys() {
  $("keys").textContent = PICK.on ? "▲ ▼ pick · OK " + (PICK.open ? "hide" : "details") + " · ◀ or Back to the map · CH + / − zoom"
                                  : "◀ ▲ ▼ ▶ move · CH + / − zoom · ▶❚❚ back to centre · OK pick · hold OK settings";
}
function bearingFrom(lat, lon) {
  var r = Math.PI / 180, y = Math.sin((lon - CFG.center_lon) * r) * Math.cos(lat * r),
      x = Math.cos(CFG.center_lat * r) * Math.sin(lat * r) - Math.sin(CFG.center_lat * r) * Math.cos(lat * r) * Math.cos((lon - CFG.center_lon) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
}
function deg3(d) { var n = Math.round(d) % 360; return (n < 10 ? "00" : n < 100 ? "0" : "") + n + "°"; }
function agoShort(s) { return s < 90 ? Math.round(s) + " s ago" : s < 5400 ? Math.round(s / 60) + " min ago" : Math.round(s / 3600) + " h ago"; }
// The expanded row's lines.
function details(v) {
  var L = [], at = isFinite(v.nm) && v.lat !== undefined ? v.nm.toFixed(2) + " nm at " + deg3(bearingFrom(v.lat, v.lon)) + " from the centre" : "";
  var lv = alertLevel(v);
  if (lv) L.push("⚠ " + (lv === 2 ? emergencyText(v) : warningText(v)));
  if (v.mmsi) {
    L.push([v.type || "", v.class && v.class !== "?" ? "Class " + v.class : ""].filter(Boolean).join(" · "));
    L.push(["MMSI " + v.mmsi, v.imo ? "IMO " + v.imo : "", v.callsign ? "Call sign " + v.callsign : ""].filter(Boolean).join(" · "));
    if (v.country) L.push(v.country);
    // Size: length (bow to stern), beam and draught, in feet (AIS gives metres).
    var mft = function (m) { return Math.round(m * 3.28084) + " ft"; };
    var len = v.dim ? v.dim[0] + v.dim[1] : 0, beam = v.dim ? v.dim[2] + v.dim[3] : 0;
    L.push(len || beam || v.draught ? [len ? "Length " + mft(len) : "", beam ? "beam " + mft(beam) : "",
                                       v.draught ? "draught " + mft(v.draught) : ""].filter(Boolean).join(" · ")
                                    : "Size not given");
    if (v.destination) L.push("Bound for " + v.destination);
    if (v.nav_status !== undefined && v.nav_status !== 15) L.push(NAV_STATUS[v.nav_status] || "");
    L.push([v.sog !== undefined ? v.sog.toFixed(1) + " kn" : "", v.cog !== undefined ? "course " + deg3(v.cog) : "",
            v.heading !== undefined ? "heading " + deg3(v.heading) : ""].filter(Boolean).join(" · "));
    L.push(at);
    L.push("Heard " + agoShort(v.age_s) + " · " + (v.via_ws && v.via_hub ? "WebSocket and AISHub" : v.via_hub ? "AISHub" : "WebSocket"));
  } else {
    var c = icaoCountry(v.hex);
    L.push([v.type, AC_CATEGORY[v.category] || ""].filter(Boolean).join(" · "));
    L.push([v.reg ? "Registration " + v.reg : "", "ICAO " + v.hex.toUpperCase()].filter(Boolean).join(" · "));
    if (c) L.push(c.name);
    if (CFG.adsblol_key && routeCallsign(v)) {
      var rt = routeOf(v);
      if (rt) L.push([rt.from].concat(rt.via, [rt.to]).map(function (p) { return p.code; }).join(" → ") + " · " +
                     [rt.from].concat(rt.via, [rt.to]).map(function (p) { return p.name || p.code; }).join(" → "));
      else L.push(ROUTES.error ? "Route: " + ROUTES.error : rt === null ? "Route not known" : "Route: looking it up…");
    }
    L.push([v.ground ? "On the ground" : v.alt_ft !== undefined ? thousands(v.alt_ft) + " ft" : "",
            v.vrate ? (v.vrate > 0 ? "climbing " : "descending ") + thousands(Math.abs(v.vrate)) + " ft/min" : ""].filter(Boolean).join(" · "));
    L.push([v.gs_kn !== undefined ? Math.round(v.gs_kn) + " kn" : "", v.track !== undefined ? "track " + deg3(v.track) : ""].filter(Boolean).join(" · "));
    if (v.squawk && !v.emergency) L.push("Squawk " + v.squawk);
    L.push(at);
    L.push("Position " + agoShort(v.age_s) + " · adsb.fi");
  }
  return '<div class="det' + (lv === 2 ? " emerg" : lv ? " warn" : "") + '">' + L.filter(Boolean).map(function (l) { return "<div>" + esc(l) + "</div>"; }).join("") + "</div>";
}

function refresh() {
  var now = Date.now(), all = AIS.list(now);
  MAP.vessels = all;
  MAP.met = AIS.metList(now);
  MAP.aircraft = CFG.adsb ? adsbList(now) : [];
  mapRedraw();
  var list = all.filter(function (v) { return v.age_s < 600 && !isAton(v); }); // buoys and beacons are on the chart only
  var planes = MAP.aircraft.filter(function (a) { return a.emergency || inView(a.lat, a.lon); }); // an emergency even out of view
  list = list.concat(planes);
  list.forEach(function (v) { v.nm = nmFrom(v.lat, v.lon); });
  list.forEach(function (v) { v.emerg = isEmergency(v); });
  list.sort(function (a, b) { return (b.emerg - a.emerg) || (a.nm - b.nm); }); // emergencies first, then the nearest
  var ships = list.length - planes.length;
  $("vessel_count").textContent = (ships ? "(" + ships + ")" : "") + (planes.length ? " · Aircraft (" + planes.length + ")" : "");
  list = list.slice(0, 100);
  // The picked one, found again by who it is (the order changes as they move); if it's gone, the one now in its place.
  if (PICK.on) {
    var i = -1;
    for (var j = 0; j < list.length; j++) if (rowKey(list[j]) === PICK.key) { i = j; break; }
    if (i < 0) { i = Math.min(PICK.idx, list.length - 1); PICK.open = false; }
    PICK.idx = Math.max(i, 0);
    PICK.key = list.length ? rowKey(list[PICK.idx]) : "";
    PICK.target = list[PICK.idx] || null;
    MAP.sel = PICK.key;
  }
  PICK.rows = list;
  $("vessel_list").innerHTML = list.length ? list.map(function (v, n) {
    var html = v.mmsi ? vesselRow(v) : aircraftRow(v), picked = PICK.on && n === PICK.idx;
    var open = v.emerg || (picked && PICK.open); // an emergency's details are always open
    return html.replace('<div class="v', '<div class="v' + (picked ? " sel" : "") + (v.emerg ? " emerg" : alertLevel(v) ? " warn" : "") + (open ? " open" : "")) + (open ? details(v) : "");
  }).join("") : '<div class="hint">' + (CFG.ws_url || CFG.aishub_key ? "None heard yet." : "No AIS source: hold OK for settings.") + "</div>";
  fitNames();
  if (PICK.on) { // keep the picked row in sight, with a row of the list above it where there is one
    var row = $("vessel_list").querySelector(".v.sel"), box = $("vessel_list");
    if (row) {
      var det = row.nextElementSibling && row.nextElementSibling.className === "det" ? row.nextElementSibling : null;
      var top = row.offsetTop, bottom = det ? det.offsetTop + det.offsetHeight : top + row.offsetHeight;
      if (top < box.scrollTop + 40) box.scrollTop = Math.max(0, top - 40);
      else if (bottom > box.scrollTop + box.clientHeight - 40) box.scrollTop = bottom - box.clientHeight + 40;
    }
    pickFollow();
  }
  showFeed();
}

// ---- The left panel's placeholder when nothing is set ----
function showLeftEmpty() { $("left_empty").hidden = !!(CFG.tide_station || CFG.wx_buoy || CFG.wx_zone || CFG.wx_obs || CFG.wx_wind || CFG.center_lat || CFG.center_lon); }

// ---- Settings ----
var FIELDS = ["ws_url", "aishub_key", "center_lat", "center_lon", "tide_station", "wx_zone", "wx_buoy", "wx_obs", "wx_wind", "adsblol_key", "tile_url"];
var FILTER_FIELDS = ["label_name", "label_speed", "min_len_ft", "min_speed_kn", "mode", "order", "include_unknown"];
var settingsFocus = 0;

function focusables() {
  return Array.prototype.slice.call(document.querySelectorAll("#settings input, #settings select, #settings button"));
}
function setFocus(i) {
  var f = focusables();
  settingsFocus = Math.max(0, Math.min(i, f.length - 1));
  f.forEach(function (e) { (e.type === "checkbox" ? e.parentNode : e).classList.remove("focus"); });
  var e = f[settingsFocus];
  (e.type === "checkbox" ? e.parentNode : e).classList.add("focus");
  e.focus();
  e.scrollIntoView && e.scrollIntoView(false);
}

function openSettings() {
  FIELDS.forEach(function (k) { $("s_" + k).value = CFG[k] === 0 && /center/.test(k) ? "" : CFG[k]; });
  $("s_seamarks").checked = CFG.seamarks;
  $("s_adsb").checked = CFG.adsb;
  FILTER_FIELDS.forEach(function (k) {
    var e = $("s_" + k);
    if (e.type === "checkbox") e.checked = CFG.filter[k]; else e.value = CFG.filter[k];
  });
  $("s_msg").textContent = "";
  $("settings").hidden = false;
  setFocus(0);
}
function closeSettings() {
  $("settings").hidden = true;
  if (document.activeElement) document.activeElement.blur();
}

function saveFromForm() {
  var lat = parseFloat($("s_center_lat").value), lon = parseFloat($("s_center_lon").value);
  if ($("s_center_lat").value.trim() && !(lat >= -90 && lat <= 90)) return msg("The latitude should be between -90 and 90.", true);
  if ($("s_center_lon").value.trim() && !(lon >= -180 && lon <= 180)) return msg("The longitude should be between -180 and 180.", true);
  var url = $("s_ws_url").value.trim(), key = $("s_aishub_key").value.trim();
  if (url && !/^wss?:\/\//i.test(url)) return msg("The AIS server's address starts ws:// or wss://.", true);
  var obs = $("s_wx_obs").value.trim().toUpperCase();
  if (obs && !/^[A-Z0-9]{3,7}$/.test(obs)) return msg("A weather station's ID is letters and digits, such as KBFI. Leave it blank for the nearest.", true);
  var wind = $("s_wx_wind").value.trim();
  if (wind && !/^\d{7}$/.test(wind)) return msg("A wind station's ID is NOAA's 7 digits, such as 8639348. Leave it blank to go without.", true);
  var old = JSON.stringify(CFG);
  CFG.ws_url = url;
  CFG.aishub_key = key;
  CFG.center_lat = isFinite(lat) ? lat : 0;
  CFG.center_lon = isFinite(lon) ? lon : 0;
  CFG.tide_station = $("s_tide_station").value.trim();
  CFG.wx_zone = $("s_wx_zone").value.trim().toUpperCase();
  CFG.wx_buoy = $("s_wx_buoy").value.trim().toUpperCase();
  CFG.wx_obs = obs;
  CFG.wx_wind = wind;
  CFG.tile_url = $("s_tile_url").value.trim() || DEFAULTS.tile_url;
  CFG.seamarks = $("s_seamarks").checked;
  CFG.adsb = $("s_adsb").checked;
  CFG.adsblol_key = $("s_adsblol_key").value.trim();
  FILTER_FIELDS.forEach(function (k) {
    var e = $("s_" + k);
    CFG.filter[k] = e.type === "checkbox" ? e.checked : e.classList.contains("stepper") ? parseInt(e.value, 10) || 0 : e.value;
  });
  var before = JSON.parse(old);
  saveSettings();
  if (before.ws_url !== CFG.ws_url) feedConnect();
  if (before.center_lat !== CFG.center_lat || before.center_lon !== CFG.center_lon) mapCentre();
  if (before.aishub_key !== CFG.aishub_key || before.center_lat !== CFG.center_lat || before.center_lon !== CFG.center_lon) hubRestart();
  if (before.tide_station !== CFG.tide_station || before.wx_zone !== CFG.wx_zone || before.wx_buoy !== CFG.wx_buoy || before.wx_obs !== CFG.wx_obs || before.wx_wind !== CFG.wx_wind ||
      before.center_lat !== CFG.center_lat || before.center_lon !== CFG.center_lon) panelReset(); // the weather station follows the centre
  if (before.adsb !== CFG.adsb) adsbRestart();
  if (before.adsblol_key !== CFG.adsblol_key) routesReset();
  if (before.tile_url !== CFG.tile_url || before.seamarks !== CFG.seamarks) { MAP.tiles = {}; MAP.tileOrder = []; }
  $("attrib_sea").hidden = !CFG.seamarks;
  $("attrib_routes").hidden = !(CFG.adsb && CFG.adsblol_key);
  showLeftEmpty();
  refresh();
  closeSettings();
}
function msg(text, bad) { $("s_msg").textContent = text; $("s_msg").style.color = bad ? "var(--bad)" : ""; }

// Left / right on a stepper, a select or a checkbox changes it.
function adjust(e, d) {
  if (e.classList.contains("stepper")) {
    var step = +e.dataset.step, v = (parseInt(e.value, 10) || 0) + d * step;
    e.value = Math.max(0, Math.min(v, +e.dataset.max));
    return true;
  }
  if (e.tagName === "SELECT") {
    e.selectedIndex = (e.selectedIndex + d + e.options.length) % e.options.length;
    return true;
  }
  return false;
}

// ---- The remote ----
var KEY = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 10009, ESC: 27,
            CH_UP: 427, CH_DOWN: 428, PLAY_PAUSE: 10252, FF: 417, REW: 412, PLAY: 415 };
function registerKeys() {
  try {
    ["ChannelUp", "ChannelDown", "MediaPlayPause", "MediaPlay", "MediaFastForward", "MediaRewind"].forEach(function (k) {
      tizen.tvinputdevice.registerKey(k);
      KEY[k] = tizen.tvinputdevice.getKey(k).code;
    });
    KEY.CH_UP = KEY.ChannelUp; KEY.CH_DOWN = KEY.ChannelDown; KEY.PLAY_PAUSE = KEY.MediaPlayPause;
    KEY.PLAY = KEY.MediaPlay; KEY.FF = KEY.MediaFastForward; KEY.REW = KEY.MediaRewind;
  } catch (e) { /* not on a TV: the keyboard stands in */ }
}

function exitApp() {
  try { tizen.application.getCurrentApplication().exit(); } catch (e) { /* not on a TV */ }
}

// OK on the map: a short press picks from the list, held for OK_HOLD_MS it opens settings. Its
// repeats while held, and the key coming up after, are swallowed.
var OK_HOLD_MS = 800, OK = { down: false, timer: null, held: false };
function onKeyUp(e) {
  if (e.keyCode !== KEY.ENTER || !OK.down) return;
  OK.down = false;
  if (OK.timer) { clearTimeout(OK.timer); OK.timer = null; pickStart(); }
  e.preventDefault();
}

function onKey(e) {
  var k = e.keyCode;
  if (k === KEY.ENTER && OK.down) { e.preventDefault(); return; } // still held from the map
  if (PICK.on && $("settings").hidden) {
    pickTouch();
    switch (k) {
      case KEY.UP: pickMove(-1); break;
      case KEY.DOWN: pickMove(1); break;
      case KEY.ENTER: PICK.open = !PICK.open; refresh(); showKeys(); break;
      case KEY.BACK: case KEY.ESC: if (PICK.open) { PICK.open = false; refresh(); showKeys(); } else pickEnd(); break;
      case KEY.LEFT: pickEnd(); break;
      case KEY.CH_UP: case KEY.FF: case 187: case 107: mapZoom(1); break;
      case KEY.CH_DOWN: case KEY.REW: case 189: case 109: mapZoom(-1); break;
      case KEY.PLAY_PAUSE: case KEY.PLAY: case 48: pickEnd(); mapCentre(); break;
      default: return;
    }
    e.preventDefault();
    return;
  }
  if (!$("help").hidden) { // OK or Back close it; ▲ ▼ scroll, should it run over
    var cols = $("help").querySelector(".cols");
    if (k === KEY.BACK || k === KEY.ESC || k === KEY.ENTER) { $("help").hidden = true; setFocus(settingsFocus); }
    else if (k === KEY.UP || k === KEY.DOWN) cols.scrollTop += k === KEY.UP ? -120 : 120;
    e.preventDefault();
    return;
  }
  if (!$("settings").hidden) {
    var f = focusables(), cur = f[settingsFocus];
    if (k === KEY.BACK || k === KEY.ESC) { closeSettings(); e.preventDefault(); return; }
    if (k === KEY.UP || k === KEY.DOWN) {
      // Buttons sit in a row: up from any of them goes to the field above the first.
      var firstBtn = f.indexOf($("s_save"));
      if (k === KEY.UP) setFocus(settingsFocus > firstBtn ? firstBtn - 1 : settingsFocus - 1);
      else setFocus(settingsFocus >= firstBtn ? settingsFocus : settingsFocus + 1);
      e.preventDefault();
      return;
    }
    if (k === KEY.LEFT || k === KEY.RIGHT) {
      if (cur.tagName === "BUTTON") { setFocus(settingsFocus + (k === KEY.LEFT ? -1 : 1)); e.preventDefault(); }
      else if (adjust(cur, k === KEY.LEFT ? -1 : 1)) e.preventDefault();
      else if (cur.type === "text") { // to the field beside it, if there is one
        var cell = cur.parentNode, next = k === KEY.LEFT ? cell.previousElementSibling : cell.nextElementSibling;
        var to = next && cell.parentNode.classList.contains("row") ? next.querySelector("input, select") : null;
        if (to) { setFocus(f.indexOf(to)); e.preventDefault(); }
      }
      return;
    }
    if (k === KEY.ENTER) {
      if (cur.type === "checkbox") { cur.checked = !cur.checked; e.preventDefault(); }
      else if (cur.tagName === "BUTTON") { cur.click(); e.preventDefault(); }
      else if (cur.tagName === "SELECT") { adjust(cur, 1); e.preventDefault(); }
      // A text field: the TV's on-screen keyboard opens.
    }
    return;
  }
  switch (k) {
    case KEY.LEFT: mapPan(-0.25, 0); break;
    case KEY.RIGHT: mapPan(0.25, 0); break;
    case KEY.UP: mapPan(0, -0.25); break;
    case KEY.DOWN: mapPan(0, 0.25); break;
    case KEY.CH_UP: case KEY.FF: case 187: case 107: mapZoom(1); break;   // and + on a keyboard
    case KEY.CH_DOWN: case KEY.REW: case 189: case 109: mapZoom(-1); break; // and -
    case KEY.PLAY_PAUSE: case KEY.PLAY: case 48: mapCentre(); break;         // and 0
    case KEY.ENTER:
      OK.down = true;
      OK.timer = setTimeout(function () { OK.timer = null; openSettings(); }, OK_HOLD_MS);
      break;
    case KEY.BACK: exitApp(); break;
    default: return;
  }
  e.preventDefault();
}

function init() {
  registerKeys();
  // A map left up all day shouldn't give way to the screen saver.
  try { webapis.appcommon.setScreenSaver(webapis.appcommon.AppCommonScreenSaverState.SCREEN_SAVER_OFF); } catch (e) { /* not on a TV */ }
  document.addEventListener("keydown", onKey);
  document.addEventListener("keyup", onKeyUp);
  showKeys();
  $("s_save").onclick = saveFromForm;
  $("s_cancel").onclick = closeSettings;
  $("s_help").onclick = function () { $("help").hidden = false; $("help").querySelector(".cols").scrollTop = 0; };
  $("s_forget").onclick = function () { AIS.forget(); refresh(); msg("Forgot all vessels."); };
  $("attrib_sea").hidden = !CFG.seamarks;
  $("attrib_routes").hidden = !(CFG.adsb && CFG.adsblol_key);
  mapInit();
  adsbRestart();
  panelInit();
  showLeftEmpty();
  feedConnect();
  hubRestart();
  refresh();
  setInterval(refresh, 2000);
  if (!CFG.ws_url && !CFG.aishub_key) openSettings(); // first run
}
init();
