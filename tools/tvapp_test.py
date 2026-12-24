"""Drive the TV app (tvapp/) in headless Chromium: decoder checks, then screenshots of a mock scene.

    pip install playwright pillow && python -m playwright install chromium
    python tools/tvapp_test.py [screenshot folder]

Network is mocked: tiles are plain PNGs, NOAA/NWS answers come from the firmware's fixtures
and a synthetic tide, and the AIS server is a mocked WebSocket sending encoded sentences.
"""
import io, json, math, sys, time, datetime
from pathlib import Path
from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
APP = (ROOT / "tvapp" / "index.html").as_uri()
FIX = ROOT / "firmware" / "test" / "host" / "fixtures" / "weather"
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else ".")

# ---- AIS encoder ----
class Bits:
    def __init__(self): self.b = []
    def put(self, v, n):
        v &= (1 << n) - 1
        self.b += [(v >> i) & 1 for i in range(n - 1, -1, -1)]
        return self
    def str(self, s, n):
        s = s.ljust(n, "@")[:n]
        for c in s: self.put(ord(c) - 64 if ord(c) >= 64 else ord(c), 6)
        return self

def deg(d): return int(round(d * 600000))

def sentences(bits, seq=[0]):
    b = bits.b
    n = (len(b) + 5) // 6
    fill = n * 6 - len(b)
    b = b + [0] * fill
    pl = ""
    for i in range(n):
        v = 0
        for k in range(6): v = v << 1 | b[i * 6 + k]
        pl += chr(v + 48 if v < 40 else v + 56)
    parts = [pl[i:i + 60] for i in range(0, len(pl), 60)]
    seq[0] = (seq[0] + 1) % 10
    out = []
    for i, p in enumerate(parts):
        f = fill if i == len(parts) - 1 else 0
        body = f"AIVDM,{len(parts)},{i + 1},{seq[0] if len(parts) > 1 else ''},A,{p},{f}"
        cs = 0
        for c in body: cs ^= ord(c)
        out.append(f"!{body}*{cs:02X}")
    return out

def t1(mmsi, lat, lon, sog, cog, hdg, nav=0):
    return sentences(Bits().put(1, 6).put(0, 2).put(mmsi, 30).put(nav, 4).put(0, 8).put(int(sog * 10), 10).put(0, 1)
                     .put(deg(lon), 28).put(deg(lat), 27).put(int(cog * 10), 12).put(hdg, 9).put(0, 6).put(0, 2).put(0, 3).put(0, 1).put(0, 19))

def t5(mmsi, name, callsign, stype, a, b, c, d, dest, imo=0, draught_m=0.0):
    return sentences(Bits().put(5, 6).put(0, 2).put(mmsi, 30).put(0, 2).put(imo, 30).str(callsign, 7).str(name, 20).put(stype, 8)
                     .put(a, 9).put(b, 9).put(c, 6).put(d, 6).put(1, 4).put(0, 20).put(int(round(draught_m * 10)), 8).str(dest, 20).put(0, 1).put(0, 1))

def t18(mmsi, lat, lon, sog, cog, hdg=511):
    return sentences(Bits().put(18, 6).put(0, 2).put(mmsi, 30).put(0, 8).put(int(sog * 10), 10).put(0, 1)
                     .put(deg(lon), 28).put(deg(lat), 27).put(int(cog * 10), 12).put(hdg, 9).put(0, 6).put(0, 2).put(0, 8).put(0, 20))

def t14(mmsi, text):
    return sentences(Bits().put(14, 6).put(0, 2).put(mmsi, 30).put(0, 2).str(text, len(text)))

def t24a(mmsi, name):
    return sentences(Bits().put(24, 6).put(0, 2).put(mmsi, 30).put(0, 2).str(name, 20))

def t24b(mmsi, stype, a, b, c, d):
    return sentences(Bits().put(24, 6).put(0, 2).put(mmsi, 30).put(1, 2).put(stype, 8).put(0, 42).str("", 7)
                     .put(a, 9).put(b, 9).put(c, 6).put(d, 6).put(0, 6))

def t21(mmsi, atype, name, lat, lon, virtual=False, off=False):
    return sentences(Bits().put(21, 6).put(0, 2).put(mmsi, 30).put(atype, 5).str(name, 20).put(1, 1)
                     .put(deg(lon), 28).put(deg(lat), 27).put(0, 9).put(0, 9).put(0, 6).put(0, 6).put(1, 4)
                     .put(30, 6).put(1 if off else 0, 1).put(0, 8).put(0, 1).put(1 if virtual else 0, 1).put(0, 1).put(0, 1))

def t9(mmsi, lat, lon, alt, sog, cog):
    return sentences(Bits().put(9, 6).put(0, 2).put(mmsi, 30).put(alt, 12).put(sog, 10).put(0, 1)
                     .put(deg(lon), 28).put(deg(lat), 27).put(int(cog * 10), 12).put(0, 40))

