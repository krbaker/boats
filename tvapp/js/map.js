// The map: the web page's map (firmware/main/web/index.html, itself a copy of ui/ui_map.c)
// drawn over online web-Mercator tiles (OpenStreetMap, with OpenSeaMap's seamarks on top)
// instead of the display's chart set. Keep the shapes, colours and rules in step with those.
"use strict";

var MAP = {
  zoom: 13, cx: 0, cy: 0,  // tile zoom level, centre in Mercator metres
  vessels: [], met: [], aircraft: [], sel: null, // sel: the one picked in the list ("v" + MMSI or "a" + ICAO address)
  tiles: {}, tileOrder: [],
  w: 0, h: 0, ctx: null, queued: false,
};
var MERC_R = 6378137, MIN_ZOOM = 6, MAX_ZOOM = 17, TILE_PX = 256, TILE_CACHE = 400;
var MIN_SHIP_LEN = 18, MIN_SHIP_WIDTH = 8, HALO_PX = 2, VECTOR_MINUTES = 5, HEADING_MIN_KN = 1;
var STALE_MOVING_S = 180, STALE_SLOW_S = 420, SLOW_KN = 2;
// Hulls are true to scale at the display's 2 nm zoom (9.26 m a pixel) and closer.
var HULL_TRUE_M_PER_PX = 2 * 2 * 1852 / 800;
var MARK = { green: "#2E9E4F", red: "#D8343A", yellow: "#F2C230", black: "#1A1A1A", magenta: "#C0289A", white: "#ffffff" };
var SAR_COLOR = "#FF8A1F", ADSB_COLOR = "#6D8BB0", ADSB_EMERG_COLOR = "#E0242B", DARK = "#101010";
var LABEL_FONT = 18, LABEL_LINE = 22; // bigger than the web page's: read from across a room

// Older TVs' browsers have no roundRect.
if (window.CanvasRenderingContext2D && !CanvasRenderingContext2D.prototype.roundRect) {
  CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    this.moveTo(x + r, y);
    this.arcTo(x + w, y, x + w, y + h, r);
    this.arcTo(x + w, y + h, x, y + h, r);
    this.arcTo(x, y + h, x, y, r);
    this.arcTo(x, y, x + w, y, r);
    this.closePath();
  };
}

function mercator(lat, lon) {
  return [MERC_R * lon * Math.PI / 180, MERC_R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))];
}
function unmercator(x, y) {
  return [(2 * Math.atan(Math.exp(y / MERC_R)) - Math.PI / 2) * 180 / Math.PI, x / MERC_R * 180 / Math.PI];
}
// Mercator metres per screen pixel at a zoom level, and true metres at the centre.
function mercPx(z) { return 2 * Math.PI * MERC_R / (TILE_PX * Math.pow(2, z)); }
function mPerPx() { return mercPx(MAP.zoom) * Math.cos(unmercator(MAP.cx, MAP.cy)[0] * Math.PI / 180); }

function shipColor(t) {
  if (t === 30) return "#f06a00";                      // fishing: orange
  if (t === 36 || t === 37) return "#8a2be2";          // sailing / pleasure: violet
  if (t >= 60 && t <= 69) return "#1f4fe0";            // passenger: royal blue
  if (t >= 70 && t <= 79) return "#1f9d3a";            // cargo: green
  if (t >= 80 && t <= 89) return "#d42020";            // tanker: red
  if (t === 31 || t === 32 || t === 52) return "#00a6a6"; // tug / towing: teal
  if (t >= 40 && t <= 59) return "#ffb000";            // HSC, pilot, SAR, law enforcement: amber
  return "#6e6e6e";                                    // other / unknown: grey
}

function mapCentre() {
  var p = mercator(CFG.center_lat, CFG.center_lon);
  MAP.cx = p[0]; MAP.cy = p[1];
  mapView();
}

function mapView() {
  var r = Math.min(MAP.w, MAP.h) / 2 * mPerPx() / 1852;
  document.getElementById("map_range").textContent =
    (r < 1 ? r.toFixed(2).replace(/0$/, "") : r < 10 ? r.toFixed(1).replace(/\.0$/, "") : r.toFixed(0)) + " nm";
  if (typeof adsbSoon === "function") adsbSoon(); // the aircraft for the new view
  mapRedraw();
}

function mapZoom(d) {
  MAP.zoom = Math.min(Math.max(MAP.zoom + d, MIN_ZOOM), MAX_ZOOM);
  CFG.zoom = MAP.zoom;
  saveSettings();
  mapView();
}

// Move by a fraction of the screen.
function mapPan(fx, fy) {
  var m = mercPx(MAP.zoom);
  MAP.cx += fx * MAP.w * m;
  MAP.cy -= fy * MAP.h * m;
  mapView();
}

function mapRedraw() {
  if (MAP.queued) return;
  MAP.queued = true;
  requestAnimationFrame(function () { MAP.queued = false; mapDraw(); });
}

function mapProject(lat, lon) {
  var m = mercPx(MAP.zoom), p = mercator(lat, lon);
  return [MAP.w / 2 + (p[0] - MAP.cx) / m, MAP.h / 2 - (p[1] - MAP.cy) / m];
}

function tileUrl(tpl, z, x, y) {
  return tpl.replace("{z}", z).replace("{x}", x).replace("{y}", y).replace("{s}", "abc".charAt((x + y) % 3));
}

