// Settings, the AIS sources (a WebSocket and AISHub), the vessel list and the remote control.
"use strict";

var SETTINGS_KEY = "ais_tv_settings_v1";
var SEAMARK_URL = "https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png";
var DEFAULTS = {
  ws_url: "", aishub_key: "", center_lat: 0, center_lon: 0, zoom: 13,
  tide_station: "", wx_zone: "", wx_buoy: "", wx_obs: "", wx_wind: "",
  tile_url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png", seamarks: true,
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
  fc: '<path d="M6 2h9l4 4v16H6z"/><path d="M14 2v5h5M9 12h7M9 16h7"/>'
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
  if (html !== FEED.tiles) { $("feeds").innerHTML = html; FEED.tiles = html; }
}

// ---- The vessel list (as the web page's AIS Data tab) ----
function nmFrom(lat, lon) {
  if (lat === undefined) return Infinity;
  var r = Math.PI / 180, dlat = (lat - CFG.center_lat) * r, dlon = (lon - CFG.center_lon) * r;
  var a = Math.pow(Math.sin(dlat / 2), 2) + Math.cos(CFG.center_lat * r) * Math.cos(lat * r) * Math.pow(Math.sin(dlon / 2), 2);
  return 2 * 3440.065 * Math.asin(Math.sqrt(a));
}

function refresh() {
  var now = Date.now(), all = AIS.list(now);
  MAP.vessels = all;
  MAP.met = AIS.metList(now);
  mapRedraw();
  var list = all.filter(function (v) { return v.age_s < 600; });
  list.forEach(function (v) { v.nm = nmFrom(v.lat, v.lon); });
  list.sort(function (a, b) { return a.nm - b.nm; });
  $("vessel_count").textContent = list.length ? "(" + list.length + ")" : "";
  $("vessel_list").innerHTML = list.length ? list.slice(0, 40).map(function (v) {
    var cc = v.flag ? '<span class="cc">' + esc(v.flag.toUpperCase()) + "</span>" : "";
    return '<div class="v"><div class="l1"><b>' + esc(v.name || v.mmsi) + "</b><span>" +
      (isFinite(v.nm) ? v.nm.toFixed(2) + " nm" : "—") + '</span></div><div class="l2"><span class="t">' + cc +
      esc(v.type || v.class || "") + "</span><span>" + (v.sog !== undefined ? v.sog.toFixed(1) + " kn" : "") + "</span></div></div>";
  }).join("") : '<div class="hint">' + (CFG.ws_url || CFG.aishub_key ? "None heard yet." : "No AIS source: press OK to set one.") + "</div>";
  showFeed();
}

// ---- The left panel's placeholder when nothing is set ----
function showLeftEmpty() { $("left_empty").hidden = !!(CFG.tide_station || CFG.wx_buoy || CFG.wx_zone || CFG.wx_obs || CFG.wx_wind || CFG.center_lat || CFG.center_lon); }

// ---- Settings ----
var FIELDS = ["ws_url", "aishub_key", "center_lat", "center_lon", "tide_station", "wx_zone", "wx_buoy", "wx_obs", "wx_wind", "tile_url"];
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
  if (before.tile_url !== CFG.tile_url || before.seamarks !== CFG.seamarks) { MAP.tiles = {}; MAP.tileOrder = []; }
  $("attrib_sea").hidden = !CFG.seamarks;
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

function onKey(e) {
  var k = e.keyCode;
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
    case KEY.ENTER: openSettings(); break;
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
  $("s_save").onclick = saveFromForm;
  $("s_cancel").onclick = closeSettings;
  $("s_forget").onclick = function () { AIS.forget(); refresh(); msg("Forgot all vessels."); };
  $("attrib_sea").hidden = !CFG.seamarks;
  mapInit();
  panelInit();
  showLeftEmpty();
  feedConnect();
  hubRestart();
  refresh();
  setInterval(refresh, 2000);
  if (!CFG.ws_url && !CFG.aishub_key) openSettings(); // first run
}
init();