def t8met(mmsi, lat, lon, wind, wdir, air_c):
    b = Bits().put(8, 6).put(0, 2).put(mmsi, 30).put(0, 2).put(1, 10).put(31, 6)
    b.put(int(round(lon * 60000)), 25).put(int(round(lat * 60000)), 24).put(0, 1).put(23, 5).put(12, 5).put(0, 6)
    b.put(wind, 7).put(wind + 5, 7).put(wdir, 9).put(wdir, 9).put(int(air_c * 10), 11).put(80, 7).put(100, 10)
    b.put(1013 - 799, 9).put(0, 2).put(127, 7).put(4001, 12).put(3, 2).put(255, 8).put(360, 9)
    b.put(255, 8).put(360, 9).put(31, 5).put(255, 8).put(360, 9).put(31, 5)  # currents 2, 3 n/a
    b.put(12, 8).put(5, 6).put(200, 9).put(255, 8).put(63, 6).put(360, 9).put(3, 4).put(120, 10).put(3, 3).put(510, 9)
    b.put(3, 2).put(0, 6)
    return sentences(b)

LAT0, LON0 = 47.62, -122.42
SCENE = []
SCENE += t5(366123000, "WALLA WALLA", "WDB123", 60, 100, 40, 15, 15, "SEATTLE", imo=8106761, draught_m=5.5) + t1(366123000, 47.605, -122.40, 15.2, 270, 268)
SCENE += t5(538001234, "EVER GIVEN", "V7AB1", 70, 300, 99, 30, 29, "TACOMA") + t1(538001234, 47.65, -122.45, 11.0, 190, 192)
SCENE += t5(636012345, "PACIFIC TANKER", "D5XY", 80, 180, 40, 16, 16, "ANACORTES") + t1(636012345, 47.58, -122.47, 0, 0, 45, nav=1)
SCENE += t5(367555000, "TUG ROSE", "WTR1", 52, 20, 10, 5, 5, "") + t1(367555000, 47.63, -122.38, 6.5, 30, 28)
SCENE += t24a(338111222, "SEA BREEZE") + t24b(338111222, 36, 8, 4, 2, 2) + t18(338111222, 47.64, -122.43, 5.2, 120)
SCENE += t24a(338222333, "FISH ON") + t24b(338222333, 30, 10, 5, 2, 2) + t18(338222333, 47.60, -122.44, 0.1, 0)
SCENE += t21(993672072, 25, "SEATTLE LT 3", 47.6005, -122.3650)
SCENE += t21(993672073, 24, "DUWAMISH LT 2", 47.592, -122.37)
SCENE += t21(993672074, 9, "N CARDINAL", 47.615, -122.48, virtual=True)
SCENE += t9(111366001, 47.66, -122.39, 300, 110, 200)
SCENE += t1(970123456, 47.61, -122.455, 1.0, 90, 511, nav=14)
SCENE += t5(367777000, "LUCKY STRIKE", "WLS1", 37, 10, 4, 2, 2, "") + t1(367777000, 47.62, -122.41, 2.0, 0, 511)
SCENE += t14(367777000, "MAYDAY TAKING ON WATER")
SCENE += t14(367555000, "PAN PAN ENGINE FAILURE")
SCENE += t5(367888000, "ROCKY", "WRK1", 37, 8, 3, 2, 2, "") + t1(367888000, 47.605, -122.43, 0, 0, 511, nav=6)
SCENE += t8met(3669999, 47.635, -122.46, 18, 200, 9.5)


def tile_png():
    im = Image.new("RGB", (256, 256), (170, 211, 223))
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 255, 255], outline=(150, 190, 205))
    buf = io.BytesIO(); im.save(buf, "PNG"); return buf.getvalue()
def empty_png():
    buf = io.BytesIO(); Image.new("RGBA", (256, 256), (0, 0, 0, 0)).save(buf, "PNG"); return buf.getvalue()

def tide_json(interval):
    start = datetime.datetime.now(datetime.timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0) - datetime.timedelta(days=1)
    preds = []
    if interval == "30":
        for i in range(0, 72 * 2 + 48):
            t = start + datetime.timedelta(minutes=30 * i)
            h = 6 + 5 * math.sin(2 * math.pi * (i * 0.5) / 12.42)
            preds.append({"t": t.strftime("%Y-%m-%d %H:%M"), "v": f"{h:.3f}"})
    else:
        for k in range(0, 14):
            hrs = 12.42 * (k / 2) + 12.42 / 4
            t = start + datetime.timedelta(hours=hrs)
            hi = k % 2 == 0
            preds.append({"t": t.strftime("%Y-%m-%d %H:%M"), "v": "11.0" if hi else "1.0", "type": "H" if hi else "L"})
    return json.dumps({"predictions": preds})

HUB_URLS = []
ROUTE_REQS = []
ADSB_URLS = []
def adsb_json():  # readsb's aircraft.json, as adsb.fi sends it
    a = lambda hexid, flight, dlat, dlon, alt, gs, trk, cat, **k: dict(hex=hexid, flight=flight, lat=LAT0 + dlat, lon=LON0 + dlon,
                                                                       alt_baro=alt, gs=gs, track=trk, category=cat, seen_pos=1.2, seen=0.5, **k)
    return json.dumps({"ac": [
        a("a1b2c3", "UAL452  ", 0.01, 0.01, 8400, 260.4, 45.0, "A3", r="N452UA", t="B738"),
        a("a0a0a0", "N911HC  ", -0.01, 0.02, 1200, 95.0, 300.0, "A7"),
        a("adfeed", "BAD7700 ", 0.02, -0.03, 3500, 180.0, 180.0, "A2", squawk="7700", emergency="general"),
        a("abcdef", "FARAWAY ", 0.30, 0.0, 30000, 450.0, 90.0, "A5"),               # outside the view: map only
        a("ab0001", "OLDPOS  ", 0.0, 0.01, 2000, 100.0, 0.0, "A1") | {"seen_pos": 75}, # too old: dropped
        a("ab0002", "", 0.0, -0.01, "ground", 10.0, 0.0, "C1"),                       # an airport vehicle: dropped
    ], "now": time.time(), "total": 6})