function mapTile(layer, tpl, z, x, y) {
  var key = layer + "/" + z + "/" + x + "/" + y, img = MAP.tiles[key];
  if (img !== undefined) return img && img.complete && img.naturalWidth ? img : null;
  img = new Image();
  img.onload = mapRedraw;
  img.onerror = function () { MAP.tiles[key] = null; };
  img.src = tileUrl(tpl, z, x, y);
  MAP.tiles[key] = img;
  MAP.tileOrder.push(key);
  while (MAP.tileOrder.length > TILE_CACHE) delete MAP.tiles[MAP.tileOrder.shift()];
  return null;
}

function drawTiles(g) {
  var z = MAP.zoom, n = Math.pow(2, z), tileM = 2 * Math.PI * MERC_R / n, m = mercPx(z);
  var xMin = MAP.cx - MAP.w / 2 * m, yMax = MAP.cy + MAP.h / 2 * m;
  var c0 = Math.floor((xMin + Math.PI * MERC_R) / tileM), c1 = Math.floor((xMin + MAP.w * m + Math.PI * MERC_R) / tileM);
  var r0 = Math.floor((Math.PI * MERC_R - yMax) / tileM), r1 = Math.floor((Math.PI * MERC_R - yMax + MAP.h * m) / tileM);
  var layers = [["base", CFG.tile_url]];
  if (CFG.seamarks) layers.push(["sea", SEAMARK_URL]);
  layers.forEach(function (l) {
    if (!l[1]) return;
    for (var r = Math.max(r0, 0); r <= Math.min(r1, n - 1); r++) {
      for (var c = c0; c <= c1; c++) {
        var x = ((c % n) + n) % n, img = mapTile(l[0], l[1], z, x, r);
        if (!img) continue;
        var sx = Math.round((c * tileM - Math.PI * MERC_R - xMin) / m), sy = Math.round((yMax - (Math.PI * MERC_R - r * tileM)) / m);
        g.drawImage(img, sx, sy, TILE_PX, TILE_PX);
      }
    }
  });
}

