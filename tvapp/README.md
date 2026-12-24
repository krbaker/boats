# AIS Display for Samsung TVs

A Tizen web app for Samsung TVs (the Frame, and other models from 2018 on, Tizen 4.0+). It looks like the AIS Data tab of
the display's web page:

- **Middle:** the map, drawn the way the display's own map draws it (vessels sized and coloured by type, course
  vectors, aids to navigation, AIS-SART/MOB/EPIRB beacons, SAR aircraft, AIS weather stations, labels and
  filters). It's drawn over OpenStreetMap tiles with OpenSeaMap seamarks, not a map-builder chart set. As on the
  display, a yellow arrow at the edge shows where the wind comes from (mph, and the gust when it's 10 or more above),
  and a blue one the waves (height and period). ADS-B aircraft from adsb.fi's open data (Settings → Show aircraft, on by
  default) are drawn as the web page draws dump1090's: an icon by emitter category along its track, red in an emergency.
  Between reports each is moved on along its track at its ground speed (up to 20 s), redrawn twice a second.
  With an adsb.lol API key (Settings; free from https://www.adsb.lol/mmb) airline flights get their route from adsb.lol's
  route lookup: the destination after the callsign in the list ("UAL452 →DEN") and the whole route in the details. Each
  callsign is looked up once (batches of up to 20, every 10 s at most) and kept for 2 hours; routes adsb.lol marks
  implausible are left out.
- **Right:** the vessels heard in the last 10 minutes, nearest the centre first, a line each: a pictogram of the type
  on the map's colour for it, the name, speed, distance, and the country's flag (from flagcdn.com) at the right. Aids to navigation are
  on the chart only. Aircraft inside the map's view are mixed in by distance: the flag of the country its ICAO address
  belongs to, a pictogram of its kind, the airline's logo (from its callsign's ICAO designator, Jxck-S/airline-logos via
  jsDelivr), callsign, altitude, speed and distance.
  Emergencies go first, in red with their details open: a vessel that sent a MAYDAY safety message (type 14) in the last
  hour (one not otherwise heard is listed without a position), an active AIS-SART/MOB/EPIRB (navigational status 14, or a
  safety message saying ACTIVE in the last 10 minutes), and an aircraft squawking 7500/7600/7700 or giving an ADS-B
  emergency status, listed even when outside the view. A vessel that sent a PAN PAN (type 14) in the last hour, or whose
  navigational status is Aground, is yellow but stays in its place, its details shown only when picked. On the map,
  emergencies are drawn over everything and labelled first, the yellow ones next, and neither is hidden by the filters.
  Under the list is a status tile for each source.
- **Left:**
  - The clock.
  - A NOAA tide station's graph, the last 6 hours and the next 24. Each high and low has its time above and its
    height in yellow below; the current height is at the top of the yellow "now" bar.
  - The current weather: the display's sun, moon and cloud icon,
    air temperature, water temperature (from the buoy), humidity, the barometer with an arrow tilted by its 3-hour
    change, and today's sunrise and sunset. It comes from the NWS station set in Settings, or if that's blank, the one
    nearest the centre position (usually an airport), found as the display finds it.
  - The NWS marine forecast for a zone, with its watches, warnings and advisories (and a red "!" by its title while one is out).

  The wind arrow uses, in order, a NOAA CO-OPS wind station's 6-minute wind (Settings → NOAA wind station,
  for example 8639348; used while under 30 minutes old), the NDBC buoy's (under 1 hour), then the NWS station's
  hourly wind (under 2 hours).
  Waves need the NDBC buoy; one that reports no wave direction gets its waves as figures in the weather box instead of an arrow.

It has no SDR, network setup, retransmitting or TCP server. Its only inputs are AIS sources: a WebSocket, AISHub, or
both at once.

## AIS sources