def aishub_json():
    now = int(time.time())
    rec = lambda mmsi, t, lat, lon, sog, cog, hdg, name, typ: {
        "MMSI": mmsi, "TIME": t, "LATITUDE": int(lat * 600000), "LONGITUDE": int(lon * 600000), "COG": int(cog * 10),
        "SOG": int(sog * 10), "HEADING": hdg, "ROT": 128, "NAVSTAT": 0, "IMO": 0, "NAME": name, "CALLSIGN": "",
        "TYPE": typ, "A": 50, "B": 20, "C": 8, "D": 8, "DRAUGHT": 30, "DEST": "", "ETA": 1596}
    return json.dumps([{"ERROR": False, "FORMAT": "AIS", "RECORDS": 3}, [
        rec(367000111, now - 30, 47.66, -122.36, 9.0, 135, 136, "HUB ONLY", 60),         # only AISHub has it
        rec(366123000, now - 120, 47.70, -122.30, 3.0, 0, 0, "WRONG NAME", 70),          # older than the WebSocket's
        rec(970123456, now - 30, 47.80, -122.20, 0, 0, 511, "SART FROM HUB", 0),         # a name the WebSocket lacks
    ]])

def buoy_txt():
    """The NDBC fixture, its rows re-dated to the last hour or so (newest first, 10 minutes apart)."""
    out, i = [], 0
    now = datetime.datetime.now(datetime.timezone.utc)
    for line in (FIX / "ndbc_46088.txt").read_text().splitlines():
        if line.startswith("#") or not line.strip():
            out.append(line); continue
        t = now - datetime.timedelta(minutes=10 * i + 5); i += 1
        out.append(t.strftime("%Y %m %d %H %M") + line[16:])
    return "\n".join(out)

def obs_json():
    """Four hourly observations, the newest 74 minutes old (as KNGU was): NW 25 km/h gusting 50, scattered cloud, the barometer down 0.07 inHg in 3 h."""
    now = datetime.datetime.now(datetime.timezone.utc).replace(second=0, microsecond=0)
    feats = []
    for h in range(4):
        q = lambda v: {"value": v}
        feats.append({"properties": {
            "timestamp": (now - datetime.timedelta(hours=h, minutes=74)).isoformat(),
            "textDescription": "Partly Cloudy", "temperature": q(8.0 - h * 0.5), "relativeHumidity": q(81.2),
            "windDirection": q(300), "windSpeed": q(25.0), "windGust": q(50.0 if h == 0 else None),
            "barometricPressure": q((29.90 + 0.07 * h / 3) / 0.00029530), "seaLevelPressure": q(None),
            "cloudLayers": [{"amount": "FEW"}, {"amount": "SCT"}], "presentWeather": []}})
    return json.dumps({"features": feats})

FLAG_COL = {"us": (60, 59, 110), "mh": (0, 56, 147), "lr": (191, 10, 48)}
def flag_png(u):  # a plain stand-in flag, coloured by country
    c = u.rsplit("/", 1)[1][:2]
    im = Image.new("RGB", (32, 24), FLAG_COL.get(c, (200, 200, 200)))
    ImageDraw.Draw(im).rectangle([0, 0, 13, 11], fill=(255, 255, 255))
    b = io.BytesIO(); im.save(b, "PNG"); return b.getvalue()

