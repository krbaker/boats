// Sun, moon and the weather icon: ports of the display's firmware/components/weather_parse/astro.c
// (sunrise, sunset, the moon's phase), wx.c (which icon) and main/ui/wx_icon_render.c (drawing it).
// Keep them in step.
"use strict";

var SKY = (function () {
  var DEG = Math.PI / 180, RISE_SET_ALT = -0.833, DELTA_T_S = 69;
  function norm360(a) { a %= 360; return a < 0 ? a + 360 : a; }
  function julianDay(t) { return t / 86400 + 2440587.5; } // t: seconds since 1970

  // The sun's apparent longitude, right ascension and declination (Meeus ch. 25, low precision).
  function sunPosition(jd) {
    var T = (jd - 2451545) / 36525;
    var L0 = norm360(280.46646 + T * (36000.76983 + T * 0.0003032));
    var M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
    var C = Math.sin(M * DEG) * (1.914602 - T * (0.004817 + 0.000014 * T)) + Math.sin(2 * M * DEG) * (0.019993 - 0.000101 * T) +
            Math.sin(3 * M * DEG) * 0.000289;
    var omega = 125.04 - 1934.136 * T;
    var lambda = L0 + C - 0.00569 - 0.00478 * Math.sin(omega * DEG);
    var eps0 = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
    var eps = eps0 + 0.00256 * Math.cos(omega * DEG);
    return { lon: norm360(lambda),
             ra: norm360(Math.atan2(Math.cos(eps * DEG) * Math.sin(lambda * DEG), Math.cos(lambda * DEG)) / DEG),
             dec: Math.asin(Math.sin(eps * DEG) * Math.sin(lambda * DEG)) / DEG };
  }

  function sunElevation(lat, lon, t) {
    var jd = julianDay(t), s = sunPosition(jd), T = (jd - 2451545) / 36525;
    var gmst = norm360(280.46061837 + 360.98564736629 * (jd - 2451545) + 0.000387933 * T * T);
    var ha = (gmst + lon - s.ra) * DEG;
    return Math.asin(Math.sin(lat * DEG) * Math.sin(s.dec * DEG) + Math.cos(lat * DEG) * Math.cos(s.dec * DEG) * Math.cos(ha)) / DEG;
  }
  function sunIsUp(lat, lon, t) { return sunElevation(lat, lon, t) > RISE_SET_ALT; }

  // The sunrise (rise) or sunset between t0 and t1, to the second, or null.
  function sunEvent(lat, lon, t0, t1, rise) {
    var step = 600, prev = sunElevation(lat, lon, t0) - RISE_SET_ALT;
    for (var a = t0; a < t1; a += step) {
      var b = Math.min(a + step, t1), next = sunElevation(lat, lon, b) - RISE_SET_ALT;
      if ((rise && prev <= 0 && next > 0) || (!rise && prev > 0 && next <= 0)) {
        var lo = a, hi = b;
        while (hi - lo > 1) {
          var mid = lo + Math.floor((hi - lo) / 2), m = sunElevation(lat, lon, mid) - RISE_SET_ALT;
          if ((m > 0) === rise) hi = mid; else lo = mid;
        }
        return hi;
      }
      prev = next;
    }
    return null;
  }

  // The moon's lit fraction and whether it's waxing (Meeus ch. 47 and 48.4).
  var TERMS = [[0, 0, 1, 0, 6288774], [2, 0, -1, 0, 1274027], [2, 0, 0, 0, 658314], [0, 0, 2, 0, 213618],
    [0, 1, 0, 0, -185116], [0, 0, 0, 2, -114332], [2, 0, -2, 0, 58793], [2, -1, -1, 0, 57066],
    [2, 0, 1, 0, 53322], [2, -1, 0, 0, 45758], [0, 1, -1, 0, -40923], [1, 0, 0, 0, -34720],
    [0, 1, 1, 0, -30383], [2, 0, 0, -2, 15327], [0, 0, 1, 2, -12528], [0, 0, 1, -2, 10980],
    [4, 0, -1, 0, 10675], [0, 0, 3, 0, 10034], [4, 0, -2, 0, 8548], [2, 1, -1, 0, -7888],
    [2, 1, 0, 0, -6766], [1, 0, -1, 0, -5163], [1, 1, 0, 0, 4987], [2, -1, 1, 0, 4036]];
  function moonAt(t) {
    var jd = julianDay(t + DELTA_T_S), T = (jd - 2451545) / 36525;
    var D = norm360(297.8501921 + 445267.1114034 * T - 0.0018819 * T * T);
    var M = norm360(357.5291092 + 35999.0502909 * T - 0.0001536 * T * T);
    var Mp = norm360(134.9633964 + 477198.8675055 * T + 0.0087414 * T * T);
    var F = norm360(93.2720950 + 483202.0175233 * T - 0.0036539 * T * T);
    var Lp = norm360(218.3164477 + 481267.88123421 * T - 0.0015786 * T * T);
    var E = 1 - 0.002516 * T - 0.0000074 * T * T, sum = 0;
    TERMS.forEach(function (k) {
      var arg = k[0] * D + k[1] * M + k[2] * Mp + k[3] * F, e = Math.abs(k[1]) === 1 ? E : Math.abs(k[1]) === 2 ? E * E : 1;
      sum += k[4] * e * Math.sin(arg * DEG);
    });
    var moonLon = norm360(Lp + sum / 1e6), sunLon = sunPosition(jd).lon;
    var i = 180 - D - 6.289 * Math.sin(Mp * DEG) + 2.100 * Math.sin(M * DEG) - 1.274 * Math.sin((2 * D - Mp) * DEG) -
            0.658 * Math.sin(2 * D * DEG) - 0.214 * Math.sin(2 * Mp * DEG) - 0.110 * Math.sin(D * DEG);
    return { illum: (1 + Math.cos(i * DEG)) / 2, waxing: norm360(moonLon - sunLon) < 180 };
  }

  // Which icon (wx_icon_decide): obs is {when (s), cloud 0-5, precip "", "rain" or "snow"} or null.
  var OBS_FRESH_S = 3 * 3600;
  function decide(lat, lon, now, obs) {
    var ic = { night: !sunIsUp(lat, lon, now), cloud: 0, rain: false, snow: false, moon_illum: 0, moon_waxing: true };
    if (ic.night) { var m = moonAt(now); ic.moon_illum = m.illum; ic.moon_waxing = m.waxing; }
    if (obs && obs.when && now - obs.when < OBS_FRESH_S) {
      ic.cloud = obs.cloud === 3 ? 1 : obs.cloud === 4 ? 2 : obs.cloud === 5 ? 3 : 0; // SCT, BKN, OVC
      ic.snow = obs.precip === "snow";
      ic.rain = obs.precip === "rain";
    }
    if (ic.rain && ic.cloud < 2) ic.cloud = 2; // rain needs a cloud to fall from
    return ic;
  }

  // ---- Drawing (signed distance functions in a unit square, supersampled) ----
  var SS = 4, SUN = 0xFFC83D, MOON_LIT = 0xF4F1E4, MOON_DARK = 0x3A4A5C, CLOUD = 0xDCE4EC, CLOUD_EDGE = 0x8A9AAB,
      RAIN = 0x5FB3FF, SNOW = 0xE6F3FF;
  function rgb(hex, a) { return { r: ((hex >> 16) & 255) / 255, g: ((hex >> 8) & 255) / 255, b: (hex & 255) / 255, a: a }; }
  function over(d, s) {
    var a = s.a + d.a * (1 - s.a);
    if (a <= 0) return;
    d.r = (s.r * s.a + d.r * d.a * (1 - s.a)) / a;
    d.g = (s.g * s.a + d.g * d.a * (1 - s.a)) / a;
    d.b = (s.b * s.a + d.b * d.a * (1 - s.a)) / a;
    d.a = a;
  }
  function sdCircle(x, y, cx, cy, r) { return Math.hypot(x - cx, y - cy) - r; }
  function sdCapsule(x, y, ax, ay, bx, by, h) {
    var px = x - ax, py = y - ay, dx = bx - ax, dy = by - ay, t = (px * dx + py * dy) / (dx * dx + dy * dy);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(px - dx * t, py - dy * t) - h;
  }
  function sdCloud(x, y, cx, cy, s) {
    var d = sdCircle(x, y, cx - 0.22 * s, cy + 0.06 * s, 0.20 * s);
    d = Math.min(d, sdCircle(x, y, cx + 0.02 * s, cy - 0.08 * s, 0.27 * s));
    d = Math.min(d, sdCircle(x, y, cx + 0.25 * s, cy + 0.06 * s, 0.19 * s));
    return Math.min(d, sdCapsule(x, y, cx - 0.22 * s, cy + 0.12 * s, cx + 0.25 * s, cy + 0.12 * s, 0.13 * s));
  }
  function paintBody(sc, x, y, px) {
    var s = sc.bs, cx = sc.bx, cy = sc.by;
    if (!sc.ic.night) {
      if (sdCircle(x, y, cx, cy, 0.21 * s) < 0) over(px, rgb(SUN, 1));
      for (var i = 0; i < 8; i++) {
        var a = i * Math.PI / 4, c = Math.cos(a), sn = Math.sin(a);
        if (sdCapsule(x, y, cx + c * 0.31 * s, cy + sn * 0.31 * s, cx + c * 0.44 * s, cy + sn * 0.44 * s, 0.04 * s) < 0) over(px, rgb(SUN, 1));
      }
      return;
    }
    // The moon: lit past the terminator, an ellipse from the full radius (new) through 0 (quarter) to full.
    var R = 0.36 * s, u = (x - cx) / R, v = (y - cy) / R;
    if (u * u + v * v > 1) return;
    if (!sc.ic.moon_waxing) u = -u; // waning: lit on the left
    var edge = (1 - 2 * sc.ic.moon_illum) * Math.sqrt(Math.max(0, 1 - v * v));
    over(px, u > edge ? rgb(MOON_LIT, 1) : rgb(MOON_DARK, 0.85));
    if (u * u + v * v > 0.8) over(px, rgb(MOON_LIT, 0.3)); // a faint rim, so a new moon still shows
  }
  function paintCloud(sc, x, y, px) {
    if (!sc.cloud) return;
    var d = sdCloud(x, y, sc.cx, sc.cy, sc.cs);
    if (d < 0) over(px, rgb(d > -0.025 ? CLOUD_EDGE : CLOUD, 1));
  }
  function paintRain(sc, x, y, px) {
    for (var i = 0; i < 3; i++) {
      var bx = sc.cx - 0.18 + i * 0.17, by = sc.cy + 0.24;
      if (sdCapsule(x, y, bx, by, bx - 0.07, by + 0.2, 0.035) < 0) over(px, rgb(RAIN, 1));
    }
  }
  function paintSnow(x, y, px) {
    var cx = 0.5, cy = 0.5, L = 0.42, h = 0.04;
    for (var i = 0; i < 3; i++) {
      var a = i * Math.PI / 3 + Math.PI / 2, c = Math.cos(a), s = Math.sin(a);
      var hit = sdCapsule(x, y, cx - c * L, cy - s * L, cx + c * L, cy + s * L, h) < 0;
      for (var end = -1; end <= 1 && !hit; end += 2) {
        var ex = cx + end * c * L * 0.62, ey = cy + end * s * L * 0.62;
        for (var side = -1; side <= 1 && !hit; side += 2) {
          var b = a + side * Math.PI / 4 * (end > 0 ? 1 : -1);
          hit = sdCapsule(x, y, ex, ey, ex + end * Math.cos(b) * 0.14, ey + end * Math.sin(b) * 0.14, h * 0.85) < 0;
        }
      }
      if (hit) { over(px, rgb(SNOW, 1)); return; }
    }
  }
  function scene(ic) {
    var sc = { ic: ic, bx: 0.5, by: 0.5, bs: 1, cloud: false, cx: 0.5, cy: 0.5, cs: 0 };
    var set = function (bx, by, bs, cx, cy, cs) { sc.bx = bx; sc.by = by; sc.bs = bs; sc.cloud = true; sc.cx = cx; sc.cy = cy; sc.cs = cs; };
    if (ic.cloud === 1) set(0.42, 0.42, 0.82, 0.66, 0.68, 0.55);      // a small cloud in front, lower right
    else if (ic.cloud === 2) set(0.38, 0.38, 0.75, 0.55, 0.62, 0.85); // a large cloud covering most of it
    else if (ic.cloud === 3) set(0.34, 0.32, 0.6, 0.52, 0.58, 1.0);   // overcast: a sliver behind
    if (ic.rain && !ic.snow) set(0.36, 0.29, 0.58, 0.54, 0.46, 0.85); // higher, with rain under it
    return sc;
  }

  // Draws the icon into a canvas, size x size pixels; grey and faded when the data is stale.
  function render(canvas, ic, grey) {
    var size = canvas.width, g = canvas.getContext("2d"), img = g.createImageData(size, size), sc = scene(ic);
    for (var py = 0; py < size; py++) {
      for (var pxl = 0; pxl < size; pxl++) {
        var r = 0, gg = 0, b = 0, a = 0;
        for (var sy = 0; sy < SS; sy++) {
          for (var sx = 0; sx < SS; sx++) {
            var x = (pxl + (sx + 0.5) / SS) / size, y = (py + (sy + 0.5) / SS) / size, s = { r: 0, g: 0, b: 0, a: 0 };
            if (ic.snow) paintSnow(x, y, s);
            else { paintBody(sc, x, y, s); paintCloud(sc, x, y, s); if (ic.rain) paintRain(sc, x, y, s); }
            r += s.r * s.a; gg += s.g * s.a; b += s.b * s.a; a += s.a;
          }
        }
        var o = (py * size + pxl) * 4;
        if (a > 0) {
          r /= a; gg /= a; b /= a; a /= SS * SS;
          if (grey) { var l = 0.3 * r + 0.59 * gg + 0.11 * b; r = gg = b = l; a *= 0.55; }
          img.data[o] = r * 255; img.data[o + 1] = gg * 255; img.data[o + 2] = b * 255; img.data[o + 3] = a * 255;
        }
      }
    }
    g.putImageData(img, 0, 0);
  }

  return { sunIsUp: sunIsUp, sunEvent: sunEvent, moonAt: moonAt, decide: decide, render: render };
})();
