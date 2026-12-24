// AIS NMEA decoding and the vessel list: a port of the display's decoder
// (firmware/components/ais/ais.c) and vessel database (firmware/main/ais/vessel_db.c,
// met_db.c). Keep the field rules in step with those.
//
// Written for the TV's browser (Chromium 56 and later, Tizen 4.0 / 2018 TVs): no
// optional chaining, no ??, no object spread, no padStart.
"use strict";

var AIS = (function () {
  var FRAG_TIMEOUT_MS = 2000, MAX_FRAGMENTS = 9;
  var VESSEL_EXPIRY_S = 10 * 60, ATON_EXPIRY_S = 3 * 3600;
  var MET_STALE_S = 30 * 60, MET_EXPIRY_S = 2 * 3600;
  var CACHE_KEY = "ais_static_v1", CACHE_MAX = 3000;

  // ---- Sentence framing ----
  var frags = []; // {seq, chan, count, parts[], fill, started}
  var stats = { lines: 0, reports: 0, bad_checksum: 0, ignored: 0, unsupported: 0, last_ms: 0 };

  function findSentence(line) {
    for (var i = line.indexOf("!"); i >= 0; i = line.indexOf("!", i + 1)) {
      if (line.charAt(i + 3) === "V" && line.charAt(i + 4) === "D" && /[MO]/.test(line.charAt(i + 5)) && line.charAt(i + 6) === ",")
        return line.substring(i);
    }
    return null;
  }

  // One line of text: anything before "!xxVDM" (time stamps, TAG blocks) and after the checksum is ignored.
  // Returns a decoded report or null.
  function parseLine(line, now) {
    stats.lines++;
    var s = findSentence(line);
    if (!s) { stats.ignored++; return null; }
    var star = s.indexOf("*");
    if (star < 0 || !/^[0-9A-Fa-f]{2}/.test(s.substr(star + 1, 2))) { stats.bad_checksum++; return null; }
    var sum = 0;
    for (var i = 1; i < star; i++) sum ^= s.charCodeAt(i);
    if (sum !== parseInt(s.substr(star + 1, 2), 16)) { stats.bad_checksum++; return null; }
    var f = s.substring(0, star).split(",");
    if (f.length !== 7) { stats.ignored++; return null; }
    var count = parseInt(f[1], 10), num = parseInt(f[2], 10), seq = f[3] ? parseInt(f[3], 10) : -1;
    var chan = f[4], payload = f[5], fill = f[6] ? parseInt(f[6], 10) : 0;
    if (!(count >= 1 && count <= MAX_FRAGMENTS && num >= 1 && num <= count) || payload.length >= 64 || !(fill >= 0 && fill <= 5)) {
      stats.ignored++;
      return null;
    }
    var full;
    if (count === 1) {
      full = { payload: payload, fill: fill };
    } else {
      frags = frags.filter(function (x) { return now - x.started <= FRAG_TIMEOUT_MS; });
      var slot = null;
      for (var k = 0; k < frags.length; k++) {
        var x = frags[k];
        if (x.seq === seq && x.chan === chan && x.count === count) { slot = x; break; }
      }
      if (!slot) {
        slot = { seq: seq, chan: chan, count: count, parts: [], got: 0, fill: 0, started: now };
        frags.push(slot);
        if (frags.length > 8) frags.shift();
      }
      if (slot.parts[num - 1] === undefined) slot.got++;
      slot.parts[num - 1] = payload;
      if (num === count) slot.fill = fill;
      if (slot.got < count) return null;
      frags.splice(frags.indexOf(slot), 1);
      full = { payload: slot.parts.join(""), fill: slot.fill };
    }
    var r = decodePayload(full.payload, full.fill);
    if (r) { stats.reports++; stats.last_ms = now; } else stats.unsupported++;
    return r;
  }

  // ---- Payload decoding ----
  function Bits(payload, fill) {
    var b = [];
    for (var i = 0; i < payload.length; i++) {
      var v = payload.charCodeAt(i) - 48;
      if (v > 40) v -= 8;
      if (v < 0 || v > 63) return null;
      for (var k = 5; k >= 0; k--) b.push((v >> k) & 1);
    }
    b.length = Math.max(0, b.length - fill);
    this.b = b;
    this.n = b.length;
  }
  Bits.prototype.u = function (start, len) {
    var v = 0;
    for (var i = start; i < start + len; i++) v = v * 2 + (i < this.n ? this.b[i] : 0);
    return v;
  };
  Bits.prototype.s = function (start, len) {
    var v = this.u(start, len), top = Math.pow(2, len - 1);
    return v >= top ? v - 2 * top : v;
  };
  Bits.prototype.str = function (start, nchars) {
    var out = "";
    for (var i = 0; i < nchars; i++) {
      if (start + (i + 1) * 6 > this.n) break;
      var v = this.u(start + i * 6, 6);
      if (v === 0) break; // '@' ends it
      out += String.fromCharCode(v < 32 ? v + 64 : v);
    }
    return out.replace(/ +$/, "");
  };

  function setPos(r, lonRaw, latRaw, div) {
    var lon = lonRaw / div, lat = latRaw / div;
    if (lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90 && !(lon === 0 && lat === 0)) { r.lat = lat; r.lon = lon; }
  }
  function setSog(r, raw) { if (raw < 1023) r.sog = raw / 10; }
  function setCog(r, raw) { if (raw < 3600) r.cog = raw / 10; }
  function setHeading(r, raw) { if (raw < 360) r.heading = raw; }
  function setDims(r, b, start) {
    var d = [b.u(start, 9), b.u(start + 9, 9), b.u(start + 18, 6), b.u(start + 24, 6)];
    if (d[0] + d[1] > 0) r.dim = d;
  }
  function setStr(r, key, b, start, n) { var s = b.str(start, n); if (s) r[key] = s; }

  // Type 8 weather and water: IMO289 met/hydro (DAC 1 FI 31) and the US environmental message (DAC 367 FI 33).
  function metWind(m, speed, gust, dir) {
    if (speed < 127 && dir < 360) { m.wind_kn = speed; m.wind_dir = dir; }
    if (gust < 127) m.gust_kn = gust;
  }
  function metPos(m, lonRaw, latRaw, div) {
    var lon = lonRaw / div, lat = latRaw / div;
    if (lon < -180 || lon > 180 || lat < -90 || lat > 90 || (lon === 0 && lat === 0)) return;
    m.lat = lat; m.lon = lon;
  }
  function metImo(b, r) {
    if (b.n < 350) return;
    var m = { site: "imo" };
    metPos(m, b.s(56, 25), b.s(81, 24), 60000);
    metWind(m, b.u(122, 7), b.u(129, 7), b.u(136, 9));
    var t = b.s(154, 11);
    if (t >= -600 && t <= 600) m.air_c = t / 10;
    var p = b.u(182, 9);
    if (p <= 402) m.pressure_hpa = p + 799;
    var wh = b.u(276, 8);
    if (wh <= 251) m.wave_m = wh / 10;
    var wt = b.s(326, 10);
    if (wt !== 501 && wt / 10 >= -10 && wt / 10 <= 50) m.water_c = wt / 10;
    r.met.push(m);
  }
  function metUs(b, r) {
    var n = Math.floor((b.n - 56) / 112);
    for (var i = 0; i < n; i++) {
      var o = 56 + i * 112, p = o + 27, type = b.u(o, 4), site = b.u(o + 20, 7), m = null;
      for (var k = 0; k < r.met.length; k++) if (r.met[k].site === site) m = r.met[k];
      if (!m) { if (r.met.length === 4) break; m = { site: site }; r.met.push(m); }
      if (type === 0) metPos(m, b.s(p + 6, 28), b.s(p + 34, 27), 600000);
      else if (type === 1) { var nm = b.str(p, 14); if (nm) m.name = nm; }
      else if (type === 2) metWind(m, b.u(p, 7), b.u(p + 7, 7), b.u(p + 14, 9));
      else if (type === 9) {
        var t = b.s(p, 11);
        if (t >= -600 && t <= 600) m.air_c = t / 10;
        var pr = b.u(p + 37, 9);
        if (pr <= 402) m.pressure_hpa = pr + 799;
      }
    }
  }

  function decodePayload(payload, fill) {
    var b = new Bits(payload, fill);
    if (!b.b || b.n < 38) return null;
    var t = b.u(0, 6), r = { type: t, mmsi: b.u(8, 30) };
    switch (t) {
      case 1: case 2: case 3:
        if (b.n < 137) return null;
        r.cls = "A";
        r.nav_status = b.u(38, 4);
        setSog(r, b.u(50, 10));
        setPos(r, b.s(61, 28), b.s(89, 27), 600000);
        setCog(r, b.u(116, 12));
        setHeading(r, b.u(128, 9));
        r.dynamic = true;
        return r;
      case 5:
        if (b.n < 302) return null;
        r.cls = "A";
        setStr(r, "callsign", b, 70, 7);
        setStr(r, "name", b, 112, 20);
        r.ship_type = b.u(232, 8);
        setDims(r, b, 240);
        if (b.u(294, 8)) r.draught = b.u(294, 8) / 10;        // metres; 0 = not given
        if (b.u(40, 30)) r.imo = b.u(40, 30);
        setStr(r, "destination", b, 302, 20);
        return r;
      case 18: case 19:
        if (b.n < 133) return null;
        r.cls = "B";
        setSog(r, b.u(46, 10));
        setPos(r, b.s(57, 28), b.s(85, 27), 600000);
        setCog(r, b.u(112, 12));
        setHeading(r, b.u(124, 9));
        r.dynamic = true;
        if (t === 19 && b.n >= 301) {
          setStr(r, "name", b, 143, 20);
          r.ship_type = b.u(263, 8);
          setDims(r, b, 271);
        }
        return r;
      case 24: {
        r.cls = "B";
        var part = b.u(38, 2);
        if (part === 0) {
          if (b.n < 160) return null;
          setStr(r, "name", b, 40, 20);
        } else if (part === 1) {
          if (b.n < 162) return null;
          r.ship_type = b.u(40, 8);
          setStr(r, "callsign", b, 90, 7);
          setDims(r, b, 132);
        } else return null;
        return r;
      }
      case 9: {
        if (b.n < 128) return null;
        r.cls = "SAR";
        var alt = b.u(38, 12), sog = b.u(50, 10);
        if (alt < 4095) r.alt_m = alt;
        if (sog < 1023) r.sog = sog; // whole knots
        setPos(r, b.s(61, 28), b.s(89, 27), 600000);
        setCog(r, b.u(116, 12));
        r.dynamic = true;
        return r;
      }
      case 21:
        if (b.n < 272) return null;
        r.cls = "AtoN";
        r.aton_type = b.u(38, 5);
        setStr(r, "name", b, 43, 20);
        setPos(r, b.s(164, 28), b.s(192, 27), 600000);
        setDims(r, b, 219);
        r.off_position = b.u(253, 6) <= 59 && b.u(259, 1) === 1; // only with a valid time stamp
        r.virtual = b.u(269, 1) === 1;
        return r;
      case 8: {
        if (b.n < 56) return null;
        var dac = b.u(40, 10), fi = b.u(50, 6);
        r.met = [];
        if (dac === 1 && fi === 31) metImo(b, r);
        else if (dac === 367 && fi === 33) metUs(b, r);
        r.met = r.met.filter(function (m) { return Object.keys(m).length > 1; });
        return r.met.length ? r : null;
      }
      case 14:
        if (b.n < 46) return null;
        r.text = b.str(40, Math.floor((b.n - 40) / 6));
        return r.text ? r : null;
      case 27:
        if (b.n < 95) return null;
        r.cls = "A";
        r.nav_status = b.u(40, 4);
        setPos(r, b.s(44, 18), b.s(62, 17), 600);
        if (b.u(79, 6) < 63) r.sog = b.u(79, 6);
        if (b.u(85, 9) < 360) r.cog = b.u(85, 9);
        r.dynamic = true;
        return r;
      default:
        return null; // base stations (4, 11) are clocks, not targets; the rest aren't drawn
    }
  }

  // An AISHub record (ws.php, format=0: raw AIS values) as a report.
  function fromAishub(h) {
    var num = function (x) { return x === undefined || x === null || x === "" ? undefined : Number(x); };
    var r = { source: "aishub", mmsi: num(h.MMSI), dynamic: true };
    if (!(r.mmsi > 0)) return null;
    if (num(h.TIME) > 0) r.time = num(h.TIME) * 1000;
    var lat = num(h.LATITUDE), lon = num(h.LONGITUDE);
    if (lat !== undefined && lon !== undefined) setPos(r, lon, lat, 600000);
    if (num(h.SOG) !== undefined) setSog(r, num(h.SOG));
    if (num(h.COG) !== undefined) setCog(r, num(h.COG));
    if (num(h.HEADING) !== undefined) setHeading(r, num(h.HEADING));
    if (num(h.NAVSTAT) >= 0 && num(h.NAVSTAT) <= 15) r.nav_status = num(h.NAVSTAT);
    var str = function (x) { return x ? String(x).replace(/@+$/, "").trim() : ""; };
    if (str(h.NAME)) r.name = str(h.NAME);
    if (str(h.CALLSIGN)) r.callsign = str(h.CALLSIGN);
    if (str(h.DEST)) r.destination = str(h.DEST);
    if (num(h.TYPE) > 0 && num(h.TYPE) < 100) r.ship_type = num(h.TYPE);
    if (num(h.DRAUGHT) > 0) r.draught = num(h.DRAUGHT) / 10;  // as the message sends it, in tenths of a metre
    if (num(h.IMO) > 0) r.imo = num(h.IMO);
    var d = [num(h.A) || 0, num(h.B) || 0, num(h.C) || 0, num(h.D) || 0];
    if (d[0] + d[1] > 0) r.dim = d;
    return r;
  }

  // ---- Display strings ----
  function shipTypeStr(t) {
    var names = { 0: "Not available", 30: "Fishing", 31: "Towing", 32: "Towing", 33: "Dredging", 34: "Diving ops",
      35: "Military ops", 36: "Sailing", 37: "Pleasure craft", 50: "Pilot vessel", 51: "Search and rescue", 52: "Tug",
      53: "Port tender", 54: "Anti-pollution", 55: "Law enforcement", 58: "Medical transport", 59: "Noncombatant" };
    if (names[t]) return names[t];
    if (t >= 20 && t <= 29) return "Wing in ground";
    if (t >= 40 && t <= 49) return "High speed craft";
    if (t >= 60 && t <= 69) return "Passenger";
    if (t >= 70 && t <= 79) return "Cargo";
    if (t >= 80 && t <= 89) return "Tanker";
    if (t >= 90 && t <= 99) return "Other";
    return "Reserved";
  }
  var ATON_NAMES = ["Aid to navigation", "Reference point", "RACON", "Fixed structure", "Aid to navigation",
    "Light", "Sector light", "Leading light (front)", "Leading light (rear)",
    "North cardinal beacon", "East cardinal beacon", "South cardinal beacon", "West cardinal beacon",
    "Port hand beacon", "Starboard hand beacon", "Preferred channel beacon (port hand)",
    "Preferred channel beacon (starboard hand)", "Isolated danger beacon", "Safe water beacon", "Special mark beacon",
    "North cardinal buoy", "East cardinal buoy", "South cardinal buoy", "West cardinal buoy",
    "Port hand buoy", "Starboard hand buoy", "Preferred channel buoy (port hand)",
    "Preferred channel buoy (starboard hand)", "Isolated danger buoy", "Safe water buoy", "Special mark buoy",
    "Light vessel / LANBY / rig"];

  // MID -> [ISO code, country] (as ais.c's table).
  var MID = {};
  [[201, 201, "al", "Albania"], [202, 202, "ad", "Andorra"], [203, 203, "at", "Austria"], [204, 204, "pt", "Azores"],
   [205, 205, "be", "Belgium"], [206, 206, "by", "Belarus"], [207, 207, "bg", "Bulgaria"], [208, 208, "va", "Vatican"],
   [209, 210, "cy", "Cyprus"], [211, 211, "de", "Germany"], [212, 212, "cy", "Cyprus"], [213, 213, "ge", "Georgia"],
   [214, 214, "md", "Moldova"], [215, 215, "mt", "Malta"], [216, 216, "am", "Armenia"], [218, 218, "de", "Germany"],
   [219, 220, "dk", "Denmark"], [224, 225, "es", "Spain"], [226, 228, "fr", "France"], [229, 229, "mt", "Malta"],
   [230, 230, "fi", "Finland"], [231, 231, "fo", "Faroe Islands"], [232, 235, "gb", "United Kingdom"], [236, 236, "gi", "Gibraltar"],
   [237, 237, "gr", "Greece"], [238, 238, "hr", "Croatia"], [239, 241, "gr", "Greece"], [242, 242, "ma", "Morocco"],
   [243, 243, "hu", "Hungary"], [244, 246, "nl", "Netherlands"], [247, 247, "it", "Italy"], [248, 249, "mt", "Malta"],
   [250, 250, "ie", "Ireland"], [251, 251, "is", "Iceland"], [252, 252, "li", "Liechtenstein"], [253, 253, "lu", "Luxembourg"],
   [254, 254, "mc", "Monaco"], [255, 255, "pt", "Madeira"], [256, 256, "mt", "Malta"], [257, 259, "no", "Norway"],
   [261, 261, "pl", "Poland"], [262, 262, "me", "Montenegro"], [263, 263, "pt", "Portugal"], [264, 264, "ro", "Romania"],
   [265, 266, "se", "Sweden"], [267, 267, "sk", "Slovakia"], [268, 268, "sm", "San Marino"], [269, 269, "ch", "Switzerland"],
   [270, 270, "cz", "Czech Republic"], [271, 271, "tr", "Turkey"], [272, 272, "ua", "Ukraine"], [273, 273, "ru", "Russia"],
   [274, 274, "mk", "North Macedonia"], [275, 275, "lv", "Latvia"], [276, 276, "ee", "Estonia"], [277, 277, "lt", "Lithuania"],
   [278, 278, "si", "Slovenia"], [279, 279, "rs", "Serbia"],
   [301, 301, "ai", "Anguilla"], [303, 303, "us", "Alaska (USA)"], [304, 305, "ag", "Antigua and Barbuda"],
   [306, 306, "bq", "Caribbean Netherlands"], [307, 307, "aw", "Aruba"], [308, 309, "bs", "Bahamas"], [310, 310, "bm", "Bermuda"],
   [311, 311, "bs", "Bahamas"], [312, 312, "bz", "Belize"], [314, 314, "bb", "Barbados"], [316, 316, "ca", "Canada"],
   [319, 319, "ky", "Cayman Islands"], [321, 321, "cr", "Costa Rica"], [323, 323, "cu", "Cuba"], [325, 325, "dm", "Dominica"],
   [327, 327, "do", "Dominican Republic"], [329, 329, "gp", "Guadeloupe"], [330, 330, "gd", "Grenada"], [331, 331, "gl", "Greenland"],
   [332, 332, "gt", "Guatemala"], [334, 334, "hn", "Honduras"], [336, 336, "ht", "Haiti"], [338, 338, "us", "USA"],
   [339, 339, "jm", "Jamaica"], [341, 341, "kn", "Saint Kitts and Nevis"], [343, 343, "lc", "Saint Lucia"], [345, 345, "mx", "Mexico"],
   [347, 347, "mq", "Martinique"], [348, 348, "ms", "Montserrat"], [350, 350, "ni", "Nicaragua"], [351, 357, "pa", "Panama"],
   [358, 358, "pr", "Puerto Rico"], [359, 359, "sv", "El Salvador"], [361, 361, "pm", "Saint Pierre and Miquelon"],
   [362, 362, "tt", "Trinidad and Tobago"], [364, 364, "tc", "Turks and Caicos"], [366, 369, "us", "USA"], [370, 374, "pa", "Panama"],
   [375, 377, "vc", "Saint Vincent and the Grenadines"], [378, 378, "vg", "British Virgin Islands"],
   [379, 379, "vi", "US Virgin Islands"],
   [401, 401, "af", "Afghanistan"], [403, 403, "sa", "Saudi Arabia"], [405, 405, "bd", "Bangladesh"], [408, 408, "bh", "Bahrain"],
   [410, 410, "bt", "Bhutan"], [412, 414, "cn", "China"], [416, 416, "tw", "Taiwan"], [417, 417, "lk", "Sri Lanka"],
   [419, 419, "in", "India"], [422, 422, "ir", "Iran"], [423, 423, "az", "Azerbaijan"], [425, 425, "iq", "Iraq"],
   [428, 428, "il", "Israel"], [431, 432, "jp", "Japan"], [434, 434, "tm", "Turkmenistan"], [436, 436, "kz", "Kazakhstan"],
   [437, 437, "uz", "Uzbekistan"], [438, 438, "jo", "Jordan"], [440, 441, "kr", "South Korea"], [443, 443, "ps", "Palestine"],
   [445, 445, "kp", "North Korea"], [447, 447, "kw", "Kuwait"], [450, 450, "lb", "Lebanon"], [451, 451, "kg", "Kyrgyzstan"],
   [453, 453, "mo", "Macao"], [455, 455, "mv", "Maldives"], [457, 457, "mn", "Mongolia"], [459, 459, "np", "Nepal"],
   [461, 461, "om", "Oman"], [463, 463, "pk", "Pakistan"], [466, 466, "qa", "Qatar"], [468, 468, "sy", "Syria"],
   [470, 471, "ae", "United Arab Emirates"], [472, 472, "tj", "Tajikistan"], [473, 473, "ye", "Yemen"], [475, 475, "ye", "Yemen"],
   [477, 477, "hk", "Hong Kong"], [478, 478, "ba", "Bosnia and Herzegovina"],
   [501, 501, "tf", "Adelie Land"], [503, 503, "au", "Australia"], [506, 506, "mm", "Myanmar"], [508, 508, "bn", "Brunei"],
   [510, 510, "fm", "Micronesia"], [511, 511, "pw", "Palau"], [512, 512, "nz", "New Zealand"], [514, 515, "kh", "Cambodia"],
   [516, 516, "cx", "Christmas Island"], [518, 518, "ck", "Cook Islands"], [520, 520, "fj", "Fiji"], [523, 523, "cc", "Cocos Islands"],
   [525, 525, "id", "Indonesia"], [529, 529, "ki", "Kiribati"], [531, 531, "la", "Laos"], [533, 533, "my", "Malaysia"],
   [536, 536, "mp", "Northern Mariana Islands"], [538, 538, "mh", "Marshall Islands"], [540, 540, "nc", "New Caledonia"],
   [542, 542, "nu", "Niue"], [544, 544, "nr", "Nauru"], [546, 546, "pf", "French Polynesia"], [548, 548, "ph", "Philippines"],
   [550, 550, "tl", "Timor-Leste"], [553, 553, "pg", "Papua New Guinea"], [555, 555, "pn", "Pitcairn"],
   [557, 557, "sb", "Solomon Islands"], [559, 559, "as", "American Samoa"], [561, 561, "ws", "Samoa"], [563, 566, "sg", "Singapore"],
   [567, 567, "th", "Thailand"], [570, 570, "to", "Tonga"], [572, 572, "tv", "Tuvalu"], [574, 574, "vn", "Vietnam"],
   [576, 577, "vu", "Vanuatu"], [578, 578, "wf", "Wallis and Futuna"],
   [601, 601, "za", "South Africa"], [603, 603, "ao", "Angola"], [605, 605, "dz", "Algeria"],
   [607, 607, "tf", "Saint Paul and Amsterdam"], [608, 608, "sh", "Ascension Island"], [609, 609, "bi", "Burundi"],
   [610, 610, "bj", "Benin"], [611, 611, "bw", "Botswana"], [612, 612, "cf", "Central African Republic"],
   [613, 613, "cm", "Cameroon"], [615, 615, "cg", "Congo"], [616, 616, "km", "Comoros"], [617, 617, "cv", "Cape Verde"],
   [618, 618, "tf", "Crozet Archipelago"], [619, 619, "ci", "Cote d'Ivoire"], [620, 620, "km", "Comoros"],
   [621, 621, "dj", "Djibouti"], [622, 622, "eg", "Egypt"], [624, 624, "et", "Ethiopia"], [625, 625, "er", "Eritrea"],
   [626, 626, "ga", "Gabon"], [627, 627, "gh", "Ghana"], [629, 629, "gm", "Gambia"], [630, 630, "gw", "Guinea-Bissau"],
   [631, 631, "gq", "Equatorial Guinea"], [632, 632, "gn", "Guinea"], [633, 633, "bf", "Burkina Faso"], [634, 634, "ke", "Kenya"],
   [635, 635, "tf", "Kerguelen Islands"], [636, 637, "lr", "Liberia"], [638, 638, "ss", "South Sudan"], [642, 642, "ly", "Libya"],
   [644, 644, "ls", "Lesotho"], [645, 645, "mu", "Mauritius"], [647, 647, "mg", "Madagascar"], [649, 649, "ml", "Mali"],
   [650, 650, "mz", "Mozambique"], [654, 654, "mr", "Mauritania"], [655, 655, "mw", "Malawi"], [656, 656, "ne", "Niger"],
   [657, 657, "ng", "Nigeria"], [659, 659, "na", "Namibia"], [660, 660, "re", "Reunion"], [661, 661, "rw", "Rwanda"],
   [662, 662, "sd", "Sudan"], [663, 663, "sn", "Senegal"], [664, 664, "sc", "Seychelles"], [665, 665, "sh", "Saint Helena"],
   [666, 666, "so", "Somalia"], [667, 667, "sl", "Sierra Leone"], [668, 668, "st", "Sao Tome and Principe"],
   [669, 669, "sz", "Eswatini"], [670, 670, "td", "Chad"], [671, 671, "tg", "Togo"], [672, 672, "tn", "Tunisia"],
   [674, 674, "tz", "Tanzania"], [675, 675, "ug", "Uganda"], [676, 676, "cd", "DR Congo"], [677, 677, "tz", "Tanzania"],
   [678, 678, "zm", "Zambia"], [679, 679, "zw", "Zimbabwe"],
   [701, 701, "ar", "Argentina"], [710, 710, "br", "Brazil"], [720, 720, "bo", "Bolivia"], [725, 725, "cl", "Chile"],
   [730, 730, "co", "Colombia"], [735, 735, "ec", "Ecuador"], [740, 740, "fk", "Falkland Islands"], [745, 745, "gf", "French Guiana"],
   [750, 750, "gy", "Guyana"], [755, 755, "py", "Paraguay"], [760, 760, "pe", "Peru"], [765, 765, "sr", "Suriname"],
   [770, 770, "uy", "Uruguay"], [775, 775, "ve", "Venezuela"]].forEach(function (e) {
    for (var m = e[0]; m <= e[1]; m++) MID[m] = [e[2], e[3]];
  });

  function mmsiMid(mmsi) {
    var mid;
    if (mmsi >= 200000000 && mmsi < 800000000) mid = Math.floor(mmsi / 1000000);
    else if (mmsi >= 800000000 && mmsi < 900000000) mid = Math.floor(mmsi / 100000) % 1000;
    else if (mmsi >= 980000000 && mmsi < 1000000000) mid = Math.floor(mmsi / 10000) % 1000;
    else if (mmsi >= 111000000 && mmsi < 112000000) mid = Math.floor(mmsi / 1000) % 1000;
    else if (mmsi >= 10000000 && mmsi < 100000000) mid = Math.floor(mmsi / 100000);
    else if (mmsi >= 1000000 && mmsi < 10000000) mid = Math.floor(mmsi / 10000);
    else return 0;
    return MID[mid] ? mid : 0;
  }

  // ---- The vessel list ----
  var vessels = {};   // mmsi -> vessel, in the shape the web page's /api/vessels gives
  var met = {};       // key -> station
  var distress = {};  // mmsi -> {t, text, mayday}: its last MAYDAY / beacon ACTIVE safety message
  var urgency = {};   // mmsi -> {t, text}: its last PAN PAN safety message
  var cache = loadCache(), cacheDirty = false;

  function loadCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || {}; } catch (e) { return {}; }
  }
  function saveCache() {
    if (!cacheDirty) return;
    cacheDirty = false;
    var keys = Object.keys(cache);
    if (keys.length > CACHE_MAX) {
      keys.sort(function (a, b) { return cache[a].t - cache[b].t; });
      keys.slice(0, keys.length - CACHE_MAX).forEach(function (k) { delete cache[k]; });
    }
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch (e) { /* full: try again next time */ }
  }
  setInterval(saveCache, 60000);

  var isAircraftMmsi = function (v) { return v.cls === "SAR" || Math.floor(v.mmsi / 1000000) === 111; };

  function typeText(v) {
    if (v.cls === "AtoN") return ATON_NAMES[v.aton_type] || "Aid to navigation";
    if (v.cls === "SAR") return "SAR aircraft";
    if (isAircraftMmsi(v)) return "Aircraft";
    return shipTypeStr(v.ship_type || 0);
  }

  function newVessel(mmsi) {
    var v = { mmsi: mmsi, name: "", ship_type: 0, last: 0 };
    var mid = mmsiMid(mmsi);
    if (mid) { v.flag = MID[mid][0]; v.country = MID[mid][1]; }
    var c = cache[mmsi];
    if (c) {
      if (c.n) v.name = c.n;
      if (c.s) v.ship_type = c.s;
      if (c.d) v.dim = c.d;
      if (c.c) v.callsign = c.c;
      if (c.dr) v.draught = c.dr;
      if (c.i) v.imo = c.i;
      if (c.k) v.cls = c.k;
    }
    return v;
  }

  function update(r, now) {
    if (r.type === 8) {
      r.met.forEach(function (m) {
        var key = r.mmsi + ":" + m.site;
        if (m.site === "imo" && m.lat !== undefined) key += ":" + m.lat.toFixed(3) + "," + m.lon.toFixed(3);
        var s = met[key] || (met[key] = { mmsi: r.mmsi });
        Object.keys(m).forEach(function (k) { s[k] = m[k]; });
        s.last = now;
      });
      return;
    }
    if (r.type === 14) {
      var p = Math.floor(r.mmsi / 1000000), beacon = p === 970 || p === 972 || p === 974;
      var mayday = r.text.indexOf("MAYDAY") >= 0;
      if (!mayday && /PAN[ -]?PAN/.test(r.text)) {
        urgency[r.mmsi] = { t: now, text: r.text };
        var uv = vessels[r.mmsi] || (vessels[r.mmsi] = newVessel(r.mmsi));
        uv.last = Math.max(uv.last || 0, now);
      }
      if (mayday || (beacon && r.text.indexOf("ACTIVE") >= 0)) {
        distress[r.mmsi] = { t: now, text: r.text, mayday: mayday };
        // A sender not heard otherwise still goes in the list (without a position) so its MAYDAY is seen.
        var sv = vessels[r.mmsi] || (vessels[r.mmsi] = newVessel(r.mmsi));
        sv.last = Math.max(sv.last || 0, now);
      }
      return;
    }
    var v = vessels[r.mmsi] || (vessels[r.mmsi] = newVessel(r.mmsi));
    if (r.cls && !(v.cls === "AtoN" && r.cls !== "AtoN")) v.cls = r.cls;
    // When the report was made: the WebSocket's arrive as they're sent (now), AISHub's carry their own
    // time and can be minutes old. Motion and position only ever move forward in time, so a delayed
    // AISHub report never replaces a newer one from the WebSocket.
    var t = Math.min(r.time !== undefined ? r.time : now, now);
    if (r.dynamic && t >= (v.pos_time || 0)) {
      // A position report that leaves out speed, course or heading means "not available now".
      delete v.sog; delete v.cog; delete v.heading;
      ["lat", "lon", "sog", "cog", "heading", "nav_status", "alt_m"].forEach(function (k) { if (r[k] !== undefined) v[k] = r[k]; });
      v.pos_time = t;
    }
    // Static data. AISHub's only fills in what the vessel's own messages haven't given.
    ["name", "callsign", "destination", "dim", "draught", "imo", "aton_type", "virtual", "off_position", "ship_type"].forEach(function (k) {
      if (r[k] === undefined || r[k] === "" || (k === "ship_type" && !r[k])) return;
      if (r.source === "aishub" && v[k] !== undefined && v[k] !== "" && !(k === "ship_type" && !v[k])) return;
      v[k] = r[k];
    });
    if (!r.dynamic && r.lat !== undefined && t >= (v.pos_time || 0)) { v.lat = r.lat; v.lon = r.lon; v.pos_time = t; } // AtoN
    v.last = Math.max(v.last, t);
    if (r.source === "aishub") v.via_hub = true; else v.via_ws = true;
    v.msgs = (v.msgs || 0) + 1;
    if (v.cls !== "AtoN" && (r.name || r.ship_type || r.dim || r.callsign || r.draught || r.imo)) {
      cache[v.mmsi] = { n: v.name || undefined, s: v.ship_type || undefined, d: v.dim, c: v.callsign, dr: v.draught, i: v.imo, k: v.cls, t: Date.now() };
      cacheDirty = true;
    }
  }

  function expire(now) {
    Object.keys(vessels).forEach(function (k) {
      var v = vessels[k], limit = v.cls === "AtoN" ? ATON_EXPIRY_S : VESSEL_EXPIRY_S;
      if (now - v.last > limit * 1000) delete vessels[k];
    });
    Object.keys(met).forEach(function (k) { if (now - met[k].last > MET_EXPIRY_S * 1000) delete met[k]; });
  }

  // The vessels in the web page's /api/vessels shape (class, type, age_s, beacon_active).
  function list(now) {
    expire(now);
    return Object.keys(vessels).map(function (k) {
      var v = vessels[k], o = {};
      Object.keys(v).forEach(function (key) { o[key] = v[key]; });
      o.class = v.cls === "AtoN" ? "Aid to navigation" : v.cls === "SAR" ? "SAR aircraft" : v.cls || "?";
      o.type = typeText(v);
      o.age_s = Math.floor((now - v.last) / 1000);
      var p = Math.floor(v.mmsi / 1000000);
      if (p === 970 || p === 972 || p === 974)
        o.beacon_active = v.nav_status === 14 || (distress[v.mmsi] !== undefined && now - distress[v.mmsi].t < 600000);
      // In distress: a MAYDAY in the last hour (the web page's banner keeps one that long), or an active SART.
      var dm = distress[v.mmsi];
      if (dm && dm.mayday && now - dm.t < 3600000) o.distress = dm.text;
      if (v.nav_status === 14) o.sart_active = true;
      // Urgent, not distress: a PAN PAN in the last hour.
      var um = urgency[v.mmsi];
      if (um && now - um.t < 3600000) o.panpan = um.text;
      return o;
    });
  }

  function metList(now) {
    expire(now);
    return Object.keys(met).map(function (k) {
      var m = met[k], o = {};
      Object.keys(m).forEach(function (key) { o[key] = m[key]; });
      o.stale = now - m.last > MET_STALE_S * 1000;
      return o;
    }).filter(function (m) { return m.lat !== undefined; });
  }

  function forget() { vessels = {}; cache = {}; cacheDirty = true; saveCache(); }

  return { parseLine: parseLine, decodePayload: decodePayload, fromAishub: fromAishub, update: update, list: list, metList: metList,
           stats: stats, forget: forget, shipTypeStr: shipTypeStr };
})();