def route(r):
    u = r.request.url
    if "api.weather.gov/points/" in u:
        return r.fulfill(body=json.dumps({"properties": {"observationStations": "https://api.weather.gov/gridpoints/SEW/124,67/stations"}}))
    if u.endswith("/stations/KSEA"):
        return r.fulfill(body=json.dumps({"properties": {"stationIdentifier": "KSEA", "name": "Seattle-Tacoma International Airport"}}))
    if u.endswith("/stations/KXXX"): return r.fulfill(status=404, body="{}")
    if "/stations?limit=1" in u:
        return r.fulfill(body=(FIX / "nws_stations.json").read_text())
    if "/observations?limit=" in u: return r.fulfill(body=obs_json())
    if "api.adsb.lol/api/0/routeset" in u:
        ROUTE_REQS.append((r.request.headers.get("x-api-key"), r.request.post_data))
        if r.request.headers.get("x-api-key") != "LOLKEY": return r.fulfill(status=201, body="")
        asked = [p["callsign"] for p in json.loads(r.request.post_data)["planes"]]
        ap = lambda icao, iata, loc: {"icao": icao, "iata": iata, "name": loc + " airport", "location": loc}
        out = [{"callsign": "UAL452", "airport_codes": "KSEA-KDEN", "_airport_codes_iata": "SEA-DEN", "plausible": True,
                "_airports": [ap("KSEA", "SEA", "Seattle"), ap("KDEN", "DEN", "Denver")]}]
        return r.fulfill(body=json.dumps([x for x in out if x["callsign"] in asked]), content_type="application/json")
    if "opendata.adsb.fi" in u:
        ADSB_URLS.append(u); return r.fulfill(body=adsb_json(), content_type="application/json")
    if "data.aishub.net" in u:
        HUB_URLS.append(u); return r.fulfill(body=aishub_json(), content_type="application/json")
    if "tile.openstreetmap" in u: return r.fulfill(body=tile_png(), content_type="image/png")
    if "airline-logos" in u:
        return r.fulfill(body=flag_png("x/us.png"), content_type="image/png") if u.endswith("/UAL.png") else r.fulfill(status=404, body="")
    if "flagcdn.com" in u: return r.fulfill(body=flag_png(u), content_type="image/png")
    if "openseamap" in u: return r.fulfill(body=empty_png(), content_type="image/png")
    if "mdapi" in u: return r.fulfill(body=json.dumps({"stations": [{"name": "Seattle"}]}), content_type="application/json")
    if "product=wind" in u:
        if "station=8638610" in u:
            return r.fulfill(body=json.dumps({"error": {"message": "No data was found."}}), content_type="application/json")
        t = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=8)).strftime("%Y-%m-%d %H:%M")
        return r.fulfill(body=json.dumps({"metadata": {"id": "8639348", "name": "Money Point"},
                                          "data": [{"t": t, "s": "7.97", "d": "190.0", "dr": "S", "g": "14.38", "f": "0,0"}]}),
                         content_type="application/json")
    if "datagetter" in u: return r.fulfill(body=tide_json("hilo" if "interval=hilo" in u else "30"), content_type="application/json")
    if "ndbc" in u: return r.fulfill(body=buoy_txt())
    if "tgftp" in u:
        return r.fulfill(body=(FIX / "nws_marine_PZZ135.txt").read_text()) if "/coastal/" in u else r.fulfill(status=404, body="")
    if "alerts" in u: return r.fulfill(body=(FIX / "nws_alerts_marine.json").read_text(), content_type="application/geo+json")
    if u.startswith("file:"): return r.continue_()
    print("unexpected request", u); return r.abort()

SETTINGS = {"ws_url": "ws://aisserver.test:8080/", "aishub_key": "TESTKEY", "center_lat": LAT0, "center_lon": LON0, "zoom": 13,
            "tide_station": "9447130", "wx_zone": "PZZ135", "wx_buoy": "46088", "adsblol_key": "LOLKEY"}