**A WebSocket** that sends NMEA 0183 AIS sentences (`!AIVDM`/`!AIVDO`). A message can hold one sentence or several
lines, and a sentence can be split across messages. Time stamps and TAG blocks before a sentence are ignored, as on the
display. Samsung TV web apps can't open plain TCP connections, so a TCP feed needs a bridge. For example,
[websockify](https://github.com/novnc/websockify) on any always-on machine:

    pip install websockify
    websockify 8080 192.168.1.50:10110      # a TCP NMEA feed, e.g. an AIS display's own TCP server

Then set the WebSocket address in the app to `ws://<that machine>:8080/`. To try it without a receiver, run
`python3 tools/ais_sim.py` and bridge port 10110.

**[AISHub](https://www.aishub.net/api)**, for stations that share their data with it. Every sharing station gets an
API key. The app asks for the vessels within 10 nm of the centre position heard in the last 10 minutes, once every
65 seconds (AISHub refuses requests more often than once a minute, so don't use the same key anywhere else at the same
time). AISHub has ships' positions and static data (name, call sign, type, size, destination), but no aids to
navigation, weather stations, beacons' safety messages or SAR aircraft. It also covers other contributors' stations,
so it shows more than your own receiver hears.

**With both:** a vessel's position, speed, course and heading are only replaced by a newer report. A WebSocket report
is timed when it arrives, and an AISHub one by its own time stamp, so a delayed AISHub record never moves a vessel back
to where it was. AISHub's name, type and size only fill in what the vessel's own messages haven't given.

**Source status:** under the vessel list is a tile for each source that's set up: AIS (WebSocket), AISHub, tide,
buoy, wind station, weather station and forecast. Each shows the age of its newest data (`17s`, `5m`, `1h`) and is
green while that's as fresh as the source usually is, orange when it's late, and red when it's old or the source has
failed with nothing to show ("!"). Grey "…" means it's still loading.

| Tile | Green under | Orange under |
|---|---|---|
| AIS (last line received; red while disconnected) | 1 min | 5 min |
| AISHub (last answer) | 2.5 min | 5.5 min |
| Tide (last fetch) | 7 h | 24 h |
| Buoy (newest report) | 75 min | 3 h |
| Wind station (newest report) | 15 min | 30 min |
| Weather station (newest observation) | 90 min | 3 h |
| Forecast (last fetch) | 1 h | 3 h |
| Aircraft (last adsb.fi answer, asked every 5 s) | 15 s | 1 min |

## Remote

| Key | On the map | Picking from the list | In Settings |
|---|---|---|---|
| ◀ ▲ ▼ ▶ | Move the map a quarter of the screen | ▲ ▼ pick the one above / below; ◀ back to the map | ▲ ▼ move between fields; ◀ ▶ change numbers and choices, or move to the field beside |
| CH + / CH − (or ⏩ / ⏪) | Zoom in / out | Zoom in / out | |
| ▶❚❚ | Back to the centre position | Back to the map, at the centre | |
| OK | Short press: pick from the list (the nearest first). Hold: open Settings | Show / hide the details in its row | Tick a box, press a button, or open the keyboard for a text field |
| Back | Leave the app | Hide the details, then back to the map | Close without saving |

The picked vessel or aircraft has a yellow outline in the list and a yellow ring on the map, which centres on it and
follows it. Left alone for two minutes, picking ends and the map goes back to where it was.

On a computer the keyboard stands in: arrows, `+`/`-`, `0`, Enter (held for Settings) and Esc.

Settings opens by itself the first time. The settings (AIS sources, centre position, tide station, forecast zone,
buoy, map tiles and the label and filter options, which work like the display's) are kept on the TV. So are the names,
types and sizes of vessels heard before, so a returning vessel shows its name straight away (Settings → **Forget all
vessels** clears them). The app turns the TV's screen saver off while it runs.

## Building and installing

You need [Tizen Studio](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html)
with the TV extensions, and a Samsung certificate profile (Tizen Studio → Tools → Certificate Manager → new Samsung
profile, with the TV's DUID added: the TV must be connected for that).

1. On the TV, turn on developer mode: open **Apps**, enter `12345` on the remote, switch **Developer mode** on, enter
   your computer's IP address, and restart the TV.
2. Connect, package and install:

       sdb connect <tv-ip>
       tizen package -t wgt -s <certificate-profile> -- /path/to/boats/tvapp
       tizen install -n "AIS Display.wgt" -t <device-name-from-sdb-devices> -- /path/to/boats/tvapp
       tizen run -p AisDisplay.AISDisplay -t <device-name>

   (`tizen package` names the `.wgt` after the app; check the file it reports if the name differs.) You can instead
   import the folder into Tizen Studio as a Tizen web project and use **Run As → Tizen Web Application**.

## Testing on a computer

`tools/tvapp_test.py` loads the app in headless Chromium with the network mocked (map tiles, NOAA and NWS from the
firmware's test fixtures, a WebSocket sending encoded AIS, and AISHub). It checks the decoder against the firmware's
test cases, checks that a delayed AISHub report doesn't overwrite a newer WebSocket one, and saves screenshots:

    pip install playwright pillow && python -m playwright install chromium
    python tools/tvapp_test.py /tmp

Opening `index.html` straight in a desktop browser shows the map and vessels. The tide, buoy and forecast stay
empty there, because a normal web page isn't allowed to fetch from NOAA's and NWS's servers. The TV app is, through
`<access origin="*">` in `config.xml`.

## Files

| File | What it is |
|---|---|
| `config.xml` | The Tizen app's manifest: ID, privileges (internet, TV keys) and network access |
| `index.html`, `css/app.css` | The page, laid out for 1920 × 1080 |
| `js/ais.js` | The AIS decoder and vessel list, a port of `firmware/components/ais/ais.c` and `main/ais/vessel_db.c` |
| `js/map.js` | The map, a port of the web page's map (`firmware/main/web/index.html`) on web-Mercator tiles, with `ui_map.c`'s wind and wave arrows |
| `js/icao.js` | Aircraft countries by ICAO address block (from tar1090's `flags.js`) |
| `js/adsb.js` | Aircraft from adsb.fi (readsb's `aircraft.json`), kinds and emergencies as `components/adsb_parse` |
| `js/panel.js` | Tides, current weather, buoy and marine forecast, parsed as `firmware/main/tide/` and `components/weather_parse/` do |
| `js/sky.js` | Sunrise, sunset, the moon's phase and the weather icon, ports of `astro.c`, `wx.c` and `main/ui/wx_icon_render.c` |
| `js/main.js` | Settings, the WebSocket and AISHub, the vessel list and the remote |

The code avoids language features newer than the 2018 TVs' browser (Chromium 56): no optional chaining, `??`,
object spread or CSS grid. When the display's map or decoder rules change, change these copies to match.