// ---- Shapes (as ui_map.c's parts: polygons, rectangles and circles, drawn halo, outline, fill) ----
function pRect(x1, y1, x2, y2, color, overlay) { return { kind: "rect", x1: x1, y1: y1, x2: x2, y2: y2, color: color, overlay: overlay, p: [[x1, y1], [x2, y1], [x2, y2], [x1, y2]] }; }
function pCircle(cx, cy, r, color, overlay) {
  var p = [];
  for (var i = 0; i < 8; i++) { var a = i * Math.PI / 4 + Math.PI / 8; p.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  return { kind: "circle", x1: cx - r, y1: cy - r, x2: cx + r, y2: cy + r, color: color, overlay: overlay, p: p };
}
function pPoly(p, color, overlay) { return { kind: "poly", p: p, color: color, overlay: overlay }; }
function pCone(yApex, yBase, w, color) { return pPoly([[0, yApex], [w / 2, yBase], [-w / 2, yBase]], color); }
function pBar(x1, y1, x2, y2, w, color) {
  var dx = x2 - x1, dy = y2 - y1, l = Math.hypot(dx, dy), nx = -dy / l * w / 2, ny = dx / l * w / 2;
  return pPoly([[x1 + nx, y1 + ny], [x2 + nx, y2 + ny], [x2 - nx, y2 - ny], [x1 - nx, y1 - ny]], color);
}

// Aeroplane parts, nose up: a fuselage, a pair of (swept) wings, a pair of engine pods.
function pFuselage(y0, y1, w, c) { return pPoly([[0, y0], [w / 2, y0 + w], [w / 2, y1], [-w / 2, y1], [-w / 2, y0 + w]], c); }
function pWingPair(root, y0, y1, span, sweep, chord, c) {
  return [pPoly([[root, y0], [span, y0 + sweep], [span, y0 + sweep + chord], [root, y1]], c),
          pPoly([[-root, y0], [-root, y1], [-span, y0 + sweep + chord], [-span, y0 + sweep]], c)];
}
function pPods(x, y0, y1, w, c) {
  return [pPoly([[x - w / 2, y0], [x + w / 2, y0], [x + w / 2, y1], [x - w / 2, y1]], c),
          pPoly([[-x - w / 2, y0], [-x + w / 2, y0], [-x + w / 2, y1], [-x - w / 2, y1]], c)];
}
// Move the parts to (x, y), turning the polygons by deg (rectangles and circles only move).
function partsPlace(parts, deg, x, y) {
  var a = deg * Math.PI / 180, s = Math.sin(a), c = Math.cos(a);
  return parts.map(function (q) {
    var o = Object.assign({}, q);
    o.p = q.p.map(function (pt) { return [x + pt[0] * c - pt[1] * s, y + pt[0] * s + pt[1] * c]; });
    o.x1 = q.x1 + x; o.x2 = q.x2 + x; o.y1 = q.y1 + y; o.y2 = q.y2 + y;
    return o;
  });
}

function polyPath(g, p) {
  g.beginPath();
  p.forEach(function (pt, i) { if (i) g.lineTo(pt[0], pt[1]); else g.moveTo(pt[0], pt[1]); });
  g.closePath();
}

function drawBox(g, q, grow, color) {
  g.fillStyle = color;
  g.beginPath();
  if (q.kind === "circle") g.arc((q.x1 + q.x2) / 2, (q.y1 + q.y2) / 2, (q.x2 - q.x1) / 2 + grow, 0, 2 * Math.PI);
  else g.roundRect(q.x1 - grow, q.y1 - grow, q.x2 - q.x1 + 2 * grow, q.y2 - q.y1 + 2 * grow, grow);
  g.fill();
}

// Three passes over the whole icon (white halo, dark outline, fill), so it reads as one piece with
// one rim. Virtual marks are only a dashed outline in their colour.
function drawParts(g, parts, outlineOnly, opa) {
  g.lineJoin = g.lineCap = "round";
  var pass, i, q;
  if (outlineOnly) {
    g.setLineDash([3, 3]);
    for (pass = 0; pass < 2; pass++) {
      for (i = 0; i < parts.length; i++) {
        q = parts[i];
        if (q.overlay) continue;
        polyPath(g, q.p);
        g.globalAlpha = pass ? opa : opa * 0.85;
        g.strokeStyle = pass ? q.color : MARK.white;
        g.lineWidth = pass ? 2 : 2 + 2 * HALO_PX;
        g.stroke();
      }
    }
    g.setLineDash([]);
    g.globalAlpha = 1;
    return;
  }
  for (pass = 0; pass < 3; pass++) {
    for (i = 0; i < parts.length; i++) {
      q = parts[i];
      if (q.overlay && pass < 2) continue;
      var color = pass === 0 ? MARK.white : pass === 1 ? DARK : q.color, grow = pass === 0 ? 4 : pass === 1 ? 1 : 0;
      g.globalAlpha = pass === 0 ? opa * 0.85 : opa;
      if (q.kind !== "poly") { drawBox(g, q, grow, color); continue; }
      polyPath(g, q.p);
      g.fillStyle = color;
      g.fill();
      if (grow) { g.strokeStyle = color; g.lineWidth = 2 * grow; g.stroke(); }
    }
  }
  g.globalAlpha = 1;
}

// An aid to navigation of AIS type t, screen up. Buoys (20-30) look like the beacons of the same kind
// (9-19). [] for a light (drawn as a star).
function markParts(t) {
  var G = MARK.green, R = MARK.red, Y = MARK.yellow, K = MARK.black, M = MARK.magenta, W = MARK.white;
  var kind = t >= 20 && t <= 30 ? t - 20 + 9 : t;
  switch (kind) {
    case 9: return [pRect(-5, -6, 5, 6, K), pRect(-5, 0, 5, 6, Y, true), pCone(-14, -9, 9, K), pCone(-21, -16, 9, K)];
    case 10: return [pRect(-5, -6, 5, 6, K), pRect(-5, -2, 5, 2, Y, true), pCone(-9, -14, 9, K), pCone(-21, -16, 9, K)];
    case 11: return [pRect(-5, -6, 5, 6, Y), pRect(-5, 0, 5, 6, K, true), pCone(-9, -14, 9, K), pCone(-16, -21, 9, K)];
    case 12: return [pRect(-5, -6, 5, 6, Y), pRect(-5, -2, 5, 2, K, true), pCone(-14, -9, 9, K), pCone(-16, -21, 9, K)];
    case 13: return [pRect(-6, -6, 6, 6, G)];
    case 14: return [pCone(-8, 6, 14, R)];
    case 15: return [pRect(-6, -6, 6, 6, G), pRect(-6, -2, 6, 2, R, true)];
    case 16: { var w1 = 7 * 7 / 14, w2 = 7 * 11 / 14;
      return [pCone(-8, 6, 14, R), pPoly([[-w1, -1], [w1, -1], [w2, 3], [-w2, 3]], G, true)]; }
    case 17: return [pRect(-5, -6, 5, 6, K), pRect(-5, -2, 5, 2, R, true), pCircle(0, -11, 3, K), pCircle(0, -18.5, 3, K)];
    case 18: { var half = [];
      for (var i = 0; i < 7; i++) { var a = -Math.PI / 2 + i * Math.PI / 6; half.push([7 * Math.cos(a), 7 * Math.sin(a)]); }
      return [pCircle(0, 0, 7, R), pPoly(half, W, true), pCircle(0, -12, 3, R)]; }
    case 19: return [pRect(-6, -6, 6, 6, Y), pBar(-4.5, -18, 4.5, -10, 2.5, Y), pBar(4.5, -18, -4.5, -10, 2.5, Y)];
    case 2: return [pCircle(0, 0, 8, M), pCircle(0, 0, 4.5, W, true)];
    case 3: return [pRect(-6, -6, 6, 6, K), pRect(-2, -2, 2, 2, W, true)];
    case 5: case 6: case 7: case 8: return [];
    default: return [pPoly([[0, -8], [8, 0], [0, 8], [-8, 0]], M), pCircle(0, 0, 2.2, W, true)];
  }
}

function line(g, a, b, color, w, opa, dash) {
  g.globalAlpha = opa;
  g.strokeStyle = color;
  g.lineWidth = w;
  g.lineCap = "round";
  g.setLineDash(dash || []);
  g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
  g.setLineDash([]);
  g.globalAlpha = 1;
}

// A dashed line to where the vessel will be in `minutes` at its speed and course, true to the map's
// scale (only kept from running absurdly far off screen, or to maxPx if given).
function drawVector(g, x, y, deg, kn, minutes, color, opa, maxPx) {
  var len = Math.min(kn * 1852 * minutes / 60 / mPerPx(), maxPx || 4000), a = deg * Math.PI / 180;
  var b = [x + Math.sin(a) * len, y - Math.cos(a) * len];
  line(g, [x, y], b, MARK.white, 2 + 2 * HALO_PX, opa * 0.85, [8, 6]);
  line(g, [x, y], b, color, 2, opa, [8, 6]);
}

function ring(g, x, y, r, color, w, opa) {
  g.globalAlpha = opa; g.strokeStyle = color; g.lineWidth = w;
  g.beginPath(); g.arc(x, y, r, 0, 2 * Math.PI); g.stroke(); g.globalAlpha = 1;
}

// How urgent a target is: 2 an emergency (an aircraft squawking 7500 / 7600 / 7700 or broadcasting an
// emergency; a vessel's MAYDAY in the last hour, an active AIS-SART / MOB / EPIRB), 1 a warning (a PAN PAN
// in the last hour, or a vessel aground), else 0. The list colours them red and yellow; the map draws and
// labels them first.
function alertLevel(v) {
  if (!v.mmsi) return v.emergency ? 2 : 0;
  if (v.beacon_active || v.sart_active || v.distress) return 2;
  return v.panpan || v.nav_status === 6 ? 1 : 0;
}
function isBeacon(v) { var p = Math.floor(v.mmsi / 1e6); return p === 970 || p === 972 || p === 974; }
function isAton(v) { return v.class === "Aid to navigation"; }
function isAircraft(v) { return v.type === "SAR aircraft" || v.type === "Aircraft"; }
function vesselStale(v) { return v.age_s > ((v.sog === undefined || v.sog < SLOW_KN) ? STALE_SLOW_S : STALE_MOVING_S); }

function drawVessel(g, v, x, y, opa) {
  var moving = v.sog !== undefined && v.sog >= HEADING_MIN_KN;
  if (isBeacon(v)) { // a circle with a cross: red going off, smaller and grey in test
    var r = v.beacon_active ? 13 : 9, bc = v.beacon_active ? MARK.red : "#9AA5B1", k = r * 0.7071;
    [[MARK.white, 9, opa * 0.85], [DARK, 5, opa], [bc, 3, opa]].forEach(function (s) {
      ring(g, x, y, r, s[0], s[1], s[2]);
      line(g, [x - k, y - k], [x + k, y + k], s[0], s[1], s[2]);
      line(g, [x - k, y + k], [x + k, y - k], s[0], s[1], s[2]);
    });
    return r + 4;
  }
  if (isAton(v)) {
    var parts = markParts(v.aton_type || 0);
    if (parts.length) drawParts(g, partsPlace(parts, 0, x, y), v.virtual, opa);
    else for (var pass = 0; pass < 2; pass++) { // a light: a magenta star
      for (var i = 0; i < 8; i++) {
        var a = i * Math.PI / 4, l = i & 1 ? 6.5 : 9.5, e = [x + l * Math.cos(a), y + l * Math.sin(a)];
        if (!pass) line(g, [x, y], e, MARK.white, 2 + 2 * HALO_PX, opa * 0.85);
        else line(g, [x, y], e, MARK.magenta, 2, opa, v.virtual ? [3, 2] : null);
      }
    }
    if (v.off_position) { ring(g, x, y - 4, 14.5, MARK.red, 3, opa); return 16; }
    return 10;
  }
  if (isAircraft(v)) { // an AIS SAR aircraft: an orange aeroplane along its course
    if (v.cog !== undefined && moving) drawVector(g, x, y, v.cog, v.sog, VECTOR_MINUTES, SAR_COLOR, opa);
    var plane = [pPoly([[0, -14], [2.5, -10], [2.5, 10], [-2.5, 10], [-2.5, -10]], SAR_COLOR),
                 pPoly([[-2, -4], [2, -4], [13, 1], [13, 3.5], [-13, 3.5], [-13, 1]], SAR_COLOR),
                 pPoly([[-1.5, 6], [1.5, 6], [6, 10], [6, 12], [-6, 12], [-6, 10]], SAR_COLOR)];
    drawParts(g, partsPlace(plane, v.cog !== undefined ? v.cog : 0, x, y), false, opa);
    return 14;
  }
  var color = shipColor(v.ship_type);
  var hasDir = v.heading !== undefined || (v.cog !== undefined && moving);
  var dir = v.heading !== undefined ? v.heading : v.cog;
  // Size from the reported dimensions, with a floor; true to scale only at the 2 nm zoom and closer.
  var hull = Math.min(mPerPx(), HULL_TRUE_M_PER_PX);
  var len = MIN_SHIP_LEN, wid = MIN_SHIP_WIDTH, offX = 0, offY = 0;
  if (v.dim) {
    var da = v.dim[0], db = v.dim[1], dc = v.dim[2], dd = v.dim[3], lm = da + db, wm = dc + dd ? dc + dd : lm * 0.3, scaled = lm / hull;
    len = Math.max(scaled, MIN_SHIP_LEN);
    wid = Math.min(Math.max(wm / hull, MIN_SHIP_WIDTH), len * 0.6);
    if (scaled > MIN_SHIP_LEN) { offY = -(da - db) / 2 / hull; offX = (dd - dc) / 2 / hull; }
  }
  // Its course over the ground, or if it gives none, its heading: where it'll be in 5 minutes. Not under 1 kn.
  var course = v.cog !== undefined ? v.cog : v.heading;
  if (course !== undefined && moving) drawVector(g, x, y, course, v.sog, VECTOR_MINUTES, color, opa);
  if (hasDir) {
    var hl = len / 2, hw = wid / 2, sh = -hl + Math.min(wid * 1.2, len * 0.4);
    var pts = partsPlace([pPoly([[offX, offY - hl], [offX + hw, offY + sh], [offX + hw, offY + hl], [offX - hw, offY + hl], [offX - hw, offY + sh]])], dir, x, y)[0].p;
    g.lineJoin = "round";
    polyPath(g, pts);
    g.globalAlpha = opa * 0.85; g.strokeStyle = MARK.white; g.lineWidth = 2 + 2 * HALO_PX; g.stroke();
    g.globalAlpha = opa; g.fillStyle = color; g.fill();
    g.strokeStyle = DARK; g.lineWidth = 2; g.stroke();
    g.globalAlpha = 1;
    return Math.hypot(hl + Math.abs(offY), hw + Math.abs(offX));
  }
  var d = Math.max(wid, 14); // no heading known (stationary): a dot
  g.globalAlpha = opa * 0.85; g.fillStyle = MARK.white;
  g.beginPath(); g.arc(x, y, d / 2 + HALO_PX, 0, 2 * Math.PI); g.fill();
  g.globalAlpha = opa; g.fillStyle = color;
  g.beginPath(); g.arc(x, y, d / 2 - 1, 0, 2 * Math.PI); g.fill();
  g.strokeStyle = DARK; g.lineWidth = 2; g.stroke();
  g.globalAlpha = 1;
  return d / 2 + HALO_PX;
}

// A weather station: a wind barb (speed to the nearest 5 kn, feathers on the right in the north) and an open circle.
// An ADS-B aircraft's icon by kind (adsb_kind_t), nose up: {parts, turns, extent}. As the web page's.
function adsbParts(kind, c) {
  var k;
  switch (kind) {
    case 1: return { turns: true, extent: 14, parts: [pFuselage(-11, 9, 4, c), pPoly([[-13, -5], [13, -5], [13, -1], [-13, -1]], c),
      pPoly([[-5, 6], [5, 6], [5, 9], [-5, 9]], c), pBar(-5, -11, 5, -11, 2, c)] };
    case 2: return { turns: true, extent: 15, parts: [pFuselage(-14, 11, 4.5, c)].concat(pWingPair(2, -3, 2, 12, 6, 2, c),
      pPods(3.8, 3, 8, 2.6, c), pWingPair(1, 8.5, 11, 6, 3, 1.5, c)) };
    case 3: case 4: k = kind === 4 ? 1.12 : 1;
      return { turns: true, extent: 19 * k, parts: [pFuselage(-17 * k, 15 * k, 5 * k, c)].concat(pWingPair(2.5 * k, -5 * k, 1.5 * k, 17 * k, 9 * k, 2.5 * k, c),
        pPods(7.5 * k, -4 * k, 1 * k, 2.6 * k, c), pWingPair(1.5 * k, 10 * k, 13 * k, 7 * k, 4 * k, 2 * k, c)) };
    case 5: return { turns: true, extent: 24, parts: [pFuselage(-21, 18, 6.5, c)].concat(pWingPair(3.2, -6, 2.5, 22, 12, 3, c),
      pPods(8, -5.5, -0.5, 3, c), pPods(15, -1, 4, 3, c), pWingPair(2, 12, 16, 9.5, 4.5, 2.5, c)) };
    case 6: return { turns: true, extent: 17, parts: [pPoly([[0, -12], [11, 8], [-11, 8]], c), pFuselage(-17, 11, 4, c)] };
    case 7: return { turns: true, extent: 16, parts: [pCircle(0, 0, 5.5, c), pBar(0, 3, 0, 15, 2.5, c), pBar(-3.5, 14, 3.5, 14, 2, c),
      pBar(-11, -11, 11, 11, 2, c), pBar(11, -11, -11, 11, 2, c)] };
    case 8: return { turns: true, extent: 19, parts: [pFuselage(-8, 11, 3, c), pBar(-19, -2, 19, -2, 3, c), pBar(-5, 10, 5, 10, 2, c)] };
    case 9: return { turns: false, extent: 14, parts: [pCircle(0, -4, 9, c), pBar(-6, 2, -2, 8, 1.5, c), pBar(6, 2, 2, 8, 1.5, c), pRect(-3, 8, 3, 12, c)] };
    case 10: return { turns: false, extent: 13, parts: [pPoly([[-10, -1], [-8, -7], [-3, -10], [3, -10], [8, -7], [10, -1]], c),
      pBar(-9, -1, -1, 7, 1.5, c), pBar(9, -1, 1, 7, 1.5, c), pCircle(0, 9, 3, c)] };
    case 11: return { turns: true, extent: 15, parts: [pPoly([[0, -8], [15, 5], [-15, 5]], c), pBar(0, -8, 0, 8, 2, c)] };
    case 12: return { turns: false, extent: 13, parts: [pBar(-8, -8, 8, 8, 2.5, c), pBar(8, -8, -8, 8, 2.5, c), pRect(-3, -3, 3, 3, c),
      pCircle(-8, -8, 3.5, c), pCircle(8, -8, 3.5, c), pCircle(8, 8, 3.5, c), pCircle(-8, 8, 3.5, c)] };
    default: return { turns: true, extent: 14, parts: [pFuselage(-14, 11, 5, c)].concat(pWingPair(2.5, -4, 2, 13, 5, 2.5, c),
      pWingPair(1.5, 6.5, 9.5, 6, 3, 2, c)) };
  }
}

// An aircraft: its icon along its track (blue; red in an emergency), and where it'll be in a minute.
function drawAdsb(g, a, x, y, opa) {
  var color = a.emergency ? ADSB_EMERG_COLOR : ADSB_COLOR;
  if (a.track !== undefined && a.gs_kn >= HEADING_MIN_KN) drawVector(g, x, y, a.track, a.gs_kn, 1, color, opa, 60);
  var s = adsbParts(a.kind, color);
  drawParts(g, partsPlace(s.parts, s.turns && a.track !== undefined ? a.track : 0, x, y), false, opa);
  return s.extent;
}

function drawMet(g, m, x, y) {
  var opa = m.stale ? 0.5 : 1, R = 6;
  if (m.wind_kn !== undefined) {
    var kn = Math.round(m.wind_kn / 5) * 5, d = m.wind_dir * Math.PI / 180, side = m.lat < 0 ? -1 : 1;
    var u = [Math.sin(d), -Math.cos(d)], r = [Math.cos(d) * side, Math.sin(d) * side];
    var P = function (t) { return [x + u[0] * t, y + u[1] * t]; };
    var F = function (at, l) { return [x + u[0] * at + (r[0] * 0.94 + u[0] * 0.34) * l, y + u[1] * at + (r[1] * 0.94 + u[1] * 0.34) * l]; };
    for (var pass = 0; pass < 2; pass++) {
      var col = pass ? MARK.white : DARK, w = pass ? 2 : 5;
      if (kn === 0) { ring(g, x, y, pass ? 11 : 11.5, col, w, opa); continue; } // calm: a ring round the station
      var len = R + 36;
      line(g, P(R), P(len), col, w, opa);
      var at = len, left = kn;
      while (left >= 50) { // pennants
        var p0 = P(at), p1 = P(at - 8), tip = F(at, 15);
        if (pass) { g.globalAlpha = opa; g.fillStyle = MARK.white; polyPath(g, [p0, tip, p1]); g.fill(); g.globalAlpha = 1; }
        line(g, p0, tip, col, w, opa); line(g, tip, p1, col, w, opa);
        at -= 8 + 3; left -= 50;
      }
      for (; left >= 10; left -= 10, at -= 6) line(g, P(at), F(at, 15), col, w, opa);
      if (left >= 5) { if (at > len - 1) at -= 6; line(g, P(at), F(at, 7.5), col, w, opa); }
    }
  }
  g.globalAlpha = opa;
  g.beginPath(); g.arc(x, y, R, 0, 2 * Math.PI);
  g.fillStyle = "#0d1b2a"; g.fill();
  g.strokeStyle = DARK; g.lineWidth = 4; g.stroke();
  g.strokeStyle = MARK.white; g.lineWidth = 2; g.stroke();
  g.globalAlpha = 1;
}

function vesselLabel(v) {
  var f = CFG.filter;
  if (isBeacon(v)) { var p = Math.floor(v.mmsi / 1e6); return (p === 970 ? "SART" : p === 972 ? "MOB" : "EPIRB") + (v.beacon_active ? "" : " (test)"); }
  if (isAton(v)) return f.label_name ? v.name || "" : "";
  if (isAircraft(v)) {
    var an = f.label_name ? (v.name || (v.type === "SAR aircraft" ? "SAR" : "Aircraft") + " " + v.mmsi) : "";
    var l2 = [v.alt_m !== undefined ? Math.round(v.alt_m * 3.28084) + " ft" : "", f.label_speed && v.sog >= HEADING_MIN_KN ? Math.round(v.sog) + " kn" : ""].filter(Boolean).join(", ");
    return [an, l2].filter(Boolean).join("\n");
  }
  var name = f.label_name ? (v.name || String(v.mmsi)) : "";
  // No speed under 1 kn (moored, anchored, drifting): one line, so more labels fit close together.
  return [name, f.label_speed && v.sog >= HEADING_MIN_KN ? v.sog.toFixed(1) + " kn" : ""].filter(Boolean).join("\n");
}

// Callsign (or registration, or address), and the squawk in an emergency; altitude and speed.
function adsbLabel(a) {
  var f = CFG.filter, name = "";
  if (f.label_name || a.emergency) name = (a.flight || a.reg || a.hex) + (a.emergency && a.squawk ? " " + a.squawk : "");
  var l2 = [a.ground ? "GND" : a.alt_ft !== undefined ? a.alt_ft + " ft" : "",
            f.label_speed && a.gs_kn >= HEADING_MIN_KN ? Math.round(a.gs_kn) + " kn" : ""].filter(Boolean).join(", ");
  return [name, l2].filter(Boolean).join("\n");
}

function passesFilter(v) {
  var f = CFG.filter;
  if (isAton(v) || isAircraft(v) || isBeacon(v)) return true; // the filters are for vessels
  if (f.min_len_ft) {
    if (v.dim && v.dim[0] + v.dim[1] > 0) { if ((v.dim[0] + v.dim[1]) * 3.28084 < f.min_len_ft) return false; }
    else if (!f.include_unknown) return false;
  }
  if (f.min_speed_kn) {
    if (v.sog !== undefined) { if (v.sog < f.min_speed_kn) return false; }
    else if (!f.include_unknown) return false;
  }
  return true;
}

function mapDraw() {
  var g = MAP.ctx;
  if (!g || !MAP.w) return;
  var dpr = window.devicePixelRatio || 1, f = CFG.filter;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = "#0d1b2a";
  g.fillRect(0, 0, MAP.w, MAP.h);
  drawTiles(g);
  var on = function (x, y) { return x > -40 && y > -40 && x < MAP.w + 40 && y < MAP.h + 40; };

  // Bottom layer first: the weather stations, then the targets (marks lowest, then stale, at rest,
  // under way, AIS aircraft, beacons and emergencies on top).
  MAP.met.forEach(function (m) { var p = mapProject(m.lat, m.lon); if (on(p[0], p[1])) drawMet(g, m, p[0], p[1]); });
  var placed = [];
  MAP.vessels.forEach(function (v) {
    if (v.lat === undefined) return;
    var pass = passesFilter(v) || alertLevel(v) > 0; // never filter out an emergency or warning
    if (!pass && f.mode === "vessel") return;
    var stale = vesselStale(v);
    var prio = isAton(v) ? -200000 : isBeacon(v) ? 1e6 :
      f.order === "speed" ? (v.sog !== undefined ? v.sog : -1) : (v.dim && v.dim[0] + v.dim[1] ? v.dim[0] + v.dim[1] : -1);
    if (stale && !isBeacon(v) && !isAton(v)) prio -= 100000;
    var layer = isBeacon(v) ? 4e6 + prio : isAton(v) ? -1e6 + prio : isAircraft(v) ? 3e6 + prio :
      (stale ? 0 : v.sog >= HEADING_MIN_KN ? 2 : 1) * 1e6 + prio;
    var lv = alertLevel(v);
    if (lv) { prio += lv * 1e7; layer = (lv + 4) * 1e8 + prio; } // over everything, and labelled first
    placed.push({ v: v, prio: prio, layer: layer, labelled: pass, opa: stale ? 0.5 : 1 });
  });
  MAP.aircraft.forEach(function (a) { // over the vessels, lowest first; emergencies on top of everything
    var prio = -100000 - (a.alt_ft || 0) / 1000 - (a.stale ? 1000 : 0), lv = alertLevel(a);
    if (lv) prio += lv * 1e7;
    placed.push({ a: a, prio: prio, layer: lv ? (lv + 4) * 1e8 + prio : 3e6 + prio, labelled: true, opa: a.stale ? 0.5 : 1 });
  });
  placed.sort(function (p, q) { return p.layer - q.layer; });
  placed.forEach(function (p) {
    var t = p.v || p.a, xy = mapProject(t.lat, t.lon);
    if (!on(xy[0], xy[1])) return;
    p.x = xy[0]; p.y = xy[1];
    p.extent = p.v ? drawVessel(g, p.v, p.x, p.y, p.opa) : drawAdsb(g, p.a, p.x, p.y, p.opa);
  });
  // The one picked in the list: a yellow ring round it, over everything but the labels.
  if (MAP.sel) placed.forEach(function (p) {
    if (p.x === undefined || (p.v ? "v" + p.v.mmsi : "a" + p.a.hex) !== MAP.sel) return;
    var r = Math.max(p.extent, 12) + 10;
    ring(g, p.x, p.y, r, DARK, 7, 0.8);
    ring(g, p.x, p.y, r, "#F5D33F", 4, 1);
  });

  // Labels, most important first, each only where it doesn't overlap one already placed.
  g.font = LABEL_FONT + "px system-ui, -apple-system, Segoe UI, Roboto, sans-serif";
  g.textAlign = "center";
  g.textBaseline = "top";
  var boxes = [];
  placed.filter(function (p) { return p.x !== undefined && p.labelled; })
    .sort(function (p, q) { return q.prio - p.prio; })
    .forEach(function (p) {
      var text = p.v ? vesselLabel(p.v) : adsbLabel(p.a);
      if (!text) return;
      var lines = text.split("\n");
      var w = Math.max.apply(null, lines.map(function (l) { return g.measureText(l).width; })) + 10, h = lines.length * LABEL_LINE + 4;
      var box = { x1: p.x - w / 2, y1: p.y + p.extent + 4, x2: p.x + w / 2, y2: p.y + p.extent + 4 + h };
      if (boxes.some(function (o) { return !(box.x2 < o.x1 || box.x1 > o.x2 || box.y2 < o.y1 || box.y1 > o.y2); })) return;
      boxes.push(box);
      g.globalAlpha = p.opa * 0.55; g.fillStyle = "#000";
      g.beginPath(); g.roundRect(box.x1, box.y1, w, h, 4); g.fill();
      g.globalAlpha = p.opa; g.fillStyle = "#fff";
      lines.forEach(function (l, i) { g.fillText(l, p.x, box.y1 + 3 + i * LABEL_LINE); });
      g.globalAlpha = 1;
    });
  drawWindAndWaves(g); // on top, as on the display
}

// ---- Wind and waves at the edge (as ui_map.c's draw_wind_and_waves) ----
// Translucent arrows pointing in from the edge at the bearing the wind and waves come from: yellow for
// the wind (mph, with the gust when it's 10 or more above), blue for the waves (height and period).
var WIND_EDGE_IN = 34, WIND_HEAD_LEN = 54, WIND_TIP_LEN = 92, WIND_SHAFT_W = 48, WIND_HEAD_W = 78, WX_OVERLAP_DEG = 16,
    GUST_SHOW_MPH = 10, WIND_COLOR = "#F5D33F", WAVE_COLOR = "#3FA7F5", ARROW_TEXT = "#111111";

function atBearing(b, r) { var a = b * Math.PI / 180; return [MAP.w / 2 + r * Math.sin(a), MAP.h / 2 - r * Math.cos(a)]; }
// Where the bearing meets the map's edge, inset.
function arrowTailR(b) {
  var a = b * Math.PI / 180, dx = Math.sin(a), dy = -Math.cos(a), r = Infinity;
  if (Math.abs(dx) > 1e-4) r = Math.min(r, (MAP.w / 2 - WIND_EDGE_IN) / Math.abs(dx));
  if (Math.abs(dy) > 1e-4) r = Math.min(r, (MAP.h / 2 - WIND_EDGE_IN) / Math.abs(dy));
  return r;
}
// side > 0: to the right, looking in from the edge along the bearing.
function sideways(p, b, side) { var a = b * Math.PI / 180; return [p[0] + side * Math.cos(a), p[1] + side * Math.sin(a)]; }

function drawArrow(g, b, color, opa) {
  var r = arrowTailR(b), tail = atBearing(b, r), head = atBearing(b, r - WIND_HEAD_LEN), tip = atBearing(b, r - WIND_TIP_LEN);
  var pts = [sideways(tail, b, -WIND_SHAFT_W / 2), sideways(head, b, -WIND_SHAFT_W / 2), sideways(head, b, -WIND_HEAD_W / 2), tip,
             sideways(head, b, WIND_HEAD_W / 2), sideways(head, b, WIND_SHAFT_W / 2), sideways(tail, b, WIND_SHAFT_W / 2)];
  g.globalAlpha = opa; g.fillStyle = color;
  polyPath(g, pts); g.fill();
  g.lineJoin = g.lineCap = "round";
  [["#000", 6, 0.6], [color, 2, 0.9]].forEach(function (s) { // a dark rim, then the colour: clear on water and land
    g.globalAlpha = s[2]; g.strokeStyle = s[0]; g.lineWidth = s[1];
    polyPath(g, pts); g.stroke();
  });
  g.globalAlpha = 1;
}
function arrowLabelAt(b) { return atBearing(b, arrowTailR(b) - WIND_HEAD_LEN / 2 + 2); }

// Lines [{text, px}] centred one under the other on c: dark, with a light shadow.
function labelLines(g, lines, c) {
  var total = 0;
  lines.forEach(function (l) { total += l.px + 2; });
  var y = c[1] - total / 2;
  g.textAlign = "center"; g.textBaseline = "middle";
  lines.forEach(function (l) {
    var h = l.px + 2;
    g.font = "bold " + l.px + "px system-ui, sans-serif";
    g.globalAlpha = 0.5; g.fillStyle = "#fff"; g.fillText(l.text, c[0] + 1, y + h / 2 + 1);
    g.globalAlpha = 1; g.fillStyle = ARROW_TEXT; g.fillText(l.text, c[0], y + h / 2);
    y += h;
  });
}
function windLines(w) {
  var gust = w.mph >= 1 && w.gust - w.mph >= GUST_SHOW_MPH;
  var l = [{ text: String(w.mph < 1 ? 0 : Math.round(w.mph)), px: gust ? 22 : 26 }];
  if (gust) l.push({ text: "G" + Math.round(w.gust), px: 16 });
  return l;
}
function waveLines(v) {
  var l = [{ text: v.ft.toFixed(1) + " ft", px: 18 }];
  if (v.s > 0) l.push({ text: Math.round(v.s) + " s", px: 16 });
  return l;
}
function drawWindAndWaves(g) {
  var m = typeof wxMarkers === "function" ? wxMarkers() : {}, wind = m.wind, wave = m.wave;
  if (!wind && !wave) return;
  if (wave) drawArrow(g, wave.dir, WAVE_COLOR, 0.4);
  if (wind && wind.mph < 1) { // calm: a small circle where the arrow would be
    var c = arrowLabelAt(wind.dir);
    g.globalAlpha = 0.4; g.fillStyle = "#000"; g.beginPath(); g.arc(c[0], c[1], 23, 0, 2 * Math.PI); g.fill();
    g.globalAlpha = 0.5; g.fillStyle = WIND_COLOR; g.beginPath(); g.arc(c[0], c[1], 20, 0, 2 * Math.PI); g.fill();
    g.globalAlpha = 1;
  } else if (wind) drawArrow(g, wind.dir, WIND_COLOR, 0.5);
  var diff = wind && wave ? ((wind.dir - wave.dir + 540) % 360) - 180 : 999;
  if (Math.abs(diff) < WX_OVERLAP_DEG) { // the arrows overlap: one label between them, wind then waves
    labelLines(g, windLines(wind).concat(waveLines(wave)), arrowLabelAt(wave.dir + diff / 2));
    return;
  }
  if (wave) labelLines(g, waveLines(wave), arrowLabelAt(wave.dir));
  if (wind) labelLines(g, windLines(wind), arrowLabelAt(wind.dir));
}

function mapResize() {
  var cv = document.getElementById("map_canvas"), dpr = window.devicePixelRatio || 1;
  MAP.w = cv.clientWidth; MAP.h = cv.clientHeight;
  cv.width = Math.round(MAP.w * dpr); cv.height = Math.round(MAP.h * dpr);
  mapView();
}

function mapInit() {
  MAP.ctx = document.getElementById("map_canvas").getContext("2d");
  MAP.zoom = Math.min(Math.max(CFG.zoom || 13, MIN_ZOOM), MAX_ZOOM);
  window.addEventListener("resize", mapResize);
  mapResize();
  mapCentre();
}