def main():
    errors = []
    with sync_playwright() as p:
        br = p.chromium.launch()
        page = br.new_page(viewport={"width": 1920, "height": 1080}, timezone_id="America/Los_Angeles")
        page.on("console", lambda m: m.type in ("error", "warning") and errors.append(m.text))
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.route("**/*", route)
        def ws_handler(ws):
            blob = ("\r\n".join(SCENE[:6]) + "\r\n").encode()   # as a TCP bridge: binary, cut mid-sentence
            for a, b in ((0, 50), (50, 131), (131, len(blob))): ws.send(blob[a:b])
            for s in SCENE[6:]: ws.send(s)         # and one a message
        page.route_web_socket("ws://aisserver.test:8080/", ws_handler)
        page.add_init_script(f"localStorage.setItem('ais_tv_settings_v1', {json.dumps(json.dumps(SETTINGS))});")
        page.goto(APP)

        # ---- decoder checks against firmware/test/host/test_ais.c ----
        res = page.evaluate("""() => {
          const out = [];
          const ok = (c, what) => { if (!c) out.push('FAIL ' + what); };
          let r = AIS.parseLine('!AIVDM,1,1,,A,15RTgt0PAso;90TKcjM8h6g208CQ,0*4A\\r\\n', 0);
          ok(r && r.type === 1 && r.mmsi === 371798000 && r.cls === 'A', 'type 1 ids');
          ok(r && Math.abs(r.lat - 48.38163) < 1e-4 && Math.abs(r.lon + 123.39538) < 1e-4, 'type 1 pos');
          ok(r && Math.abs(r.sog - 12.3) < 1e-3 && Math.abs(r.cog - 224) < 1e-3 && r.heading === 215, 'type 1 motion');
          ok(AIS.parseLine('!AIVDM,2,1,1,A,55?MbV02;H;s<HtKR20EHE:0@T4@Dn2222222216L961O5Gf0NSQEp6ClRp8,0*1C', 100) === null, 'frag pending');
          r = AIS.parseLine('!AIVDM,2,2,1,A,88888888880,2*25', 200);
          ok(r && r.type === 5 && r.mmsi === 351759000 && r.name === 'EVER DIADEM' && r.callsign === '3FOF8' &&
             r.destination === 'NEW YORK' && r.ship_type === 70 && r.dim.join() === '225,70,1,31', 'type 5');
          AIS.parseLine('!AIVDM,2,1,1,A,55?MbV02;H;s<HtKR20EHE:0@T4@Dn2222222216L961O5Gf0NSQEp6ClRp8,0*1C', 0);
          ok(AIS.parseLine('!AIVDM,2,2,1,A,88888888880,2*25', 2500) === null, 'frag timeout');
          for (const l of ['\\\\s:rORBCOMM000,c:1696300000*4F\\\\!AIVDM,1,1,,A,15RTgt0PAso;90TKcjM8h6g208CQ,0*4A',
                           '2023-10-03T01:02:03.456Z !AIVDM,1,1,,A,15RTgt0PAso;90TKcjM8h6g208CQ,0*4A',
                           '!AIVDM,1,1,,A,15RTgt0PAso;90TKcjM8h6g208CQ,0*4A,rMySource,1696300000']) {
            r = AIS.parseLine(l, 0); ok(r && r.mmsi === 371798000, 'prefix ' + l.slice(0, 20));
          }
          ok(AIS.parseLine('!AIVDM,1,1,,A,15RTgt0PAso;90TKcjM8h6g208CQ,0*4B', 0) === null, 'bad checksum');
          const bc = AIS.stats.bad_checksum;
          ok(AIS.parseLine('$PGHP,1,2023,10,3,1,2,3,0,,,,,*00 !BSVDM,1,1,,A,15RTgt0PAso;90TKcjM8h6g208CQ,0*4A', 0) === null && AIS.stats.bad_checksum === bc + 1, 'BSVDM rejected on checksum');
          ok(AIS.parseLine('garbage !!! ,,,***', 0) === null, 'garbage');
          return out;
        }""")
        print("decoder:", "ok" if not res else res)

        page.wait_for_timeout(4000)
        state = page.evaluate("""() => ({
          vessels: MAP.vessels.map(v => [v.mmsi, v.name, v.type, v.class, v.beacon_active]),
          list: [].map.call(document.querySelectorAll('#vessel_list .v'), e => (e.querySelector('img.fl') ? e.querySelector('img.fl').src.slice(-6, -4) : '--') + ' ' + e.querySelector('b').textContent + ' ' + e.querySelector('.ty').title),
          met: MAP.met.map(m => [m.mmsi, m.wind_kn, m.wind_dir, m.air_c, m.pressure_hpa, m.stale]),
          feed: [].map.call(document.querySelectorAll('#feeds .src'), function (e) { return e.dataset.src + ':' + e.className.replace('src ', '') + ':' + e.textContent; }).join(' '),
          range: document.getElementById('map_range').textContent,
          tide: document.getElementById('tide_info').innerText,
          weather: document.getElementById('wx_title').textContent + ' | ' + document.getElementById('wx_temp').textContent + ' | ' +
                   document.getElementById('wx_info').innerText.split(String.fromCharCode(10)).join(' / ') + ' | forecast alert ! shown: ' + !document.getElementById('fc_alert').hidden,
          markers: JSON.stringify(wxMarkers()),
          fc: document.getElementById('fc_info').innerText.slice(0, 300),
        })""")
        for k, v in state.items(): print(k, ":", v)

        # ---- the two sources together ----
        hub = page.evaluate("""() => {
          const out = [], by = {};
          MAP.vessels.forEach(v => by[v.mmsi] = v);
          const ok = (c, what) => { if (!c) out.push('FAIL ' + what); };
          ok(by[367000111] && by[367000111].name === 'HUB ONLY' && Math.abs(by[367000111].lat - 47.66) < 1e-4, 'AISHub-only vessel');
          const ww = by[366123000];
          ok(ww && Math.abs(ww.lat - 47.605) < 1e-4 && ww.name === 'WALLA WALLA' && ww.ship_type === 60, 'older AISHub report kept off: ' + JSON.stringify(ww));
          ok(by[970123456] && by[970123456].name === 'SART FROM HUB' && Math.abs(by[970123456].lat - 47.61) < 1e-4, 'AISHub fills a missing name only');
          // A newer AISHub report does move a vessel.
          const now = Date.now();
          AIS.update(AIS.fromAishub({MMSI: 367555000, TIME: Math.floor(now / 1000) + 5, LATITUDE: 47.5 * 600000, LONGITUDE: -122.5 * 600000,
                                     SOG: 20, COG: 900, HEADING: 90, NAVSTAT: 0, NAME: 'X', TYPE: 70}), now);
          const tug = AIS.list(now).filter(v => v.mmsi === 367555000)[0];
          ok(tug && tug.lat === 47.5 && tug.sog === 2 && tug.name === 'TUG ROSE' && tug.ship_type === 52, 'newer AISHub moves it: ' + JSON.stringify(tug));
          ok(/^\d+s$/.test(document.querySelector('#feeds [data-src=hub]').textContent) && document.querySelector('#feeds [data-src=hub]').className === 'src ok', 'hub status: ' + document.querySelector('#feeds [data-src=hub]').outerHTML);
          return out;
        }""")
        print("two sources:", "ok" if not hub else hub)
        print("AISHub requests:", HUB_URLS)

        # ---- the weather station: nearest by default, or the one set ----
        wx = lambda: page.evaluate("document.getElementById('wx_title').textContent + ' | ' + document.getElementById('wx_info').innerText.split(String.fromCharCode(10)).pop()")
        before = wx()
        page.evaluate("CFG.wx_obs = 'KSEA'; panelReset();")
        page.wait_for_timeout(1500)
        chosen = wx()
        page.evaluate("CFG.wx_obs = 'KXXX'; panelReset();")
        page.wait_for_timeout(1500)
        unknown = wx()
        page.evaluate("CFG.wx_obs = ''; panelReset();")
        page.wait_for_timeout(1500)
        fails = [w for w, ok in ((before, "Weather · Boeing Field" in before), (chosen, "Weather · Seattle" in chosen),
                                 (unknown, "no such NWS station: KXXX" in unknown)) if not ok]
        print("weather station:", "ok" if not fails else fails)

        # ---- the map's wind: the wind station first, then the buoy, then the weather station ----
        src = lambda: page.evaluate("(function(){var m = wxMarkers(); return [m.wind && m.wind.from, m.wind && Math.round(m.wind.dir), document.getElementById('wx_info').innerText];})()")
        res = {}
        for name, js in (("station", "CFG.wx_wind = '8639348';"), ("no sensor", "CFG.wx_wind = '8638610';"),
                         ("no buoy", "CFG.wx_wind = ''; CFG.wx_buoy = '';")):
            page.evaluate(js + " panelReset();"); page.wait_for_timeout(1500); res[name] = src()
        page.evaluate("CFG.wx_buoy = '46088'; CFG.wx_wind = '8639348'; panelReset();"); page.wait_for_timeout(1500)
        wf = []
        if not (res["station"][0] == "wind" and res["station"][1] == 190 ): wf.append(res["station"])
        if not (res["no sensor"][0] == "buoy" and "no wind reported at station 8638610" in res["no sensor"][2]): wf.append(res["no sensor"])
        if not (res["no buoy"][0] == "obs"): wf.append(res["no buoy"])
        print("wind priority:", "ok" if not wf else wf)

        # ---- names: one size that fits a 20-character name; wider ones shrink on their own, none cut off ----
        names = page.evaluate("""() => {
          const now = Date.now(), t = Math.floor(now / 1000);
          [[367900001, 'MSC MEDITERRANEAN SH', 47.60, -122.34], [367900002, 'WWWWWWWWWWWWWWWWWWWW', 47.61, -122.35]].forEach(function (x) {
            AIS.update(AIS.fromAishub({MMSI: x[0], TIME: t, LATITUDE: x[2] * 600000, LONGITUDE: x[3] * 600000, SOG: 50, COG: 900, HEADING: 90,
                                       NAVSTAT: 0, NAME: x[1], TYPE: 70}), now);
          });
          refresh();
          const rows = [].map.call(document.querySelectorAll('#vessel_list .v b'), b => [b.textContent, getComputedStyle(b).fontSize, b.scrollWidth <= b.clientWidth]);
          return { px: NAME_FIT.px, col: NAME_FIT.col, cut: rows.filter(r => !r[2]), long: rows.filter(r => r[0].length === 20) };
        }""")
        lab = page.evaluate("""() => { const by = {}; MAP.vessels.forEach(v => by[v.mmsi] = v);
          return [vesselLabel(by[338222333]), vesselLabel(by[366123000])]; }""")
        print("labels:", "ok" if lab[0] == "FISH ON" and lab[1] == "WALLA WALLA\n15.2 kn" else ("FAIL", lab))
        ac = page.evaluate("""() => ({
          list: [].map.call(document.querySelectorAll('#vessel_list .v.ac'), e => e.querySelector('b').firstChild.textContent + '|' + e.querySelector('.alt').textContent +
                '|' + e.querySelector('.kn').textContent + '|' + e.querySelector('.ty').style.background),
          map: MAP.aircraft.map(a => a.flight).sort(), count: document.getElementById('vessel_count').textContent,
          tile: (document.querySelector('#feeds [data-src=adsb]') || {}).className,
          extra: [].map.call(document.querySelectorAll('#vessel_list .v.ac'), e => e.querySelector('b').firstChild.textContent + ':' +
                 (e.querySelector('img.fl') ? e.querySelector('img.fl').src.slice(-6, -4) : '--') + ':' +
                 (e.querySelector('.lg img') ? e.querySelector('.lg img').src.split('/').pop() : '-')).sort() })""")
        names_l = [x.split("|")[0] for x in ac["list"]]
        bad = []
        if sorted(names_l) != ["BAD7700", "N911HC", "UAL452"]: bad.append(("list", ac["list"]))
        if ac["map"] != ["BAD7700", "FARAWAY", "N911HC", "UAL452"]: bad.append(("map", ac["map"]))
        if "Aircraft (3)" not in ac["count"]: bad.append(("count", ac["count"]))
        if not any(x.startswith("BAD7700|3,500 ft|180 kn|") and "224, 36, 43" in x for x in ac["list"]): bad.append(("emergency", ac["list"]))
        if ac["extra"] != ["BAD7700:us:-", "N911HC:us:-", "UAL452:us:UAL.png"]: bad.append(("flag/logo", ac["extra"]))
        if ac["tile"] != "src ok": bad.append(("tile", ac["tile"]))
        if not ADSB_URLS or "/lat/" not in ADSB_URLS[0] or "/dist/" not in ADSB_URLS[0]: bad.append(("url", ADSB_URLS[:1]))
        dr = page.evaluate("""() => {  // dead reckoning: 10 s at 360 kn due east is 1 nm east, no further than 20 s
          const a = adsbFrom({hex: 'dd0001', lat: 47.0, lon: -122.0, seen_pos: 0, gs: 360, track: 90, alt_baro: 5000, category: 'A3'}, 0);
          adsbPredict(a, 10000); const one = [a.lat, a.lon];
          adsbPredict(a, 600000); const capped = [a.lat, a.lon];
          a.ground = true; adsbPredict(a, 10000);
          return [one, capped, [a.lat, a.lon]]; }""")
        import math as _m
        east = lambda lon: (lon + 122.0) * 60 * _m.cos(_m.radians(47.0))
        if not (abs(dr[0][0] - 47.0) < 1e-9 and abs(east(dr[0][1]) - 1.0) < 1e-6 and abs(east(dr[1][1]) - 2.0) < 1e-6 and dr[2] == [47.0, -122.0]):
            bad.append(("predict", dr))
        snap = page.evaluate("""() => {  // positions timed from the reply's snapshot, not its arrival
          ADSB.offsets = [];
          const a = snapshotMs({now: 1000}, 1001500);   // arrived 1.5 s after the snapshot (and a clock 0 s off): the quickest yet
          const b = snapshotMs({now: 1005}, 1006200);   // 1.2 s: quicker still, so the offset is 1.2 s
          const c = snapshotMs({now: 1010}, 1013200);   // 3.2 s: this snapshot is 2 s older than the quickest
          return [a, b, c, ADSB.offsets.length]; }""")
        if snap != [1001500, 1006200, 1011200, 3]: bad.append(("snapshot", snap))
        print("aircraft:", "ok" if not bad else ("FAIL", bad), ADSB_URLS[:1], ac["count"])
        em = page.evaluate("""() => [].map.call(document.querySelectorAll('#vessel_list > div'), e => e.className + ':' +
                 ((e.querySelector('b') || {}).firstChild || {textContent: e.textContent.slice(0, 40)}).textContent).slice(0, 6)""")
        # Emergencies lead the list, red, with their details open: the MAYDAY, the SART and the 7700 squawk (in distance order).
        heads = [x.split(":")[0] for x in em[:6]]
        eok = (heads[0::2] == ["v emerg open", "v emerg open", "v emerg open ac"] and all(h.startswith("det emerg") for h in heads[1::2])
               and "LUCKY STRIKE" in em[0] and "MAYDAY TAKING ON WATER" in em[1] and "BAD7700" in em[4] and "Emergency" in em[5])
        print("emergencies:", "ok" if eok else ("FAIL", em))
        wn = page.evaluate("""() => { const rows = [].map.call(document.querySelectorAll('#vessel_list > div'), e => e.className + ':' +
                 ((e.querySelector('b') || {}).firstChild || {textContent: ''}).textContent);
          const order = [], keep = [drawVessel, drawAdsb];  // the map's drawing order
          drawVessel = function (g, v, x, y, o) { order.push(v.name || String(v.mmsi)); return keep[0](g, v, x, y, o); };
          drawAdsb = function (g, a, x, y, o) { order.push(a.flight); return keep[1](g, a, x, y, o); };
          mapDraw(); drawVessel = keep[0]; drawAdsb = keep[1];
          const v = AIS.list(Date.now()).filter(x => x.mmsi === 367555000)[0]; v.nm = 1;
          return { rows: rows, order: order, det: details(v).replace(/<[^>]+>/g, '|') }; }""")
        # Warnings are yellow in their place, closed; the map draws emergencies last (on top), warnings just under them.
        rows = wn["rows"]; ri = lambda n: next((i for i, r in enumerate(rows) if r.endswith(":" + n)), -1)
        top = wn["order"][-5:]
        wok = (rows[ri("TUG ROSE")].startswith("v warn") and rows[ri("ROCKY")].startswith("v warn") and ri("TUG ROSE") > 6
               and "open" not in rows[ri("ROCKY")] and top[1] == "ROCKY" and "TUG ROSE" not in wn["order"][:-4]  # (TUG ROSE is off the view)
               and set(top[2:]) == {"LUCKY STRIKE", "SART FROM HUB", "BAD7700"} and "⚠ PAN PAN: PAN PAN ENGINE FAILURE" in wn["det"])
        print("warnings:", "ok" if wok else ("FAIL", rows, wn["order"], wn["det"][:60]))
        det = page.evaluate("""() => { const v = AIS.list(Date.now()).filter(x => x.mmsi === 366123000)[0]; v.nm = 1;
          return details(v).replace(/<[^>]+>/g, '|'); }""")
        dok = "Length 459 ft · beam 98 ft · draught 18 ft" in det and "IMO 8106761" in det
        print("ship details:", "ok" if dok else ("FAIL", det))
        for _ in range(30):  # route lookups go every 10 s
            if page.evaluate("!!ROUTES.got.UAL452"): break
            page.wait_for_timeout(500)
        page.evaluate("refresh()")
        rt = page.evaluate("""() => { const a = MAP.aircraft.filter(x => x.flight === 'UAL452')[0], b = MAP.aircraft.filter(x => x.flight === 'BAD7700')[0];
          a.nm = 1; b.nm = 1;
          return { row: [].map.call(document.querySelectorAll('#vessel_list .v.ac b'), e => e.textContent).sort(),
                   det: details(a).replace(/<[^>]+>/g, '|'), none: details(b).replace(/<[^>]+>/g, '|'),
                   attrib: !document.getElementById('attrib_routes').hidden }; }""")
        asked = sorted(c for _, body in ROUTE_REQS for c in [p["callsign"] for p in json.loads(body)["planes"]])
        rf = []
        if "UAL452 →DEN" not in rt["row"]: rf.append(("row", rt["row"]))
        if "SEA → DEN · Seattle → Denver" not in rt["det"]: rf.append(("details", rt["det"]))
        if "Route not known" not in rt["none"]: rf.append(("none", rt["none"]))
        if "N911HC" in asked or "UAL452" not in asked or not all(k == "LOLKEY" for k, _ in ROUTE_REQS): rf.append(("asked", asked))
        if not rt["attrib"]: rf.append("attribution")
        print("routes:", "ok" if not rf else ("FAIL", rf), "asked:", asked)
        print("names:", "ok" if not names["cut"] and names["px"] < 20 else "FAIL", names)
        page.screenshot(path=str(OUT / "tv_main.png"))
        page.screenshot(path=str(OUT / "tv_main.png"))

        # ---- picking from the list: short OK; ▼ moves; OK opens the details; Back twice returns ----
        cx0 = page.evaluate("[MAP.cx, MAP.cy]")
        page.keyboard.press("Enter"); page.wait_for_timeout(400)
        p1 = page.evaluate("[PICK.on, PICK.key, document.querySelectorAll('#vessel_list .v.sel').length, MAP.sel]")
        page.keyboard.press("ArrowDown"); page.wait_for_timeout(300)
        second = page.evaluate("[PICK.key, PICK.rows[0] && rowKey(PICK.rows[1] || {})]")
        page.keyboard.press("Enter"); page.wait_for_timeout(500)
        p2 = page.evaluate("""() => { const t = PICK.target, m = mercator(t.lat, t.lon);
          return [PICK.key, PICK.open, (document.querySelector('#vessel_list .v.sel + .det') || {}).innerText || '',
                  Math.abs(m[0] - MAP.cx) < 2 && Math.abs(m[1] - MAP.cy) < 2, document.getElementById('settings').hidden, document.getElementById('keys').textContent]; }""")
        page.screenshot(path=str(OUT / "tv_pick.png"))
        page.keyboard.press("Escape"); page.wait_for_timeout(300)
        p3 = page.evaluate("[PICK.on, PICK.open]")
        page.keyboard.press("Escape"); page.wait_for_timeout(300)
        p4 = page.evaluate("[PICK.on, MAP.sel, document.querySelectorAll('#vessel_list .v.sel').length, MAP.cx, MAP.cy]")
        pf = []
        if not (p1[0] and p1[2] == 1 and p1[1] == p1[3]): pf.append(("start", p1))
        if not (p2[0] == second[0] and second[0] != p1[1] and p2[1] and "nm at" in p2[2] and p2[3] and p2[4]): pf.append(("details", p2))
        if p3 != [True, False]: pf.append(("back once", p3))
        if not (p4[0] is False and p4[1] is None and p4[2] == 0 and abs(p4[3] - cx0[0]) < 1 and abs(p4[4] - cx0[1]) < 1): pf.append(("back twice", p4))
        print("picking:", "ok" if not pf else ("FAIL", pf))
        print("details:", p2[2].replace("\n", " / "))

        page.keyboard.down("Enter"); page.wait_for_timeout(1100); page.keyboard.up("Enter")   # held: settings
        held = page.evaluate("[!document.getElementById('settings').hidden, PICK.on]")
        if held != [True, False]: print("hold OK: FAIL", held)
        page.keyboard.press("ArrowDown")
        page.keyboard.press("ArrowDown")
        page.wait_for_timeout(300)
        page.screenshot(path=str(OUT / "tv_settings.png"))
        page.evaluate("setFocus(focusables().indexOf(document.getElementById('s_help')))")
        page.keyboard.press("Enter")
        page.wait_for_timeout(300)
        opened = page.evaluate("!document.getElementById('help').hidden")
        page.screenshot(path=str(OUT / "tv_help.png"))
        page.keyboard.press("Escape")
        back = page.evaluate("document.getElementById('help').hidden && !document.getElementById('settings').hidden && document.activeElement.id")
        fit = page.evaluate("(function(){var c=document.querySelector('#help .cols'); return c.scrollHeight <= c.clientHeight;})()")
        print("help:", "ok" if opened and back == "s_help" and fit else ("FAIL", opened, back, fit))
        page.keyboard.press("Escape")
        for _ in range(2): page.keyboard.press("Equal")  # zoom in (+) twice
        page.keyboard.press("ArrowRight")
        page.wait_for_timeout(800)
        print("zoomed range:", page.evaluate("document.getElementById('map_range').textContent"))
        page.screenshot(path=str(OUT / "tv_zoomed.png"))
        br.close()
    print("console errors:", errors or "none")

if __name__ == "__main__":
    main()
