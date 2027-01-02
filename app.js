'use strict';

const VERSION = '604';
// Onderin het beginscherm, zodat je ziet of de nieuwste versie geladen is
document.getElementById('ver').textContent = 'v' + VERSION;
const VALHALLA = 'https://valhalla1.openstreetmap.de';
const VALHALLA_MAX = 10;  // zoveel punten per routevraag
const PHOTON = 'https://photon.komoot.io/api/';

// ---------- Zuinig met de zoekdienst ----------
// Photon is gratis en van een ander. Alle vragen naar plekken gaan daarom door één deur: een voor een met een pauze ertussen,
// hooguit 40 per minuut, en wat we al vroegen onthouden we. Geeft de dienst geen antwoord (of zegt hij 'te druk'), dan laten we hem
// eerst 30 seconden met rust, en bij herhaling steeds langer (tot 5 minuten).
const PHOTON_GAP = 300, PHOTON_MAX = 40, PHOTON_WAIT = 7000;
const photonMemo = new Map(), photonSent = [];
let photonLine = Promise.resolve(), photonBad = 0, photonRest = 0, photonMiss = 0;
const photonBusy = () => Date.now() < photonRest;
function photonOk() { photonBad = 0; photonRest = 0; }
function photonFail(status, late) {
  if (!navigator.onLine) return;
  photonBad++;
  if (late || status === 429 || status === 403 || photonBad >= 2) photonRest = Date.now() + Math.min(300000, 30000 * 2 ** Math.max(0, photonBad - 2));
}
addEventListener('online', photonOk);
function photonGet(path, params) {
  const url = `${path}?${new URLSearchParams(params)}`;
  if (photonMemo.has(url)) return photonMemo.get(url);
  const job = photonLine.then(async () => {
    const now = Date.now();
    while (photonSent.length && photonSent[0] < now - 60000) photonSent.shift();
    if (photonBusy() || photonSent.length >= PHOTON_MAX) throw new Error('dienst bezet');
    const wait = (photonSent.at(-1) || 0) + PHOTON_GAP - now;
    if (wait > 0) await new Promise(ok => setTimeout(ok, wait));
    photonSent.push(Date.now());
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), PHOTON_WAIT);
    let status = 0;
    try {
      const res = await fetch(url, { signal: ctl.signal });
      status = res.status;
      if (!res.ok) throw new Error('dienst bezet (' + status + ')');
      const list = (await res.json()).features;
      photonOk();
      return list;
    } catch (e) {
      // Een vraag die de dienst niet snapt (400) is geen drukte
      if (!status || status === 200 || status === 429 || status === 403 || status >= 500) photonFail(status, ctl.signal.aborted);
      throw status && status !== 200 ? e : new Error('dienst bezet');
    } finally { clearTimeout(timer); }
  });
  photonLine = job.catch(() => {});
  if (photonMemo.size > 200) photonMemo.delete(photonMemo.keys().next().value);
  photonMemo.set(url, job);
  job.catch(() => { photonMemo.delete(url); photonMiss++; });
  return job;
}
// Een lijst onthouden, maar niet als de zoekdienst onderweg uitviel of je het filter ondertussen veranderde: dan de volgende keer opnieuw
let filterTurn = 0;
function keepList(memo, key, make) {
  if (!memo.has(key)) {
    const was = photonMiss, turn = filterTurn, p = make();
    memo.set(key, p);
    p.then(() => { if (photonMiss !== was || filterTurn !== turn) memo.delete(key); }, () => memo.delete(key));
  }
  return memo.get(key);
}
// Verkeer (files) van TomTom, via onze eigen worker: daar staat de sleutel, niet in de app.
// Zie het blok Verkeer verderop.
const TT = 'https://verlocidad-backup.verlocidad.workers.dev/tt';
const JAM_SHOW = 180, JAM_CHANGE = 300, TAIL_M = 1000, TAIL_KMH = 70, TRAFFIC_EVERY = 5 * 60 * 1000;
// Verkeersinformatie op de kaart staat standaard uit; aanzetten via het kaartmenu (en dat blijft bewaard)
// Geluid van de app mag naast je muziek klinken (Rik, 2 jan: "Muziek stopt met spelen als ik deze navigatie app open").
// Zonder dit neemt de iPhone aan dat de app alleen wil klinken. Moet gezet zijn voor het eerste geluid
const audioMode = type => { try { if (navigator.audioSession && navigator.audioSession.type !== type) navigator.audioSession.type = type; } catch (e) { /* niet ondersteund */ } };
const AUDIO_REST = 'ambient';
audioMode(AUDIO_REST);
let trafficOn = false;
try { trafficOn = localStorage.getItem('traffic') === '1'; } catch (e) { /* geen opslag */ }
const trafficReady = () => true;
const trafficMode = () => (state.nav ? state.nav.mode : travelMode) === 'auto';
const STYLES = {
  light: 'https://tiles.openfreemap.org/styles/positron',
  dark: 'https://tiles.openfreemap.org/styles/dark',
};
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
const theme = () => (darkQuery.matches ? 'dark' : 'light');
// Het thema waarvoor de kaart nu geladen is. Eigen lagen kleuren daarop mee, niet op het thema van dit moment:
// iOS springt bij een wissel even heen en weer, waardoor lagen anders in de verkeerde kleur bleven staan.
let themeShown = null;
const mapDark = () => (themeShown || theme()) === 'dark';
const DEMO = ['demo', 'navdemo', 'rbtdemo'].some(k => new URLSearchParams(location.search).has(k));

// Kleurschaal op basis van km/u boven of onder de maximumsnelheid.
// In dark mode zijn de uiteinden omgedraaid: stilstand is zwart, max+30 is wit.
const SKY = [135, 206, 235], GREEN = [0, 128, 0], YELLOW = [255, 255, 0], ORANGE = [255, 165, 0],
  RED = [255, 0, 0], PURPLE = [178, 0, 255], WHITE = [255, 255, 255], BLACK = [0, 0, 0];

function scaleColor(speed, limit) {
  const dark = theme() === 'dark';
  const d = speed - limit;  // km/u te hard (positief) of te langzaam (negatief)
  const stops = [[-limit, dark ? BLACK : WHITE]];
  if (limit > 15) stops.push([-15, SKY]);
  stops.push([0, GREEN], [2, YELLOW], [4, ORANGE], [6, RED], [20, PURPLE], [30, dark ? WHITE : BLACK]);
  if (d <= stops[0][0]) return stops[0][1];
  for (let i = 0; i < stops.length - 1; i++) {
    const [a, ca] = stops[i], [b, cb] = stops[i + 1];
    if (d <= b) {
      const f = (d - a) / (b - a);
      return ca.map((c, j) => Math.round(c + (cb[j] - c) * f));
    }
  }
  return stops[stops.length - 1][1];
}

function luminance(c) {
  const l = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2];
}

const $ = id => document.getElementById(id);

// Zonder route op je eigen positie (en bij het openen): ruim uitgezoomd, met de buurt eromheen
const HOME_ZOOM = 14.5;

const state = {
  fix: null,          // laatste GPS-positie {lat, lon, speed, heading, acc, t}
  speedKmh: 0,
  heading: null,
  limit: null,        // geldende maximumsnelheid (km/u) of null
  limitCand: undefined,
  following: true,
  zoom: HOME_ZOOM,
  pitch: 30,          // kanteling tijdens het navigeren; met twee vingers aan te passen
  concept: null,      // getoonde route vanaf een ander vertrekpunt: { nav, stops, mode }
  nav: null,          // actieve route
  dest: null,
  lastRouteAt: 0,
  routing: false,
};
let legView = null;  // het etappe-kaartje dat je bekijkt na swipen; null = het huidige

// ---------- Geo-hulpfuncties (coördinaten als [lon, lat]) ----------
const R = 6371000;
const rad = d => d * Math.PI / 180;
const deg = r => r * 180 / Math.PI;

function dist(a, b) {
  const x = rad(b[0] - a[0]) * Math.cos(rad((a[1] + b[1]) / 2));
  const y = rad(b[1] - a[1]);
  return Math.sqrt(x * x + y * y) * R;
}

function bearing(a, b) {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

function projectOnSegment(p, a, b) {
  const kx = Math.cos(rad(p[1])) * R * Math.PI / 180, ky = R * Math.PI / 180;
  const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky;
  const bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
  const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return { t, d: Math.hypot(ax + t * dx, ay + t * dy), pt: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] };
}

function decodePolyline6(str) {
  const out = [];
  let i = 0, lat = 0, lon = 0;
  while (i < str.length) {
    const vals = [];
    for (let k = 0; k < 2; k++) {
      let shift = 0, result = 0, byte;
      do { byte = str.charCodeAt(i++) - 63; result |= (byte & 31) << shift; shift += 5; } while (byte >= 32);
      vals.push(result & 1 ? ~(result >> 1) : result >> 1);
    }
    lat += vals[0]; lon += vals[1];
    out.push([lon / 1e6, lat / 1e6]);
  }
  return out;
}

function encodePolyline6(coords) {
  let out = '', plat = 0, plon = 0;
  const enc = v => { v = v < 0 ? ~(v << 1) : v << 1; while (v >= 32) { out += String.fromCharCode((32 | (v & 31)) + 63); v >>= 5; } out += String.fromCharCode(v + 63); };
  for (const [lon, lat] of coords) {
    const a = Math.round(lat * 1e6), b = Math.round(lon * 1e6);
    enc(a - plat); enc(b - plon);
    plat = a; plon = b;
  }
  return out;
}

// ---------- Opmaak van getallen ----------
// Het land waar je rijdt (bordkleuren en mijlen), zie syncCountry
let roadCC = 'NL';
// Landen met mijlen en mph
const imperial = () => ['US', 'GB', 'LR', 'MM'].includes(roadCC);
function fmtDist(m) {
  // VS en Verenigd Koninkrijk: mijlen; kort ervoor voet (VS) of yards (VK)
  if (imperial()) {
    const mi = m / 1609.344;
    if (mi >= 0.1) return (mi >= 10 ? Math.round(mi) : dec(Math.round(mi * 10) / 10)) + ' mi';
    return roadCC === 'GB' ? Math.max(10, Math.round(m / 0.9144 / 10) * 10) + ' yd' : Math.max(50, Math.round(m / 0.3048 / 50) * 50) + ' ft';
  }
  if (m >= 1000) return (m >= 10000 ? Math.round(m / 1000) : dec(Math.round(m / 100) / 10)) + ' km';
  if (m >= 100) return Math.round(m / 50) * 50 + ' m';
  return Math.max(10, Math.round(m / 10) * 10) + ' m';
}

function fmtDuration(s) {
  const min = Math.max(1, Math.round(s / 60));
  if (min < 60) return min + ' min';
  return Math.floor(min / 60) + ' u ' + (min % 60) + ' min';
}

function fmtClock(date) {
  return date.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' });
}

let toastTimer;
function toast(msg, ms = 3500) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// Fouten tijdelijk in beeld, zodat ze op de iPhone te zien (en te screenshotten) zijn
window.addEventListener('error', e => toast('Fout: ' + (e.message || e.type) + (e.lineno ? ` (regel ${e.lineno})` : ''), 10000));
window.addEventListener('unhandledrejection', e => toast('Fout: ' + (e.reason && e.reason.message || e.reason), 10000));

// ---------- Kaart ook zonder bereik ----------
// Alle kaartbestanden van OpenFreeMap lopen via het eigen adres 'offline://'. Zo haalt de app
// ze uit de opslag van de browser als er geen bereik is: stijl, letters en symbolen worden
// onderweg bewaard, kaarttegels alleen als ze vooraf zijn opgeslagen (langs een wandelroute).
const MAP_CACHE = 'map-offline-v1';
const OFM_TILEJSON = 'https://tiles.openfreemap.org/planet';
const toOffline = u => u.replace(/^https:\/\//, 'offline://');
// Kaarttegels en hoogtetegels: alleen opgeslagen als ze vooraf geladen zijn
const isMapTile = u => /\/planet\/[^/]+\/\d+\/\d+\/\d+\.pbf$|\/terrarium\/\d+\/\d+\/\d+\.png$/.test(u);

// De opslag één keer openen, en bijhouden welke tegels erin zitten. Zo kost een tegel
// die niet is opgeslagen (bijna altijd) geen trage zoektocht in de opslag: meteen van internet.
let mapCache = null;
const openMapCache = () => mapCache || (mapCache = caches.open(MAP_CACHE).catch(() => null));
const storedTiles = new Set();
const storedReady = openMapCache().then(c => c && c.keys())
  .then(keys => { for (const r of keys || []) if (isMapTile(r.url)) storedTiles.add(r.url); }).catch(() => {});

// Kaarttegels haalt MapLibre zelf op, op de achtergrond (snel). Alleen tegels die langs een
// wandelroute zijn opgeslagen gaan via 'offline://', zodat ze uit de opslag komen.
const transformRequest = url => (storedTiles.has(url) ? { url: toOffline(url) } : undefined);

// Stijlbestanden, symbolen en letters per sessie in het geheugen: elke nieuwe (kleine) kaart
// hoeft er dan niet opnieuw op te wachten
const memo = new Map();

async function mapFetch(url) {
  const cache = await openMapCache();
  // Opgeslagen tegels (langs een gedownloade route) en letters veranderen niet: eerst uit de opslag
  if (cache && (storedTiles.has(url) || url.includes('/fonts/'))) {
    const hit = await cache.match(url);
    if (hit) return hit;
  }
  try {
    const res = await fetch(url);
    if (res.ok && cache && !isMapTile(url)) cache.put(url, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    const hit = cache && await cache.match(url);
    if (hit) return hit;
    throw e;
  }
}

async function loadMapFile(url, type) {
  const res = await mapFetch(url);
  if (!res.ok) throw new Error(`Kaartbestand niet gevonden (${res.status})`);
  if (type === 'json') {
    const data = await res.json();
    return data;
  }
  return res.arrayBuffer();
}

maplibregl.addProtocol('offline', async params => {
  const url = params.url.replace(/^offline:\/\//, 'https://');
  if (isMapTile(url)) return { data: await loadMapFile(url, params.type) };
  // Stijl, symbolen en letters: één keer per sessie ophalen
  const key = params.type + ' ' + url;
  if (!memo.has(key)) memo.set(key, loadMapFile(url, params.type).catch(e => { memo.delete(key); throw e; }));
  const data = await memo.get(key);
  // MapLibre krijgt een eigen kopie: een doorgegeven buffer is daarna leeg
  return { data: data instanceof ArrayBuffer ? data.slice(0) : structuredClone(data) };
});

function offlineStyle(style) {
  style.glyphs = toOffline(style.glyphs);
  if (typeof style.sprite === 'string') style.sprite = toOffline(style.sprite);
  const omt = style.sources.openmaptiles;
  if (omt && omt.url) style.sources.openmaptiles = { ...omt, url: toOffline(omt.url) };
  return style;
}

const tileAt = (lon, lat, z) => [Math.floor((lon + 180) / 360 * 2 ** z),
  Math.floor((1 - Math.log(Math.tan(rad(lat)) + 1 / Math.cos(rad(lat))) / Math.PI) / 2 * 2 ** z)];

// Tegels langs de eerste 80 km van een route (circa twee dagen lopen), 800 m aan weerszijden
function corridorTiles(nav, z) {
  const keys = new Set(), dLat = 800 / 111320;
  for (let i = 0; i < nav.shape.length && nav.cum[i] <= 80000; i++) {
    const [lon, lat] = nav.shape[i], dLon = dLat / Math.cos(rad(lat));
    const [x1, y1] = tileAt(lon - dLon, lat + dLat, z), [x2, y2] = tileAt(lon + dLon, lat - dLat, z);
    for (let x = x1; x <= x2; x++) for (let y = y1; y <= y2; y++) keys.add(x + '/' + y);
  }
  return [...keys].map(k => k.split('/').map(Number));
}

// Bestanden opslaan; wat er al is wordt overgeslagen.
// Geeft ook terug hoeveel er niet gelukt zijn.
async function storeAll(cacheName, urls, parallel = 2) {
  const cache = await caches.open(cacheName);
  let i = 0, missing = 0;
  const next = async () => {
    while (i < urls.length) {
      const url = urls[i++];
      if (await cache.match(url)) { if (cacheName === MAP_CACHE) storedTiles.add(url); continue; }
      try {
        const res = await fetch(url);
        if (res.ok) {
          await cache.put(url, res);
          if (cacheName === MAP_CACHE) storedTiles.add(url);
        } else missing++;
      } catch (e) { missing++; /* volgende keer opnieuw */ }
    }
  };
  // Twee tegelijk: de kaart die je op dat moment bekijkt gaat voor
  await Promise.all(Array.from({ length: parallel }, next));
  return { cache, missing };
}

const tileUrl = (tpl, z, x, y) => tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y);
// Kaarttegels (zoom 10 tot 14) en met de 3D-kaart ook het reliëf (zoom 10 tot 13)
function walkTileUrls(nav, tiles, relief) {
  const urls = [];
  for (let z = 10; z <= 14; z++) for (const [x, y] of corridorTiles(nav, z)) urls.push(tileUrl(tiles, z, x, y));
  if (relief) for (let z = 10; z <= 13; z++) for (const [x, y] of corridorTiles(nav, z)) urls.push(tileUrl(DEM_URL, z, x, y));
  return urls;
}

// De kaart zelf: zoomniveau 10 tot 14 (14 is het scherpste; verder inzoomen gebruikt die tegels),
// plus de letters van de drie lettertypes
// Met de 3D-kaart ook het reliëf (circa 15 MB voor 80 km)
async function preloadMap(nav, relief) {
  const tiles = (await (await mapFetch(OFM_TILEJSON)).json()).tiles[0];
  const urls = walkTileUrls(nav, tiles, relief);
  for (const font of ['Noto Sans Regular', 'Noto Sans Bold', 'Noto Sans Italic']) {
    for (const range of ['0-255', '256-511', '8192-8447']) urls.push(`https://tiles.openfreemap.org/fonts/${font}/${range}.pbf`);
  }
  const { cache, missing } = await storeAll(MAP_CACHE, urls);
  // Hooguit 2000 kaart- en hoogtetegels bewaren (circa 100 MB); de oudste eruit
  const stored = (await cache.keys()).filter(r => isMapTile(r.url));
  const gone = stored.slice(0, Math.max(0, stored.length - 2000)).map(r => r.url);
  for (const url of gone) { await cache.delete(url); storedTiles.delete(url); }
  // Gedownloade routes die daardoor niet meer compleet zijn, moeten opnieuw gedownload worden
  if (gone.length) {
    const goneSet = new Set(gone);
    for (const r of loadSaved().filter(x => x.offline)) {
      const n = await savedNav(r);
      if (!n || walkTileUrls(n, tiles, r.relief).some(u => goneSet.has(u))) {
        storeSaved(loadSaved().map(x => (x.id === r.id ? { ...x, offline: false } : x)));
      }
    }
  }
  return missing;
}

// ---------- Kaart ----------
// Donkere kaart: de standaard 'dark'-stijl is bijna zwart. Deze kleuren maken hem
// iets lichter, met beter zichtbare straten, groene parken en blauwig water.
const DARK_BG = '#23262B';
// Wegen treden terug als je uitzoomt, zoals op de lichte kaart: dan zijn de landsgrenzen de duidelijkste lijnen.
// Vanaf zoom 11 (bij het rijden) hebben ze hun gewone kleur.
const roadFade = (far, near) => ['interpolate', ['linear'], ['zoom'], 7, far, 11, near];
const DARK_PAINT = {
  background: { 'background-color': DARK_BG },
  landuse_residential: { 'fill-color': '#272A30' },
  water: { 'fill-color': '#2B4F78' },
  waterway: { 'line-color': '#2B4F78' },
  landcover_wood: { 'fill-color': '#22402C' },
  landuse_park: { 'fill-color': '#22402C' },
  landcover_ice_shelf: { 'fill-color': DARK_BG },
  building: { 'fill-color': '#30333A', 'fill-outline-color': '#3A3E46' },
  'aeroway-area': { 'fill-color': '#2B2E34' },
  'aeroway-runway': { 'line-color': '#3A3E46' },
  road_area_pier: { 'fill-color': DARK_BG },
  road_pier: { 'line-color': DARK_BG },
  highway_path: { 'line-color': '#4A4F58' },
  highway_minor: { 'line-color': roadFade('#2A2D33', '#5A5F69') },
  highway_major_casing: { 'line-color': '#2A2D33' },
  highway_major_inner: { 'line-color': '#70757F' },
  highway_major_subtle: { 'line-color': roadFade('#2A2D33', '#5A5F69') },
  highway_motorway_casing: { 'line-color': '#2A2D33' },
  highway_motorway_inner: { 'line-color': roadFade('#3A3E46', '#878C96') },
  highway_motorway_subtle: { 'line-color': '#30333A' },
  railway_transit: { 'line-color': '#3D4048' },
  railway_minor: { 'line-color': '#3D4048' },
  railway: { 'line-color': '#3D4048' },
  railway_transit_dashline: { 'line-color': DARK_BG },
  railway_minor_dashline: { 'line-color': DARK_BG },
  railway_dashline: { 'line-color': DARK_BG },
  water_name: { 'text-color': '#9DBBDD', 'text-halo-color': '#2B4F78' },
  highway_name_other: { 'text-color': '#A6AAB2', 'text-halo-color': DARK_BG },
  highway_name_motorway: { 'text-color': '#B4B8C0' },
};
const PLACEHOLDER_DARK = { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': DARK_BG } }] };

// Uitgezoomd (Rik, 25 dec): van de plaatsen alleen de hoofdsteden, en deelstaten en provincies alleen als stippellijn. Hun naam
// komt pas als er nog twee of drie in beeld passen; hoe groot ze zijn zegt 'rank' (1 = Texas, 3 = Beieren, 6 = Tirol).
// Past er ongeveer een land in beeld, dan ook de belangrijkste steden (Rik, 26 dec), uit cities.json (zie tools/cities.py): de
// kaarttegels weten niet bij welk land een stad hoort. Alle plaatsen vanaf CITY_ZOOM: dan past Nederland niet meer in beeld.
const CITY_ZOOM = 6.5;
function zoomedOut(style, dark) {
  const is = (k, v) => ['==', ['get', k], v], not = (k, v) => ['!=', ['get', k], v];
  // Landsgrenzen: in licht en donker even dik, niet op zee, en overal dezelfde lijn. De kaartdata noemt de hele Nederlandse
  // grens 'betwist'; die kreeg eerst een andere lijn dan de rest.
  const at = style.layers.findIndex(l => l['source-layer'] === 'boundary');
  if (at >= 0) {
    const { source } = style.layers[at];
    const line = (id, filter, paint, extra) => ({ id, type: 'line', source, 'source-layer': 'boundary', filter: ['all', not('maritime', 1), ...filter],
      layout: { 'line-join': 'round' }, paint, ...extra });
    // Uitgezoomd steviger dan de wegen en het spoor (farLines), zodat de landen het eerst opvallen
    const land = { 'line-color': ['interpolate', ['linear'], ['zoom'], 7, dark ? '#D5D8DD' : 'hsl(0,0%,35%)', 10, dark ? '#878C96' : 'hsl(0,0%,70%)'], 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 1.2, 5, 2, 12, 3],
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 0, 0.4, 4, 1] };
    const region = line('boundary_state', [is('admin_level', 4), not('disputed', 1)],
      { 'line-color': dark ? '#4A4F58' : 'hsl(0,0%,70%)', 'line-dasharray': [1, 2], 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.8, 7, 1, 12, 2] }, { minzoom: 3 });
    // Op de lichte kaart neemt boundary_3 het vanaf zoom 8 over
    if (!dark) region.maxzoom = 8;
    style.layers.splice(at, 0, region,
      line('boundary_2', [is('admin_level', 2)], land));
    const mine = new Set(style.layers.slice(at, at + 2));
    style.layers = style.layers.filter(l => l['source-layer'] !== 'boundary' || mine.has(l) || l.id === 'boundary_3');
  }
  farLines(style, dark);
  // Namen: /country|continent/ blijft zoals het was
  style.layers = style.layers.flatMap(l => {
    // Wegnummers op de donkere kaart pas vanaf waar de lichte ze toont
    if (/^highway_name/.test(l.id)) return [{ ...l, minzoom: 11 }];
    // Landnamen vet, net als op de lichte kaart
    if (dark && l.id.startsWith('place_country')) return [{ ...l, layout: { ...l.layout, 'text-font': ['Noto Sans Bold'] } }];
    if (l['source-layer'] !== 'place' || /country|continent/.test(l.id)) return [l];
    if (/state/.test(l.id)) {
      const upTo = n => ['all', is('class', 'state'), ['<=', ['coalesce', ['get', 'rank'], 6], n]];
      return [{ ...l, minzoom: 5, filter: ['step', ['zoom'], upTo(2), 6, upTo(5), 7, is('class', 'state')] }];
    }
    // De naam van een hoofdstad mag om de stip heen schuiven, anders valt hij weg achter die van het land
    const around = { 'text-variable-anchor': ['bottom', 'left', 'top', 'right'], 'text-radial-offset': 0.3, 'text-justify': 'auto' };
    if (l.id === 'label_city_capital') return [{ ...l, layout: { ...l.layout, ...around } }];
    const later = { ...l, minzoom: Math.max(l.minzoom || 0, CITY_ZOOM) };
    if (!/city/.test(l.id)) return [later];
    // Botsen twee namen, dan wint de belangrijkste stad; naast een vliegtuigje of treintje schuift de naam opzij (Rotterdam viel weg)
    later.layout = { ...l.layout, ...around, 'symbol-sort-key': ['get', 'rank'],
      ...(dark ? { 'icon-image': ['step', ['zoom'], 'capital', 9, ''], 'icon-size': 0.7, 'icon-optional': false, 'icon-allow-overlap': true, 'text-radial-offset': ['step', ['zoom'], 0.6, 9, 1] } : {}) };
    if (!dark || !l.id.startsWith('place_city')) return [later];
    // De donkere stijl heeft geen aparte laag voor hoofdsteden: die krijgen tot zoom 9 een stip en een vette naam, net als op de
    // lichte kaart (de stip uit de stijl zelf bestaat niet in de plaatjes van de kaart; zie capitalDot)
    const capital = ['all', l.filter, is('capital', 2)], small = { minzoom: 3, maxzoom: 9, filter: capital };
    return [{ ...l, id: l.id + '_capital', ...small, paint: { ...l.paint, 'icon-opacity': 1 }, layout: { ...l.layout, ...around, 'icon-image': 'capital', 'icon-size': 1, 'icon-optional': false, 'icon-allow-overlap': true, 'text-radial-offset': 0.4, 'text-font': ['Noto Sans Bold'],
        'text-size': ['interpolate', ['linear'], ['zoom'], 4, 10, 7, 14] } },
      { ...later, filter: ['step', ['zoom'], ['all', l.filter, not('capital', 2)], 9, l.filter] }];
  });
  // De steden per land: gewone letter en (in donker) een kleinere stip, zodat de hoofdstad eruit springt. Onder zoom 3 hebben de
  // tegels bijna geen hoofdsteden; die komen dan ook uit cities.json. Onder de landnamen, dus die gaan voor.
  const country = style.layers.findIndex(l => l['source-layer'] === 'place' && /country/.test(l.id));
  if (country < 0) return;
  style.sources = { ...style.sources, cities: { type: 'geojson', data: new URL(`cities.json?v=${VERSION}`, location.href).href } };
  const city = (id, capital, extra) => ({ id, type: 'symbol', source: 'cities', ...extra,
    layout: { 'text-field': ['get', 'name'], 'text-font': [capital ? 'Noto Sans Bold' : 'Noto Sans Regular'], 'text-size': dark ? 10 : capital ? 11 : 12, 'text-max-width': 8,
      ...(dark ? { 'text-transform': 'uppercase' } : {}), 'text-variable-anchor': ['bottom', 'left', 'top', 'right'], 'text-radial-offset': 0.4, 'text-justify': 'auto',
      'icon-image': dark ? 'capital' : 'circle_11_black', 'icon-size': dark ? (capital ? 1 : 0.7) : capital ? 0.5 : 0.4, 'icon-allow-overlap': true, 'symbol-sort-key': ['get', 'sort'] },
    paint: dark ? { 'text-color': '#B9BCC3', 'text-halo-color': 'rgba(35,38,43,0.85)', 'text-halo-width': 1, 'text-halo-blur': 1 }
      : { 'text-color': '#000', 'text-halo-color': '#fff', 'text-halo-width': 1, 'text-halo-blur': 1 } });
  // Elke stad vanaf zijn eigen zoom, in stappen van een halve (filters kennen alleen hele zoomstanden)
  const main = [];
  for (let z = 2; z < CITY_ZOOM; z += 0.5) {
    const l = city('cities_' + z * 10, false, { minzoom: z, maxzoom: z + 0.5 });
    l.filter = ['all', ['!', ['has', 'capital']], ['<=', ['get', 'zoom'], z]];
    main.push(l);
  }
  const capitals = city('cities_capital', true, { minzoom: 1.5, maxzoom: 3 });
  capitals.filter = ['has', 'capital'];
  style.layers.splice(country, 0, capitals);
  // Onder de hoofdsteden: Brasília gaat voor Goiânia
  style.layers.splice(style.layers.findIndex(l => l.id.endsWith('_capital')), 0, ...main);
}

// Grote wegen en spoor op de uitgezoomde kaart (Rik, 27 dec). Over landen heen de E-wegen en andere internationale wegen, uit
// lines.json (zie tools/lines.py); past er ongeveer een land in beeld, dan de snelwegen uit de tegels. Spoor op elk niveau, met
// dwarsstreepjes: onder zoom 8 staat het niet in de tegels en komt het ook uit lines.json, vanaf 13 tekent de stijl het zelf.
const LINES_TO = 8;
function farLines(style, dark) {
  const road = ['interpolate', ['linear'], ['zoom'], 3, dark ? '#6E737D' : '#ACACB1', 6, dark ? '#8C919B' : '#8E8E93'];
  const near7 = dark ? '#8C919B' : '#8E8E93', rail = dark ? '#5F646E' : '#A5A5AA';
  const width = (...stops) => ['interpolate', ['linear'], ['zoom'], ...stops];
  const tiles = style.layers.find(l => l.id === 'highway_motorway_inner');
  if (!tiles) return;
  for (const l of style.layers) {
    if (l.id === 'highway_motorway_subtle') Object.assign(l, { minzoom: 5, paint: { 'line-color': road, 'line-opacity': 0.6, 'line-width': width(5, 0.4, 6, 1.4) } });
    if (!dark && /motorway.*casing/.test(l.id)) l.paint = { ...l.paint, 'line-color': ['interpolate', ['linear'], ['zoom'], 8, near7, 11, 'rgb(213, 213, 213)'] };
    if (l.id === 'railway') l.paint = { ...l.paint, 'line-color': rail };
    if (dark && l.id === 'highway_motorway_inner') l.paint = { ...l.paint, 'line-color': ['interpolate', ['linear'], ['zoom'], 7, near7, 11, '#878C96'] };
  }
  style.sources = { ...style.sources, lines: { type: 'geojson', data: EMPTY_FC, tolerance: 0.2 } };
  const line = (id, extra, paint) => ({ id, type: 'line', ...extra, layout: { 'line-join': 'round' }, paint });
  const kind = (t, z) => ['all', ['==', ['get', 't'], t], ['==', ['get', 'z'], z]];
  // Dun lijntje, en eroverheen een brede lijn met heel korte streepjes: de bielzen
  // Uitgezoomd steviger, anders lijkt het op de stippellijn van een provincie
  const railFar = ['interpolate', ['linear'], ['zoom'], 5, dark ? '#7F848F' : '#7C7C82', 8, rail];
  const track = (id, extra) => [line(id, extra, { 'line-color': railFar, 'line-width': width(2, 0.7, 4, 0.9, 8, 1, 13, 1.4) }),
    line(id + '_ties', extra, { 'line-color': railFar, 'line-width': width(2, 2.4, 4, 3, 8, 4, 13, 6), 'line-dasharray': ['step', ['zoom'], ['literal', [0.3, 2.2]], 6, ['literal', [0.3, 3]], 8, ['literal', [0.25, 2.5]]] })];
  // De belangrijkste lijnen al vanaf de hele wereld, de rest vanaf hun eigen zoom
  const far = [3, 4, 5, 6, 7].flatMap(z => track('rail_' + z, { source: 'lines', filter: kind('rail', z), minzoom: z === 3 ? 1.5 : z === 4 ? 3.3 : z, maxzoom: LINES_TO }));
  const near = track('rail_near', { source: tiles.source, 'source-layer': 'transportation', filter: ['all', ['==', ['get', 'class'], 'rail'], ['!', ['has', 'service']]], minzoom: LINES_TO, maxzoom: 13 });
  // Wit met een randje, net als de snelwegen van dichtbij (donker: een lichte lijn met een donker randje). Eerst alle randjes en
  // dan pas de binnenkanten, zodat kruisingen open zijn. Bij zoom 6 even breed als de snelwegen uit de tegels, die het daar overnemen
  const main = [['casing', dark ? '#2A2D33' : near7, { 3: [2, 1.6, 4, 2.4, 6, 3], 5: [4.5, 1.8, 6, 2.6] }], ['inner', dark ? road : '#fff', { 3: [2, 0.7, 4, 1.1, 6, 1.4], 5: [4.5, 0.8, 6, 1.2] }]]
    .flatMap(([part, color, wide]) => [5, 3].map(z => line(`road_${z}_${part}`, { source: 'lines', filter: kind('road', z), minzoom: z === 3 ? 2 : 4.5, maxzoom: 6 }, { 'line-color': color, 'line-width': width(...wide[z]) })));
  // Spoor onder de wegen, de internationale wegen er bovenop
  style.layers.splice(style.layers.findIndex(l => /^highway_|^tunnel_/.test(l.id)), 0, ...far, ...near);
  style.layers.splice(style.layers.findIndex(l => l['source-layer'] === 'boundary'), 0, ...main);
}
// lines.json is groot (ongeveer 0,8 MB): pas ophalen als je zover uitzoomt. Een nieuwe stijl begint weer leeg
function lineData(m) {
  let done = null;
  const load = () => {
    const s = m.getZoom() < LINES_TO && m.getSource('lines');
    if (!s || s === done) return;
    done = s;
    s.setData(new URL('lines.json?v=1', location.href).href);
  };
  m.on('zoom', load);
  m.on('styledata', load);
}

// Het stipje van een hoofdstad op de donkere kaart, in de kleur van de namen
function capitalDot(m) {
  m.on('styleimagemissing', e => {
    if (e.id !== 'capital' || m.hasImage('capital')) return;
    const c = document.createElement('canvas'), g = c.getContext('2d');
    c.width = c.height = 12;
    g.arc(6, 6, 5, 0, 2 * Math.PI);
    g.fillStyle = '#B9BCC3';
    g.fill();
    m.addImage('capital', g.getImageData(0, 0, 12, 12), { pixelRatio: 2 });
  });
}

let darkStyleCache = null;
async function darkStyle() {
  if (darkStyleCache) return darkStyleCache;
  const style = offlineStyle(await (await mapFetch(STYLES.dark)).json());
  for (const layer of style.layers) {
    const paint = DARK_PAINT[layer.id];
    if (paint) layer.paint = { ...layer.paint, ...paint };
    if (layer.id.startsWith('place_')) layer.paint = { ...layer.paint, 'text-color': '#B9BCC3', 'text-halo-color': 'rgba(35,38,43,0.85)' };
  }
  // Bos staat standaard als donker patroon op 40% dekking; vervang door egaal groen
  const wood = style.layers.find(l => l.id === 'landcover_wood');
  if (wood) {
    delete wood.paint['fill-pattern'];
    wood.paint['fill-opacity'] = 0.9;
    // Gras en stadsparken tekent de donkere stijl niet; voeg ze toe onder de wegen
    const at = style.layers.indexOf(wood) + 1;
    style.layers.splice(at, 0,
      { id: 'landcover_grass', type: 'fill', source: wood.source, 'source-layer': 'landcover',
        filter: ['==', ['get', 'class'], 'grass'], paint: { 'fill-color': '#213A29', 'fill-opacity': 0.85 } },
      { id: 'park_area', type: 'fill', source: wood.source, 'source-layer': 'park',
        paint: { 'fill-color': '#22402C', 'fill-opacity': 0.75 } });
  }
  zoomedOut(style, true);
  // Water ligt in deze stijl onder bos en parken: een meer in een natuurgebied werd dan groen.
  // Daarom het water boven het groen, vlak onder de rivieren.
  const water = style.layers.findIndex(l => l.id === 'water');
  if (water >= 0) {
    const [w] = style.layers.splice(water, 1);
    style.layers.splice(style.layers.findIndex(l => l.id === 'waterway'), 0, w);
  }
  darkStyleCache = style;
  return style;
}
// Lichte kaart: net als in dark mode wat meer kleur in water en groen
const LIGHT_PAINT = {
  water: { 'fill-color': '#BDD1DE' },
  waterway: { 'line-color': '#BDD1DE' },
  park: { 'fill-color': '#DDE9D7' },
  landcover_wood: { 'fill-color': '#D3E4CE' },
};
const PLACEHOLDER_LIGHT = { version: 8, sources: {}, layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#F2F3F0' } }] };

let lightStyleCache = null;
async function lightStyle() {
  if (lightStyleCache) return lightStyleCache;
  const style = offlineStyle(await (await mapFetch(STYLES.light)).json());
  for (const layer of style.layers) {
    const paint = LIGHT_PAINT[layer.id];
    if (paint) layer.paint = { ...layer.paint, ...paint };
  }
  // Gras tekent de lichte stijl niet; voeg het toe boven het bos
  const wood = style.layers.find(l => l.id === 'landcover_wood');
  if (wood) {
    style.layers.splice(style.layers.indexOf(wood) + 1, 0,
      { id: 'landcover_grass', type: 'fill', source: wood.source, 'source-layer': 'landcover',
        filter: ['==', ['get', 'class'], 'grass'], paint: { 'fill-color': '#DDE9D7', 'fill-opacity': 0.9 } });
  }
  zoomedOut(style, false);
  lightStyleCache = style;
  return style;
}

// ---------- Kaartsoort: 3D (standaard), plat of luchtfoto ----------
const MAP_KINDS = ['standard', 'terrain', 'satellite'];
let mapKind = 'standard';
try { if (MAP_KINDS.includes(localStorage.getItem('mapKind'))) mapKind = localStorage.getItem('mapKind'); } catch (e) { /* geen opslag */ }

// Hoogtedata (Mapzen/AWS, gratis, wereldwijd) voor reliëf en 3D
// Tot zoomniveau 13 (circa 12 m per pixel): scherp genoeg voor reliëf en de helft lichter
// om onderweg op te slaan dan niveau 14. Loopt via offline:// zodat het zonder bereik werkt.
const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const DEM = { type: 'raster-dem', tiles: [DEM_URL], encoding: 'terrarium', tileSize: 256, maxzoom: 13 };
// Luchtfoto van PDOK: open data, alleen Nederland
const PHOTO = { type: 'raster', tiles: ['https://service.pdok.nl/hwh/luchtfotorgb/wmts/v1_0/Actueel_orthoHR/EPSG:3857/{z}/{x}/{y}.jpeg'],
  tileSize: 256, maxzoom: 19, bounds: [3.2, 50.7, 7.3, 53.6] };
// Gemarkeerde wandelroutes van Waymarked Trails, per soort met een eigen kleur.
// Lopen ze over hetzelfde pad, dan liggen de lijnen naast elkaar.
const TRAIL_TYPES = [
  { key: 'INT', label: 'Internationaal', sub: 'E-paden', color: '#D7263D', offset: -4.5 },
  { key: 'NAT', label: 'Nationaal', sub: 'LAW, GR', color: '#2B6CD9', offset: -1.5 },
  { key: 'REG', label: 'Regionaal', sub: 'streekpaden', color: '#F08C00', offset: 1.5 },
  { key: 'LOC', label: 'Lokaal', sub: 'rondwandelingen', color: '#9B4DCA', offset: 4.5 },
  { key: 'NDS', label: 'Wandelnetwerk', sub: 'knooppunten', color: '#1E8A5A', offset: 7.5 },
];
// Standaard staan alle soorten uit; aanzetten kan in de legenda bij de kaartinstellingen
let trailOff = TRAIL_TYPES.map(t => t.key);
try { trailOff = JSON.parse(localStorage.getItem('trailOff2')) || trailOff; } catch (e) { /* geen opslag */ }
const trailFilter = () => ['!', ['in', ['get', 'g'], ['literal', trailOff]]];
const byTrailType = prop => ['match', ['get', 'g'], ...TRAIL_TYPES.flatMap(t => [t.key, t[prop]]), 0];

function styleFor(base, kind, dark) {
  const style = { ...base, sources: { ...base.sources }, layers: [...base.layers] };
  const at = id => style.layers.findIndex(l => l.id === id);
  if (kind === 'terrain') {
    // Schaduw boven bos en gras, onder water en wegen; de bergen staan rechtop als je kantelt
    style.sources.dem = DEM;
    style.layers.splice(at(dark ? 'water' : 'waterway'), 0, { id: 'hillshade', type: 'hillshade', source: 'dem',
      paint: dark
        ? { 'hillshade-exaggeration': 0.45, 'hillshade-shadow-color': '#000000', 'hillshade-highlight-color': '#4A4F58', 'hillshade-accent-color': '#15171A' }
        : { 'hillshade-exaggeration': 0.4, 'hillshade-shadow-color': '#5A6B78', 'hillshade-highlight-color': '#FFFFFF', 'hillshade-accent-color': '#8A9A8A' } });
    style.terrain = { source: 'dem', exaggeration: 1.2 };
    style.layers.push({ id: 'peaks', type: 'symbol', source: 'openmaptiles', 'source-layer': 'mountain_peak', minzoom: 10,
      filter: ['has', 'name'],
      layout: { 'text-field': ['format', '▲\n', { 'font-scale': 0.8 }, ['get', 'name'], {},
        ['case', ['has', 'ele'], ['concat', '\n', ['to-string', ['get', 'ele']], ' m'], ''], { 'font-scale': 0.85 }],
        'text-font': ['Noto Sans Bold'], 'text-size': 12, 'text-anchor': 'top', 'text-offset': [0, -0.6],
        'symbol-sort-key': ['-', 0, ['coalesce', ['get', 'ele'], 0]] },
      paint: dark
        ? { 'text-color': '#D9B48F', 'text-halo-color': 'rgba(35,38,43,0.9)', 'text-halo-width': 1.5 }
        : { 'text-color': '#6B3E1F', 'text-halo-color': 'rgba(255,255,255,0.9)', 'text-halo-width': 1.5 } });
  }
  if (kind === 'satellite') {
    // Foto boven vlakken en gebouwen; buiten Nederland blijft de gewone kaart zichtbaar.
    // Wegen dun en doorzichtig erover, namen wit met een donkere rand.
    const i = at('aeroway-taxiway');
    style.sources.photo = PHOTO;
    style.layers = style.layers.map((l, j) => {
      if (j < i) return l;
      if (l.type === 'line') return { ...l, paint: { ...l.paint, 'line-opacity': /casing/.test(l.id) ? 0 : 0.35 } };
      if (l.type === 'symbol') return { ...l, paint: { ...l.paint, 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,0.75)', 'text-halo-width': 1.5 } };
      return l;
    });
    style.layers.splice(i, 0, { id: 'photo', type: 'raster', source: 'photo' });
  }
  // Wandelroutes: alleen zichtbaar bij Lopen en flink ingezoomd (zie updateTrails)
  style.sources.trails = { type: 'geojson', data: EMPTY_FC };
  const color = ['match', ['get', 'g'], ...TRAIL_TYPES.flatMap(t => [t.key, t.color]), '#888'];
  style.layers.splice(style.layers.findIndex(l => l.type === 'symbol'), 0,
    { id: 'trails', type: 'line', source: 'trails', filter: trailFilter(), layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': color, 'line-width': 3, 'line-opacity': 0.9, 'line-offset': byTrailType('offset') } });
  style.layers.push({ id: 'trails-label', type: 'symbol', source: 'trails', filter: ['all', trailFilter(), ['!=', ['get', 'ref'], '']],
    layout: { visibility: 'none', 'symbol-placement': 'line', 'symbol-spacing': 280, 'text-field': ['get', 'ref'],
      'text-font': ['Noto Sans Bold'], 'text-size': 12, 'text-offset': [0, -0.9] },
    paint: { 'text-color': color, 'text-halo-color': dark ? DARK_BG : '#ffffff', 'text-halo-width': 2 } });
  return style;
}

// Breedte van het kaartbeeld in meters
function viewWidth(m) {
  const lat = m.getCenter().lat;
  return 40075016.686 * Math.cos(rad(lat)) / (512 * 2 ** m.getZoom()) * m.getContainer().clientWidth;
}

// De routes komen als kaarttegels van zoomniveau 12 (circa 10 km breed), in webmercator
const WMT = 'https://hiking.waymarkedtrails.org/api/v1';
const TRAIL_Z = 12;
// Wandelroutes te zien tot een kaartbeeld van 10 km breed
const TRAIL_VIEW = 10000;
const toMerc = (lon, lat) => [lon * 20037508.34 / 180, Math.log(Math.tan(Math.PI / 4 + rad(lat) / 2)) * 6378137];
const fromMerc = ([x, y]) => [x / 20037508.34 * 180, deg(2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2)];
const tileX = lon => Math.floor((lon + 180) / 360 * 2 ** TRAIL_Z);
const tileY = lat => Math.floor((1 - Math.log(Math.tan(rad(lat)) + 1 / Math.cos(rad(lat))) / Math.PI) / 2 * 2 ** TRAIL_Z);
const tileLat = y => deg(Math.atan(Math.sinh(Math.PI * (1 - 2 * y / 2 ** TRAIL_Z))));
const tileLon = x => x / 2 ** TRAIL_Z * 360 - 180;

// Routes in een gebied, belangrijkste eerst (internationaal, nationaal, regionaal, lokaal)
function trailListUrl(w, s, e, n) {
  const bbox = [...toMerc(w, s), ...toMerc(e, n)].map(Math.round).join(',');
  return `${WMT}/list/by_area?bbox=${bbox}&limit=100`;
}
// Per routetegel: de lijnen en de lijst met routenamen
const trailTileUrls = (x, y) => [`${WMT}/tiles/${TRAIL_Z}/${x}/${y}.json`,
  trailListUrl(tileLon(x), tileLat(y + 1), tileLon(x + 1), tileLat(y))];

// Routetegels gaan naar de schijfopslag van de browser (niet het werkgeheugen),
// zodat vooraf geladen tegels ook zonder bereik werken
const TRAIL_CACHE = 'trail-tiles-v1';
async function trailJson(url) {
  let cache = null;
  try { cache = await caches.open(TRAIL_CACHE); } catch (e) { /* geen opslag */ }
  const hit = cache && await cache.match(url);
  if (hit) return hit.json();
  const res = await fetch(url);
  if (!res.ok) throw new Error('Wandelroutes laden lukt niet');
  if (cache) cache.put(url, res.clone()).catch(() => {});
  return res.json();
}

// Wandelroutes langs de eerste 80 km; hooguit 300 bestanden (circa 150 tegels) bewaren
async function preloadTrails(nav) {
  const urls = corridorTiles(nav, TRAIL_Z).flatMap(([x, y]) => trailTileUrls(x, y));
  const { cache, missing } = await storeAll(TRAIL_CACHE, urls);
  const all = await cache.keys();
  for (const req of all.slice(0, Math.max(0, all.length - 600))) await cache.delete(req);
  return missing;
}

const trailTiles = new Map();
function loadTrailTile(x, y) {
  const key = x + '/' + y;
  if (!trailTiles.has(key)) {
    const p = (async () => {
      const [tileUrl, listUrl] = trailTileUrls(x, y);
      const [tile, routes] = await Promise.all([
        trailJson(tileUrl),
        trailJson(listUrl).then(d => d.results || []).catch(() => []),
      ]);
      const info = new Map(routes.map(r => [r.id, r]));
      const out = [];
      for (const f of tile.features) {
        if (f.properties.type !== 'way' || !f.geometry) continue;
        const g = f.geometry;
        const coordinates = g.type === 'LineString' ? g.coordinates.map(fromMerc) : g.coordinates.map(l => l.map(fromMerc));
        const groups = new Set((f.properties.shields || []).map(sh => sh.split('_')[1]));
        // Knooppuntennetwerken hebben geen routebordje, alleen deze stijl
        if (f.properties.style === 'NDS') groups.add('NDS');
        const rels = (f.properties.top_relations || []).map(id => info.get(id)).filter(Boolean);
        for (const t of TRAIL_TYPES) {
          if (!groups.has(t.key)) continue;
          // Naam alleen bij de grotere routes; lokale rondjes zouden de kaart volschrijven
          const ref = t.key === 'LOC' || t.key === 'NDS' ? '' : [...new Set(rels.filter(r => r.group === t.key).map(r => r.ref || r.name))].join(' · ');
          out.push({ type: 'Feature', geometry: { type: g.type, coordinates }, properties: { g: t.key, ref } });
        }
      }
      return out;
    })();
    p.catch(() => trailTiles.delete(key));
    trailTiles.set(key, p);
    // Hooguit 20 tegels bewaren (de oudste eruit)
    if (trailTiles.size > 20) trailTiles.delete(trailTiles.keys().next().value);
  }
  return trailTiles.get(key);
}

async function updateTrails(m) {
  if (!m || !m.getLayer('trails')) return;
  const width = viewWidth(m);
  const show = travelMode === 'pedestrian' && width <= TRAIL_VIEW && trailOff.length < TRAIL_TYPES.length ? 'visible' : 'none';
  for (const id of ['trails', 'trails-label']) {
    if (m.getLayoutProperty(id, 'visibility') !== show) m.setLayoutProperty(id, 'visibility', show);
  }
  if (show === 'none') return;
  // Alleen het gebied rond het midden (halve beeldbreedte, 1 tot 5 km naar elke kant). De randen van het beeld
  // tellen niet mee: bij een gekantelde 3D-kaart reiken die tot de horizon, tientallen kilometers ver.
  const r = Math.min(5000, Math.max(1000, width / 2));
  const c = m.getCenter(), dLat = r / 111320, dLon = dLat / Math.cos(rad(c.lat));
  const keys = [];
  for (let x = tileX(c.lng - dLon); x <= tileX(c.lng + dLon); x++) {
    for (let y = tileY(c.lat + dLat); y <= tileY(c.lat - dLat); y++) keys.push([x, y]);
  }
  // Alleen opnieuw tekenen als er andere tegels in beeld komen (de kaart beweegt elke seconde mee)
  const key = keys.join(';');
  if (m._trailKey === key) return;
  m._trailKey = key;
  let failed = false;
  const features = (await Promise.all(keys.map(([x, y]) => loadTrailTile(x, y).catch(() => { failed = true; return []; })))).flat();
  if (failed && m._trailKey === key) m._trailKey = null;  // volgende beweging probeert het opnieuw
  const src = m.getSource('trails');
  if (src && m._trailKey === key) src.setData({ type: 'FeatureCollection', features });
}

// Iets doen zodra de kaarttegels in beeld binnen zijn. Niet via 'idle': tijdens het
// navigeren beweegt de kaart elke seconde mee en komt die nooit.
function onSettled(m, fn) {
  let timer = null;
  const check = () => {
    timer = null;
    let ready = false;
    try { ready = m.isStyleLoaded() && m.isSourceLoaded('openmaptiles'); } catch (e) { /* stijl nog niet klaar */ }
    if (ready) fn(); else timer = setTimeout(check, 300);
  };
  const kick = () => { if (!timer) timer = setTimeout(check, 200); };
  m.on('moveend', kick);
  m.on('idle', kick);
  m.on('sourcedata', e => { if (e.tile) kick(); });
}

// Eerst de gewone kaart, dan de wandelroutes
function watchTrails(m) {
  m.on('style.load', () => { m._trailKey = null; });
  onSettled(m, () => updateTrails(m));
}

// Soorten wandelroutes aan of uit; geldt voor alle kaarten
function setTrailType(key, on) {
  trailOff = on ? trailOff.filter(k => k !== key) : [...new Set([...trailOff, key])];
  try { localStorage.setItem('trailOff2', JSON.stringify(trailOff)); } catch (e) { /* geen opslag */ }
  for (const m of [map]) {
    m._trailKey = null;
    updateTrails(m);
    if (!m.getLayer('trails')) continue;
    m.setFilter('trails', trailFilter());
    m.setFilter('trails-label', ['all', trailFilter(), ['!=', ['get', 'ref'], '']]);
  }
}

// Publieke gebouwen iets donkerder. De kaartdata zegt niet wat voor gebouw iets is,
// dus zoeken we de gebouwen waar een kerk, museum, gemeentehuis enz. in ligt.
const PUBLIC_POI = new Set(['place_of_worship', 'museum', 'town_hall', 'library', 'theatre', 'cinema', 'art_gallery',
  'hospital', 'college', 'school', 'police', 'fire_station', 'post', 'castle']);
const EMPTY_FC = { type: 'FeatureCollection', features: [] };
const PUBLIC_NL = { place_of_worship: 'Kerk', museum: 'Museum', town_hall: 'Openbaar gebouw', library: 'Bibliotheek', theatre: 'Theater',
  cinema: 'Bioscoop', art_gallery: 'Galerie', hospital: 'Ziekenhuis', college: 'Hogeschool', school: 'School', police: 'Politie',
  fire_station: 'Brandweer', post: 'Postkantoor', castle: 'Kasteel' };
const PUBLIC_ICON = { place_of_worship: 'ti-building-church', museum: 'ti-building-bank', town_hall: 'ti-building', library: 'ti-books',
  theatre: 'ti-masks-theater', cinema: 'ti-movie', art_gallery: 'ti-palette', hospital: 'ti-building-hospital', college: 'ti-school',
  school: 'ti-school', police: 'ti-shield', fire_station: 'ti-flame', post: 'ti-mail', castle: 'ti-building-castle' };
// Publieke gebouwen met een naam in de kaartdelen die geladen zijn: daar kun je ook op zoeken
let publicPlaces = [];

function inRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function findPublicBuildings(m) {
  const src = m.getSource('public');
  if (!src || !m.getSource('openmaptiles')) return;
  const pois = m.querySourceFeatures('openmaptiles', { sourceLayer: 'poi' })
    .filter(f => f.geometry.type === 'Point' && PUBLIC_POI.has(f.properties.class))
    .map(f => ({ c: f.geometry.coordinates, name: f.properties['name:nl'] || f.properties.name || '', cls: f.properties.class }));
  if (m === map) {
    const seen = new Set();
    publicPlaces = pois.filter(q => q.name && !seen.has(q.name + q.c[0].toFixed(3)) && seen.add(q.name + q.c[0].toFixed(3)))
      .map(q => ({ name: q.name, lon: q.c[0], lat: q.c[1], kind: PUBLIC_NL[q.cls] || 'Openbaar gebouw', icon: PUBLIC_ICON[q.cls] || 'ti-building' }));
  }
  const out = [];
  if (pois.length) {
    for (const b of m.querySourceFeatures('openmaptiles', { sourceLayer: 'building' })) {
      const g = b.geometry;
      const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
      for (const poly of polys) {
        const ring = poly[0];
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const [x, y] of ring) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        const hit = pois.find(({ c: p }) => p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1 && inRing(p, ring));
        if (hit) out.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: poly }, properties: { name: hit.name } });
      }
    }
  }
  src.setData({ type: 'FeatureCollection', features: out });
}

function addPublicLayer(m) {
  if (!m.getLayer('building')) return;
  const dark = mapDark();
  const layers = m.getStyle().layers;
  const next = layers[layers.findIndex(l => l.id === 'building') + 1];
  m.addSource('public', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'public-building', type: 'fill', source: 'public',
    paint: { 'fill-color': dark ? '#3B3F47' : '#D9D8D0', 'fill-outline-color': dark ? '#474B54' : '#C9C8C0' } }, next && next.id);
  // De naam midden in het gebouw, pas flink ingezoomd; onder de straatnamen en de route
  const label = m.getStyle().layers.find(l => l.type === 'symbol');
  m.addLayer({ id: 'public-label', type: 'symbol', source: 'public', minzoom: 16, filter: ['!=', ['get', 'name'], ''],
    layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Italic'], 'text-size': 11.5, 'text-max-width': 8,
      'text-padding': 4 },
    paint: dark
      ? { 'text-color': '#B9BDC6', 'text-halo-color': 'rgba(35,38,43,0.9)', 'text-halo-width': 1.4 }
      : { 'text-color': '#5E5D57', 'text-halo-color': 'rgba(255,255,255,0.9)', 'text-halo-width': 1.4 } }, label && label.id);
  findPublicBuildings(m);
}

// Opnieuw zoeken zodra er nieuwe kaarttegels binnen zijn
// Pas als de kaart klaar is met laden, en alleen ingezoomd (vanaf 15) waar je gebouwen ziet:
// het doorzoeken van alle gebouwen is zwaar en mag het laden niet ophouden
function watchPublicBuildings(m) {
  let fresh = false;
  m.on('style.load', () => addPublicLayer(m));
  m.on('sourcedata', e => { if (e.sourceId === 'openmaptiles' && e.tile) fresh = true; });
  onSettled(m, () => {
    if (!fresh || m.getZoom() < 15) return;
    fresh = false;
    findPublicBuildings(m);
  });
}

// Geheugen sparen: scherpte maximaal 2x en een beperkte voorraad kaarttegels
const PIXEL_RATIO = Math.min(devicePixelRatio || 1, 2) * (window.uiScale || 1);
const SMALL_MAP = { pixelRatio: PIXEL_RATIO, maxTileCacheSize: 30, transformRequest };

const map = new maplibregl.Map({
  container: 'map',
  style: theme() === 'dark' ? PLACEHOLDER_DARK : PLACEHOLDER_LIGHT,
  pixelRatio: PIXEL_RATIO,
  maxTileCacheSize: 80,
  transformRequest,
  center: [5.1214, 52.0907],
  zoom: HOME_ZOOM,
  pitch: 0,
  attributionControl: false,
  dragRotate: false,
  pitchWithRotate: false,
});
capitalDot(map);
lineData(map);
// Twee vingers: samen omhoog of omlaag schuiven kantelt, tegen elkaar in draaien roteert.
// De gekozen kanteling blijft staan, ook als de kaart je weer volgt; navigeren en de
// kaart zonder route hebben elk hun eigen kanteling.
map.on('pitchend', e => { if (e.originalEvent && (state.nav || state.concept)) state.pitch = map.getPitch(); });
// Alleen tijdens het navigeren (ook een conceptroute) is de kaart gekanteld en draait hij mee; anders
// plat met het noorden boven. Kantel of draai je hem zonder navigatie toch, dan stopt het volgen; het kompas zet hem terug.
const camPitch = () => (state.nav || state.concept ? state.pitch : 0);
// Richting waarin de route vertrekt: zo kijk je bij het starten al de goede kant op
function startBearing(shape) {
  const a = shape[0];
  for (let i = 1; i < shape.length; i++) if (dist(a, shape[i]) > 25) return bearing(a, shape[i]);
  return shape.length > 1 ? bearing(a, shape[shape.length - 1]) : 0;
}
// Richting waarin de route bij punt i aankomt
function arriveBearing(shape, i) {
  const b = shape[i];
  for (let j = i - 1; j >= 0; j--) if (dist(shape[j], b) > 25) return bearing(shape[j], b);
  return i + 1 < shape.length ? bearing(b, shape[i + 1]) : 0;
}
// Navigeren: je rijrichting boven; nog stilstaand (richting onbekend): de richting van de route
const camBearing = () => (state.nav ? state.heading ?? startBearing(state.nav.shape) : 0);
watchPublicBuildings(map);
watchTrails(map);
// Kaart weggevallen (meestal geheugen): melden; MapLibre tekent hem opnieuw zodra het kan
map.on('webglcontextlost', () => toast('De kaart is even weggevallen (geheugen). Hij komt vanzelf terug.', 8000));
// Vangnet: gaat er midden in een kaartanimatie iets mis, dan blijft MapLibre hangen en
// tekent hij niets meer (lege kaart). Staat de takenlijst langer dan 2 s 'bezig', dan
// zetten we hem vrij en tekenen opnieuw. Normaal is hij nooit buiten een tekenbeurt bezig.
let stuckSince = 0;
setInterval(() => {
  const q = map._renderTaskQueue;
  if (!q || !q._currentlyRunning) { stuckSince = 0; return; }
  if (!stuckSince) { stuckSince = Date.now(); return; }
  if (Date.now() - stuckSince > 2000) {
    q._currentlyRunning = false;
    stuckSince = 0;
    map.triggerRepaint();
  }
}, 1000);
// Alleen fouten van de stijl zelf; een ontbrekende kaarttegel (bijv. zonder bereik) is geen melding waard
map.on('error', e => { if (!map.isStyleLoaded() && !e.sourceId && !e.tile) toast('Kaart laden lukt niet: ' + (e.error && e.error.message || 'onbekende fout'), 10000); });

const markerEl = document.createElement('div');
markerEl.className = 'car marker dot';
markerEl.innerHTML = '<span class="acc"></span><div><div></div></div>';
const marker = new maplibregl.Marker({ element: markerEl, rotationAlignment: 'map' });
// Een zacht, ademend kringetje rond je positie: zo groot als de GPS-nauwkeurigheid (de straal in meters,
// omgerekend naar pixels op deze zoom en breedtegraad). Hooguit 300 px; kleiner dan 32 px tonen we 32 px,
// zodat hij om de parel heen blijft.
function syncAcc() { sizeAcc(markerEl.firstElementChild, map); }
// Ook voor het kringetje op de zoekkaart (m = die kaart)
function sizeAcc(el, m) {
  if (!state.fix || !state.fix.acc) { el.hidden = true; return; }
  const mpp = 40075016.686 * Math.cos(state.fix.lat * Math.PI / 180) / (512 * 2 ** m.getZoom());
  el.hidden = false;
  const d = Math.round(Math.min(300, Math.max(32, 2 * state.fix.acc / mpp)));
  el.style.setProperty('--d', d + 'px');
  // Bij het uitademen krimpt hij tot de maat van de parel (18 px)
  el.style.setProperty('--s', (18 / d).toFixed(3));
  el.classList.toggle('night', mapDark());
}
map.on('zoom', () => { if (markerOn) syncAcc(); });

let routeCoords = [];
const lineFeature = coords => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: {} });

// Routelijnen even dik op elke zoom en kanteling. De dikte groeit mee met de zoom
// (uitgezoomd dunner), en bij een gekantelde kaart tekent MapLibre lijnen dichtbij de
// camera dikker (perspectief): dat compenseren we, gemeten iets onder het midden, waar
// je auto staat. 'base' is de dikte in pixels op zoom 15, plat.
const LINE_BASE = new WeakMap();
function pitchFactor(pitch) {
  const p = pitch * Math.PI / 180, a = 11 * Math.PI / 180;
  return Math.cos(p) * Math.cos(a) / Math.cos(p - a);
}
const lineWidth = (w, f) => ['interpolate', ['exponential', 1.5], ['zoom'],
  6, Math.max(1, w * 0.4 * f), 10, w * 0.6 * f, 13, w * 0.85 * f, 15, w * f, 18, w * 1.3 * f];
function fitLines(m, force) {
  const base = LINE_BASE.get(m);
  if (!base) return;
  const f = Math.round(pitchFactor(m.getPitch()) * 50) / 50;
  if (!force && f === m._lineF) return;
  m._lineF = f;
  for (const [id, w] of Object.entries(base)) if (m.getLayer(id)) m.setPaintProperty(id, 'line-width', lineWidth(w, f));
}
function scaleLines(m, base) {
  LINE_BASE.set(m, { ...LINE_BASE.get(m), ...base });
  fitLines(m, true);
  if (m._lineHook) return;
  m._lineHook = true;
  let raf = 0;
  m.on('pitch', () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; fitLines(m); }); });
}

function addRouteLayers(m, coords) {
  const dark = mapDark();
  m.addSource('route', { type: 'geojson', data: lineFeature(coords) });
  m.addLayer({ id: 'route-casing', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': dark ? DARK_BG : '#ffffff', 'line-width': 13 } });
  m.addLayer({ id: 'route-line', type: 'line', source: 'route',
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': dark ? '#3D8BFF' : '#1F6FE0', 'line-width': 8 } });
}

// ---------- Treinstations: per stad het hoofdstation al uitgezoomd, de rest dichterbij ----------
// De lijst komt van tools/stations.py (Trainline, heel Europa); alleen spoor, geen tram- of bushaltes.
let stationData = null;
// [naam, lat, lon, rang, land, voorrang]; rang 0 = hoofdstation, 1 = enige station van de plaats, 2 = ander station
// in de stad, 3 = een van de grote kopstations (Parijs), allemaal te zien en met voorrang voor de naam
// Met het versienummer erbij: een nieuwe lijst komt meteen binnen, niet pas bij de volgende start
const loadStations = () => stationData ||= fetch(`stations.json?v=${VERSION}`).then(r => r.json()).catch(() => { stationData = null; return []; });
const stationsFC = () => loadStations().then(list => ({ type: 'FeatureCollection',
  features: list.map(([name, lat, lon, rank, , prio = 0]) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: { name, rank, prio } })) }));
// Dichte iconen (Material Icons, Apache 2.0): de voorkant van een trein en een vliegtuig, in de kleur
// van de namen en met een rand zoals de namen (2x scherp)
const ICON_PATHS = {
  station: 'M12 2c-4 0-8 .5-8 4v9.5C4 17.43 5.57 19 7.5 19L6 20.5v.5h2.23l2-2H14l2 2h2v-.5L16.5 19c1.93 0 3.5-1.57 3.5-3.5V6c0-3.5-3.58-4-8-4zM7.5 17c-.83 0-1.5-.67-1.5-1.5S6.67 14 7.5 14s1.5.67 1.5 1.5S8.33 17 7.5 17zm3.5-7H6V6h5v4zm2 0V6h5v4h-5zm3.5 7c-.83 0-1.5-.67-1.5-1.5s.67-1.5 1.5-1.5 1.5.67 1.5 1.5-.67 1.5-1.5 1.5z',
  // Metro: een afgerond vierkant met een uitgespaarde M (evenodd, zie iconHtml)
  metro: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM7 17h2.2v-6.3L12 15l2.8-4.3V17H17V7h-2.6L12 11 9.6 7H7z',
  plane: 'M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10 2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5l8 2.5z',
  // Vogeltje (eigen silhouet: schuin, lange staart, pootjes schuin naar voren): de mooie fietsroute, zie drawAltTags
  bird: 'M23 5.2C21.6 4.8 20.4 4.2 19.6 3.4C18.4 2.2 16.4 2 14.8 3.2C13.9 3.9 13.4 4.8 13.1 5.7C10.5 7 8.4 8.9 6.8 11.1'
    + 'C4.6 12.6 2.6 14.6 1 17.6C3.6 16.4 5.8 15.8 7.9 15.6C9.6 16.4 11.3 16.8 13 16.8C16.8 16.8 19.6 14 19.6 9.2C19.6 7.6 20.6 6.3 23 5.2Z'
    + 'M11.6 16.4l1.4-.3 2.4 4.4-1.4.4zM14.6 16.3l1.4-.5 2.6 4.1-1.3.6z',
};
function iconImage(id, dark) {
  const c = document.createElement('canvas');
  c.width = c.height = 36;
  const g = c.getContext('2d');
  // Metro: een afgerond vierkantje met een M, in dezelfde kleuren als het treinicoon
  if (id === 'metro') {
    g.beginPath();
    g.roundRect(5, 5, 26, 26, 6);
    g.lineWidth = 3;
    g.strokeStyle = dark ? 'rgba(35,38,43,0.9)' : 'rgba(255,255,255,0.95)';
    g.stroke();
    g.fillStyle = dark ? '#C9CDD4' : '#4E5866';
    g.fill();
    g.fillStyle = dark ? '#23262B' : '#fff';
    g.font = 'bold 19px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText('M', 18, 19.5);
    return g.getImageData(0, 0, 36, 36);
  }
  g.translate(3, 3);
  g.scale(1.25, 1.25);
  const path = new Path2D(ICON_PATHS[id]);
  g.lineJoin = 'round';
  g.lineWidth = 2.6;
  g.strokeStyle = dark ? 'rgba(35,38,43,0.9)' : 'rgba(255,255,255,0.95)';
  g.stroke(path);
  g.fillStyle = dark ? '#C9CDD4' : '#4E5866';
  g.fill(path);
  return g.getImageData(0, 0, 36, 36);
}
// De luchthavens uit airports.json (dezelfde lijst als bij zoeken): de kaarttegels hebben Brussel
// en andere grote luchthavens soms pas vanaf zoom 10
const airportsFC = () => loadAirports().then(({ a }) => ({ type: 'FeatureCollection',
  features: Object.values(a).map(([name, , , lat, lon, rank]) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: { name, rank: rank || 0 } })) }));
function addStationLayers(m) {
  const dark = mapDark();
  // Punten worden alleen tot zoom 12 in tegels gezet (daarboven geschaald): minder rekenwerk
  m.addSource('stations', { type: 'geojson', data: EMPTY_FC, maxzoom: 12 });
  m.addSource('airportpts', { type: 'geojson', data: EMPTY_FC, maxzoom: 12 });
  // Pas als de kaart zelf er staat: de stations (bijna 1 MB) wachten niet voor de kaarttegels
  m.once('idle', () => {
    stationsFC().then(fc => { if (m.getSource('stations')) m.getSource('stations').setData(fc); });
    airportsFC().then(fc => { if (m.getSource('airportpts')) m.getSource('airportpts').setData(fc); });
  });
  for (const id of ['station', 'plane', 'metro']) if (!m.hasImage(id)) m.addImage(id, iconImage(id, dark), { pixelRatio: 2 });
  m.addSource('iconsel', { type: 'geojson', data: EMPTY_FC });
  const paint = dark ? { 'text-color': '#B9BCC3', 'text-halo-color': 'rgba(35,38,43,0.9)', 'text-halo-width': 1.5 }
    : { 'text-color': '#4E5866', 'text-halo-color': 'rgba(255,255,255,0.9)', 'text-halo-width': 1.5 };
  // Namen pas vanaf zoom 11; daarvoor alleen het icoon, en de naam na een tik erop (laag iconsel)
  const text = font => ({ 'text-font': [font], 'text-size': font === 'Noto Sans Bold' ? 12.5 : 11.5, 'text-anchor': 'top', 'text-offset': [0, 0.9],
    'text-max-width': 9, 'text-padding': 2 });
  const layout = (icon, font, size) => ({ 'icon-image': icon, 'icon-size': size, 'text-field': ['step', ['zoom'], '', ICON_NAMES_Z, ['get', 'name']],
    'text-optional': true, ...text(font) });
  // Grote luchthavens vanaf zoom 7, middelgrote vanaf 10, hoofdstations vanaf 9, het enige station van een plaats
  // vanaf 11, de andere stations in een stad vanaf 12. De luchthavens van de kaartstijl zelf (niet in donker) vervallen.
  if (m.getLayer('airport')) m.removeLayer('airport');
  [[0, 9, 'Noto Sans Bold', 1], [1, 11, 'Noto Sans Regular', 0.85], [2, 12, 'Noto Sans Regular', 0.85]].forEach(([rank, minzoom, font, size]) =>
    m.addLayer({ id: 'stations-' + rank, type: 'symbol', source: 'stations', minzoom, filter: ['==', ['get', 'rank'], rank],
      layout: layout('station', font, size), paint }));
  // Metrostations uit de kaarttegels zelf (in elke stad), kleiner en pas vanaf zoom 14; namen vanaf 15.
  // Een station met meerdere ingangen of lijnen staat er een paar keer in: die vallen over elkaar weg.
  m.addLayer({ id: 'metro', type: 'symbol', source: 'openmaptiles', 'source-layer': 'poi', minzoom: 13,
    filter: ['all', ['==', ['get', 'class'], 'railway'], ['==', ['get', 'subclass'], 'subway']],
    layout: { ...layout('metro', 'Noto Sans Regular', 0.78), 'text-field': ['step', ['zoom'], '', 15, ['get', 'name']], 'text-size': 10.5,
      'text-offset': [0, 0.7], 'symbol-sort-key': ['get', 'rank'] }, paint }, 'stations-0');
  // Een gekozen metrolijn (tik op een metrostation, dan op een lijn): in zijn eigen kleur, onder de iconen,
  // met de haltes als kleine bolletjes (overstap: wit met een rand in de lijnkleur)
  m.addSource('metroline', { type: 'geojson', data: EMPTY_FC });
  m.addSource('metrostops', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'metroline-casing', type: 'line', source: 'metroline', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': dark ? '#23262B' : '#fff', 'line-width': 8, 'line-offset': ['coalesce', ['get', 'off'], 0] } }, 'metro');
  m.addLayer({ id: 'metroline', type: 'line', source: 'metroline', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'colour'], 'line-width': METRO_W, 'line-offset': ['coalesce', ['get', 'off'], 0] } }, 'metro');
  // Ster: vanaf de officiële M van de kaart een grijze buis naar elk perron van de gekozen lijnen (Châtelet: vijf).
  // Onder de M en de haltebolletjes; pas ingezoomd, net als de M zelf.
  m.addSource('metrocaps', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'metrocaps-edge', type: 'line', source: 'metrocaps', minzoom: 13, layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': dark ? '#C9CDD4' : '#4E5866', 'line-opacity': 0.38, 'line-width': 19 } }, 'metro');
  m.addLayer({ id: 'metrocaps', type: 'line', source: 'metrocaps', minzoom: 13, layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': dark ? '#3E4146' : '#D8D9D9', 'line-width': 15 } }, 'metro');
  metroCapsKey = '';
  const bg = dark ? '#23262B' : '#fff';
  m.addLayer({ id: 'metrostops', type: 'circle', source: 'metrostops',
    paint: { 'circle-radius': ['case', ['get', 'transfer'], 3.5, 4.5], 'circle-stroke-width': ['case', ['get', 'transfer'], 2, 1.5],
      'circle-color': ['case', ['get', 'transfer'], bg, ['get', 'colour']], 'circle-stroke-color': ['case', ['get', 'transfer'], ['get', 'colour'], bg] } });
  // Het station waar je naar kijkt: een ring zoals om het gekozen lijnbolletje (licht en donker om en om)
  m.addSource('metrohere', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'metrohere-casing', type: 'circle', source: 'metrohere',
    paint: { 'circle-radius': 10, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-width': 6, 'circle-stroke-color': dark ? '#1c1c1e' : '#fff' } });
  m.addLayer({ id: 'metrohere', type: 'circle', source: 'metrohere',
    paint: { 'circle-radius': 10, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-width': 2.5, 'circle-stroke-color': dark ? '#fff' : '#1c1c1e' } });
  if (metroSel.length) setTimeout(metroPaint);
  if (metroAt) setTimeout(metroHere);
  // Luchthavens boven de stations: ligt er een station vlak naast (Schiphol), dan wint de luchthaven
  [[0, 7], [1, 10]].forEach(([rank, minzoom]) => m.addLayer({ id: 'airports-' + rank, type: 'symbol', source: 'airportpts', minzoom,
    filter: ['==', ['get', 'rank'], rank], layout: layout('plane', 'Noto Sans Bold', 1), paint }));
  // De grote kopstations (Parijs) bovenop: de iconen altijd, ook vlak naast elkaar; de namen schuiven
  // naar boven, onder of opzij, en Gare du Nord en Gare de Lyon gaan voor
  // Twee lagen: de iconen in omgekeerde volgorde (Gare du Nord als laatste getekend, dus bovenop) en de
  // namen apart, waar Gare du Nord juist als eerste een plek krijgt
  const termini = { ...text('Noto Sans Bold'), 'text-field': ['step', ['zoom'], '', ICON_NAMES_Z, ['get', 'name']],
    'symbol-sort-key': ['get', 'prio'], 'text-variable-anchor': ['bottom', 'top', 'right', 'left'], 'text-radial-offset': 1.05 };
  delete termini['text-anchor'];
  delete termini['text-offset'];
  m.addLayer({ id: 'stations-3', type: 'symbol', source: 'stations', minzoom: 9, filter: ['==', ['get', 'rank'], 3],
    layout: { 'icon-image': 'station', 'icon-allow-overlap': true, 'symbol-sort-key': ['-', 0, ['get', 'prio']] }, paint });
  m.addLayer({ id: 'stations-3-label', type: 'symbol', source: 'stations', minzoom: ICON_NAMES_Z, filter: ['==', ['get', 'rank'], 3],
    layout: termini, paint });
  m.addLayer({ id: 'iconsel', type: 'symbol', source: 'iconsel', maxzoom: ICON_NAMES_Z,
    layout: { 'text-field': ['get', 'name'], 'text-allow-overlap': true, 'text-ignore-placement': true, ...text('Noto Sans Bold') }, paint });
}
const ICON_NAMES_Z = 11;

// ---------- Metro: tik op een metrostation toont een laag kaartje met de lijnen die er stoppen (bolletjes) ----------
// Tik op een bolletje: de lijn met haltes op de kaart en de beschrijving op het kaartje. Haltes zijn ook te tikken.
// De lijnen komen uit tools/metro.py (OpenStreetMap); de stations op de kaart uit de kaarttegels.
// metroSel: de gekozen lijnen (meer tegelijk), elk { i, ref, net, line, fc, stopFC, colour, stops }
let metroData = null, metroSel = [], metroAt = null, metroK = null;
const loadMetro = () => metroData ||= fetch(`metro.json?v=${VERSION}`).then(r => r.json()).catch(() => { metroData = null; return { l: [], s: [] }; });
// Leesbare tekst op de lijnkleur: wit op donker, bijna zwart op licht (geel, roze)
const onColour = c => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.6 ? '#1c1c1e' : '#fff';
};
const metroColour = line => line[1] || (mapDark() ? '#C9CDD4' : '#4E5866');
const kmBetween = (a, b, c, d) => Math.hypot((a - c) * 111, (b - d) * 111 * Math.cos(a * Math.PI / 180));
// De lijnen van een station (één per nummer), op volgorde
function metroLinesOf({ l }, st) {
  const seen = new Set();
  return st[2].filter(i => l[i] && !seen.has(l[i][0]) && seen.add(l[i][0]))
    .sort((a, b) => l[a][0].localeCompare(l[b][0], 'nl', { numeric: true }));
}
// Het station bij een plek (het metro-icoontje van de kaart): het dichtstbijzijnde binnen 300 m.
// Een station is in metro.json al één geheel, ook als de perrons ver uit elkaar liggen (Châtelet).
function metroStationAt(data, lat, lon) {
  let best = -1, bd = 0.3;
  data.s.forEach((st, k) => { const d = kmBetween(st[0], st[1], lat, lon); if (d < bd) { bd = d; best = k; } });
  return best;
}
function metroClear() {
  metroSel = [];
  for (const id of ['metroline', 'metrostops']) if (map.getSource(id)) map.getSource(id).setData(EMPTY_FC);
}
const metroKey = line => line[0] + '|' + line[2];
function metroClose() {
  // Gekomen uit de lijst met stations: terug naar die lijst
  if (metroNav) { $('search').hidden = false; metroNav = null; clearTrail(); metroPeek(); }
  $('mcard').hidden = true;
  document.body.classList.remove('metroview');
  metroAt = null;
  metroK = null;
  metroClear();
  metroHere();
}
// Ring om het station van het kaartje
function metroHere() {
  if (!map.getSource('metrohere')) return;
  // Door een lijst: het grote M-icoon wijst het station al aan, geen ring erbij
  map.getSource('metrohere').setData(metroAt && !metroNav ? { type: 'FeatureCollection',
    features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: [metroAt.lon, metroAt.lat] }, properties: {} }] } : EMPTY_FC);
}
// Naar het station: midden in het stuk kaart boven het kaartje
function metroFocus(force = false) {
  if (!metroAt) return;
  stopFollowing();
  map.jumpTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, pitch: 0 });
  if (metroNav) {
    // Eén keer alle stations en het Nabij-punt in beeld; daarna verschuift vegen alleen de focus en het lijntje
    // (de kaart alleen als het station buiten beeld is). Ruimte voor het kaartje zoals het wordt: de lijnbolletjes
    // komen er pas na het zoomen in.
    const n = metroNav, at = n.at, pad = { top: 70, bottom: Math.max($('mcard').offsetHeight, 140) + 50, left: 40, right: 40 };
    if (!n.fitted || force) {
      n.fitted = true;
      const b = new maplibregl.LngLatBounds([at.lon, at.lat], [at.lon, at.lat]);
      n.list.forEach(q => b.extend(ll(q)));
      map.fitBounds(b, { padding: pad, bearing: 0, duration: 700, maxZoom: 16 });
    } else keepBoth([metroAt.lon, metroAt.lat], [at.lon, at.lat], pad);
    return;
  }
  map.easeTo({ center: [metroAt.lon, metroAt.lat], zoom: Math.max(15, map.getZoom()), bearing: map.getBearing(),
    offset: [0, -($('mcard').offsetHeight + 12) / 2], duration: 700 });
}
// Nog een tik op een gekozen lijnbolletje: die lijn weer weg. De andere blijven; geen meer over, dan weer gewoon het station
function metroUnselect(line) {
  metroSel = metroSel.filter(m => m.key !== metroKey(line));
  metroPaint();
  metroMark();
  if (metroSel.length) metroFit(); else metroFocus();
}
// Bladeren over de kaart: het kaartje zakt tot alleen de kop; een tik erop haalt het terug
function metroLow(on) { $('mcard').classList.toggle('low', on); }
$('mcard').querySelector('.mclose').addEventListener('click', e => { e.stopPropagation(); metroClose(); });
$('mcard').addEventListener('click', () => { if ($('mcard').classList.contains('low')) metroLow(false); });
// De stationsnaam: de kaart terug naar het station
// Een ingeklapt kaartje: alleen weer groot maken, de kaart blijft stil
$('mcard').querySelector('.pt').addEventListener('click', e => {
  e.stopPropagation();
  if ($('mcard').classList.contains('low')) { metroLow(false); return; }
  metroFocus(true);
});
map.on('movestart', e => { if (e.originalEvent && !$('mcard').hidden) metroLow(true); });

// Uit Dichtbij: de kaart naar het station en het kaartje open. Met 'list' (de metrostations uit de lijst):
// opzij vegen gaat naar het vorige of volgende station, en het kruisje terug naar de lijst.
let metroNav = null;
function metroGo(p, list = null, from = null) {
  if (list && list.length) {
    // Vanaf het Nabij-punt van de lijst (je positie, of de plek waar je in de buurt zocht)
    const at = from || cardFrom();
    metroNav = { list, i: Math.max(0, list.indexOf(p)), at };
    $('q').blur();
    $('search').hidden = true;
  } else if (!metroNav) closeSearch();
  metroCount();
  metroPeek();
  stopFollowing();
  metroClear();
  metroOpen(p.name, p.lat, p.lon, p.metro);
  metroMarks();
  metroFocus();
  // De ring op de officiële M van de kaart (zodra die tegels er zijn), niet op het midden van de perrons
  map.once('idle', () => {
    const at = metroAt && metroAt.lat === p.lat && metroAt.lon === p.lon && metroPoiOf(p.metro, p.name, p.lat, p.lon);
    if (at) { metroAt = { lat: at[1], lon: at[0] }; metroHere(); if (metroNav) metroMarks(); }
  });
}
// Alle stations uit de lijst op de kaart (het gekozen groot), met een stippellijn vanaf jou (of het midden van de kaart)
function metroMarks() {
  const n = metroNav;
  clearTrail();
  if (!n) return;
  // Het gekozen station op de M van de kaart zelf (metroAt), zodra die bekend is
  const p = metroAt ? [metroAt.lon, metroAt.lat] : ll(n.list[n.i]), at = n.at;
  n.list.forEach((q, j) => {
    const m = trailMark(`<button type="button" class="poimark poiicon metromark${j === n.i ? ' on' : ' dim'}">M</button>`, j === n.i ? p : ll(q));
    m.getElement().querySelector('button')?.setAttribute('aria-label', q.title);
    m.getElement().style.zIndex = j === n.i ? 30 : 10;
    m.getElement().addEventListener('click', e => { e.stopPropagation(); if (metroNav === n && j !== n.i) { n.i = j; metroGo(n.list[j]); } });
  });
  trailLayers('trail');
  map.getSource('trailnear').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[at.lon, at.lat], p] } });
  if (at.from !== 'jou' || !markerOn) trailMark(`<div class="tme${at.from !== 'jou' ? ' from k-' + (at.kind || 'look') : ''}"></div>`, [at.lon, at.lat]);
}
// De buurkaartjes die links en rechts net achter het kaartje uitsteken (net als bij de andere kaartjes)
function metroPeek() {
  const card = $('mcard'), n = metroNav;
  card.querySelectorAll('.mghost').forEach(g => g.remove());
  card.classList.toggle('nav', !!n && n.list.length > 1);
  if (!n) return;
  for (const [cls, j] of [['prev', n.i - 1], ['next', n.i + 1]]) {
    const q = n.list[j];
    if (!q) continue;
    const g = document.createElement('div');
    g.className = 'mghost ' + cls;
    g.setAttribute('aria-hidden', 'true');
    g.innerHTML = '<div class="mhead"><span class="fsq big msq">M</span><div class="pt"><div class="tt"></div><div class="ts"></div></div></div>';
    g.querySelector('.tt').textContent = q.title;
    g.querySelector('.ts').textContent = `Metrostation · ${j + 1} van ${n.list.length}`;
    g.addEventListener('click', e => { e.stopPropagation(); n.i = j; metroGo(q); });
    card.appendChild(g);
  }
}
// 'Metrostation · 2 van 5' als je door een lijst veegt
function metroCount() {
  const n = metroNav;
  $('mcard').querySelector('.ts').textContent = n && n.list.length > 1 ? `Metrostation · ${n.i + 1} van ${n.list.length}` : 'Metrostation';
}
// Vegen op het kaartje: het kaartje gaat met je vinger mee; ver genoeg (of snel) en het volgende station
// schuift erin. Voorbij het eerste of laatste veert het terug.
(() => {
  const card = $('mcard');
  let g = null;
  const move = (x, anim) => { card.style.transition = anim ? 'transform .22s ease-out' : ''; card.style.transform = x ? `translateX(${x}px)` : ''; };
  card.addEventListener('pointerdown', e => {
    if (!metroNav || metroNav.list.length < 2 || e.target.closest('.px') || (e.pointerType === 'mouse' && e.button)) return;
    g = { x: e.clientX, y: e.clientY, lx: e.clientX, t: performance.now(), lt: performance.now(), vx: 0, id: e.pointerId, dir: null };
  });
  card.addEventListener('pointermove', e => {
    if (!g || e.pointerId !== g.id) return;
    const now = performance.now(), dx = e.clientX - g.x, dy = e.clientY - g.y;
    g.vx = (e.clientX - g.lx) / Math.max(1, now - g.lt);
    g.lx = e.clientX;
    g.lt = now;
    if (!g.dir && Math.hypot(dx, dy) > 6) {
      g.dir = Math.abs(dx) > Math.abs(dy) * 0.8 ? 'x' : 'y';
      if (g.dir === 'y') { g = null; return; }
      try { card.setPointerCapture(e.pointerId); } catch (err) { /* al los */ }
    }
    if (g.dir !== 'x') return;
    const { i, list } = metroNav, edge = (dx > 0 && i === 0) || (dx < 0 && i === list.length - 1);
    move(edge ? dx * 0.35 : dx);
  });
  const end = e => {
    if (!g || e.pointerId !== g.id) return;
    const dx = g.lx - g.x, { dir, vx } = g;
    g = null;
    if (dir !== 'x' || !metroNav) { move(0, true); return; }
    card.dataset.swiped = Date.now();
    const { i, list } = metroNav;
    const step = dx < -40 || (dx < -12 && vx < -0.3) ? 1 : dx > 40 || (dx > 12 && vx > 0.3) ? -1 : 0;
    const j = i + step;
    if (!step || j < 0 || j >= list.length) { move(0, true); return; }
    // Het buurkaartje schuift naar het midden; daarna wordt het echte kaartje dat station
    move(-step * (card.offsetWidth + 6), true);
    setTimeout(() => {
      metroNav.i = j;
      metroGo(list[j]);
      move(0);
    }, 220);
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', end);
  // Een veeg is geen tik
  card.addEventListener('click', e => { if (Date.now() - (+card.dataset.swiped || 0) < 300) { e.stopPropagation(); e.preventDefault(); } }, true);
})();
async function metroOpen(name, lat, lon, k = null) {
  const card = $('mcard');
  metroAt = { lat, lon };
  metroK = null;
  metroHere();
  card.querySelector('.tt').textContent = name || 'Metrostation';
  const fav = () => favButton(card.querySelector('.mfav'), { lat, lon, name: card.querySelector('.tt').textContent, poi: { icon: 'mi-metro', kind: 'Metrostation' } });
  fav();
  card.querySelector('.mbubbles').replaceChildren();
  card.querySelector('.mdesc').hidden = true;
  card.hidden = false;
  // Het kaartje staat in plaats van het zoekkaartje (net als bij een wandelpad), tot het kruisje
  document.body.classList.add('metroview');
  metroLow(false);
  const data = await loadMetro();
  if (metroAt?.lat !== lat || metroAt?.lon !== lon) return;
  if (k == null || !data.s[k]) k = metroStationAt(data, lat, lon);
  metroK = k >= 0 ? k : null;
  if (k >= 0 && data.s[k][3]) { card.querySelector('.tt').textContent = data.s[k][3]; fav(); }
  const lines = k < 0 ? [] : metroLinesOf(data, data.s[k]);
  if (!lines.length) {
    const p = document.createElement('div');
    p.className = 'mnone';
    p.textContent = 'Geen lijninformatie voor dit station';
    card.querySelector('.mbubbles').appendChild(p);
    metroClear();
    return;
  }
  card.querySelector('.mbubbles').replaceChildren(...lines.map(i => {
    const line = data.l[i], b = document.createElement('button');
    b.type = 'button';
    b.className = 'mline';
    b.textContent = line[0];
    b.dataset.i = i;
    b.style.background = metroColour(line);
    b.style.color = onColour(metroColour(line));
    b.setAttribute('aria-label', `Lijn ${line[0]}`);
    b.setAttribute('aria-pressed', 'false');
    b.dataset.key = metroKey(line);
    b.addEventListener('click', e => {
      e.stopPropagation();
      if (b.getAttribute('aria-pressed') === 'true') metroUnselect(line);
      else metroShow(i, line, data);
    });
    return b;
  }));
  // Lijnen op de kaart die hier ook stoppen (tik op een halte) blijven gekozen; de rest gaat weg,
  // zodat de kaart toont wat je op het kaartje aan en uit kunt zetten
  const here = new Set(lines.map(i => metroKey(data.l[i])));
  metroSel = metroSel.filter(m => here.has(m.key));
  metroPaint();
  metroMark();
}
// De bolletjes van de gekozen lijnen ingedrukt; eronder per lijn de route (bij één lijn ook net en haltes)
function metroMark() {
  const card = $('mcard'), keys = new Set(metroSel.map(m => m.key));
  card.querySelectorAll('.mbubbles .mline').forEach(b => b.setAttribute('aria-pressed', String(keys.has(b.dataset.key))));
  const d = card.querySelector('.mdesc');
  d.replaceChildren();
  d.hidden = !metroSel.length;
  const route = line => [line[3], line[4]].filter(Boolean).join(' – ') || `Lijn ${line[0]}`;
  if (metroSel.length === 1) {
    const { line, stops } = metroSel[0];
    const t = document.createElement('div');
    t.className = 'md1';
    t.textContent = route(line);
    const sub = document.createElement('div');
    sub.className = 'md2';
    sub.textContent = [line[2], stops ? `${stops} haltes` : ''].filter(Boolean).join(' · ');
    d.append(t, sub);
    return;
  }
  // Meer lijnen: per lijn één regel, met een klein bolletje in de lijnkleur ervoor
  d.append(...[...metroSel].sort((a, b) => a.line[0].localeCompare(b.line[0], 'nl', { numeric: true })).map(({ line }) => {
    const r = document.createElement('div');
    r.className = 'mdrow';
    const t = document.createElement('span');
    t.textContent = route(line);
    r.append(metroMini(line), t);
    return r;
  }));
}
// Een klein lijnbolletje (In de buurt, de regels op het kaartje)
function metroMini(line) {
  const s = document.createElement('span');
  s.className = 'mline mini';
  s.textContent = line[0];
  s.style.background = metroColour(line);
  s.style.color = onColour(metroColour(line));
  return s;
}
async function metroShow(i, line, data) {
  try {
    const lf = await fetch(`metro/${i}.json?v=${VERSION}`).then(r => r.json());
    const segs = lf.g;
    // Haltes van deze lijn, op haar eigen perron; een overstapstation (meer lijnen) krijgt een wit bolletje met rand
    const stops = lf.s.filter(([, , k]) => data.s[k]);
    const colour = metroColour(line), key = metroKey(line);
    const stopFC = stops.map(([lat, lon, k]) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: { name: data.s[k][3] || '', k, c: [data.s[k][1], data.s[k][0]], colour, transfer: metroLinesOf(data, data.s[k]).length > 1 } }));
    const fc = { type: 'Feature', geometry: { type: 'MultiLineString', coordinates: segs }, properties: { colour } };
    // Intussen weggeklikt of het kaartje dicht: niets doen
    if (!metroAt || metroSel.some(m => m.key === key)) return;
    metroSel = [...metroSel, { i, key, line, fc, stopFC, colour, stops: stops.length, segs }];
    metroPaint();
    metroMark();
    metroFit();
  } catch (e) { /* geen loop beschikbaar */ }
}
// Alle gekozen lijnen samen helemaal in beeld, boven het kaartje (dat blijft open).
// Eerst de kaartmarge van de volgstand (je positie lager in beeld) en de kanteling op nul: die telt
// MapLibre anders bij onze marge op, en dan wordt de kaart piepklein (zo ging het op de iPhone met GPS).
function metroFit() {
  stopFollowing();
  map.jumpTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, pitch: 0 });
  const b = metroSel.flatMap(m => m.stopFC.map(f => f.geometry.coordinates))
    .reduce((a, [x, y]) => [Math.min(a[0], x), Math.min(a[1], y), Math.max(a[2], x), Math.max(a[3], y)], [180, 90, -180, -90]);
  // Boven: onder het weer-knopje en het menu door; onder: het kaartje plus de marge eronder
  map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: { top: 58, bottom: $('mcard').offsetHeight + 24, left: 14, right: 14 },
    maxZoom: 15, bearing: map.getBearing(), duration: 700 });
}
// Lijnen die over hetzelfde spoor lopen (of vlak naast elkaar, binnen 25 m en in dezelfde richting), strak
// naast elkaar: elke lijn in stukjes van hooguit 40 m, per stukje kijken welke gekozen lijnen daar ook lopen,
// en elke lijn een eigen plek in die bundel geven, samen gecentreerd op het spoor. De volgorde in de bundel is
// overal dezelfde (op lijnnummer). MapLibre schuift een lijn op ten opzichte van de tekenrichting: daarom telt
// elk stukje alsof het naar het oosten loopt, zodat heen- en terugspoor dezelfde kant op schuiven.
const METRO_W = 5;
function metroBundle(sel) {
  const lat0 = sel[0].segs[0][0][1], kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 110540, CELL = 50, NEAR = 25, TWIN = 45;
  const order = [...sel].sort((a, b) => a.line[0].localeCompare(b.line[0], 'nl', { numeric: true }) || a.key.localeCompare(b.key)).map(m => m.key);
  const grid = new Map(), cell = (x, y) => Math.floor(x / CELL) + ':' + Math.floor(y / CELL);
  const runs = sel.map(m => m.segs.map((seg, si) => {
    const pcs = [];
    for (let j = 1; j < seg.length; j++) {
      const [a, b] = [seg[j - 1], seg[j]], ax = a[0] * kx, ay = a[1] * ky, bx = b[0] * kx, by = b[1] * ky;
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / 40));
      for (let t = 0; t < n; t++) {
        const f0 = t / n, f1 = (t + 1) / n, p = {
          a: [a[0] + (b[0] - a[0]) * f0, a[1] + (b[1] - a[1]) * f0], b: [a[0] + (b[0] - a[0]) * f1, a[1] + (b[1] - a[1]) * f1],
          x0: ax + (bx - ax) * f0, y0: ay + (by - ay) * f0, x1: ax + (bx - ax) * f1, y1: ay + (by - ay) * f1, key: m.key, seg: si };
        p.mx = (p.x0 + p.x1) / 2; p.my = (p.y0 + p.y1) / 2;
        const c = cell(p.mx, p.my);
        if (!grid.has(c)) grid.set(c, []);
        grid.get(c).push(p);
        pcs.push(p);
      }
    }
    return pcs;
  }));
  // Afstand van een punt tot een stukje, en of twee stukjes ongeveer evenwijdig lopen
  const near = (p, q, max = NEAR) => {
    const dx = q.x1 - q.x0, dy = q.y1 - q.y0, l = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((p.mx - q.x0) * dx + (p.my - q.y0) * dy) / l));
    if (Math.hypot(p.mx - q.x0 - t * dx, p.my - q.y0 - t * dy) > max) return false;
    const ex = p.x1 - p.x0, ey = p.y1 - p.y0;
    return Math.abs(ex * dy - ey * dx) / (Math.hypot(ex, ey) * Math.sqrt(l) || 1) < 0.5;
  };
  // Heen- en terugspoor van dezelfde lijn naast elkaar (binnen 45 m): alleen het rechter (zuidelijke) spoor tekenen,
  // anders liggen er twee bundels half over elkaar. Een stukje erachter op hetzelfde spoor telt niet mee.
  const east = p => (p.x1 > p.x0 || (p.x1 === p.x0 && p.y1 > p.y0) ? 1 : -1);
  for (const pcs of runs.flat()) for (const p of pcs) {
    const cx = Math.floor(p.mx / CELL), cy = Math.floor(p.my / CELL), ex = (p.x1 - p.x0) * east(p), ey = (p.y1 - p.y0) * east(p);
    for (let dx = -1; dx <= 1 && !p.drop; dx++) for (let dy = -1; dy <= 1 && !p.drop; dy++)
      for (const q of grid.get((cx + dx) + ':' + (cy + dy)) || []) {
        if (q.key !== p.key || q.seg === p.seg || !near(p, q, TWIN)) continue;
        const qx = q.x1 - q.x0, qy = q.y1 - q.y0, t = ((p.mx - q.x0) * qx + (p.my - q.y0) * qy) / (qx * qx + qy * qy || 1);
        const side = ex * (q.my - p.my) - ey * (q.mx - p.mx);
        if (t > 0 && t < 1 && Math.hypot(q.mx - p.mx, q.my - p.my) > 2 && side < 0) { p.drop = true; break; }
      }
  }
  for (const [c, list] of grid) grid.set(c, list.filter(q => !q.drop));
  const feats = [];
  sel.forEach((m, mi) => runs[mi].forEach(pcs => {
    let run = null, off = null;
    const flush = () => { if (run) feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: run }, properties: { colour: m.colour, off } }); };
    for (const p of pcs) {
      if (p.drop) { flush(); run = null; continue; }
      const here = new Set([m.key]), cx = Math.floor(p.mx / CELL), cy = Math.floor(p.my / CELL);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++)
        for (const q of grid.get((cx + dx) + ':' + (cy + dy)) || []) if (!here.has(q.key) && near(p, q)) here.add(q.key);
      const keys = order.filter(k => here.has(k));
      const o = keys.length < 2 ? 0 : east(p) * (keys.indexOf(m.key) - (keys.length - 1) / 2) * METRO_W;
      if (run && o === off) { run.push(p.b); continue; }
      flush();
      run = [p.a, p.b];
      off = o;
    }
    flush();
  }));
  return feats;
}
// Alle gekozen lijnen in hun eigen kleur; de laatst gekozen bovenop
function metroPaint() {
  if (!map.getSource('metroline')) return;
  map.getSource('metroline').setData({ type: 'FeatureCollection', features: metroSel.length > 1 ? metroBundle(metroSel) : metroSel.map(m => m.fc) });
  map.getSource('metrostops').setData({ type: 'FeatureCollection', features: metroSel.flatMap(m => m.stopFC) });
  metroCaps();
}
// De officiële M van een station: het metro-icoontje uit de kaarttegels met dezelfde naam (binnen 600 m),
// of zonder passende naam het dichtstbijzijnde binnen 150 m. Eenmaal gevonden onthouden per station.
const metroPoi = new Map();
const metroNorm = t => (t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
function metroPoiOf(k, name, lat, lon, pois) {
  if (metroPoi.has(k)) return metroPoi.get(k);
  const n = metroNorm(name);
  let best = null, bd = Infinity;
  for (const f of pois || metroPois()) {
    const [x, y] = f.geometry.coordinates, d = kmBetween(y, x, lat, lon);
    const fn = metroNorm(f.properties['name:nl'] || f.properties.name);
    const same = n && fn && (fn === n || fn.includes(n) || n.includes(fn));
    // Twee M's met dezelfde naam (Stalingrad: lijn 2/5 en lijn 7): de belangrijkste, die je uitgezoomd als eerste ziet
    const score = same ? (f.properties.rank || 9) + d : 100 + d;
    if ((same ? d < 0.6 : d < 0.15) && score < bd) { bd = score; best = [x, y]; }
  }
  if (best) metroPoi.set(k, best);
  return best;
}
const metroPois = () => (map.getSource('openmaptiles') ? map.querySourceFeatures('openmaptiles',
  { sourceLayer: 'poi', filter: ['all', ['==', ['get', 'class'], 'railway'], ['==', ['get', 'subclass'], 'subway']] }) : []);
// De buizen van de ster, alleen bij het gekozen station: van elk getoond perron naar de M (niet als ze vrijwel samenvallen)
let metroCapsKey = '';
function metroCaps() {
  const src = map.getSource('metrocaps');
  if (!src) return;
  const stops = metroSel.flatMap(m => m.stopFC).filter(f => f.properties.k === metroK), pois = stops.length && map.getZoom() >= 12.5 ? metroPois() : [];
  const feats = [];
  for (const f of pois.length ? stops : []) {
    const [lon, lat] = f.geometry.coordinates, [cx, cy] = f.properties.c || [lon, lat], at = metroPoiOf(f.properties.k, f.properties.name, cy, cx, pois);
    if (at && kmBetween(lat, lon, at[1], at[0]) > 0.012)
      feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [at, [lon, lat]] }, properties: {} });
  }
  const key = feats.map(f => f.geometry.coordinates.flat().join()).join('|');
  if (key === metroCapsKey) return;
  metroCapsKey = key;
  src.setData({ type: 'FeatureCollection', features: feats });
}
// Na schuiven of zoomen (nieuwe tegels met M-icoontjes): de buizen bijwerken; alleen als er iets verandert
map.on('idle', () => { if (metroSel.length || metroCapsKey) metroCaps(); });
const metroFree = () => !msTapPick() && !state.nav;
// Tik op een halte van de lijn of een metro-icoontje: ruim raken (een vinger is groter dan het bolletje),
// de dichtstbijzijnde halte wint, dan pas het icoontje van de kaart
map.on('click', e => {
  // Een gevonden plek (Nabij, Route, Vanaf): een tik op iets met een naam of icoon vervangt hem, ook op een metrostation (Rik, 29 dec)
  if (found && homeIdle() && !placeMenu && $('mcard').hidden && Date.now() >= lp.eatUntil) {
    e.foundTap = snapAt(e.point) || snapAt(e.point, 14) || publicAt(e.point);
    if (e.foundTap) return;
  }
  if (!metroFree() || !map.getLayer('metrostops')) return;
  const { x, y } = e.point, box = [[x - 16, y - 16], [x + 16, y + 16]];
  const near = fs => fs.map(f => { const p = map.project(f.geometry.coordinates); return { f, d: Math.hypot(p.x - x, p.y - y) }; }).sort((a, b) => a.d - b.d)[0];
  const stop = near(map.queryRenderedFeatures(box, { layers: ['metrostops'] }));
  const icon = !stop && map.getLayer('metro') && near(map.queryRenderedFeatures(box, { layers: ['metro'] }));
  const hit = stop || icon;
  if (!hit) return;
  e.metroTap = true;
  lp.eatUntil = Date.now() + 400;
  const f = hit.f, [lon, lat] = f.geometry.coordinates;
  if (stop) metroOpen(f.properties.name, lat, lon, f.properties.k);
  else metroOpen(f.properties['name:nl'] || f.properties.name, lat, lon);
});
const ICON_LAYERS = ['airports-0', 'airports-1', 'stations-0', 'stations-1', 'stations-2', 'stations-3', 'stations-3-label'];
// Tik op een station of luchthaven (uitgezoomd, zonder naam): de naam verschijnt eronder. Een tik ernaast haalt hem weg.
// e.iconTap: de andere tikken op de kaart (planner inklappen) laten deze tik dan met rust.
map.on('click', e => {
  const src = map.getSource('iconsel');
  if (!src || e.metroTap || e.foundTap) return;
  const { x, y } = e.point;
  const layers = ICON_LAYERS.filter(id => map.getLayer(id));
  const f = map.getZoom() < ICON_NAMES_Z && layers.length && map.queryRenderedFeatures([[x - 14, y - 14], [x + 14, y + 14]], { layers })[0];
  src.setData(f ? { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: f.geometry, properties: { name: f.properties.name } }] } : EMPTY_FC);
  if (f) e.iconTap = true;
});

// Treinstations die bij de getypte woorden passen ("utr cen", "amersfoort"); hoofdstations en dichtbij eerst
async function stationMatches(v) {
  const words = fold(v).split(/[\s,]+/).filter(w => w && w !== 'station');
  if (!words.length || words.join('').length < 3) return [];
  const list = await loadStations();
  const c = nearCentre();
  return list.filter(([name]) => { const parts = fold(name).split(/[^\p{L}\p{N}]+/u); return words.every(w => parts.some(p => p.startsWith(w))); })
    .map(s => ({ s, d: dist([c.lon, c.lat], [s[2], s[1]]) }))
    .sort((a, b) => a.s[3] - b.s[3] || a.d - b.d).slice(0, 3)
    .map(({ s: [name, lat, lon, , cc] }) => ({ station: true, properties: { name, country: cc === 'NL' ? '' : (regionNames && regionNames.of(cc)) || cc,
      osm_key: 'railway', osm_value: 'station' }, geometry: { coordinates: [lon, lat] } }));
}
// Stations rond een punt voor In de buurt, dichtstbij eerst (tot 25 km)
// Met de luchthavens tot 50 km erbij (hooguit drie), met hun eigen icoon
// box: alles in dat stuk kaart in plaats van het dichtstbij (Hier opnieuw zoeken)
async function stationsNear(at, want, withMetro = false, box = null) {
  const [list, { a }, md] = await Promise.all([loadStations(), loadAirports(), withMetro ? loadMetro() : null]);
  const d = (lat, lon) => dist([at.lon, at.lat], [lon, lat]);
  // Treinstations. Hemelsbreed alleen zegt weinig (Olot: vijf haltes van één regionale lijn op 24-34 km, achter de
  // bergen; Girona en Figueres op 35-38 km, maar sneller te bereiken). Daarom in de Stations-tab: kandidaten (de
  // vijftien dichtstbijzijnde en de grote stations tot 120 km), in één vraag de reistijd over de weg, en dan de vijf
  // snelst bereikbare, de stations binnen 25 km (tot tien) en de drie snelst bereikbare grote stations.
  const trains = list.map(s => ({ lat: s[1], lon: s[2], title: s[0], sub: s[3] === 0 || s[3] === 3 ? 'Hoofdstation' : 'Treinstation', name: s[0],
    d: d(s[1], s[2]), big: s[3] === 3 || (s[3] === 3 ? s[6] : s[5]) === 1 })).sort((x, y) => x.d - y.d);
  const n = Math.max(want, 10);
  let nearTrains = box ? trains.filter(p => box.contains(ll(p))).sort((x, y) => y.big - x.big || x.d - y.d).slice(0, 25).sort((x, y) => x.d - y.d)
    : trains.filter((p, k) => k < 5 || (k < n && p.d <= 25000));
  if (withMetro && !box) {
    // Lopen: alleen stations binnen 15 km (de routeserver rekent lopend tot 30 km); staat er dan niets, dan met de auto
    let cands = [...new Set([...trains.slice(0, 15), ...trains.filter(p => p.big && p.d <= 120000).slice(0, 15)])];
    if (travelMode === 'pedestrian' && cands.some(p => p.d <= 15000)) cands = cands.filter(p => p.d <= 15000);
    let times = null;
    // Met het vervoer dat je gekozen hebt (Auto, Fiets, Lopen); lukt dat niet (te ver om te lopen), dan met de auto
    const ask = costing => Promise.race([travelTimes([at], cands, costing),
      new Promise((ok, no) => setTimeout(() => no(new Error('te traag')), 5000))]);
    try { times = await ask(travelMode === 'pedestrian' && cands[0].d > 15000 ? 'auto' : travelMode); } catch (e) {
      try { times = travelMode === 'auto' ? null : await ask('auto'); } catch (e2) { times = null; }
    }
    if (times) {
      cands.forEach((p, k) => { p.time = times[0][k]; });
      const ok = cands.filter(p => p.time != null).sort((x, y) => x.time - y.time);
      // Grote hoofdstations binnen 25 km blijven altijd staan (Amsterdam Centraal vanaf Broek in Waterland:
      // met de auto trager dan Diemen of Sloterdijk, maar daar wil je naartoe); de rest vult aan tot tien
      const keep = new Set(ok.filter(p => p.big && p.sub === 'Hoofdstation' && p.d <= 25000));
      const pick = new Set([...ok.slice(0, 5), ...ok.filter(p => p.d <= 25000).slice(0, n), ...ok.filter(p => p.big).slice(0, 3)]);
      let room = Math.max(10, keep.size + 5) - keep.size;
      nearTrains = ok.filter(p => keep.has(p) || (pick.has(p) && room-- > 0));
      nearTrains.forEach(p => { p.sub += ' · ' + fmtDuration(p.time); });
    }
  }
  // Vliegvelden: alleen internationale (minstens 5 lijnen naar het buitenland, dus geen Teterboro of La Seu d'Urgell).
  // De dichtstbijzijnde altijd; de volgende erbij zolang die hooguit twee keer zo ver is als de vorige, tot vijf
  // (Olot: Girona, Perpignan, Barcelona …; New York: LaGuardia, Newark, JFK).
  const all = Object.entries(a).filter(([, v]) => v[6]).map(([code, [name, city, , lat, lon]]) => ({ lat, lon, title: name, sub: `Luchthaven · ${code}`,
    name: [name, city].filter(Boolean).join(', '), d: d(lat, lon), icon: 'mi-plane' })).sort((x, y) => x.d - y.d);
  const planes = [];
  if (box) planes.push(...all.filter(p => box.contains(ll(p))).slice(0, 25));
  else for (const p of all) {
    if (planes.length >= 5 || (planes.length && p.d > 2 * planes.at(-1).d)) break;
    planes.push(p);
  }
  if (!md) return [...nearTrains, ...planes].sort((x, y) => x.d - y.d);
  // Metro eerst (de vijf dichtstbij, binnen 5 km, één per naam), dan trein en vliegveld; zo staat het ook in de tab
  const seen = new Map(), metro = md.s.map((st, k) => ({ st, k })).filter(({ st }) => st[3] && (box ? box.contains([st[1], st[0]]) : Math.abs(st[0] - at.lat) < 0.05 && Math.abs(st[1] - at.lon) < 0.08))
    .map(({ st, k }) => ({ st, k, d: d(st[0], st[1]) })).filter(m => box || m.d <= 5000).sort((x, y) => x.d - y.d)
    // Eén per station: dezelfde naam vlakbij is hetzelfde station; New York heeft vijf losse stations '23rd Street'
    .filter(m => { const twin = seen.has(m.st[3]) && [...seen.get(m.st[3])].some(q => kmBetween(q[0], q[1], m.st[0], m.st[1]) < 0.15);
      if (!twin) seen.set(m.st[3], [...(seen.get(m.st[3]) || []), m.st]); return !twin; }).slice(0, box ? 25 : 5)
    .map(({ st, k, d: dd }) => {
      const refs = metroLinesOf(md, st).map(i => md.l[i][0]);
      return { lat: st[0], lon: st[1], title: st[3], name: st[3], d: dd, icon: 'mi-metro', metro: k, mlines: metroLinesOf(md, st).map(i => md.l[i]),
        sub: refs.length ? `Metro · ${refs.length > 1 ? 'lijnen' : 'lijn'} ${refs.join(', ')}` : 'Metrostation' };
    });
  return [...metro, ...nearTrains, ...planes];
}

// Eigen lijn-iconen in de stijl van de iconenset (lijn 2, ronde uiteinden), voor wat die set niet heeft
const ICON_STROKES = {
  // Kiezen op de kaart: een pin op een landkaartje (ook bij het zoekveld, in index.html)
  pinmap: '<path d="M12 15.5c-2.6-2.6-4.5-4.7-4.5-7a4.5 4.5 0 0 1 9 0c0 2.3-1.9 4.4-4.5 7z"/><path d="M12 8.5v.01"/><path d="M5.5 12.5L3 20.5h18l-2.5-8"/>',
  // Dierentuin: de set heeft alleen een pootje, en dat is ook de dierenwinkel
  // De stappen van een reis met OV: haltes onder elkaar
  steps: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><path d="M6 7v10"/><path d="M12 5h8"/><path d="M12 12h8"/><path d="M12 19h8"/>',
  elephant: '<path d="M9 5h5a7 7 0 0 1 7 7v7h-3v-4h-6v4h-3v-4.5"/><path d="M9 5a6 6 0 0 0 -6 6v6a1 1 0 0 0 2 0v-4a4 4 0 0 0 4 1.5"/>'
    + '<path d="M11 6v3a3 3 0 0 0 3 3h1"/><path d="M6.5 9h.01"/>',
};
// Dezelfde iconen als op de kaart (trein, vliegtuig); 'mi-…' is zo'n eigen icoon, 'si-…' een eigen lijn-icoon,
// de rest komt uit de iconenset
const iconHtml = icon => (icon.startsWith('mi-')
  ? `<svg class="ti mi" viewBox="0 0 24 24" aria-hidden="true"><path${icon === 'mi-metro' ? ' fill-rule="evenodd"' : ''} d="${ICON_PATHS[icon.slice(3)]}"/></svg>`
  : icon.startsWith('si-') ? `<svg class="ti mi si" viewBox="0 0 24 24" aria-hidden="true">${ICON_STROKES[icon.slice(3)]}</svg>`
  : `<i class="ti ${icon}" aria-hidden="true"></i>`);

// Een streepje voor de conceptroute: een effen blauw rechthoekje (2x scherp), in de lijnrichting
function dashImage(dark) {
  const c = document.createElement('canvas');
  c.width = 20;
  c.height = 10;
  const g = c.getContext('2d');
  g.fillStyle = dark ? '#3D8BFF' : '#1F6FE0';
  g.fillRect(0, 0, 20, 10);
  return g.getImageData(0, 0, 20, 10);
}

// Conceptroute (vertrek niet vanaf je eigen positie): gestreept, met blauw begin en rood eind.
// Losse streepjes langs de lijn in plaats van een gestreepte lijn: die blijven scherp en even
// lang, ook gekanteld in 3D en tussen twee zoomniveaus in.
function addConceptLayers(m) {
  const dark = mapDark();
  m.addSource('concept', { type: 'geojson', data: EMPTY_FC, tolerance: 0.1 });
  if (m.hasImage('cdash')) m.removeImage('cdash');
  m.addImage('cdash', dashImage(dark), { pixelRatio: 2 });
  m.addLayer({ id: 'concept-line', type: 'symbol', source: 'concept', filter: ['==', ['geometry-type'], 'LineString'],
    layout: { 'symbol-placement': 'line', 'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 8, 8, 12, 12, 15, 16, 18, 20],
      'icon-image': 'cdash', 'icon-size': ['interpolate', ['linear'], ['zoom'], 8, 0.5, 12, 0.75, 15, 1, 18, 1.2],
      'icon-allow-overlap': true, 'icon-ignore-placement': true, 'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map',
      'icon-padding': 0, 'icon-keep-upright': false } });
  m.addLayer({ id: 'concept-ends', type: 'circle', source: 'concept', filter: ['==', ['geometry-type'], 'Point'],
    paint: { ...endsPaint(dark), 'circle-pitch-alignment': 'map', 'circle-pitch-scale': 'viewport' } });
  drawConcept();
}

// Wordt ook opnieuw aangeroepen na een wissel tussen licht en donker
// Begin (blauw), tussenstops (wit) en eind (rood) van de lopende route, net als bij de conceptroute
function addRouteEnds(m) {
  const dark = mapDark();
  m.addSource('route-ends', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'route-ends', type: 'circle', source: 'route-ends', paint: { ...endsPaint(dark), 'circle-pitch-alignment': 'map', 'circle-pitch-scale': 'viewport' } });
  drawRouteEnds();
}

// De ruitjes van de favorieten. De tik en de naam zitten in een onzichtbaar knopje erboven (favMark)
function addFavLayer(m) {
  const c = document.createElement('canvas'), g = c.getContext('2d');
  c.width = c.height = 72;
  g.scale(3, 3);
  g.translate(12, 12);
  g.rotate(Math.PI / 4);
  const box = (half, round, color) => {
    g.fillStyle = color;
    g.beginPath();
    g.moveTo(half, 0);
    for (const [x, y, u, v] of [[half, half, -half, half], [-half, half, -half, -half], [-half, -half, half, -half], [half, -half, half, 0]]) g.arcTo(x, y, u, v, round);
    g.fill();
  };
  g.shadowColor = 'rgba(0,0,0,.45)';
  g.shadowBlur = 9;
  box(6, 2, '#ffffff');
  g.shadowColor = 'transparent';
  box(4.5, 1, '#8E4EC6');
  if (m.hasImage('favdot')) m.removeImage('favdot');
  m.addImage('favdot', g.getImageData(0, 0, 72, 72), { pixelRatio: 3 });
  m.addSource('favs', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'favs', type: 'symbol', source: 'favs', layout: { 'icon-image': 'favdot', 'icon-allow-overlap': true, 'icon-ignore-placement': true } });
  drawFavs();
}

let endsFor = null, endsLeg = -1;
function drawRouteEnds() {
  const src = map.getSource('route-ends');
  const n = state.nav;
  endsFor = n;
  endsLeg = n ? n.legIdx : -1;
  if (!src) return;
  if (!n) { src.setData(EMPTY_FC); return; }
  // Het beginpunt blijft waar je vertrok, ook als de route onderweg opnieuw berekend is;
  // tussenstops alleen die nog komen
  const vias = n.legs.slice(n.legIdx, -1).map(l => n.shape[l.endIdx]);
  src.setData(stopPoints([state.navStart || n.shape[0], ...vias, n.shape[n.shape.length - 1]]));
}

// De bolletjes (begin, tussenstops, eind) altijd bovenop de kaart: een laag die later
// bovenop komt (verkeer, wandelroutes) schuift eronder
// De ruitjes van de favorieten liggen daar weer onder: van een stip van de route zie je zo altijd het geheel
const DOT_LAYERS = ['favs', 'ov-dots', 'ov-changes', 'route-ends', 'concept-ends', 'pends', 'pts'];
{
  const add = map.addLayer.bind(map);
  map.addLayer = (layer, before) => {
    const r = add(layer, before);
    if (!before && !DOT_LAYERS.includes(layer.id)) for (const id of DOT_LAYERS) if (map.getLayer(id)) map.moveLayer(id);
    return r;
  };
}
map.on('style.load', () => {
  addClosureLayer(map);
  addZoneLayers(map);
  // De lege kaart tijdens het opstarten heeft geen lettertypes; dan nog geen namen
  if (map.getStyle().glyphs) addStationLayers(map);
  addRouteLayers(map, routeCoords); addPlanLayers(map); addJamLayer(map, 8); addFavLayer(map); addRouteEnds(map); addConceptLayers(map);
  addPlanEnds(map);
  addWalkLayer(map);
  addTrafficLayers(map);
  scaleLines(map, { 'route-casing': 13, 'route-line': 8, ...PLAN_WIDTHS, ...(trafficReady() ? { rjam: 8 } : {}) });
  syncTraffic();
  drawNavJams();
  syncPlanLayers();
  drawPreview();
  syncWalk();
  if (msmap) { showMainLayers(false); addMsLayers(map); msDraw(); msTilt(true); }
  // Kaartjes open (wandelpad, winkel): na een nieuwe stijl (licht/donker) de lijnen en de stippellijn opnieuw tekenen
  if (trailView && trailView.idx >= 0) trailView.show(trailView.idx);
});

// De kleine routeoverzichtkaart is altijd de gewone kaart: geen reliëf, luchtfoto of
// wandelroutes. Die maken hem traag en kosten de iPhone veel geheugen. De grote zoekkaart
// volgt wel de gekozen kaartsoort, zodat je in 3D je punten kunt kiezen.
async function currentStyle(small = false) {
  const dark = theme() === 'dark';
  await storedReady;
  const base = await (dark ? darkStyle() : lightStyle());
  return small ? base : styleFor(base, mapKind, dark);
}

function setMapKind(kind) {
  mapKind = kind;
  try { localStorage.setItem('mapKind', kind); } catch (e) { /* geen opslag */ }
  applyTheme();
}

// Licht of donker volgt de iPhone. Bij wegzetten en terughalen wisselt iOS heel even beide kanten op
// (voor de plaatjes in de appkiezer); de donkere kaartstijl laadt trager, dus die kon als laatste binnenkomen
// terwijl de kaartjes al weer licht waren. Daarom: alleen de laatste aanvraag telt, en pas als het thema
// nog klopt; even wachten na een wissel; en bij terugkomen in de app controleren.
let themeSeq = 0, themeTimer = 0;
async function applyTheme() {
  const seq = ++themeSeq, want = theme();
  const style = await currentStyle();
  if (seq !== themeSeq || theme() !== want) return;
  themeShown = want;
  map.setStyle(style, { diff: false });
  renderBar();
}
const themeCheck = () => { clearTimeout(themeTimer); themeTimer = setTimeout(() => { if (theme() !== themeShown) applyTheme(); }, 400); };
darkQuery.addEventListener('change', themeCheck);
document.addEventListener('visibilitychange', () => { if (!document.hidden) themeCheck(); });
applyTheme();

function setRouteLine(coords) {
  routeCoords = coords;
  const src = map.getSource('route');
  if (src) src.setData(lineFeature(coords));
  syncWalk();
}

// Fiets aan de hand: waar je loopt, witte stippen over de blauwe lijn (in de planner op de gekozen route).
// Geen "afstappen" in de instructies of de stem: dat merk je vanzelf.
function addWalkLayer(m) {
  m.addSource('walkparts', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'walkparts', type: 'line', source: 'walkparts', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': 3.5, 'line-dasharray': [0.01, 2] } });
}
function partLine(n, a, z) {
  const c = [shapeAt(n.shape, n.cum, a)];
  for (let i = 0; i < n.shape.length; i++) if (n.cum[i] > a && n.cum[i] < z) c.push(n.shape[i]);
  c.push(shapeAt(n.shape, n.cum, z));
  return lineFeature(c);
}
function syncWalk() {
  const src = map && map.getSource('walkparts');
  if (!src) return;
  const d = previewData;
  const n = planning() ? d && d.routes && d.routes[d.sel] : msmap ? null : state.nav;
  src.setData({ type: 'FeatureCollection', features: ((n && n.walkParts) || []).map(([a, z]) => partLine(n, a, z)) });
}

function stopFollowing() {
  if (!state.following) return;
  state.following = false;
  $('recenter').hidden = false;
  showCar();
  syncDriving();
}

// Je positie: tijdens navigeren een vast pijltje in beeld; anders een stip die aan de kaart
// vastzit, zodat hij niet verschuift als je de kaart beweegt. Bij zoeken op de kaart staat
// je positie er al als blauwe stip.
let markerOn = false;
function showCar() {
  const overlay = !!state.nav && state.following;
  $('car').hidden = !overlay;
  const on = !overlay && !!state.fix && !msmap;
  if (on) { marker.setLngLat([state.fix.lon, state.fix.lat]).setRotation(state.heading || 0); syncAcc(); }
  if (on !== markerOn) { if (on) marker.addTo(map); else marker.remove(); markerOn = on; }
}

// Ruimte rond het midden van de kaart. Navigeren: je positie laag in beeld (70%), met
// ruimte voor wat er voor je ligt. Anders midden in het stuk kaart boven het onderste paneel.
function camPadding() {
  const h = map.getContainer().clientHeight;
  if (state.nav || state.concept) return { top: Math.round(h * 0.4), bottom: 0, left: 0, right: 0 };
  const idle = $('bottom-idle');
  const bottom = idle.hidden ? 0 : Math.max(0, h - idle.offsetTop);
  return { top: 0, bottom, left: 0, right: 0 };
}

map.on('dragstart', e => { if (e.originalEvent) stopFollowing(); });
map.on('zoomstart', e => { if (e.originalEvent) stopFollowing(); });
map.on('rotatestart', e => { if (e.originalEvent) stopFollowing(); });
map.on('pitchstart', e => { if (e.originalEvent && !state.nav) stopFollowing(); });

function follow() {
  state.following = true;
  syncWake();
  $('recenter').hidden = true;
  peek(false);
  showCar();
  clearLook();
  // De terugvlucht eerst afmaken: nieuwe GPS-metingen zouden hem steeds opnieuw laten beginnen
  state.easeUntil = Date.now() + 650;
  if (state.fix) {
    const to = [state.fix.lon, state.fix.lat], c = map.getCenter(), d = dist([c.lng, c.lat], to);
    // Ver weg: in een boog terug (uitzoomen, overvliegen, inzoomen); dichtbij gewoon schuiven
    if (d > 1500) {
      farJump(to);
      const ms = Math.min(4500, 1400 + Math.log2(d / 1500) * 450);
      showCar();
      map.flyTo({ center: to, zoom: state.zoom, bearing: camBearing(), pitch: camPitch(), padding: camPadding(),
        duration: ms, curve: 1.42, essential: true });
      state.easeUntil = Date.now() + ms + 50;
    } else {
      state.easeUntil = 0;
      updateCamera(to, 600);
      state.easeUntil = Date.now() + 650;
    }
  }
  // Bekeek je een ander etappe-kaartje, dan terug naar het huidige
  if (legView !== null) { legView = null; renderCards(); }
}
$('recenter').addEventListener('click', follow);

// Hoeveel verder uitgezoomd na zoeken
const LOOK_OUT = 1.5;
function targetZoom(kmh) {
  // Stilstaand of lopend zonder route: ruimer, met de buurt eromheen
  if (kmh < 25) return state.nav ? 17 : HOME_ZOOM;
  if (kmh < 55) return 16.3;
  if (kmh < 85) return 15.6;
  if (kmh < 110) return 15;
  return 14.5;
}

// Grote sprong (verder dan 15 km): eerst alleen de gewone kaart laden, het 3D-reliëf pas
// als die er staat. Anders wacht alles op hoogtetegels en zie je lang een lege kaart.
function farJump(to) {
  const c = map.getCenter();
  if (dist([c.lng, c.lat], to) <= 15000) return false;
  if (map.getTerrain()) {
    map.setTerrain(null);
    if (map.getLayer('hillshade')) map.setLayoutProperty('hillshade', 'visibility', 'none');
    const restore = () => {
      let ready = false;
      try { ready = map.isSourceLoaded('openmaptiles'); } catch (e) { /* nieuwe stijl: die heeft zijn eigen reliëf */ return; }
      if (!ready) { setTimeout(restore, 300); return; }
      if (mapKind !== 'terrain' || !map.getSource('dem') || map.getTerrain()) return;
      map.setTerrain({ source: 'dem', exaggeration: 1.2 });
      if (map.getLayer('hillshade')) map.setLayoutProperty('hillshade', 'visibility', 'visible');
    };
    setTimeout(restore, 300);
  }
  return true;
}

// Alleen tijdens het navigeren een pijl in de rijrichting; anders een blauwe stip.
// Ook in de planner (potloodje onderweg) een stip: de grote pijl hoort bij de live route.
function syncCar() {
  const dot = !state.nav || planning();
  $('car').classList.toggle('dot', dot);
  markerEl.classList.toggle('dot', dot);
}

function updateCamera(p, duration = 1000) {
  syncCar();
  // Achter het zoekscherm hoeft de live kaart niet mee te bewegen: dan heeft de
  // routekaart de telefoon voor zich alleen. Bij het sluiten volgt hij meteen weer.
  if (!$('search').hidden) return;
  showCar();
  if (!state.following) return;
  if (Date.now() < (state.easeUntil || 0)) return;
  if (farJump(p)) duration = 0;
  state.zoom += (targetZoom(state.speedKmh) - state.zoom) * 0.25;
  // Navigeren: rijrichting boven (zonder bekende richting het noorden). Anders noord boven
  // en draait alleen het pijltje.
  const bear = camBearing();
  $('car').firstElementChild.style.transform = `rotate(${state.nav ? 0 : state.heading || 0}deg)`;
  map.easeTo({
    center: p,
    bearing: bear,
    zoom: state.zoom,
    pitch: camPitch(),
    padding: camPadding(),
    duration,
    easing: t => t,
  });
}

// ---------- Kleurbalk ----------
let lastTheme = '';
// Alleen tijdens echte autonavigatie (vanaf je eigen positie), ongeacht de snelheid
// Niet zolang de planner open is: dan heeft de kaart de ruimte
const barShown = () => !!(state.nav && state.nav.mode === 'auto') && !planning();
function renderBar() {
  const bar = $('bar'), lim = $('lim');
  document.body.classList.toggle('nobar', !barShown());
  // In de VS en het Verenigd Koninkrijk in mph, net als de borden daar (de kleur blijft op km/u gerekend)
  const mph = imperial();
  $('spd').textContent = state.fix ? Math.round(mph ? state.speedKmh / 1.609344 : state.speedKmh) : '–';
  // Bij een route met tussenstops blijft de regel met de stop en de tijd ernaartoe staan
  $('destlbl').hidden = state.speedKmh > 10 && !(state.nav && state.nav.legs.length > 1);
  let bg = '#48484A', fg = '#fff';
  if (state.limit) {
    const c = scaleColor(state.speedKmh, state.limit);
    bg = `rgb(${c})`;
    fg = luminance(c) > 0.35 ? '#111' : '#fff';
    // Limieten daar zijn veelvouden van 5 mph
    lim.textContent = mph ? Math.round(state.limit / 1.609344 / 5) * 5 : state.limit;
    lim.hidden = false;
  } else {
    lim.hidden = true;
  }
  bar.style.background = bg;
  bar.style.color = fg;
  if (bg !== lastTheme) {
    document.querySelector('meta[name="theme-color"]').setAttribute('content', bg);
    lastTheme = bg;
  }
}

// ---------- Huidige weg linksboven: A-, N- en E-nummers als bordje ----------
// Wegnummers als bordje in de kleur van het land. Kleuren volgens OpenStreetMap Americana (CC0,
// src/js/shield_defs.js); wat daar niet in staat krijgt een neutraal bordje.
// Kleuren: a rood, n geel, e groen, b blauw, w wit, gy groen met gele cijfers, us Interstate, z neutraal.
// Per land: voorletter(s) -> [kleur, rank, max. cijfers]; '#' = alleen cijfers. rank: 0 snelweg, 1 andere weg, 2 E-weg.
const ROAD_SIGNS = {
  NL: { A: ['a', 0], N: ['n', 1] },
  BE: { A: ['w', 0], B: ['w', 1], R: ['w', 1], N: ['b', 1] },
  LU: { A: ['b', 0], B: ['b', 0], N: ['a', 1], CR: ['n', 1] },
  DE: { B: ['n', 1] },
  FR: { A: ['a', 0], N: ['a', 1], D: ['n', 1], M: ['b', 1] },
  ES: { A: ['b', 0, 2], AP: ['b', 0] },
  PT: { N: ['b', 1], R: ['b', 1] },
  IT: { A: ['e', 0] },
  AT: { A: ['b', 0], S: ['b', 0] },
  CH: { '#': ['b', 1] },
  GB: { M: ['b', 0], A: ['gy', 1], B: ['w', 1] },
  IE: { M: ['b', 0], N: ['gy', 1], R: ['w', 1] },
  PL: { A: ['a', 0], S: ['a', 0], '#': ['a', 1] },
  CZ: { D: ['a', 0], '#': ['b', 1] },
  SK: { D: ['a', 0] },
  SI: { A: ['e', 0] },
  HR: { A: ['e', 0], D: ['b', 1], Ž: ['n', 1], L: ['w', 1] },
  GR: { A: ['e', 0], ΕΟ: ['b', 1], EO: ['b', 1] },
  RO: { A: ['e', 0] },
  BG: { A: ['e', 0], I: ['b', 1], II: ['b', 1] },
  EE: { '#': ['a', 1] },
  LT: { A: ['a', 1], '#': ['a', 1] },
  LV: { A: ['a', 1], P: ['b', 1] },
  SE: { '#': ['b', 1] },
  IS: { '#': ['w', 1] },
  US: { I: ['us', 0], US: ['w', 1] },
  MX: { MEX: ['w', 1] },
};
// Finland: hoofdwegen 1–39 rood, 40–99 geel, 100–999 wit
const FI_SIGN = n => (n < 40 ? ['a', 1] : n < 100 ? ['n', 1] : n < 1000 ? ['w', 1] : null);
function refOf(name, cc = roadCC) {
  // Rijrichting erachter (VS: "I 95 South") hoort niet op het bordje
  const m = name.trim().replace(/\s+(North|South|East|West)$/i, '').match(/^([A-ZÀ-ŽΑ-Ω]{0,3})([\s/-]?)(\d+[a-z]?)$/iu);
  if (!m || (!m[1] && m[2])) return null;
  // E 04 en E4 zijn dezelfde weg (andere nummers houden hun nul, zoals BR-050)
  const L = m[1].toUpperCase(), num = L === 'E' ? m[3].replace(/^0+(?=\d)/, '') : m[3];
  const text = !L ? num : m[2] === '-' || m[2] === '/' ? L + m[2] + num : ['US', 'MX'].includes(cc) && m[2] ? `${L} ${num}` : L + num;
  if (L === 'E') return { cls: 'e', text, rank: 2 };
  const t = ROAD_SIGNS[cc];
  let r = cc === 'FI' && !L ? FI_SIGN(parseInt(num, 10)) : t && t[L || '#'];
  if (r && r[2] && parseInt(num, 10) >= 10 ** r[2]) r = null;
  if (r) return { cls: r[0], text, rank: r[1] };
  // Onbekend: alleen een nummer met letters ervoor wordt een (neutraal) bordje
  if (!L) return null;
  return { cls: 'z', text, rank: ['A', 'M', 'I', 'D'].includes(L) ? 0 : 1 };
}
// Het land bij een punt; een vraag tegelijk, antwoorden onthouden. Nog niet bekend: null. Na een storing een halve minuut wachten
const ccSeen = new Map();
let ccBusy = false, ccRest = 0;
async function countryAt(lon, lat) {
  const key = lon.toFixed(2) + '/' + lat.toFixed(2);
  if (ccSeen.has(key)) return ccSeen.get(key);
  if (ccBusy || Date.now() < ccRest) return null;
  ccBusy = true;
  try {
    const res = await fetch(`${PHOTON.replace('/api/', '/reverse')}?lat=${lat}&lon=${lon}&limit=1`, { signal: AbortSignal.timeout && AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(res.status);
    const f = (await res.json()).features[0], cc = ((f && f.properties.countrycode) || '').toUpperCase();
    ccSeen.set(key, cc);
    return cc;
  } catch (e) { ccRest = Date.now() + 30000; return null; } finally { ccBusy = false; }
}
// Het land waar je nu rijdt (voor de kleur van de wegnummers); opnieuw na elke 5 km
let ccAt = null;
async function syncCountry(lon, lat) {
  const n = state.nav;
  if (n && n.maneuvers) {
    // Een afslag in een ander land net gehad: vanaf daar geldt dat land. Ligt de volgende over de grens, dan vaker kijken
    const k = n.maneuvers.findLastIndex(m => n.cum[m.begin_shape_index] <= n.along + 1), cur = n.maneuvers[k], next = n.maneuvers.slice(k + 1).find(m => m.cc);
    if (cur && cur.cc && !cur.ccUsed) {
      cur.ccUsed = true;
      ccAt = n.shape[cur.begin_shape_index];
      if (cur.cc !== roadCC) { roadCC = cur.cc; renderBar(); }
    }
    if (next && next.cc !== roadCC && ccAt && dist(ccAt, [lon, lat]) > 1000) ccAt = null;
  }
  if (ccAt && dist(ccAt, [lon, lat]) < 5000) return;
  const cc = await countryAt(lon, lat);
  if (cc == null) return;
  ccAt = [lon, lat];
  if (cc && cc !== roadCC) { roadCC = cc; renderBar(); }
}
// Het land van een afslag verderop: vlak voor de grens was de A27 wit, als een Belgische A-weg, en daarna pas rood (Rik, 2 jan)
function turnCC(n, m) {
  const p = n.shape[m.begin_shape_index];
  if (m.cc) return m.cc;
  if (n.mode === 'auto' && m.cc == null && state.fix && dist(p, [state.fix.lon, state.fix.lat]) > 1000) countryAt(...p).then(cc => { if (cc != null) m.cc = cc; });
  return roadCC;
}
function roadParts(names, cc) {
  const refs = [];
  for (const n of names || []) {
    const r = refOf(n, cc);
    if (r && !refs.some(x => x.text === r.text)) refs.push(r);
  }
  refs.sort((x, y) => x.rank - y.rank);
  return refs.slice(0, 3);
}

function refSpan(p) {
  const span = document.createElement('span');
  span.className = 'ref ' + p.cls;
  span.textContent = p.text;
  // Afritnummer: blauw bordje met een afrit-pijltje ervoor
  if (p.cls === 'x') span.insertAdjacentHTML('afterbegin', `<i class="ti ${p.left ? 'ti-arrow-ramp-left' : 'ti-arrow-ramp-right'}" aria-hidden="true"></i>`);
  return span;
}

let roadKey = null, roadCand;
let lastE = { road: null, refs: [] };

// Op korte stukken snelweg ontbreekt het E-nummer soms in de kaartgegevens;
// zolang je op dezelfde A-weg blijft, blijft het laatst bekende E-nummer staan.
function withStickyE(parts) {
  const main = parts.find(p => p.rank === 0);
  if (!main) return parts;
  const es = parts.filter(p => p.cls === 'e');
  if (es.length) { lastE = { road: main.text, refs: es }; return parts; }
  return main.text === lastE.road ? [...parts, ...lastE.refs].slice(0, 3) : parts;
}

function acceptRoad(names) {
  const parts = withStickyE(roadParts(names));
  const key = parts.map(p => p.text).join('|');
  // Net als bij de limiet: pas wisselen als dezelfde weg twee keer terugkomt
  if (key === roadKey) { roadCand = undefined; return; }
  if (roadKey === null || roadCand === key) {
    roadKey = key;
    roadCand = undefined;
    const el = $('road');
    el.replaceChildren(...parts.map(refSpan));
  } else {
    roadCand = key;
  }
}

// ---------- Maximumsnelheid via Valhalla /locate ----------
let limitBusy = false, lastLimitAt = 0, lastLimitPos = null;

function acceptLimit(v) {
  // Een nieuwe waarde pas overnemen als hij twee keer achter elkaar terugkomt (voorkomt flikkeren op kruispunten)
  if (v === state.limit) { state.limitCand = undefined; return; }
  if (state.limit == null && v != null || state.limitCand === v) {
    state.limit = v;
    state.limitCand = undefined;
    renderBar();
  } else {
    state.limitCand = v;
  }
}

async function maybeFetchLimit(p) {
  const now = Date.now();
  // Zonder kleurbalk geen limiet nodig: scheelt data en batterij
  if (limitBusy || !barShown()) return;
  if (lastLimitPos && now - lastLimitAt < 2500) return;
  if (lastLimitPos && dist(lastLimitPos, p) < 15 && now - lastLimitAt < 20000) return;
  limitBusy = true;
  lastLimitAt = now;
  lastLimitPos = p;
  try {
    const loc = { lat: p[1], lon: p[0], radius: 30 };
    if (state.heading != null && state.speedKmh > 8) { loc.heading = Math.round(state.heading); loc.heading_tolerance = 45; }
    const q = { locations: [loc], costing: 'auto', verbose: true };
    const res = await fetch(`${VALHALLA}/locate?json=${encodeURIComponent(JSON.stringify(q))}`);
    const data = await res.json();
    const edges = (data[0] && data[0].edges) || [];
    edges.sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
    const e = edges[0];
    const sl = e && e.edge_info && e.edge_info.speed_limit;
    acceptLimit(typeof sl === 'number' && sl > 0 && sl < 200 ? sl : null);
    acceptRoad(e && e.edge_info ? e.edge_info.names : null);
  } catch (err) {
    // Netwerkfout: laatste bekende limiet blijft staan
  } finally {
    limitBusy = false;
  }
}

// ---------- GPS ----------
function onFix(f) {
  const p = [f.lon, f.lat];
  if (!still.at || dist(still.at, p) > PARK_R) stillReset(p);
  const prev = state.fix;
  let sp = f.speed;
  if ((sp == null || sp < 0 || Number.isNaN(sp)) && prev) {
    const dt = (f.t - prev.t) / 1000;
    if (dt > 0.5) sp = dist([prev.lon, prev.lat], p) / dt;
  }
  if (sp == null || sp < 0 || Number.isNaN(sp)) sp = 0;
  state.speedKmh = sp * 3.6 < 2 ? 0 : sp * 3.6;
  syncDriving();
  syncCountry(f.lon, f.lat);

  let hd = (f.heading != null && !Number.isNaN(f.heading) && f.heading >= 0 && sp > 1.5) ? f.heading : null;
  if (hd == null && prev && sp > 1.5 && dist([prev.lon, prev.lat], p) > 8) hd = bearing([prev.lon, prev.lat], p);
  if (hd != null) state.heading = hd;

  const first = !prev;
  // Afgevlakte snelheid (over een paar seconden) voor het moment van de aanwijzingen: één uitschieter van de GPS
  // zet de stem dan niet ineens veel te vroeg
  state.vEma = prev && state.vEma != null && f.t - prev.t < 5000 ? state.vEma * 0.5 + sp * 0.5 : sp;
  state.fix = f;
  state.fixAt = Date.now();
  $('gps').textContent = `GPS ±${Math.round(f.acc)} m`;
  renderBar();
  conceptJoin();
  vtestTick(state.nav, p);
  updateNav(p);
  updateCamera(p, first ? 0 : 1000);
  maybeFetchLimit(p);
  if (!NAVDEMO) parkMoved(f);
}

let gpsOn = false, gpsWatch = null;
// Terug in de app na een donker scherm: de iPhone geeft dan soms geen nieuwe posities meer (de kaart bleef op de oude
// plek staan). Komt er binnen 3 seconden niks nieuws, dan de GPS opnieuw starten
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !gpsOn || DEMO || NAVDEMO) return;
  const at = state.fixAt || 0;
  setTimeout(() => { if (document.visibilityState === 'visible' && (state.fixAt || 0) === at) startGps(); }, 3000);
});
function startGps() {
  if (DEMO || NAVDEMO) { startDemo(); return; }
  gpsOn = true;
  if (!navigator.geolocation) { toast('Dit toestel geeft geen GPS-positie door.'); return; }
  if (gpsWatch != null) navigator.geolocation.clearWatch(gpsWatch);
  gpsWatch = navigator.geolocation.watchPosition(pos => {
    // Een route afspelen (zie simPlay): de echte positie telt dan niet
    if (sim.on) return;
    const c = pos.coords;
    onFix({ lat: c.latitude, lon: c.longitude, speed: c.speed, heading: c.heading, acc: c.accuracy, t: pos.timestamp || Date.now() });
  }, err => {
    if (err.code === 1) toast('Locatietoegang geweigerd. Sta locatie toe voor Safari in Instellingen › Privacy › Locatievoorzieningen.', 8000);
    else toast('GPS-fout: ' + err.message);
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}

// Scherm alleen aan houden tijdens navigeren op het live scherm, tot je er bent; daarna volgt de telefoon
// meteen weer zijn eigen instelling
let wakeLock = null, wakeBusy = false, wakeErr = null;
// Fietsen en lopen: sta je meer dan 5 minuten binnen 50 m (een winkel in terwijl je er nog niet was, 18 dec), dan
// houden we het scherm niet meer aan: de telefoon gaat zelf uit, zoals hij is ingesteld. Met de auto niet (file,
// wachten bij een brug). Verder dan 50 m, de app weer openen of het scherm aanraken: weer aan
const PARK_STILL = 5 * 60e3, PARK_R = 50, still = { at: null, t: 0 };
// "Scherm aan" in het menu: lopen en fietsen ook altijd aan, zonder zwart na 30 seconden en zonder uit na 5 minuten
// stilstaan (de telefoon op het stuur, 19 dec). Of de telefoon in je zak zit kan een web-app niet zien: de lichtsensor
// en de nabijheidssensor zijn er niet voor websites. Met de auto staat het scherm altijd aan.
let screenOn = false;
try { screenOn = localStorage.getItem('screenOn') === '1'; } catch (e) { /* geen opslag */ }
function stillReset(p) { still.at = p || (state.fix ? [state.fix.lon, state.fix.lat] : null); still.t = Date.now(); }
const standsStill = () => !!(state.nav && state.nav.mode !== 'auto' && !screenOn && still.at && Date.now() - still.t > PARK_STILL);
function wakeAfterArrival() { syncWake(); }
async function syncWake() {
  const want = !!state.nav && !state.nav.arrivedAt && document.visibilityState === 'visible' && !standsStill();
  if (want === !!wakeLock || wakeBusy || !('wakeLock' in navigator)) return;
  wakeBusy = true;
  try {
    if (want) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeErr = null;
      // iOS geeft hem soms zelf terug (stilstaan, melding, oproep): dan meteen opnieuw vragen
      wakeLock.addEventListener('release', () => { wakeLock = null; setTimeout(syncWake, 300); });
    } else {
      const w = wakeLock; wakeLock = null; await w.release();
    }
  } catch (e) { wakeErr = e; }
  wakeBusy = false;
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') stillReset(); });
document.addEventListener('visibilitychange', syncWake);

// Lopen en fietsen: na 30 seconden zonder aanraken gaat het scherm op zwart. De app loopt door (positie, stem)
// en het scherm blijft wakker; op een OLED-scherm kost zwart bijna geen stroom. Een tik zet het weer aan (die
// tik doet verder niks). Vlak voor een afslag gaat het vanzelf aan, tot je er voorbij bent.
const DIM_AFTER = 30000, dim = { t: 0, near: false, armed: false };
const dimOk = () => !!(state.nav && state.nav.mode !== 'auto' && !state.nav.arrivedAt && !NAVDEMO && !window.simNoDim && !screenOn);
function dimShow(on) { $('dimmer').hidden = !on; }
function dimKick() {
  clearTimeout(dim.t);
  dimShow(false);
  if (dimOk() && !dim.near) dim.t = setTimeout(() => {
    if (!dimOk() || dim.near) return;
    // Het scherm blijft niet zeker aan (energiebesparingsmodus, of de telefoon kan het niet): niet op zwart,
    // anders gaat hij onzichtbaar op slot en stopt de stem. Eén keer per route laten weten.
    if (!wakeLock && 'wakeLock' in navigator) syncWake();
    if (!wakeLock) {
      if (dim.warned !== state.nav) { dim.warned = state.nav; toast('Scherm op zwart lukt niet: de telefoon houdt het scherm niet aan (energiebesparingsmodus?)', 6000); }
      return;
    }
    dimShow(true);
  }, DIM_AFTER);
}
// Elke positie: aan het begin van de route de klok starten; vlak voor een afslag aan
function dimTick(soon) {
  if (!dimOk()) { if (dim.armed) { dim.armed = false; dim.near = false; clearTimeout(dim.t); dimShow(false); } return; }
  if (!dim.armed) { dim.armed = true; dimKick(); }
  if (soon && !dim.near) { dim.near = true; clearTimeout(dim.t); dimShow(false); }
  else if (!soon && dim.near) { dim.near = false; dimKick(); }
}
document.addEventListener('pointerdown', e => {
  // Aanraken telt als bezig zijn: het scherm blijft (weer) aan
  stillReset();
  syncWake();
  if (e.target !== $('dimmer') && dim.armed) dimKick();
}, true);
$('dimmer').addEventListener('pointerdown', e => e.preventDefault());
$('dimmer').addEventListener('click', e => { e.stopPropagation(); dimKick(); });
setInterval(() => { dimTick(dim.near); if (wakeLock && standsStill()) syncWake(); }, 2000);
function syncScreenOn() { $('screenmenu').setAttribute('aria-checked', String(screenOn)); }
$('screenmenu').addEventListener('click', e => {
  e.stopPropagation();
  screenOn = !screenOn;
  try { localStorage.setItem('screenOn', screenOn ? '1' : '0'); } catch (e2) { /* geen opslag */ }
  syncScreenOn();
  // Menu open laten: je ziet de schakelaar omgaan
  fitMapMenu();
  stillReset();
  dimTick(dim.near);
  syncWake();
});
syncScreenOn();

// Geen startscherm meer: de app opent meteen op het beginscherm en vraagt om je locatie.
// started: je hebt de app al aangeraakt (dan niet meer herladen voor een nieuwere back-up).
// Na het laden van de rest van de app (de demo heeft die nodig)
setTimeout(startGps, 0);
document.addEventListener('pointerdown', () => { state.started = true; }, { once: true, capture: true });

// ---------- De route: een lijst adresregels ----------
// Vertrekpunt, tussenstops en bestemming. Een lege regel is null; je eigen positie is HERE.
const HERE = { here: true, name: 'Huidige locatie' };
let stops = [HERE, null];
// Onderweg staat de hele rit in de lijst (Rik, 2 jan): het begin en de stops die je gehad hebt (done) blijven staan. Rekenen gaat
// dan altijd vanaf je positie naar wat nog komt; passed: de regels die je gehad hebt.
const passed = () => stops.filter(s => s && s.done);
const filled = () => (passed().length ? [HERE, ...stops.filter(s => s && !s.done && !s.here)] : stops.filter(Boolean));
// Een andere plek in een regel die je al gehad hebt: die blijft gehad
const keepDone = (d, old) => (old && old.done && !d.here ? { ...d, done: true } : d);
// De regel ervoor; heb je die al gehad, dan is dat je positie
const stopBefore = i => { const s = stops.slice(0, i).filter(Boolean).pop(); return s && s.done && !(stops[i] && stops[i].done) ? HERE : s; };
// De laatste regel is altijd waar je heen gaat
function endAhead() {
  const s = stops.at(-1);
  if (s && s.done) { const { done, ...p } = s; stops[stops.length - 1] = p; }
}
// Je eigen positie met de coördinaten van nu
const hereNow = () => state.fix && { here: true, name: 'Huidige locatie', lat: state.fix.lat, lon: state.fix.lon };
const resolveStop = s => (s && s.here ? hereNow() : s);
const lastPlace = () => filled().filter(s => !s.here).pop() || null;

let searchTimer, searchSeq = 0;
let streetCtx = null;    // gekozen straat zonder huisnummer: { street, city, dest }
let firstResult = null;  // bovenste zoekresultaat, voor Enter
let firstRecent = null;  // bovenste passende recente bestemming, gaat voor bij Enter
let modeAtOpen = 'auto';
let editRow = 1;         // de adresregel die het tekst-zoekscherm invult
let textFrom = 'home';   // vanwaar het tekst-zoekscherm kwam: 'home' of 'overview'
const field = () => $('q');

const MODE_LABEL = { auto: 'auto', bicycle: 'fiets', pedestrian: 'lopen', ov: 'OV' };
const MODE_ICON = { auto: 'ti-car', bicycle: 'ti-bike', pedestrian: 'ti-walk', ov: 'mi-station' };

let travelMode = 'auto';
try { travelMode = localStorage.getItem('travelMode') || 'auto'; } catch (e) { /* geen opslag */ }

// OV (zie ov.js) is er in de planner en op de wijzigkaart; daarbuiten (Nabij, de reistijden) telt het als lopen
let ovOn = false;
try { ovOn = localStorage.getItem('ov') === '1' && travelMode === 'pedestrian'; } catch (e) { /* geen opslag */ }
const modeNow = () => (ovOn ? 'ov' : travelMode);
function markModes() {
  document.querySelectorAll('.modes button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.mode === modeNow())));
}
function setTravelMode(mode) {
  ovOn = mode === 'ov';
  travelMode = ovOn ? 'pedestrian' : mode;
  try { localStorage.setItem('travelMode', travelMode); localStorage.setItem('ov', ovOn ? '1' : ''); } catch (e) { /* geen opslag */ }
  markModes();
  updateTrails(map);
  syncTraffic();
}

// Laatst gekozen bestemmingen, per toestel bewaard
function loadRecent() {
  let list;
  try { list = JSON.parse(localStorage.getItem('recent') || '[]'); } catch (e) { return []; }
  // Dezelfde plek kan er twee keer in staan, met het adres net anders geschreven: alleen de laatste blijft, met het beste icoon van de twee
  const out = [];
  for (const d of list) {
    const q = !stopsOf(d) && out.find(o => samePoint(o, d));
    if (!q) out.push({ ...d });
    else if (d.poi && (!q.poi || plainPoi(q.poi))) q.poi = d.poi;
  }
  return out;
}
const samePoint = (a, b) => !stopsOf(a) && a.lat != null && b.lat != null && fold(a.name.split(', ')[0]) === fold(b.name.split(', ')[0]) && dist(ll(a), ll(b)) < 150;
// Een soort die niets zegt: het winkeltje voor alles wat we niet kennen
const plainPoi = poi => !poi.kind && poi.icon === 'ti-building-store';
function saveRecent(dest) {
  // Weet deze keer niemand wat voor plek het is, maar de vorige keer wel: dat icoon houden
  const old = !stopsOf(dest) && loadRecent().find(d => samePoint(d, dest));
  if (old && old.poi && (!dest.poi || plainPoi(dest.poi))) dest = { ...dest, poi: old.poi };
  const list = [dest, ...loadRecent().filter(d => !(old && samePoint(d, dest)) && d.name !== dest.name)].slice(0, 30);
  try { localStorage.setItem('recent', JSON.stringify(list)); } catch (e) { /* geen opslag */ }
}

// Favorieten: met het ruitje gemarkeerde plekken, in eigen volgorde. Een pin van de kaart is gewoon een favoriet (met 'pin' als nummer).
// Ze staan als ruitje op de kaart, zie drawFavs
let drawFavs = () => {};
function loadFavs() {
  try { return JSON.parse(localStorage.getItem('favorites') || '[]'); } catch (e) { return []; }
}
function saveFavs(list) {
  try { localStorage.setItem('favorites', JSON.stringify(list)); } catch (e) { /* geen opslag */ }
  drawFavs();
}
// Dezelfde favoriet: dezelfde pin, of dezelfde naam op ongeveer dezelfde plek (twee filialen van een winkel heten vaak hetzelfde)
const sameFav = (f, d) => (d.pin ? f.pin === d.pin : f.name === d.name && (d.lat == null || f.lat == null || dist(ll(f), ll(d)) < 300));
const favOf = d => loadFavs().find(f => sameFav(f, d));
const favKey = f => [f.pin || '', f.name, f.lat, f.lon].join('|');
const favPlaces = () => loadFavs().filter(f => !stopsOf(f) && f.lat != null);
const isFav = d => !!favOf(d);
const favLabel = d => d.label || (favOf(d) || {}).label || '';
function renameFav(d, label) {
  const f = favOf(d), key = f && favKey(f);
  saveFavs(loadFavs().map(x => (favKey(x) === key ? { ...x, label: label.trim() || undefined } : x)));
}
// De notitie bij een eigen pin. Stond hij net uit, dan zet typen hem weer bij de favorieten: anders ben je de tekst kwijt
function noteFav(d, note) {
  const f = favOf(d), key = f && favKey(f), list = f ? loadFavs() : [...loadFavs(), d];
  saveFavs(list.map(x => (favKey(x) === (key || favKey(d)) ? { ...x, note: note.trim() ? note : undefined } : x)));
}
const favIcon = on => `<i class="ti ${on ? 'ti-square-rotated-filled' : 'ti-square-rotated'}" aria-hidden="true"></i>`;
// De knop op een plekkaartje. Weer aanzetten geeft ook de eigen naam terug
function favButton(btn, d, text = '') {
  let kept = favOf(d);
  const show = () => {
    const on = isFav(d);
    btn.innerHTML = favIcon(on) + text;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-label', on ? 'Uit favorieten halen' : 'Favoriet maken');
    btn.setAttribute('aria-pressed', String(on));
  };
  show();
  btn.onclick = e => {
    e.stopPropagation();
    const f = favOf(d);
    if (f) { kept = f; removeFav(f); } else saveFavs([...loadFavs(), kept || place(d)]);
    show();
    // De lijst Favo achter het kaartje klopt dan ook weer
    if (listTab === 'near' && nearCat === 'fav' && !$('textpane').hidden) showNear();
  };
}
function removeFav(f) {
  const key = favKey(f);
  saveFavs(loadFavs().filter(x => favKey(x) !== key));
}
function deleteRecent(d) {
  try { localStorage.setItem('recent', JSON.stringify(loadRecent().filter(r => r.name !== d.name))); } catch (e) { /* geen opslag */ }
}

// Een route met tussenstops of een eigen vertrekpunt staat als één regel bij Recent,
// en kan net als een bestemming favoriet worden
const place = d => (d.here ? HERE : { lat: d.lat, lon: d.lon, name: d.name, ...(d.z && { z: d.z }), ...(d.poi && { poi: d.poi }) });
const routeEntry = (list, mode) => ({ stops: list.map(place), mode, name: list.map(s => s.name).join(' → ') });
// Oude regels hadden alleen van en naar
const stopsOf = d => d.stops || (d.from ? [d.from, d.to] : null);
const shortName = d => (d.here ? t('Huidige locatie') : favLabel(d) || d.name.split(', ')[0]);
// Meer dan twee punten: alleen vertrek … aankomst
const routeText = list => (list.length > 2 ? `${shortName(list[0])} → … → ${shortName(list[list.length - 1])}` : list.map(shortName).join(' → '));

// Vroeger stonden deze routes in een eigen tab; eenmalig naar Recent verhuizen
try {
  const old = JSON.parse(localStorage.getItem('routes') || 'null');
  if (Array.isArray(old)) {
    const moved = old.filter(r => r.from && r.to).map(r => routeEntry([r.from, r.to], r.mode));
    const names = new Set(moved.map(r => r.name));
    localStorage.setItem('recent', JSON.stringify([...loadRecent().filter(d => !names.has(d.name)), ...moved].slice(0, 30)));
    localStorage.removeItem('routes');
  }
} catch (e) { /* geen opslag */ }

// ---------- Tab Routes: routes met een boekenlint, met download voor onderweg zonder bereik ----------
// Elke gestarte route wordt onthouden; bij Recent zet je er een boekenlint op en dan staat hij
// bij Routes. Het download-icoontje slaat de kaart langs de eerste 80 km op (bij Lopen ook de
// wandelroutes); daarna is het blauw en opent de route ook zonder bereik.
const ROUTE_CACHE = 'walks-v1';
const routeUrl = id => `${location.origin}/__walk/${id}.json`;
const routeKey = r => r.mode + '|' + r.stops.map(s => s.name).join('|');
const sigOf = (list, mode) => mode + '|' + list.map(s => (s.here ? 'here' : s.name)).join('|');
function loadSaved() {
  try { return JSON.parse(localStorage.getItem('savedRoutes') || '[]'); } catch (e) { return []; }
}
function storeSaved(list) {
  try { localStorage.setItem('savedRoutes', JSON.stringify(list)); } catch (e) { /* geen opslag */ }
}
// Opgeslagen wandelingen van vroeger worden routes die al gedownload zijn
try {
  const walks = JSON.parse(localStorage.getItem('walks') || 'null');
  if (Array.isArray(walks)) {
    storeSaved([...walks.map(w => ({ id: w.id, stops: [place(w.from), place(w.to)], mode: 'pedestrian', km: w.km, offline: true, relief: w.relief })),
      ...loadSaved()].slice(0, 30));
    localStorage.removeItem('walks');
  }
} catch (e) { /* geen opslag */ }
// Herkent een route ook als hij vanaf je eigen positie begint (die heeft per keer een ander adres)
const savedSig = r => r.sig || sigOf(r.stops, r.mode);
const bookmarked = () => loadSaved().filter(r => r.bookmark);
const savedFor = d => { const sig = sigOf(stopsOf(d), d.mode); return loadSaved().find(r => savedSig(r) === sig); };
const isBookmarked = d => !!(savedFor(d) || {}).bookmark;
async function toggleBookmark(d) {
  const r = savedFor(d);
  if (r) { storeSaved(loadSaved().map(x => (x.id === r.id ? { ...x, bookmark: !x.bookmark } : x))); return; }
  // Nog nooit gestart: nu bewaren, met het adres van je eigen positie als die erin zit
  const list = stopsOf(d), sig = sigOf(list, d.mode);
  const fixed = await Promise.all(list.map(async x => (x.here ? (state.fix ? { lat: state.fix.lat, lon: state.fix.lon,
    name: await placeName(state.fix.lat, state.fix.lon) } : null) : place(x))));
  if (fixed.includes(null)) { toast('Je positie is nog niet bekend; start de route een keer en probeer het dan opnieuw.'); return; }
  storeSaved([{ id: Date.now().toString(36), stops: fixed, mode: d.mode, km: null, offline: false, bookmark: true, sig }, ...loadSaved()]);
}
// Eenmalig: routes bij Favorieten krijgen een boekenlint, net als al gedownloade routes
try {
  if (!localStorage.getItem('bookmarks1')) {
    const favRoutes = loadFavs().filter(f => stopsOf(f));
    let saved = loadSaved().map(r => (r.offline ? { ...r, bookmark: true } : r));
    for (const f of favRoutes) {
      const sig = sigOf(stopsOf(f), f.mode), hit = saved.find(r => savedSig(r) === sig);
      if (hit) hit.bookmark = true;
      else if (!stopsOf(f).some(x => x.here)) saved.unshift({ id: (Date.now() + saved.length).toString(36), stops: stopsOf(f).map(place), mode: f.mode, km: null, offline: false, bookmark: true, sig });
    }
    storeSaved(saved);
    saveFavs(loadFavs().filter(f => !stopsOf(f)));
    localStorage.setItem('bookmarks1', '1');
  }
} catch (e) { /* geen opslag */ }

// Een route van vroeger heeft nog geen etappes: dan is het er één
const freshNav = nav => ({ legs: [{ endIdx: nav.shape.length - 1, time: nav.time, begin: 0, end: nav.total }],
  ...nav, idx: 0, along: 0, off: 0, arrivedAt: 0, legIdx: 0 });
async function savedNav(r) {
  try {
    const hit = await (await caches.open(ROUTE_CACHE)).match(routeUrl(r.id));
    return hit ? await hit.json() : null;
  } catch (e) { return null; }
}
async function dropSavedNav(id) {
  try { (await caches.open(ROUTE_CACHE)).delete(routeUrl(id)); } catch (e) { /* geen opslag */ }
}

// Je eigen positie als vertrekpunt krijgt de naam van het adres daar
async function rememberRoute(list, mode, nav) {
  const fixed = await Promise.all(list.map(async s => (s.here ? { lat: s.lat, lon: s.lon, name: await placeName(s.lat, s.lon) } : place(s))));
  const sig = sigOf(list, mode);
  const item = { id: Date.now().toString(36), stops: fixed, mode, km: Math.round(nav.total / 100) / 10, offline: false, sig, trail: !!nav.trail || undefined };
  const all = loadSaved();
  // Vanaf je eigen positie heeft het begin per keer een ander adres: binnen 300 m is het dezelfde route
  const nearStart = r => list[0].here && r.mode === mode && r.stops.length === fixed.length
    && r.stops.slice(1).every((s, i) => s.name === fixed[i + 1].name) && dist(ll(r.stops[0]), ll(fixed[0])) < 300;
  const same = r => savedSig(r) === sig || routeKey(r) === routeKey(item) || nearStart(r);
  const old = all.find(same);
  if (old) {
    Object.assign(item, { id: old.id, offline: old.offline, relief: old.relief, bookmark: old.bookmark, label: old.label, trail: old.trail || item.trail });
    if (nearStart(old)) Object.assign(item, { stops: old.stops, sig: old.sig });
  }
  // Routes met een boekenlint blijven altijd; van de rest de laatste 30
  const rest = [item, ...all.filter(r => !same(r))];
  const keep = rest.filter(r => r.bookmark || rest.filter(x => !x.bookmark).indexOf(r) < 30);
  for (const r of rest) if (!keep.includes(r)) dropSavedNav(r.id);
  storeSaved(keep);
  // Langs een wandelpad: de lijn bewaren, opnieuw berekenen zou een andere weg geven
  if (nav.trail) { try { await (await caches.open(ROUTE_CACHE)).put(routeUrl(item.id), new Response(JSON.stringify(freshNav(nav)))); } catch (e) { /* geen opslag */ } }
  if (item.offline) refreshOffline(item, nav);
}

// Een gedownloade route die je start (met bereik): de route zoals je hem nu rijdt of loopt opnieuw
// opslaan, met de kaart erlangs. Zo werkt ook een ander begin (bijv. je eigen positie) zonder bereik.
async function refreshOffline(r, nav) {
  if (!navigator.onLine) return;
  const fresh = freshNav(nav);
  const [a, b] = await Promise.all([preloadMap(fresh, r.relief).catch(() => Infinity),
    r.mode === 'pedestrian' ? preloadTrails(fresh).catch(() => Infinity) : 0]);
  if (a || b) return;
  try { await (await caches.open(ROUTE_CACHE)).put(routeUrl(r.id), new Response(JSON.stringify(fresh))); } catch (e) { /* geen opslag */ }
}

function deleteSaved(r) {
  storeSaved(loadSaved().filter(x => x.id !== r.id));
  dropSavedNav(r.id);
}

async function downloadRoute(r, btn) {
  if (btn.classList.contains('busy')) return;
  if (r.offline) { toast('Deze route staat op je telefoon en werkt ook zonder bereik'); return; }
  btn.classList.add('busy');
  btn.innerHTML = '<i class="ti ti-loader-2" aria-hidden="true"></i>';
  try {
    const nav = await savedNav(r) || (await fetchRoutes(r.stops, 0, r.mode))[0];
    const relief = mapKind === 'terrain';
    const [a, b] = await Promise.all([preloadMap(nav, relief).catch(() => Infinity),
      r.mode === 'pedestrian' ? preloadTrails(nav).catch(() => Infinity) : 0]);
    if (a || b) {
      toast('Niet alles kon worden opgeslagen (geen bereik?). Tik nog eens op het icoontje om het af te maken.', 6000);
    } else {
      await (await caches.open(ROUTE_CACHE)).put(routeUrl(r.id), new Response(JSON.stringify(freshNav(nav))));
      storeSaved(loadSaved().map(x => (x.id === r.id ? { ...x, offline: true, relief } : x)));
      toast(`Kaart${r.mode === 'pedestrian' ? ' en wandelroutes' : ''} voor ${fmtDist(Math.min(80000, nav.total))} opgeslagen`, 4000);
    }
  } catch (e) {
    toast('Downloaden lukt niet: ' + e.message, 6000);
  }
  if (!$('search').hidden && listTab === 'routes') showRecent();
}

// Sta je bij het beginpunt, dan navigeer je vanaf je eigen positie; zonder bereik
// komt de gedownloade route uit de opslag
let savedPick = null;
async function openSaved(r) {
  const nav = r.offline || r.trail ? await savedNav(r) : null;
  const list = r.stops.map(place);
  // Een route langs een wandelpad blijft het pad: altijd vanaf zijn eigen begin, gestippeld
  if (!r.trail && state.fix && dist([state.fix.lon, state.fix.lat], [list[0].lon, list[0].lat]) < 300) list[0] = HERE;
  savedPick = nav && { nav, sig: sigOf(list, r.mode), trail: !!r.trail };
  setTravelMode(r.mode);
  stops = list;
  // Een hele route geladen: terug (grijze pijl) is weer het lege beginscherm, niet een punt van de route als
  // gezochte plek met Vanaf en Route eronder
  plan.backHome = true;
  plan.from = null;
  showOverview();
}

// ---------- Lijsten ----------
// Naar links vegen over een regel: verwijderen of hernoemen. De regel schuift opzij
// en laat de actie eronder zien; voorbij 80 px gaat de actie door.
function swipeable(li, action, onSwipe) {
  const row = li.firstElementChild;
  li.dataset.action = action;
  let start = null, dx = 0, active = false;
  li.addEventListener('pointerdown', e => {
    if (e.target.closest('.grip, input, .renok, .dl') || li.classList.contains('editing')) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
    dx = 0;
    active = false;
  });
  li.addEventListener('pointermove', e => {
    if (!start || e.pointerId !== start.id) return;
    const mx = e.clientX - start.x, my = e.clientY - start.y;
    if (!active) {
      if (Math.abs(my) > 10) { start = null; return; }
      if (mx > -10) return;
      active = true;
      li.classList.add('swiping');
      li.setPointerCapture(e.pointerId);
      row.style.transition = 'none';
    }
    dx = Math.min(0, mx);
    row.style.transform = `translateX(${dx}px)`;
  });
  const end = e => {
    if (!start || e.pointerId !== start.id) return;
    start = null;
    if (!active) return;
    // De klik die na het loslaten volgt mag de regel niet kiezen
    li.dataset.swiped = '1';
    setTimeout(() => delete li.dataset.swiped, 300);
    row.style.transition = '';
    if (dx < -80) onSwipe();
    else {
      row.style.transform = '';
      setTimeout(() => li.classList.remove('swiping'), 200);
    }
  };
  li.addEventListener('pointerup', end);
  li.addEventListener('pointercancel', end);
}

function swipeAway(li, then) {
  li.firstElementChild.style.transform = 'translateX(-100%)';
  setTimeout(then, 200);
}

// Hernoemen: tekstveld met bevestigknop op de regel zelf. Een bewaarde route (tab Routes)
// heeft een eigen naam; anders is het een favoriet.
function editLabel(li, d, route = null) {
  const row = li.firstElementChild;
  row.style.transform = '';
  li.classList.remove('swiping');
  li.classList.add('editing');
  const text = row.querySelector('.rtext');
  text.innerHTML = `<input class="rename" type="text" enterkeyhint="done" aria-label="Naam van deze ${route ? 'route' : 'favoriet'}">`;
  const input = text.querySelector('input');
  input.value = route ? route.label || routeText(route.stops) : favLabel(d) || (stopsOf(d) ? routeText(stopsOf(d)) : d.name.split(', ')[0]);
  const ok = document.createElement('button');
  ok.type = 'button';
  ok.className = 'renok';
  ok.setAttribute('aria-label', 'Naam bewaren');
  ok.innerHTML = '<i class="ti ti-check" aria-hidden="true"></i>';
  row.querySelector('.star').replaceWith(ok);
  const dl = row.querySelector('.dl');
  if (dl) dl.hidden = true;
  const save = () => {
    if (route) storeSaved(loadSaved().map(x => (x.id === route.id ? { ...x, label: input.value.trim() || undefined } : x)));
    else renameFav(d, input.value);
    showRecent();
  };
  ok.addEventListener('click', e => { e.stopPropagation(); save(); });
  input.addEventListener('click', e => e.stopPropagation());
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); save(); }
    if (e.key === 'Escape') showRecent();
  });
  input.focus();
  input.select();
}
// Ruitje bij een plek: Favorieten; bij een route: tab Routes
function toggleFav(d) {
  const f = favOf(d);
  if (f) removeFav(f); else saveFavs([...loadFavs(), place(d)]);
}

// Een regel in de lijst: klik kiest de bestemming, het ruitje maakt hem (geen) favoriet,
// in de favorietenlijst zit links een greep om te slepen.
function recentItem(d, { star = false, handle = false } = {}) {
  // Met een eigen naam staat die bovenaan en het hele adres eronder.
  // Icoon: een plaats (stad, dorp, wijk; die bewaart een zoom) het plaats-icoon, net als in de zoekresultaten
  const label = favLabel(d);
  // Een route: van → (via →) naar, met het vervoer eronder
  const list = stopsOf(d);
  const route = list && routeText(list);
  const [first, ...rest] = route ? (label ? [label, route + ' · ' + MODE_LABEL[d.mode]] : [route, MODE_LABEL[d.mode] || ''])
    : label ? [label, d.name] : d.name.split(', ');
  const li = document.createElement('li');
  li.className = 'recent';
  const fav = !list && isFav(d);
  li.innerHTML = '<div class="row">' + (handle ? '<span class="grip" aria-label="Verslepen"><i class="ti ti-grip-vertical" aria-hidden="true"></i></span>'
    : route ? '<i class="ti ti-route" aria-hidden="true"></i>' : iconHtml(placeIcon(d)))
    + '<div class="rtext"><div class="r1" data-nt></div><div class="r2"></div></div></div>';
  li.querySelector('.r1').textContent = first;
  li.querySelector('.r2').textContent = rest.join(', ');
  li.addEventListener('click', () => { if (!li.dataset.swiped && !li.classList.contains('editing')) chooseRecent(d); });
  if (star && route) {
    // Een route: met het ruitje staat hij bij Routes
    const on = isBookmarked(d);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'star' + (on ? ' on' : '');
    btn.setAttribute('aria-label', on ? 'Uit Routes halen' : 'Bewaren bij Routes');
    btn.setAttribute('aria-pressed', String(on));
    btn.innerHTML = favIcon(on);
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      await toggleBookmark(d);
      showRecent();
    });
    li.firstElementChild.appendChild(btn);
  } else if (star) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'star' + (fav ? ' on' : '');
    btn.setAttribute('aria-label', fav ? 'Uit favorieten halen' : 'Favoriet maken');
    btn.setAttribute('aria-pressed', String(fav));
    btn.innerHTML = favIcon(fav);
    btn.addEventListener('click', e => {
      e.stopPropagation();
      toggleFav(d);
      showRecent();
    });
    li.firstElementChild.appendChild(btn);
  }
  if (handle) {
    makeDraggable(li, li.querySelector('.grip'), ul => {
      const byName = new Map(loadFavs().map(f => [favKey(f), f]));
      saveFavs([...ul.querySelectorAll('li[data-name]')].map(el => byName.get(el.dataset.name)).filter(Boolean));
    });
  }
  li.dataset.name = handle ? favKey(d) : d.name;
  return li;
}

// Sorteren door aan de greep te slepen (werkt met vinger en muis).
// Luistert op window: een verplaatst element verliest anders zijn pointer.
function makeDraggable(li, grip, onDrop) {
  grip.addEventListener('click', e => e.stopPropagation());
  grip.addEventListener('pointerdown', e => {
    e.preventDefault();
    e.stopPropagation();
    const ul = li.parentElement;
    const id = e.pointerId;
    li.classList.add('dragging');
    let startY = e.clientY;
    const centre = el => el.getBoundingClientRect().top + el.offsetHeight / 2;
    const shift = (ev, swap) => {
      const before = li.getBoundingClientRect().top - (ev.clientY - startY);
      swap();
      li.style.transform = '';
      startY += li.getBoundingClientRect().top - before;
      li.style.transform = `translateY(${ev.clientY - startY}px)`;
    };
    const move = ev => {
      if (ev.pointerId !== id) return;
      ev.preventDefault();
      li.style.transform = `translateY(${ev.clientY - startY}px)`;
      for (let guard = 0; guard < 50; guard++) {
        const prev = li.previousElementSibling, next = li.nextElementSibling;
        if (prev && centre(li) < centre(prev)) shift(ev, () => ul.insertBefore(li, prev));
        else if (next && centre(li) > centre(next)) shift(ev, () => ul.insertBefore(next, li));
        else break;
      }
    };
    const up = ev => {
      if (ev.pointerId !== id) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      li.classList.remove('dragging');
      li.style.transform = '';
      li.dataset.swiped = '1';
      setTimeout(() => delete li.dataset.swiped, 300);
      onDrop(ul);
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}

// Een gekozen plek gaat in de adresregel die je aan het invullen bent
function useChoice(d, note) {
  // Vertrekpunt kiezen vanaf het beginscherm (Zoek locatie): terug naar het beginscherm
  if (textFrom === 'start') { pickStart(d); return; }
  stops[editRow] = keepDone(d, stops[editRow]);
  savedPick = null;
  showOverview(note);
}

// Een route uit de lijst vervangt alle regels; een plek vult de regel
function chooseRecent(d) {
  const list = stopsOf(d);
  const r = list && savedFor(d);
  if (r && r.trail) { openSaved(r); return; }
  if (list) {
    stops = list.map(place);
    if (d.mode) setTravelMode(d.mode);
    savedPick = null;
    // Een hele route (zie openSaved): terug is het lege beginscherm
    plan.backHome = true;
    plan.from = null;
    showOverview();
    return;
  }
  streetCtx = null;
  // Ook een winkel of bedrijf: meteen die plek kiezen (geen plekkaartje)
  useChoice(place(d));
}
// Een winkel of bedrijf bij Recent of Favorieten: eerst het plekkaartje. Nieuwe hebben 'poi' (icoon en soort);
// oudere herken je aan de naam: een naam zonder huisnummer, met daarachter een adres met huisnummer
// ("Muco, Burgemeester Röellstraat 32, …"), en geen station of vliegveld.
function isPoi(d) {
  if (d.poi) return true;
  const [a, b] = (d.name || '').split(', ');
  return !!b && !/\d/.test(a) && /^\D+ \d+\s?[a-z]?$/i.test(b) && !b.startsWith(a) && !/station|centraal|airport|luchthaven|bahnhof|gare|aeroport/i.test(a);
}
// Waar de stippellijn en de afstand van zo'n kaartje beginnen: bij de plek ervoor in de planner (Vanaf, of de vorige stop);
// kies je het vertrekpunt, dan bij de plek erna. Anders bij je eigen positie (of het midden van de kaart).
function cardFrom() {
  if (inSearch() && textFrom !== 'start') {
    const i = editRow > 0 ? editRow - 1 : 1, s = editRow > 0 && stops[i] ? stopBefore(editRow) : stops[i];
    if (s && !s.here && s.lat != null) return { lat: s.lat, lon: s.lon, from: s.name, kind: i === 0 ? 'start' : i === stops.length - 1 ? 'end' : 'via' };
  }
  return state.fix ? { lat: state.fix.lat, lon: state.fix.lon, from: 'jou' } : { ...nearCentre(), from: 'het midden van de kaart' };
}
// Een los kaartje (gezocht, of uit het menu van een pin) terwijl er nog niets gekozen is: geen stippellijn vanaf je eigen positie,
// alleen de plek. Wel een lijn in de lijsten onder Nabij, onderweg, en als er in de planner al een plek staat.
function looseCard() {
  if (state.nav || state.concept) return false;
  return !((planning() || (inSearch() && textFrom !== 'start')) && stops.some(s => s && !s.here && s.lat != null));
}
function openPoi(d) {
  const parts = d.name.split(', ');
  const item = { lat: d.lat, lon: d.lon, title: parts[0], sub: parts.at(-1) === parts[0] ? '' : parts.filter(x => !/\d/.test(x)).slice(1).at(-1) || '',
    name: d.name, d: dist(ll(cardFrom()), [d.lon, d.lat]), icon: d.poi ? placeIcon(d) : 'ti-building-store', kind: (d.poi && d.poi.kind) || '', named: true };
  openPlaces(item, [item], looseCard());
}

// Bovenaan de lijst bij het vertrekpunt: je eigen positie
function hereItem() {
  const li = document.createElement('li');
  li.className = 'recent here';
  li.innerHTML = '<div class="row"><i class="ti ti-current-location" aria-hidden="true"></i><div class="rtext"><div class="r1">Huidige locatie</div></div></div>';
  li.addEventListener('click', () => useChoice(HERE));
  return li;
}

function savedItem(r) {
  const li = document.createElement('li');
  li.className = 'recent';
  li.innerHTML = `<div class="row">${iconHtml(MODE_ICON[r.mode] || 'ti-route')}<div class="rtext"><div class="r1" data-nt></div><div class="r2"></div></div>`
    + `<button type="button" class="dl${r.offline ? ' on' : ''}"><i class="ti ti-download" aria-hidden="true"></i></button>`
    + '<button type="button" class="star on" aria-label="Uit Routes halen" aria-pressed="true"><i class="ti ti-square-rotated-filled" aria-hidden="true"></i></button></div>';
  li.querySelector('.r1').textContent = r.label || routeText(r.stops);
  li.querySelector('.r2').textContent = [r.km != null && `${dec(r.km)} km`, MODE_LABEL[r.mode], r.offline && 'ook zonder bereik'].filter(Boolean).join(' · ');
  li.querySelector('.star').addEventListener('click', e => {
    e.stopPropagation();
    storeSaved(loadSaved().map(x => (x.id === r.id ? { ...x, bookmark: false } : x)));
    showRecent();
  });
  const dl = li.querySelector('.dl');
  dl.setAttribute('aria-label', r.offline ? 'Opgeslagen voor zonder bereik' : 'Kaart downloaden voor zonder bereik');
  dl.addEventListener('click', e => { e.stopPropagation(); downloadRoute(r, dl); });
  li.addEventListener('click', () => { if (!li.dataset.swiped) openSaved(r); });
  // Vegen hernoemt; weghalen doe je met het ruitje
  swipeable(li, 'Hernoemen', () => editLabel(li, null, r));
  return li;
}

// ---------- In de buurt: plekken per soort, dichtstbij eerst (Photon) ----------
// Uitgaan, podia en ontmoeting; onder Nacht en onder Cultuur
const VENUES = ['nightclub', 'music_venue', 'concert_hall', 'community_centre', 'social_centre'];
// Sporten zoals de kaarttegels ze noemen, en bij welke sport uit SPORTS ze horen
const SPORT_SUB = { yoga: 'yoga', tennis: 'tennis', padel: 'padel', squash: 'squash', golf: 'golf_course', skateboard: 'skate', equestrian: 'horse_riding',
  climbing: 'climbing', soccer: 'soccer', field_hockey: 'hockey', basketball: 'basketball', athletics: 'athletics', boxing: 'martial_arts',
  martial_arts: 'martial_arts', judo: 'martial_arts', karate: 'martial_arts', ice_skating: 'ice_rink', swimming: 'swimming_pool' };
const NEAR = {
  // Je favorieten, dichtstbij eerst; zie favNear
  fav: { label: 'Favo', icon: 'ti-map-pin', tags: {} },
  charging: { label: 'Laden', icon: 'ti-charging-pile', tags: { amenity: ['charging_station'] } },
  fuel: { label: 'Tanken', icon: 'ti-gas-station', tags: { amenity: ['fuel'] } },
  // Parkeren: zones op straat (parkeerdata) en garages; zie showParkNear
  parking: { label: 'Park', icon: 'ti-parking', tags: { amenity: ['parking'] } },
  // Treinstations uit de eigen stationslijst (geen tram- of bushaltes), zie stationsNear
  // Bij Dichtbij ook de vijf dichtstbijzijnde metrostations (metro.json), vóór de treinen en luchthavens
  train: { label: 'Station', icon: 'mi-station', tags: {} },
  food: { label: 'Eten', icon: 'ti-tools-kitchen-2', tags: { amenity: ['restaurant', 'cafe', 'fast_food', 'pub', 'bar', 'biergarten', 'ice_cream'] } },
  shop: { label: 'Super', icon: 'ti-shopping-cart', tags: { shop: ['supermarket'] } },
  // Winkels en zaken: elke soort met een eigen icoon (SHOP_ICON); supermarkten staan ook onder Super
  shops: { label: 'Winkel', icon: 'ti-building-store',
    tags: { shop: ['supermarket', 'bakery', 'butcher', 'clothes', 'shoes', 'chemist', 'hairdresser', 'bicycle', 'books', 'florist',
      'doityourself', 'hardware', 'pet'], amenity: ['pharmacy', 'doctors', 'dentist'] } },
  // Pinautomaten (vaak zonder naam; die heten dan gewoon 'Pinautomaat'). Ook banken: in onder meer Spanje
  // staat de automaat in de kaart als deel van de bank, niet als losse automaat.
  money: { label: 'Geld', icon: 'ti-cash-banknote', tags: { amenity: ['atm', 'bank'] } },
  culture: { label: 'Cultuur', icon: 'ti-building-arch',
    tags: { tourism: ['museum', 'gallery', 'attraction'], amenity: ['theatre', 'arts_centre', 'cinema', 'library', ...VENUES],
      historic: ['castle', 'monument', 'ruins', 'archaeological_site', 'fort', 'manor', 'city_gate', 'memorial'], man_made: ['windmill'] } },
  // Gebouwen met een architect of bouwstijl, uit Wikidata; zie archNear
  arch: { label: 'Archi', icon: 'ti-building-skyscraper', tags: {} },
  // Wandelpaden uit OpenStreetMap (Waymarked Trails), zie showWalkNear
  walk: { label: 'Wandel', icon: 'ti-trekking', tags: {} },
  // Sporten: uit de kaarttegels, aangevuld met de zoekdienst (de tegels kennen geen sportscholen en sauna's), zie sportNear
  sport: { label: 'Sport', icon: 'ti-run', tags: { leisure: ['sports_centre', 'swimming_pool', 'swimming_area', 'water_park', 'golf_course', 'miniature_golf', 'ice_rink'],
    sport: Object.keys(SPORT_SUB) } },
  // Nacht (tot v573 Uit): een avond uit. Podia, clubs en ontmoeting (VENUES) staan ook onder Cultuur
  out: { label: 'Nacht', icon: 'ti-moon', tags: { amenity: ['bar', 'pub', 'biergarten', 'theatre', 'cinema', 'arts_centre', ...VENUES] } },
  sleep: { label: 'Slapen', icon: 'ti-bed', tags: { tourism: ['hotel', 'guest_house', 'hostel', 'motel', 'camp_site', 'chalet'] } },
};
const KIND_NL = {
  fuel: 'Tankstation', charging_station: 'Laadpaal', restaurant: 'Restaurant', cafe: 'Café', fast_food: 'Snackbar', pub: 'Kroeg',
  biergarten: 'Biergarten', ice_cream: 'IJssalon', hotel: 'Hotel', guest_house: 'B&B', hostel: 'Hostel', motel: 'Motel',
  camp_site: 'Camping', chalet: 'Vakantiehuisje', museum: 'Museum', gallery: 'Galerie', attraction: 'Bezienswaardigheid',
  theatre: 'Theater', arts_centre: 'Kunstcentrum', cinema: 'Bioscoop', castle: 'Kasteel', monument: 'Monument', ruins: 'Ruïne',
  archaeological_site: 'Archeologie', fort: 'Fort', manor: 'Landhuis', city_gate: 'Stadspoort', memorial: 'Gedenkteken', windmill: 'Molen',
  zoo: 'Dierentuin', theme_park: 'Pretpark', aquarium: 'Aquarium', supermarket: 'Supermarkt', parking: 'Parkeerplaats',
  bakery: 'Bakker', butcher: 'Slager', clothes: 'Kledingwinkel', shoes: 'Schoenenwinkel', chemist: 'Drogist', hairdresser: 'Kapper',
  bicycle: 'Fietsenwinkel', books: 'Boekwinkel', florist: 'Bloemist', doityourself: 'Bouwmarkt', hardware: 'IJzerwaren',
  pet: 'Dierenwinkel', pharmacy: 'Apotheek', doctors: 'Huisarts', dentist: 'Tandarts', atm: 'Pinautomaat', bank: 'Bank',
  swimming_pool: 'Zwembad', swimming_area: 'Zwemwater', fitness_centre: 'Sportschool', tennis: 'Tennis', padel: 'Padel', squash: 'Squash',
  sauna: 'Sauna', yoga: 'Yoga', ice_rink: 'IJsbaan', golf_course: 'Golfbaan', bowling_alley: 'Bowling', sports_centre: 'Sportcentrum', sport: 'Sportclub',
  miniature_golf: 'Midgetgolf', skate: 'Skaten', horse_riding: 'Paardrijden', climbing: 'Klimmen', soccer: 'Voetbal', hockey: 'Hockey', basketball: 'Basketbal',
  athletics: 'Atletiek', martial_arts: 'Vechtsport', dance: 'Dansen',
  bar: 'Bar', nightclub: 'Club', music_cafe: 'Muziekcafé', music_venue: 'Podium',
  community_centre: 'Ontmoetingscentrum', library: 'Bibliotheek', architecture: 'Architectuur',
};
// Het icoon per soort plek (Tabler), voor de plekken met kaartjes; andere soorten de winkelpui
const SHOP_ICON = { restaurant: 'ti-tools-kitchen-2', cafe: 'ti-coffee', fast_food: 'ti-burger', pub: 'ti-beer', biergarten: 'ti-beer',
  ice_cream: 'ti-ice-cream', hotel: 'ti-bed', guest_house: 'ti-home', hostel: 'ti-bed', motel: 'ti-bed', camp_site: 'ti-tent',
  chalet: 'ti-home', museum: 'ti-building-bank', gallery: 'ti-palette', attraction: 'ti-star', theatre: 'ti-masks-theater',
  arts_centre: 'ti-palette', cinema: 'ti-movie', castle: 'ti-building-castle', monument: 'ti-building-monument', ruins: 'ti-wall',
  archaeological_site: 'ti-shovel', fort: 'ti-building-castle', manor: 'ti-building-estate', city_gate: 'ti-building-arch',
  memorial: 'ti-building-monument', windmill: 'ti-windmill', zoo: 'si-elephant', theme_park: 'ti-building-carousel', aquarium: 'ti-fish', supermarket: 'ti-shopping-cart', bakery: 'ti-baguette', butcher: 'ti-meat', clothes: 'ti-shirt', shoes: 'ti-shoe',
  chemist: 'ti-spray', hairdresser: 'ti-scissors', bicycle: 'ti-bike', books: 'ti-book', florist: 'ti-flower', doityourself: 'ti-hammer',
  hardware: 'ti-hammer', pet: 'ti-paw', pharmacy: 'ti-pill', doctors: 'ti-stethoscope', dentist: 'ti-dental',
  swimming_pool: 'ti-swimming', swimming_area: 'ti-ripple', fitness_centre: 'ti-barbell', tennis: 'ti-ball-tennis', padel: 'ti-ball-tennis', squash: 'ti-ball-tennis',
  sauna: 'ti-flame', yoga: 'ti-yoga', ice_rink: 'ti-ice-skating', golf_course: 'ti-golf', bowling_alley: 'ti-ball-bowling', sports_centre: 'ti-run', sport: 'ti-run',
  miniature_golf: 'ti-golf', skate: 'ti-skateboard', horse_riding: 'ti-horse', climbing: 'ti-mountain', soccer: 'ti-ball-football', hockey: 'ti-cricket', basketball: 'ti-ball-basketball',
  athletics: 'ti-stopwatch', martial_arts: 'ti-karate', dance: 'ti-music',
  bar: 'ti-glass-cocktail', nightclub: 'ti-disc', music_cafe: 'ti-guitar-pick', music_venue: 'ti-microphone-2',
  community_centre: 'ti-messages', library: 'ti-books', architecture: 'ti-building-skyscraper' };
// Een icoon delen mag alleen binnen zo'n groep (echt hetzelfde soort plek). Verschillende dingen met hetzelfde
// icoon (dierentuin en dierenwinkel hadden allebei een pootje) geven een waarschuwing in de console.
const ICON_SAME = [['pub', 'biergarten'], ['hotel', 'hostel', 'motel'], ['guest_house', 'chalet'], ['gallery', 'arts_centre'],
  ['castle', 'fort'], ['monument', 'memorial'], ['doityourself', 'hardware'],
  ['tennis', 'padel', 'squash'], ['sports_centre', 'sport'], ['golf_course', 'miniature_golf']];
{
  const by = {};
  for (const [k, v] of Object.entries(SHOP_ICON)) (by[v] = by[v] || []).push(k);
  for (const [v, ks] of Object.entries(by)) {
    if (ks.length > 1 && !ICON_SAME.some(g => ks.every(k => g.includes(k)))) console.warn(`Zelfde icoon ${v} voor ${ks.join(', ')}`);
  }
}
// Bewaarde plekken (Recent, favorieten) hebben het icoon van toen; via de soort krijgen ze het huidige icoon
const KIND_ICON = Object.fromEntries(Object.entries(KIND_NL).filter(([k]) => SHOP_ICON[k]).map(([k, v]) => [v, SHOP_ICON[k]]));
const savedIcon = poi => KIND_ICON[poi.kind] || poi.icon;
// Het icoon van een bewaarde plek. Weten we de soort niet, dan helpt de naam bij sport ("Piscine …" is een zwembad), anders het winkeltje
const CLEAR_SPORT = ['swimming_pool', 'fitness_centre', 'tennis', 'padel', 'squash', 'golf_course', 'ice_rink', 'bowling_alley', 'sauna'];
function placeIcon(d) {
  if (d.poi && !plainPoi(d.poi) && ![KIND_NL.sports_centre, KIND_NL.sport].includes(d.poi.kind)) return savedIcon(d.poi);
  if (!d.poi && d.z) return 'ti-building-community';
  if (!isPoi(d)) return 'ti-map-pin';
  const sport = CLEAR_SPORT.find(k => SPORTS[k][2].test(d.name.split(', ')[0]));
  return sport ? SHOP_ICON[sport] : d.poi ? savedIcon(d.poi) : 'ti-building-store';
}
// De soort van een zoekresultaat. Een zwembad of tennispark heet in de kaart vaak 'sportcentrum': dan zegt de naam het, net als in de tab Sport
function hitKind(pr) {
  const tag = pr.osm_key + '.' + pr.osm_value, own = Object.keys(SPORTS).find(k => SPORTS[k][1].includes(tag));
  const k = KIND_NL[pr.osm_value] && !SPORT_WIDE.includes(tag) ? pr.osm_value : own || (SPORT_WIDE.includes(tag) && Object.keys(SPORTS).find(x => SPORTS[x][2].test(pr.name || ''))) || pr.osm_value;
  return { icon: SHOP_ICON[k] || 'ti-building-store', kind: KIND_NL[k] || '' };
}
let nearCat = 'fuel';
try { nearCat = localStorage.getItem('nearCat') || 'fuel'; } catch (e) { /* geen opslag */ }
if (nearCat === 'history') nearCat = 'culture';  // Cultuur en Historie zijn samengevoegd
if (!NEAR[nearCat]) nearCat = 'fuel';
const nearMemo = new Map(), legMemo = new Map();

// Rond je eigen positie; zonder GPS rond het midden van de kaart
function nearCentre() {
  if (state.fix) return { lat: state.fix.lat, lon: state.fix.lon };
  const c = map.getCenter();
  return { lat: c.lat, lon: c.lng };
}

// ---------- Plekken uit de kaarttegels ----------
// De kaarttegels van OpenFreeMap (zoom 14) bevatten alle plekken van de kaart, ook laadpalen
// zonder naam, plus de namen van wijken en dorpen. Snel (dezelfde tegels als de kaart, vaak al
// geladen) en langs een opgeslagen route zelfs zonder bereik. Elke tegel wordt één keer
// uitgepakt, voor alle soorten tegelijk: wisselen van soort kost dan niets.
const POI_Z = 14;
const PARKS = ['zoo', 'theme_park', 'aquarium'];
const SUB_CAT = new Map();
// Een soort kan onder meer knoppen vallen (supermarkt: Super en Winkels)
for (const [cat, c] of Object.entries(NEAR)) for (const vs of Object.values(c.tags)) for (const v of vs) SUB_CAT.set(v, [...(SUB_CAT.get(v) || []), cat]);
for (const v of PARKS) SUB_CAT.set(v, ['culture']);
// Een café, kroeg of bar met muziek in de naam is een muziekcafé: die horen ook bij Nacht en Cultuur (zie kindIn)
const LOUNGE = ['bar', 'pub', 'cafe'], MUSIC_NAME = /\bjazz|\bblues|muziek|m[uú]sic|musik|musique|\blive\b/i;
for (const v of LOUNGE) SUB_CAT.set(v, [...new Set([...SUB_CAT.get(v), 'out', 'culture'])]);
// Twee namen in de kaart voor hetzelfde soort plek
const SUB_KIND = { concert_hall: 'music_venue', social_centre: 'community_centre' };
// De soort van een plek onder deze knop, of '' als hij er niet bij hoort
function kindIn(cat, sub, name) {
  if (LOUNGE.includes(sub) && (cat === 'out' || cat === 'culture')) {
    if (MUSIC_NAME.test(name || '')) return 'music_cafe';
    if (cat === 'culture' || sub === 'cafe') return '';
  }
  return SUB_KIND[sub] || sub;
}
// Wat de kaarttegels niet kennen, daar vragen we de zoekdienst altijd naar; de tweede reeks alleen als je erop filtert
const NO_TILE_KIND = ['music_venue', 'concert_hall', 'social_centre'];
const NO_TILE_PICK = ['windmill', 'fort', 'manor', 'city_gate', 'memorial', 'archaeological_site'];
const PLACE_CLASSES = new Set(['city', 'town', 'village', 'hamlet', 'suburb', 'quarter', 'neighbourhood']);
const NO_TILE = { pois: [], places: [], parks: [], size: 0 };
let poiTpl = null;
const poiTileTpl = () => poiTpl || (poiTpl = mapFetch(OFM_TILEJSON).then(r => r.json()).then(j => j.tiles[0])
  .catch(e => { poiTpl = null; throw e; }));

// Een vectortegel (protobuf) uitpakken: de punten uit de lagen 'poi' en 'place', en de omtrek van parken (zie parkRanges)
const utf8 = new TextDecoder();
function decodePois(buf, tx, ty, z = POI_Z, straat = null) {
  const b = new Uint8Array(buf);
  let pos = 0;
  const varint = () => { let r = 0, m = 1, x; do { x = b[pos++]; r += (x & 0x7f) * m; m *= 128; } while (x & 0x80); return r; };
  const skip = wt => { if (wt === 0) varint(); else if (wt === 1) pos += 8; else if (wt === 2) pos += varint(); else if (wt === 5) pos += 4; };
  const str = () => { const len = varint(), t = utf8.decode(b.subarray(pos, pos + len)); pos += len; return t; };
  const zz = n => (n % 2 ? -(n + 1) / 2 : n / 2);
  const out = { pois: [], places: [], parks: [], straat: [], size: b.length };
  const n = 2 ** z;
  function value(end) {
    let v = null;
    while (pos < end) {
      const key = varint();
      if (key >> 3 === 1 && (key & 7) === 2) v = str();
      else if ((key & 7) === 0) { v = varint(); if (key >> 3 === 6) v = zz(v); }
      else skip(key & 7);
    }
    return v;
  }
  // De omtrek van een vlak: lijsten met punten [lon, lat] (ook de gaten erin)
  function rings(g, extent) {
    const l = [];
    let x = 0, y = 0;
    for (let i = 0; i < g.length;) {
      const cmd = g[i] & 7, count = g[i++] >> 3;
      if (cmd === 7) continue;
      for (let k = 0; k < count && i + 1 < g.length; k++) {
        x += zz(g[i++]);
        y += zz(g[i++]);
        if (cmd === 1) l.push([]);
        if (l.length) l.at(-1).push([(tx + x / extent) / n * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + y / extent) / n))) * 180 / Math.PI]);
      }
    }
    return l;
  }
  function layer(end) {
    let name = '', extent = 4096;
    const keys = [], vals = [], feats = [];
    while (pos < end) {
      const key = varint(), tag = key >> 3, wt = key & 7;
      if (tag === 1 && wt === 2) { name = str(); if (straat ? !straat.has(name) : name !== 'poi' && name !== 'place' && name !== 'landcover') { pos = end; return; } }
      else if (tag === 2 && wt === 2) { const len = varint(); feats.push([pos, pos + len]); pos += len; }
      else if (tag === 3 && wt === 2) keys.push(str());
      else if (tag === 4 && wt === 2) { const len = varint(); vals.push(value(pos + len)); }
      else if (tag === 5 && wt === 0) extent = varint();
      else skip(wt);
    }
    for (const [start, fend] of feats) {
      pos = start;
      const tags = [], g = [];
      while (pos < fend) {
        const key = varint(), tag = key >> 3, wt = key & 7;
        if (tag === 2 && wt === 2) { const e = varint() + pos; while (pos < e) tags.push(varint()); }
        else if (tag === 4 && wt === 2) { const e = varint() + pos; while (pos < e && (straat || name === 'landcover' || g.length < 3)) g.push(varint()); pos = e; }
        else skip(wt);
      }
      if (straat) { const i = tags.findIndex((k, i) => i % 2 === 0 && keys[k] === 'class'); out.straat.push({ laag: name, soort: i < 0 ? '' : vals[tags[i + 1]], lijnen: rings(g, extent) }); continue; }
      if (name === 'landcover') { if (tags.some((k, i) => i % 2 === 0 && keys[k] === 'subclass' && vals[tags[i + 1]] === 'park')) out.parks.push(rings(g, extent)); continue; }
      if (g.length < 3 || (g[0] & 7) !== 1) continue;
      const px = zz(g[1]), py = zz(g[2]);
      // Punten in de rand horen bij de buurtegel: niet dubbel
      if (px < 0 || py < 0 || px >= extent || py >= extent) continue;
      const pr = {};
      for (let i = 0; i + 1 < tags.length; i += 2) pr[keys[tags[i]]] = vals[tags[i + 1]];
      const lon = (tx + px / extent) / n * 360 - 180;
      const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + py / extent) / n))) * 180 / Math.PI;
      // Soms staat bij de Nederlandse naam per ongeluk het adres ('Oosterdokskade 143'): dan de gewone naam
      const nl = pr['name:nl'], label = (nl && pr.name && /\D \d+\w?$/.test(nl) && !/\d/.test(pr.name) ? pr.name : nl || pr.name) || '';
      if (name === 'place') { if (label && PLACE_CLASSES.has(pr.class)) out.places.push({ lon, lat, name: label, cls: pr.class, ...(z < POI_Z && { rank: pr.rank || 99, own: pr.name || label, latin: pr['name:latin'], alias: ['nl', 'en', 'fr', 'de'].map(k => pr['name:' + k]).filter(Boolean) }) }); }
      else if (SUB_CAT.has(pr.subclass)) out.pois.push({ lon, lat, cats: SUB_CAT.get(pr.subclass), sub: pr.subclass, name: label });
    }
    pos = end;
  }
  while (pos < b.length) {
    const key = varint();
    if (key >> 3 === 3 && (key & 7) === 2) { const len = varint(); layer(pos + len); } else skip(key & 7);
  }
  return out;
}

const tileMemo = new Map();
function poiTile(x, y) {
  const key = x + '/' + y;
  if (!tileMemo.has(key)) {
    if (tileMemo.size > 600) tileMemo.delete(tileMemo.keys().next().value);
    tileMemo.set(key, (async () => {
      const res = await mapFetch(tileUrl(await poiTileTpl(), POI_Z, x, y));
      if (!res.ok) throw new Error('kaarttegel ' + res.status);
      return decodePois(await res.arrayBuffer(), x, y);
    })().catch(e => { tileMemo.delete(key); return NO_TILE; }));
  }
  return tileMemo.get(key);
}

// De wijk of het dorp bij een plek. Buurtnamen staan als één punt midden in de buurt; welk
// punt het dichtst bij is zegt weinig (drie winkels in één straat kregen drie buurten).
// Daarom het stadsdeel (Amsterdam-Oost) binnen 3 km, anders het dichtstbijzijnde dorp of de stad.
const PLACE_REACH = { suburb: 3000, hamlet: 2000, village: 5000, town: 8000, city: 15000 };
function districtOf(p, places) {
  let place = '', best = Infinity;
  for (const pass of [['suburb'], ['hamlet', 'village', 'town', 'city']]) {
    for (const q of places) {
      if (!pass.includes(q.cls)) continue;
      const d = dist(ll(p), ll(q));
      if (d < PLACE_REACH[q.cls] && d < best) { best = d; place = q.name; }
    }
    if (place) return place;
  }
  return place;
}

// De plekken van één soort uit een stel tegels, met afstand tot 'at' en de wijk of het dorp erbij
function tileItems(cat, tiles, at) {
  const places = tiles.flatMap(t => t.places);
  const all = tiles.flatMap(t => t.pois).filter(p => p.cats.includes(cat)).map(p => ({ ...p }));
  // Onderdelen van een dierentuin of pretpark (de dieren, de achtbanen) horen bij dat park:
  // dan alleen het park zelf
  const parks = all.filter(p => PARKS.includes(p.sub));
  const pois = all.filter(p => (p.sub !== 'attraction' || !parks.some(q => dist(ll(p), ll(q)) < 450)) && (p.kind = kindIn(cat, p.sub, p.name)) && picked(cat, p.kind));
  return pois.map(p => {
    const place = districtOf(p, places);
    const kind = KIND_NL[p.kind] || '';
    const title = p.name || kind;
    return { lat: p.lat, lon: p.lon, title, sub: [p.name ? kind : '', place].filter(Boolean).join(' · '),
      name: [title, place].filter(Boolean).join(', '), d: dist(ll(at), ll(p)),
      ...(PLACE_CARDS.has(cat) && { icon: SHOP_ICON[p.kind] || NEAR[cat].icon, kind, named: !!p.name }) };
  }).sort((a, b) => a.d - b.d).filter(oneAtm(cat));
}
// Pinautomaten staan vaak met twee of drie naast elkaar, of bij de bank zelf: dezelfde naam binnen 50 m is één plek
const oneAtm = cat => (p, i, all) => cat !== 'money' || !all.slice(0, i).some(q => q.title === p.title && dist(ll(p), ll(q)) < 50);

// Rond een punt: eerst de 9 tegels eromheen (circa 2 km), zijn er te weinig dan 25 (circa 3,5 km).
// Een tegel in een stadscentrum is wel 300 kB: zijn de eerste 9 al zwaar, dan niet ruimer
// (dan vult Photon aan). 'enough': binnen het gezochte gebied zijn er zeker 'want' gevonden.
async function tileNear(cat, at, want) {
  const [cx, cy] = tileAt(at.lon, at.lat, POI_Z);
  const tileM = 40075016 * Math.cos(rad(at.lat)) / 2 ** POI_Z;
  let items = [];
  for (const k of [1, 2]) {
    const ids = [];
    for (let x = cx - k; x <= cx + k; x++) for (let y = cy - k; y <= cy + k; y++) ids.push([x, y]);
    const tiles = await Promise.all(ids.map(([x, y]) => poiTile(x, y)));
    items = tileItems(cat, tiles, at);
    if (items.filter(p => p.d <= k * tileM).length >= want) return { items: items.slice(0, 25), enough: true };
    if (tiles.reduce((t, x) => t + x.size, 0) > 3000000) break;
  }
  return { items, enough: false };
}

// Reserve: de zoekdienst Photon (ver weg, of als de tegels niet lukken)
// only: alleen deze soorten uit de kaart; byName: ook muziekcafés op naam zoeken als je daarop filtert
async function photonNear(cat, at, km, only = null, byName = true) {
  if (cat === 'sport') return (await sportNear(at, km)).slice(0, 25);
  // Is er een filter, dan alleen die soorten (dierentuinen en pretparken heten bij de zoekdienst anders alleen 'attractie')
  const tags = Object.entries(NEAR[cat].tags).flatMap(([k, vs]) => vs.map(v => [k, v]));
  if (cat === 'culture' && FILTER.culture.pick.length) tags.push(...PARKS.map(v => ['tourism', v]));
  const include = tags.filter(([, v]) => picked(cat, SUB_KIND[v] || v) && (!only || only.includes(v))).map(([k, v]) => `osm.${k}.${v}`).join(',');
  const list = include ? [...await photonGet(PHOTON.replace('/api/', '/reverse'), { lat: at.lat.toFixed(3), lon: at.lon.toFixed(3), radius: km, include, limit: '40' })] : [];
  if (byName && FILTER[cat] && FILTER[cat].pick.includes('music_cafe')) {
    for (const x of await oneByOne(['jazz', 'music'].map(q => () => photonGet(PHOTON, [['q', q], ['lat', at.lat.toFixed(3)], ['lon', at.lon.toFixed(3)], ['limit', '30'],
      ['bbox', boxAround(at, km).map(v => v.toFixed(2)).join(',')], ...LOUNGE.map(v => ['osm_tag', 'amenity:' + v])])))) list.push(...(x.value || []));
  }
  // Laadpalen hebben vaak geen naam; die heten dan gewoon 'Laadpaal'
  return list.filter(f => f.properties.name || cat === 'charging' || cat === 'money').map(f => {
    const pr = f.properties, sub = kindIn(cat, pr.osm_value, pr.name);
    if (!sub || !picked(cat, sub)) return null;
    const [lon, lat] = f.geometry.coordinates;
    const street = [pr.street, pr.housenumber].filter(Boolean).join(' ');
    const city = pr.city || pr.town || pr.village || '';
    const title = pr.name || KIND_NL[sub] || 'Laadpaal';
    return { lat, lon, title, sub: [pr.name ? KIND_NL[sub] || '' : '', street, city].filter(Boolean).join(' · '),
      name: [title, street, city].filter(Boolean).join(', '), d: dist([at.lon, at.lat], [lon, lat]),
      ...(PLACE_CARDS.has(cat) && { icon: SHOP_ICON[sub] || NEAR[cat].icon, kind: KIND_NL[sub] || '', named: !!pr.name }) };
  }).filter(Boolean).sort((a, b) => a.d - b.d).filter(oneAtm(cat)).filter((p, i, all) => !all.some((q, j) => p !== q && samePlace(p, q) && (stage(p) === stage(q) ? j < i : stage(q)))).slice(0, 25);
}
const stage = p => p.kind === KIND_NL.music_venue;
// Een plek die twee keer in de kaart staat (een podium dat ook een club is: dan is het een podium)
const samePlace = (p, q) => fold(p.title) === fold(q.title) && dist(ll(p), ll(q)) < 150;
// De soorten die de kaarttegels missen, als die onder deze knop vallen (en in het filter aan staan)
async function venuesNear(cat, at, km) {
  if (cat !== 'culture' && cat !== 'out') return [];
  const pick = FILTER[cat].pick, only = pick.length ? [...NO_TILE_KIND, ...(cat === 'culture' ? NO_TILE_PICK : [])].filter(v => pick.includes(SUB_KIND[v] || v)) : NO_TILE_KIND;
  return only.length || pick.includes('music_cafe') ? photonNear(cat, at, km, only) : [];
}


// ---------- Sport ----------
// OpenStreetMap noemt een tennispark, een zwembad en een sporthal vaak alle drie 'sportcentrum'; de naam zegt dan welke sport het is.
// Per sport: naam op de knop, eigen soorten in de kaart, waaraan je de naam herkent, en het zoekwoord per taal van het land
// (een woord voor alle talen, of per taal; 'en' voor de rest).
const SPORTS = {
  swimming_pool: ['Zwembad', ['leisure.swimming_pool', 'leisure.water_park', 'leisure.swimming_area'], /zwem|schwimm|hallenbad|freibad|piscin|swim|nata[ct]i|\p{L}bad\b/iu,
    { nl: 'zwembad', de: 'schwimm', fr: 'piscine', es: 'piscina', pt: 'piscina', it: 'piscina', en: 'swimming pool' }],
  fitness_centre: ['Sportschool', ['leisure.fitness_centre'], /fitness|\bgym\b|sportschool|crossfit|\bfit\s?\d/i],
  yoga: ['Yoga', [], /yoga/i, 'yoga'],
  tennis: ['Tennis', [], /tennis|\bt[eé]nis/i, { es: 'tenis', pt: 'ténis', en: 'tennis' }],
  padel: ['Padel', [], /p[aá]del/i, 'padel'],
  squash: ['Squash', [], /squash/i, 'squash'],
  golf_course: ['Golf', ['leisure.golf_course', 'leisure.miniature_golf'], /golf/i, 'golf'],
  skate: ['Skaten', [], /skate/i, 'skate'],
  horse_riding: ['Paardrijden', ['leisure.horse_riding'], /manege|maneggio|ruiter|\bpony|\breit|équest|equest|hippi|h[ií]pic|ippic|horse|riding/i,
    { nl: 'manege', de: 'reit', fr: 'équestre', es: 'hípica', pt: 'hípico', it: 'maneggio', en: 'riding' }],
  climbing: ['Klimmen', [], /\bklim(?!aat)|boulder|kletter|climb|escalad|arrampic|bloc\b/i, { nl: ['klim', 'boulder'], de: ['kletter', 'boulder'], fr: 'escalade', es: 'escalada', pt: 'escalada', it: 'arrampicata', en: ['climbing', 'boulder'] }],
  soccer: ['Voetbal', [], /voetbal|fu(ß|ss)ball|football|f[uú]tbol|futebol|calcio|soccer/i, { nl: 'voetbal', de: 'fußball', fr: 'football', es: 'fútbol', pt: 'futebol', it: 'calcio', en: ['football', 'soccer'] }],
  hockey: ['Hockey', [], /hockey/i, 'hockey'],
  basketball: ['Basketbal', [], /basket|baloncesto|basquete/i, { nl: 'basketbal', fr: 'basket', es: 'baloncesto', pt: 'basquete', it: 'basket', en: 'basketball' }],
  athletics: ['Atletiek', [], /atleti[ek]k|leichtathletik|athl[eé]ti|atletismo|atletica/i, { nl: 'atletiek', de: 'leichtathletik', fr: 'athlétisme', es: 'atletismo', pt: 'atletismo', it: 'atletica', en: 'athletics' }],
  martial_arts: ['Vechtsport', [], /judo|karate|taekwon|aikido|jitsu|\bboks|\bbox(e|ing|en)?\b|boxclub|kickbox|vechtsport|kampfsport|martia|dojo/i, ['judo', 'karate']],
  dance: ['Dansen', ['leisure.dance', 'amenity.dancing_school'], /\bdans|danc|danse|tanz|danza|danç|ballet|salsa/i],
  ice_rink: ['IJsbaan', ['leisure.ice_rink'], /ijsbaan|eisbahn|patinoire|ice rink|pattinaggio/i],
  bowling_alley: ['Bowling', ['leisure.bowling_alley'], /bowling/i],
  sauna: ['Sauna', ['leisure.sauna'], /sauna|thermen|hammam/i],
};
const SPORT_WIDE = ['leisure.sports_centre', 'leisure.sports_hall', 'club.sport'];
const LAND_WOORD = { NL: 'nl', BE: 'nl', DE: 'de', AT: 'de', CH: 'de', FR: 'fr', LU: 'fr', ES: 'es', MX: 'es', AR: 'es', CL: 'es', CO: 'es', PE: 'es', PT: 'pt', BR: 'pt', IT: 'it' };
// ---------- Filter per soort (Eten, Winkel, Sport, Cultuur, Nacht) ----------
// kinds: wat er te kiezen is (soort -> naam op het scherm); pick: wat aan staat (niets = alles);
// chips: wat boven de lijst staat, ook een soort die je even uit hebt gezet blijft staan, tot je op het kruisje tikt
const kindsOf = (cat, ...more) => Object.fromEntries([...Object.values(NEAR[cat].tags).flat().filter(v => !SUB_KIND[v]), ...more].map(v => [v, KIND_NL[v]]));
const FILTER = {
  sport: { kinds: Object.fromEntries(Object.entries(SPORTS).map(([k, [label]]) => [k, label])) },
  food: { kinds: kindsOf('food') },
  shops: { kinds: kindsOf('shops') },
  culture: { kinds: kindsOf('culture', 'music_cafe', ...PARKS) },
  out: { kinds: kindsOf('out', 'music_cafe') },
  // fixed: geen lijstje, alle keuzes staan er meteen als chip (Rik, 30 dec)
  arch: { kinds: { special: 'Bijzonder', modern: 'Modern', old: 'Historisch', open: 'Vaak open' }, fixed: true },
};
for (const [cat, f] of Object.entries(FILTER)) {
  const read = k => { try { return (JSON.parse(localStorage.getItem(cat + k)) || []).filter(x => f.kinds[x]); } catch (e) { return []; } };
  f.pick = read('Pick');
  f.chips = f.fixed ? Object.keys(f.kinds) : [...new Set([...read('Chips'), ...f.pick])];
}
const picked = (cat, sub) => cat === 'sport' || !FILTER[cat] || !FILTER[cat].pick.length || FILTER[cat].pick.includes(sub);
// Sleutel om een lijst te onthouden: het filter hoort erbij
const catKey = cat => (cat === 'fav' ? cat + JSON.stringify(loadFavs()) : FILTER[cat] ? cat + ':' + FILTER[cat].pick.join(',') : cat);
const sportRound = (at, km, tags) => photonGet(PHOTON.replace('/api/', '/reverse'),
  { lat: at.lat.toFixed(3), lon: at.lon.toFixed(3), radius: Math.max(1, Math.round(km)), limit: '40', include: tags.map(t => 'osm.' + t).join(',') });
const boxAround = (at, km) => {
  const dLat = km / 111.32, dLon = dLat / Math.cos(rad(at.lat));
  return [at.lon - dLon, at.lat - dLat, at.lon + dLon, at.lat + dLat];
};
// Vragen aan de gratis zoekdienst een voor een, zodat we hem niet belasten
async function oneByOne(jobs) {
  const out = [];
  for (const job of jobs) out.push(...await Promise.allSettled([job()]));
  return out;
}
// Op naam zoeken (binnen een vak) naar de gekozen sporten: in een stad staan er veel andere sportplekken dichterbij. Hooguit 8 vragen.
async function sportNamed(at, picks, cc, box) {
  const words = [];
  for (const k of picks) {
    const w = SPORTS[k][3], one = !w || typeof w === 'string' || Array.isArray(w) ? w : w[LAND_WOORD[cc]] || w.en;
    for (const q of [].concat(one || [])) words.push([k, q]);
  }
  words.length = Math.min(words.length, 8);
  return oneByOne(words.map(([k, q]) => () => photonGet(PHOTON, [['q', q], ['lat', at.lat.toFixed(3)], ['lon', at.lon.toFixed(3)], ['limit', '30'],
    ['zoom', '12'], ['location_bias_scale', '0.1'], ['bbox', box.map(v => v.toFixed(2)).join(',')],
    ...[...SPORT_WIDE, 'leisure.fitness_centre', 'leisure.pitch', 'leisure.track', ...SPORTS[k][1]].map(t => ['osm_tag', t.replace('.', ':')])])));
}
// De plekken uit de antwoorden: soort bepalen, filteren, en elke plek een keer
function sportList(all, at, picks) {
  const list = all.filter(f => f.properties.name).map(f => {
    const pr = f.properties, [lon, lat] = f.geometry.coordinates, v = pr.osm_value, tag = pr.osm_key + '.' + v, title = pr.name;
    const own = pr.osm_key === 'sport' ? SPORT_SUB[v] : Object.keys(SPORTS).find(k => SPORTS[k][1].includes(tag));
    let kinds = Object.keys(SPORTS).filter(k => SPORTS[k][2].test(title));
    // Een sportschool die alleen yoga of padel heet, is dat; een gewone sportschool blijft een sportschool
    if (own && (own !== 'fitness_centre' || !kinds.length)) kinds = [own, ...kinds.filter(k => k !== own)];
    if (picks.length && !kinds.some(k => picks.includes(k))) return null;
    const show = kinds.map(k => (k === own && KIND_NL[v] ? v : k));
    // Een veldje of baan zonder herkenbare sport zegt niets
    if (!show.length) { if (!SPORT_WIDE.includes(tag)) return null; show.push(v === 'sport' ? 'sport' : 'sports_centre'); }
    const street = [pr.street, pr.housenumber].filter(Boolean).join(' '), city = pr.city || pr.town || pr.village || '', kind = show.map(k => KIND_NL[k]).join(' · ');
    return { lat, lon, title, kinds, part: v === 'swimming_pool' || v === 'pitch' || pr.osm_key === 'sport', club: v === 'sport', tile: !!pr.tile, sub: [kind, street, city].filter(Boolean).join(' · '), name: [title, street, city].filter(Boolean).join(', '),
      d: dist([at.lon, at.lat], [lon, lat]), icon: SHOP_ICON[(picks.length && kinds.find(k => picks.includes(k))) || show[0]], kind, named: true };
  }).filter(Boolean);
  // Een plek een keer: de club op het eigen park, de velden van een club, en de losse baden van een zwembad
  const out = [];
  for (const p of list.sort((a, b) => a.part - b.part || a.club - b.club || a.tile - b.tile || a.d - b.d)) {
    const twin = q => {
      const d = dist(ll(p), ll(q)), a = fold(p.title), b = fold(q.title);
      return (d < 300 && (a.includes(b) || b.includes(a))) || (d < 200 && p.kinds[0] === 'swimming_pool' && q.kinds[0] === 'swimming_pool');
    };
    if (!out.some(twin)) out.push(p);
  }
  return out.sort((a, b) => a.d - b.d);
}
const sportTags = picks => (picks.length ? picks : Object.keys(SPORTS)).flatMap(k => SPORTS[k][1]);
// De sportplekken met een naam uit de kaarttegels, in de vorm van de zoekdienst
function sportTiles(tiles) {
  const places = tiles.flatMap(t => t.places);
  return tiles.flatMap(t => t.pois).filter(p => p.name && p.cats.includes('sport')).map(p => ({ geometry: { coordinates: [p.lon, p.lat] },
    properties: { name: p.name, osm_key: SPORT_SUB[p.sub] ? 'sport' : 'leisure', osm_value: p.sub, city: districtOf(p, places), tile: true } }));
}
async function sportAround(at) {
  const [cx, cy] = tileAt(at.lon, at.lat, POI_Z), ids = [];
  for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) ids.push(poiTile(x, y));
  return sportTiles(await Promise.all(ids));
}
// base: wat de kaarttegels al geven. Zijn dat er genoeg, dan vragen we de zoekdienst alleen wat de tegels niet kennen;
// valt de dienst uit, dan blijven die plekken over.
async function sportNear(at, km, base = []) {
  const picks = [...FILTER.sport.pick], own = sportTags(picks), known = NEAR.sport.tags.leisure;
  const extra = own.filter(t => !known.includes(t.split('.')[1]));
  const have = sportList(base, at, picks);
  const rounds = picks.length ? [SPORT_WIDE, ...(own.length ? [own] : [])]
    : have.length >= 15 ? [extra]
    : [SPORT_WIDE, SPORTS.swimming_pool[1], SPORTS.fitness_centre[1], own.filter(t => !/swimming|water_park|fitness/.test(t))];
  const all = await oneByOne(rounds.map(t => () => sportRound(at, km, t)));
  if (!have.length && all.every(x => x.status === 'rejected')) throw all[0].reason;
  const first = all.flatMap(x => x.value || [])[0];
  // Op naam alleen de sporten waar er nog niet genoeg van zijn
  const got = sportList([...base, ...all.flatMap(x => x.value || [])], at, picks).filter(p => p.d <= km * 1000);
  const few = picks.filter(k => got.filter(p => p.kinds.includes(k)).length < 8);
  if (few.length) all.push(...await sportNamed(at, few, first && first.properties.countrycode, boxAround(at, km)));
  return sportList([...base, ...all.flatMap(x => x.value || [])], at, picks).filter(p => p.d <= km * 1000);
}

// Boven de lijst bij Eten, Winkel, Sport, Cultuur en Uit: een knop met een lijstje om een of meer soorten te kiezen (niets gekozen = alles),
// en de gekozen soorten als chips op één regel: een tik zet de soort uit of weer aan, het kruisje haalt de chip weg
let kindTimer = 0, kindAtOpen = '', kindCat = '';
const kindsOpen = () => !$('kindlist').hidden;
function kindSearch(wait) {
  const cat = kindCat;
  clearTimeout(kindTimer);
  kindTimer = setTimeout(() => { if (listTab === 'near' && nearCat === cat && !$('textpane').hidden && !field().value) showNear(); }, wait);
}
// on: aan of uit; keep: een soort die uit gaat houdt zijn chip
function setKind(k, on, keep) {
  const f = FILTER[kindCat], was = f.pick.join(), fresh = on && !f.fixed && !f.chips.includes(k);
  filterTurn++;
  if (fresh) f.chips.push(k);
  if (!on && !keep) f.chips = f.chips.filter(x => x !== k);
  f.pick = f.chips.filter(x => (x === k ? on : f.pick.includes(x)));
  store.set(kindCat + 'Pick', JSON.stringify(f.pick));
  store.set(kindCat + 'Chips', JSON.stringify(f.chips));
  renderKinds();
  if (fresh) $('kindchips').scrollLeft = 1e5;  // de nieuwe chip in beeld
  if (!kindsOpen() && f.pick.join() !== was) kindSearch(500);
}
function openKinds(on) {
  if (on === kindsOpen()) return;
  $('kindlist').hidden = !on;
  $('kindbtn').setAttribute('aria-expanded', String(on));
  if (on) {
    field().blur();
    kindAtOpen = FILTER[kindCat].pick.join();
    $('kindlist').scrollTop = 0;
    fitKinds();
  } else if (FILTER[kindCat].pick.join() !== kindAtOpen) kindSearch(0);  // pas zoeken als het lijstje dicht gaat, niet na elk vinkje
}
// Het lijstje loopt tot onderin het scherm
function fitKinds() {
  if (kindsOpen()) $('kindlist').style.maxHeight = Math.max(160, innerHeight - $('kindlist').getBoundingClientRect().top - 16) + 'px';
}
function renderKinds() {
  const el = $('kinds'), list = $('kindlist'), cat = listTab === 'near' && FILTER[nearCat] ? nearCat : '';
  // Naar een andere soort of tab: het lijstje dicht (zoeken doet die soort zelf)
  if (cat !== kindCat && kindsOpen()) { kindAtOpen = FILTER[kindCat].pick.join(); openKinds(false); }
  el.hidden = !cat;
  if (!cat) return;
  const f = FILTER[cat];
  $('kindbtn').hidden = !!f.fixed;
  if (cat !== kindCat) {
    kindCat = cat;
    clearTimeout(kindTimer);
    $('kindchips').scrollLeft = 0;
    $('kindname').textContent = NEAR[cat].label;
    for (const x of [el, list, $('kindbtn')]) x.setAttribute('aria-label', NEAR[cat].label);
    list.replaceChildren(...Object.entries(f.fixed ? {} : f.kinds).map(([k, label]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.kind = k;
      b.setAttribute('role', 'checkbox');
      b.innerHTML = iconHtml(SHOP_ICON[k]) + `<span>${label}</span><i class="ti ti-check spcheck" aria-hidden="true"></i>`;
      b.addEventListener('click', () => setKind(k, !f.pick.includes(k)));
      return b;
    }));
  }
  list.querySelectorAll('button').forEach(b => b.setAttribute('aria-checked', String(f.pick.includes(b.dataset.kind))));
  // Staan er chips, dan is de knop alleen het pijltje
  $('kindbtn').classList.toggle('bare', f.chips.length > 0);
  const chips = $('kindchips'), left = chips.scrollLeft;
  chips.replaceChildren(...f.chips.map(k => {
    const chip = document.createElement('span'), on = f.pick.includes(k), name = f.kinds[k];
    chip.className = 'spchip' + (on ? ' on' : '');
    chip.dataset.chip = k;
    chip.innerHTML = `<button type="button" class="spname" aria-pressed="${on}">${name}</button>` + (f.fixed ? '' : '<button type="button" class="spx"><i class="ti ti-x" aria-hidden="true"></i></button>');
    const [flip, x] = chip.children;
    x?.setAttribute('aria-label', t('Verwijderen') + ': ' + t(name));
    flip.addEventListener('click', () => setKind(k, !f.pick.includes(k), true));
    x?.addEventListener('click', () => setKind(k, false));
    return chip;
  }));
  chips.scrollLeft = left;
  fitKinds();
}
$('kindbtn').addEventListener('click', () => openKinds(!kindsOpen()));
// Een tik ernaast, waar dan ook, sluit eerst alleen het lijstje (Rik, 1 jan); alleen de kruisjes op de chips werken dan gewoon
const besideKinds = e => kindsOpen() && !e.target.closest('#kindlist, #kindbtn, #kinds .spx');
document.addEventListener('mousedown', e => { if (besideKinds(e)) e.preventDefault(); }, true);  // geen toetsenbord door een tik op het zoekveld
document.addEventListener('click', e => {
  if (!besideKinds(e)) return;
  openKinds(false);
  e.stopPropagation();
  e.preventDefault();
}, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && kindsOpen()) openKinds(false); });
addEventListener('resize', fitKinds);
function renderCats() {
  renderKinds();
  const el = $('cats');
  el.hidden = listTab !== 'near';
  if (el.hidden || el.childElementCount) {
    el.querySelectorAll('button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.cat === nearCat)));
    showCat();
    return;
  }
  for (const [key, c] of Object.entries(NEAR)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.cat = key;
    b.setAttribute('aria-checked', String(key === nearCat));
    b.innerHTML = iconHtml(c.icon) + c.label;
    b.addEventListener('click', () => {
      nearCat = key;
      try { localStorage.setItem('nearCat', key); } catch (e) { /* geen opslag */ }
      renderCats();
      showNear();
    });
    el.appendChild(b);
  }
  showCat();
}
// Past de rij niet op het scherm, dan schuift hij: de gekozen soort altijd in beeld
function showCat() {
  const el = $('cats'), b = el.querySelector('[aria-checked="true"]');
  if (!b || el.hidden) return;
  const l = b.offsetLeft - el.offsetLeft, r = l + b.offsetWidth;
  if (l < el.scrollLeft) el.scrollLeft = l - 10;
  else if (r > el.scrollLeft + el.clientWidth) el.scrollLeft = r - el.clientWidth + 10;
}

// Favorieten als plekken in de lijst. 'find': de naam in de kaart (voor openingstijden), ook als je hem zelf een naam gaf
// 'own': zelf geplaatst en geen bekende plek (winkel, museum, station): het kaartje heeft dan een notitie
const ownPin = f => !f.poi && (!!f.pin || !isPoi(f));
function favItem(f, at) {
  const [first, ...rest] = f.name.split(', '), own = ownPin(f);
  return { lat: f.lat, lon: f.lon, name: f.name, title: f.label || first, sub: f.label ? f.name : rest.join(', '), find: first, d: dist(ll(at), ll(f)), fav: f, own,
    icon: f.poi ? placeIcon(f) : f.z ? 'ti-building-community' : own ? 'ti-map-pin' : 'ti-building-store', kind: (f.poi && f.poi.kind) || '', named: !own };
}
const favItems = at => favPlaces().map(f => favItem(f, at)).sort((a, b) => a.d - b.d);
// Alle favorieten binnen 25 km; zijn het er geen 10, dan tot 100 km
function favNear(at) {
  const all = favItems(at), near = all.filter(p => p.d <= 25000);
  return near.length >= 10 ? near : all.filter(p => p.d <= 100000);
}
// Plekken rond één punt: eerst binnen 4 km, is daar weinig dan binnen 25 km, en desnoods 100 km
// 'want': zoveel plekken zijn nodig (5 per reeks, 25 voor de lijst Dichtbij)
function nearList(cat, at, want = 5) {
  const key = catKey(cat) + '|' + want + '|' + at.lat.toFixed(3) + '|' + at.lon.toFixed(3) + (cat === 'charging' ? '|' + Math.floor(Date.now() / NDW_FRESH) : '');
  return keepList(nearMemo, key, async () => {
      if (cat === 'train') return stationsNear(at, want, want >= 25);
      if (cat === 'fav') return favNear(at);
      if (cat === 'arch') return archNear(at, want);
      if (cat === 'sport') {
        const base = await sportAround(at), near = await sportNear(at, 25, base);
        return (near.length >= 5 || photonBusy() ? near : await sportNear(at, 100, base)).slice(0, 25);
      }
      // Laadpalen: die van NDW (met vrij of bezet) én die van de kaart. NDW mist er veel,
      // bijvoorbeeld alle openbare laadpalen van de gemeente Amsterdam.
      if (cat === 'charging') {
        const [nd, t] = await Promise.all([ndwNear(at, want).catch(() => []), tileNear(cat, at, want).catch(() => ({ items: [] }))]);
        const all = mergeChargers(nd, t.items).slice(0, 25);
        if (all.length) return all;
      }
      const { items, enough } = await tileNear(cat, at, want);
      if (enough) {
        const more = await venuesNear(cat, at, 25).catch(() => []);
        return [...items, ...more.filter(p => !items.some(q => samePlace(p, q)))].sort((a, b) => a.d - b.d).slice(0, 25);
      }
      // Te weinig dichtbij (platteland, of een vol stadscentrum): Photon vult aan, tot 25 km,
      // en zijn het er dan nog geen 10, tot 100 km
      const all = [...items];
      for (const km of [25, 100]) {
        const far = await photonNear(cat, at, km).catch(() => []);
        // Dezelfde soort op dezelfde plek is dezelfde plek, ook als de zoekdienst hem in een andere taal noemt
        for (const p of far) if (!all.some(q => (FILTER[cat] ? samePlace(p, q) || p.kind === q.kind && dist(ll(p), ll(q)) < 15 || q.title === q.kind && dist(ll(p), ll(q)) < 40 : dist(ll(p), ll(q)) < 40))) all.push(p);
        if (all.length >= 10) break;
      }
      return all.sort((a, b) => a.d - b.d).slice(0, 25);
  });
}

// De etappe waar de regel in valt: van het adres ervoor tot het adres erna
// De vertrekregel is nog leeg en er is al een bestemming (Route vanaf een plek): Nabij kijkt rond die bestemming.
// Heb je je positie als vertrek gekozen, dan is de regel niet leeg en kijkt Nabij gewoon vanaf jou.
const nearAround = next => (editRow === 0 && !stops[0] && next && !next.here ? next : null);
function nearLeg() {
  const prev = resolveStop(stopBefore(editRow));
  const next = resolveStop(stops.slice(editRow + 1).find(Boolean));
  return { prev, next };
}
const stopLabel = s => s.here ? 'Je positie' : withoutPostcode(s.name).split(',')[0];

// Het punt op de route op afstand 'along' (meters vanaf het begin)
function alongPoint(n, along) {
  along = Math.max(0, Math.min(n.total, along));
  let i = 1;
  while (i < n.shape.length - 1 && n.cum[i] < along) i++;
  const seg = n.cum[i] - n.cum[i - 1], g = seg ? (along - n.cum[i - 1]) / seg : 0;
  const [p, q] = [n.shape[i - 1], n.shape[i]];
  return { lon: p[0] + g * (q[0] - p[0]), lat: p[1] + g * (q[1] - p[1]), along };
}

// Het punt op de autoroute van a naar b na 90 minuten rijden, als de rit langer is dan 2 uur
const LONG_LEG = 120 * 60, BREAK_AT = 90 * 60;
async function breakPoint(a, b) {
  const key = [a.lat, a.lon, b.lat, b.lon].map(v => v.toFixed(4)).join('|');
  if (!legMemo.has(key)) {
    legMemo.set(key, fetchRoutes([a, b], 0, 'auto').then(([n]) => {
      if (n.time <= LONG_LEG) return null;
      // Tijd per instructie optellen tot 90 minuten, daarbinnen naar rato van de afstand
      let t = 0;
      for (const m of n.maneuvers) {
        if (t + m.time < BREAK_AT) { t += m.time; continue; }
        const f = m.time ? (BREAK_AT - t) / m.time : 0;
        const along = n.cum[m.begin_shape_index] + f * (n.cum[m.end_shape_index] - n.cum[m.begin_shape_index]);
        return { ...alongPoint(n, along), nav: n };
      }
      return null;
    }).catch(e => { legMemo.delete(key); throw e; }));
  }
  return legMemo.get(key);
}

// Reistijden over de weg van elk punt in 'from' naar elk punt in 'to' (seconden, null = onbereikbaar)
async function travelTimes(from, to, costing = 'auto') {
  const body = { sources: from.map(p => ({ lat: p.lat, lon: p.lon })), targets: to.map(p => ({ lat: p.lat, lon: p.lon })), costing };
  const res = await fetch(`${VALHALLA}/sources_to_targets`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!data.sources_to_targets) throw new Error(data.error || 'geen reistijden');
  return data.sources_to_targets.map(row => row.map(c => c.time));
}

// Rond 90 minuten: plekken langs de route, op volgorde van omrijtijd (niet hemelsbreed).
// Een tankstation aan de snelweg 8 km verder gaat zo voor een pomp 2 km ernaast in een dorp.
const midMemo = new Map();
function midList(cat, bp) {
  const key = catKey(cat) + '|' + bp.lat.toFixed(4) + '|' + bp.lon.toFixed(4);
  return keepList(midMemo, key, () => rankMid(cat, bp));
}
function rankMid(cat, bp) {
  return rankAlong(cat, bp.nav, bp.along - 12000, bp.along + 12000, { ref: bp, lead: 13000, tail: 13000, side: 1000, photon: [-8, 0, 8], km: 4.5 });
}
// Plekken langs het stuk route van 'a0' tot 'a1' (meters vanaf het begin), op volgorde van omrijtijd.
// Omrijden: van 'lead' meter vóór het stuk via de plek naar 'tail' meter erna, min de tijd zonder stop.
async function rankAlong(cat, n, a0, a1, o) {
  const { ref, lead, tail, side, photon, km } = o, mode = o.mode || 'auto';
  const near = n.shape.filter((c, i) => n.cum[i] > a0 - 2000 && n.cum[i] < a1 + 2000);
  const toRoute = p => Math.min(...near.map(c => dist(c, ll(p))));
  // De tegels langs het stuk route, met 'side' meter speling opzij
  const ids = new Set(), dLat = side / 111320;
  for (let a = a0; a <= a1 + 399; a += 400) {
    const q = alongPoint(n, a), dLon = dLat / Math.cos(rad(q.lat));
    const [x1, y1] = tileAt(q.lon - dLon, q.lat + dLat, POI_Z), [x2, y2] = tileAt(q.lon + dLon, q.lat - dLat, POI_Z);
    for (let x = x1; x <= x2; x++) for (let y = y1; y <= y2; y++) ids.add(x + '/' + y);
  }
  const tiles = cat === 'train' || cat === 'arch' || cat === 'fav' ? [] : await Promise.all([...ids].map(k => poiTile(...k.split('/').map(Number))));
  let found = cat === 'fav' ? favItems(ref) : cat === 'train' ? await stationsNear(ref, 50) : cat === 'arch' ? await archAround(ref, (Math.max(...near.map(c => dist(c, ll(ref)))) + side) / 1000) : cat === 'sport' ? sportList(sportTiles(tiles), ref, FILTER.sport.pick) : tileItems(cat, tiles, ref);
  // Laadpalen: ook die van NDW (met vrij of bezet) in het vak rond dit stuk route
  if (cat === 'charging') {
    const lats = near.map(c => c[1]), lons = near.map(c => c[0]), dLon = dLat / Math.cos(rad(ref.lat));
    const nd = await ndwChargers(Math.min(...lats) - dLat, Math.min(...lons) - dLon, Math.max(...lats) + dLat, Math.max(...lons) + dLon)
      .then(l => l.map(p => ({ ...p, d: dist(ll(ref), ll(p)) }))).catch(() => []);
    found = mergeChargers(nd, found);
  }
  let cands = found.map(p => ({ ...p, r: toRoute(p) })).filter(p => p.r <= side);
  // Weinig langs de route: ook Photon, iets verder van de weg
  if (cat === 'fav') { /* alleen wat je zelf bewaarde */ }
  else if (cands.length < 5 && cat !== 'train') {
    const seen = new Set(cands.map(p => p.lat.toFixed(4) + '|' + p.lon.toFixed(4)));
    const mid = (a0 + a1) / 2;
    const more = (await Promise.all(photon.map(k => photonNear(cat, alongPoint(n, mid + k * 1000), km).catch(() => [])))).flat();
    for (const p of more) {
      const k = p.lat.toFixed(4) + '|' + p.lon.toFixed(4);
      if (!seen.has(k)) { seen.add(k); cands.push({ ...p, d: dist(ll(ref), ll(p)), r: toRoute(p) }); }
    }
  }
  else for (const p of await venuesNear(cat, alongPoint(n, (a0 + a1) / 2), km).catch(() => [])) {
    if (!cands.some(q => samePlace(p, q))) cands.push({ ...p, d: dist(ll(ref), ll(p)), r: toRoute(p) });
  }
  // De 25 die het dichtst bij de route liggen gaan mee in de reistijdberekening
  cands = cands.sort((a, b) => a.r - b.r).slice(0, 25);
  if (!cands.length) return [];
  const from = alongPoint(n, a0 - lead), to = alongPoint(n, a1 + tail);
  try {
    const [[there], backRows] = await Promise.all([travelTimes([from], [...cands, to], mode), travelTimes(cands, [to], mode)]);
    const base = there.pop(), back = backRows.map(r => r[0]);
    cands.forEach((p, i) => {
      p.extra = there[i] == null || back[i] == null ? Infinity : Math.max(0, there[i] + back[i] - base);
    });
    // Per hele minuut omrijden telt; bij gelijk de plek het dichtst bij het punt
    cands.sort((a, b) => Math.round(a.extra / 60) - Math.round(b.extra / 60) || a.d - b.d);
    cands = cands.filter(p => p.extra !== Infinity);
  } catch (e) { /* zonder reistijden: hemelsbreed */ }
  return cands.slice(0, 10);
}

// Op route: met al een bestemming zoek je vanaf een punt (vertrek, je positie of de tussenstop)
// langs de route ernaartoe, de eerste 15 minuten, op volgorde van omrijtijd
const ON_ROUTE = 15 * 60;
function alongAtTime(n, sec) {
  let t = 0;
  for (const m of n.maneuvers) {
    if (t + m.time < sec) { t += m.time; continue; }
    const f = m.time ? (sec - t) / m.time : 0;
    return n.cum[m.begin_shape_index] + f * (n.cum[m.end_shape_index] - n.cum[m.begin_shape_index]);
  }
  return n.total;
}
const routeNearMemo = new Map();
function routeNear(cat, a, b, mode = travelMode) {
  const key = [catKey(cat), mode, ...[a.lat, a.lon, b.lat, b.lon].map(v => v.toFixed(4))].join('|');
  return keepList(routeNearMemo, key, async () => {
      let n;
      try { [n] = await fetchRoutes([a, b], 0, mode); } catch (e) { n = null; }
      // Geen route (te ver om te lopen of te fietsen): gewoon rond het punt
      if (!n) return { nav: null, list: await nearList(cat, a, 10) };
      const end = Math.max(300, alongAtTime(n, ON_ROUTE));
      const side = mode === 'auto' ? 1000 : 400, km = Math.max(1, Math.min(4.5, end / 2000 + 0.5));
      return { nav: n, list: await rankAlong(cat, n, 0, end, { mode, ref: a, lead: 0, tail: 2000, side, photon: [0], km }) };
  });
}
const fmtExtra = s => (s < 60 ? 'op route' : '+' + Math.round(s / 60) + ' min');

function nearItem(p, cat, list, route) {
  const li = document.createElement('li');
  li.className = 'recent';
  li.innerHTML = `<div class="row">${iconHtml(p.icon || NEAR[cat].icon)}<div class="rtext"><div class="r1" data-nt></div><div class="r2"></div></div><span class="dist"></span></div>`;
  li.querySelector('.r1').textContent = p.title;
  li.querySelector('.r2').textContent = p.sub;
  if (p.q) archThumb(li.querySelector('.row').firstElementChild, p);
  // Metro: de lijnen als kleine bolletjes in hun kleur (de tekst blijft voor de schermlezer)
  if (p.mlines?.length) {
    const r2 = li.querySelector('.r2');
    r2.setAttribute('aria-label', p.sub);
    r2.replaceChildren('Metro', ...p.mlines.map(metroMini));
    r2.classList.add('mlines');
  }
  const av = availOf(p);
  if (av) {
    const b = document.createElement('span');
    b.className = 'avail ' + av.cls;
    b.textContent = av.text;
    li.querySelector('.r2').prepend(b, p.sub ? ' · ' : '');
  }
  li.querySelector('.dist').textContent = p.extra != null ? fmtExtra(p.extra) : fmtDist(p.d);
  // Een parkeerzone: de navigatie gaat naar het punt van de zone het dichtst bij je bestemming,
  // en de zone zelf staat op de kaart
  li.addEventListener('click', () => {
    // Een metrostation: naar het station op de kaart, met het lage kaartje (geen route)
    if (p.metro != null) { metroGo(p, list && list.filter(q => q.metro != null), list && list.nearAt); return; }
    // Winkels: de kaartjes onderin, bij deze plek; opzij vegen gaat de lijst af
    if (PLACE_CARDS.has(cat) && list) { openPlaces(p, list); return; }
    if (p.zone) ZONES.set(zoneKey(p), p.zone);
    useChoice({ lat: p.lat, lon: p.lon, name: p.name });
  });
  return li;
}

// Kopje boven een reeks, met daaronder de plekken (of een melding)
function nearSection(title, sub) {
  const head = document.createElement('li');
  head.className = 'sect';
  head.innerHTML = '<span class="st"></span><span class="ss"></span>';
  head.querySelector('.st').textContent = title;
  head.querySelector('.ss').textContent = sub || '';
  const note = document.createElement('li');
  note.className = 'empty';
  note.textContent = 'Zoeken…';
  let rows = [note], list = null;
  return { head, note, fill(items, cat, route, all) {
    if (!items.length) { note.textContent = 'Niets gevonden.'; return; }
    // Een tweede keer vullen (de zoekdienst kwam later) vervangt de eerste lijst
    const old = rows;
    rows = items.map(p => nearItem(p, cat, items, route));
    old[0].before(...rows);
    old.forEach(x => x.remove());
    // De kop opent de kaart met de eerste vijf plekken (bij één lijst: allemaal)
    const first = !list;
    list = all ? items : items.slice(0, 5);
    if (!first) return;
    head.classList.add('link');
    head.insertAdjacentHTML('beforeend', '<span class="go">Kaart<i class="ti ti-chevron-right" aria-hidden="true"></i></span>');
    head.setAttribute('role', 'button');
    head.addEventListener('click', () => { $('q').blur(); ms.nextStartPick = textFrom === 'start'; openMapSearch('row', 'near', editRow, { list, cat, route }); });
  } };
}

// Met al een bestemming zoek je vanaf een punt 'Op route' (zie routeNear), anders in een cirkel.
// - Vertrekregel: op route vanaf het vertrek (of je positie).
// - Tussenstop: op route vanaf het adres in de regel, of als die nog leeg is vanaf het adres ervoor;
//   dan eventueel na 90 minuten (lange autorit) en rond het adres erna (aankomst).
// - Bestemmingsregel: rond het adres in de regel, anders rond het adres ervoor.
async function showNear() {
  const seq = ++searchSeq;
  const ul = $('results');
  ul.replaceChildren();
  const cat = nearCat;
  if (cat === 'parking') { await showParkNear(seq); return; }
  if (cat === 'walk') { await showWalkNear(seq); return; }
  const { prev, next } = nearLeg();
  const key = p => p.lat.toFixed(4) + '|' + p.lon.toFixed(4);
  const fail = (sec, e) => { if (seq === searchSeq) sec.note.textContent = 'Zoeken lukt nu niet: ' + e.message; };
  const cur = stops[editRow] && !stops[editRow].here ? resolveStop(stops[editRow]) : null;
  const onSub = p => 'vanaf ' + p.label + ' · 15 min';
  // Vertrekregel met al een bestemming (en al een vertrek: je positie of een plek)
  if (editRow === 0 && next && stops[0]) {
    const a = cur ? { ...cur, label: stopLabel(cur) } : state.fix ? { lat: state.fix.lat, lon: state.fix.lon, label: 'je positie' } : null;
    if (a) {
      const sec = nearSection('Op route', onSub(a));
      ul.append(sec.head, sec.note);
      try {
        const r = await routeNear(cat, a, next);
        if (seq === searchSeq) sec.fill(r.list, cat, r.nav && r.nav.shape, true);
      } catch (e) { fail(sec, e); }
      return;
    }
  }
  if (!(prev && next)) {
    const c = !(editRow === 0 && next) && cur;
    // Nog geen vertrekpunt (Route vanaf een plek): rond de bestemming, niet rond je positie
    const around = nearAround(next);
    const base = c || around || editRow > 0 && prev;
    const at = base || nearCentre();
    const where = c ? stopLabel(c) : around ? stopLabel(around) : prev && editRow > 0 && !prev.here ? stopLabel(prev) : 'je positie';
    // Het Nabij-punt: vanaf hier tonen de kaart en de kaartjes de stippellijn (net als bij wandelpaden)
    const here = !base || base.here;
    // kind: de kleur van het Nabij-punt. Bij een route die van het waypoint (groen, wit of rood);
    // vanaf het beginscherm is de plek nog niks (grijs)
    const ri = c ? editRow : around ? stops.indexOf(around) : editRow - 1, last = stops.length - 1;
    const kind = here ? 'here' : textFrom === 'start' ? 'look' : ri === 0 ? 'start' : ri >= last ? 'end' : 'via';
    const origin = { lat: at.lat, lon: at.lon, from: here ? (state.fix ? 'jou' : 'het midden van de kaart') : where, kind };
    // Stations: metro, trein en vliegveld elk een eigen kopje, met elk een eigen Kaart
    if (cat === 'train') {
      const sec = nearSection('Dichtbij', where);
      ul.append(sec.head, sec.note);
      try {
        const list = await nearList(cat, at, 25);
        if (seq !== searchSeq) return;
        const groups = [['Metro', list.filter(p => p.metro != null)], ['Trein', list.filter(p => p.metro == null && p.icon !== 'mi-plane')],
          ['Vliegveld', list.filter(p => p.icon === 'mi-plane')]].filter(([, l]) => l.length);
        if (!groups.length) { sec.fill([], cat); return; }
        sec.head.remove();
        sec.note.remove();
        for (const [title, l] of groups) {
          const g = nearSection(title, where);
          ul.append(g.head, g.note);
          l.nearAt = origin;
          g.fill(l, cat, null, true);
        }
      } catch (e) { fail(sec, e); }
      return;
    }
    const sec = nearSection('Dichtbij', where);
    ul.append(sec.head, sec.note);
    try {
      let done = false;
      // Wat de kaart al weet staat er meteen; de zoekdienst vult aan zodra hij antwoordt
      const early = cat === 'sport' ? sportAround(at).then(base => sportList(base, at, FILTER.sport.pick).slice(0, 25))
        : cat === 'culture' || cat === 'out' ? tileNear(cat, at, 25).then(x => x.items.slice(0, 25)) : null;
      if (early) early.then(l => {
        l.nearAt = origin;
        if (!done && seq === searchSeq && l.length) sec.fill(l, cat, null, true);
      }).catch(() => {});
      const list = await nearList(cat, at, 25);
      done = true;
      list.nearAt = origin;
      if (seq === searchSeq) sec.fill(list, cat, null, true);
    } catch (e) { fail(sec, e); }
    return;
  }
  const a = cur ? { ...cur, label: stopLabel(cur) } : { ...prev, label: prev.here ? 'je positie' : stopLabel(prev) };
  const from = nearSection('Op route', onSub(a));
  const to = nearSection('Dichtbij aankomst', stopLabel(next));
  // Is de etappe hemelsbreed korter dan 60 km, dan is hij nooit 2 uur rijden: niet uitrekenen
  const long = travelMode === 'auto' && dist(ll(a), ll(next)) > 60000;
  const mid = long && nearSection('Na 90 minuten', 'Zoeken op de route…');
  ul.append(from.head, from.note, ...(mid ? [mid.head, mid.note] : []), to.head, to.note);
  // Alles tegelijk ophalen; de route voor 'na 90 minuten' meteen al uitrekenen
  const startP = routeNear(cat, a, next);
  const near = [startP.then(r => r.list), nearList(cat, next)];
  const midP = mid && breakPoint(a, next).then(async bp => ({ bp, all: bp ? await midList(cat, bp) : [] }));
  // Geen plek twee keer: op route gaat voor aankomst, en beide gaan voor na 90 minuten
  // (aankomst kan maar een half uur na dat punt liggen)
  const fromKeys = near[0].then(l => new Set(l.slice(0, 5).map(key)), () => new Set());
  const toList = Promise.all([fromKeys, near[1]]).then(([shown, l]) => l.filter(p => !shown.has(key(p))).slice(0, 5));
  const bothKeys = Promise.all([fromKeys, toList.catch(() => [])]).then(([f, t]) => new Set([...f, ...t.map(key)]));
  const fillFrom = (async () => {
    try {
      const r = await startP;
      if (seq === searchSeq) from.fill(r.list.slice(0, 5), cat, r.nav && r.nav.shape);
    } catch (e) { fail(from, e); }
  })();
  const fillTo = (async () => {
    try {
      const b = await toList;
      if (seq === searchSeq) to.fill(b, cat);
    } catch (e) { fail(to, e); }
  })();
  const fillMid = mid && (async () => {
    try {
      const { bp, all } = await midP;
      if (seq !== searchSeq) return;
      if (!bp) { mid.head.remove(); mid.note.remove(); return; }
      mid.head.querySelector('.ss').textContent = 'na ' + fmtDist(bp.along) + ' rijden';
      const shown = await bothKeys;
      if (seq !== searchSeq) return;
      mid.fill(all.filter(p => !shown.has(key(p))).slice(0, 5), cat, bp.nav.shape);
    } catch (e) { fail(mid, e); }
  })();
  await Promise.all([fillFrom, fillTo, fillMid]);
}

// Recente bestemmingen waarin elk getypt woord het begin van een woord is
// ("heem" en "rotter" vinden "Heemraadssingel, Rotterdam", "raad" niet)
const fold = t => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function matchRecent(q) {
  const words = fold(q).split(/[\s,]+/).filter(Boolean);
  if (!words.length) return [];
  const seen = new Set();
  return [...loadFavs(), ...loadRecent()].filter(d => {
    // Routes staan alleen in de lijsten Recent en Routes, niet tussen de zoekresultaten
    if (stopsOf(d) || seen.has(d.name)) return false;
    seen.add(d.name);
    const parts = fold(d.name + ' ' + favLabel(d)).split(/[^\p{L}\p{N}]+/u);
    return words.every(w => parts.some(p => p.startsWith(w)));
  }).slice(0, 5);
}

// Bij een leeg zoekveld: Recent, Favorieten, In de buurt of Routes
// De laatst gekozen tab blijft bewaard, ook als je de app opnieuw opent
let listTab = 'recent';
try { listTab = localStorage.getItem('listTab') || 'recent'; } catch (e) {}
function setListTab(tab) {
  listTab = tab;
  try { localStorage.setItem('listTab', tab); } catch (e) {}
  document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  // In de buurt en Routes: toetsenbord weg, dan zie je de hele lijst
  if (tab === 'near' || tab === 'routes') field().blur();
  showRecent();
}

function showRecent() {
  searchSeq++;
  firstResult = null;
  firstRecent = null;
  const ul = $('results');
  ul.innerHTML = '';
  renderCats();
  if (listTab === 'near') { showNear(); return; }
  if (listTab === 'routes') {
    const saved = bookmarked();
    if (!saved.length) ul.innerHTML = '<li class="empty">Nog geen routes. Tik bij Recent op het ruitje achter een route om hem hier te bewaren. Met het download-icoontje sla je de kaart op voor onderweg zonder bereik.</li>';
    ul.prepend(gpxItem());
    for (const r of saved) ul.appendChild(savedItem(r));
    return;
  }
  const fav = listTab === 'fav';
  const list = fav ? loadFavs().filter(d => !stopsOf(d)) : loadRecent();
  if (!fav && (editRow === 0 || !stops.some(s => s && s.here))) ul.appendChild(hereItem());
  if (!list.length) {
    ul.insertAdjacentHTML('beforeend', `<li class="empty">${fav ? 'Nog geen favorieten. Tik bij Recent op het ruitje, of druk lang op de kaart en kies Plaats pin.' : 'Nog geen recente bestemmingen.'}</li>`);
    return;
  }
  for (const d of list) {
    const li = recentItem(d, { star: true, handle: fav });
    if (fav) swipeable(li, 'Hernoemen', () => editLabel(li, d));
    else swipeable(li, 'Verwijderen', () => swipeAway(li, () => { deleteRecent(d); showRecent(); }));
    ul.appendChild(li);
  }
}

// Het x-je: bij getypte tekst, of in een regel met een adres (dan maakt het die regel leeg)
function updateClear() {
  const s = $('textpane') && !$('textpane').hidden && stops[editRow];
  $('qclear').hidden = !$('q').value && !s;
  // Een leeg veld: het vizier zet Huidige locatie erin (en vraagt zo nodig om de locatie). Niet als de enige
  // andere regel al Huidige locatie is; vanaf drie regels altijd. Niet bij Zoek plaats op het beginscherm.
  const other = stops.length === 2 && stops[1 - editRow];
  $('qhere').hidden = !$('qclear').hidden || !!(other && other.here) || textFrom === 'start';
}

// ---------- Het zoekscherm: tekst zoeken, de planner en zoeken op kaart ----------
// Tekst zoeken en zoeken op kaart vullen het scherm; de planner (id 'overview') is een kaartje
// onderin, op de gewone kaart. Eén kaart: de routes staan op de kaart waarmee je ook rijdt.
const PANES = ['textpane', 'overview', 'mapsearch'];
const planning = () => document.body.classList.contains('planning');
// Bezig met plannen of zoeken: het zoekscherm of de planner staat open
const inSearch = () => !$('search').hidden || !$('overview').hidden;
// Wat er bij het openen van de planner gold: liep er een route, en hoe stond de kaart
// from: de gevonden plek waar de planner vandaan kwam (Vanaf, Route): terug gaat weer naar die plek
const plan = { live: false, sig0: '', altPicked: false, wasFollowing: false, backHome: false, from: null, cam: null, jams: false };
const planSig = () => JSON.stringify([stops.map(s => s && (s.here ? 'here' : [s.lat, s.lon])), modeNow()]);
// Iets gewijzigd sinds je de planner opende (een andere route kiezen telt ook)
const planDirty = () => plan.altPicked || planSig() !== plan.sig0;
// Linksonder: tijdens een route de rode X (stoppen) zolang je niets wijzigt. Na een wijziging,
// of zonder route, de grijze pijl: terug, en de wijziging is weg.
// Een gestarte route vanaf een ander vertrekpunt (conceptroute) telt ook als route
function syncStopBtn() {
  const red = plan.live && !planDirty();
  $('stop').classList.toggle('backbig', !red);
  $('stop').innerHTML = `<i class="ti ti-${red ? 'x' : 'arrow-left'}" aria-hidden="true"></i>`;
  $('stop').setAttribute('aria-label', red ? 'Route stoppen' : plan.live ? 'Wijziging weggooien' : 'Terug naar de kaart');
  $('qok').setAttribute('aria-label', lookMode() ? 'Bekijk op de kaart' : ovOn ? 'Stappen' : red ? 'Doorrijden' : 'Navigatie starten');
  // Een lege regel eerst invullen voordat er nog een bij komt
  $('qadd').disabled = stops.some(s => !s);
  $('qflip').disabled = stops.length < 2 || !stops.some(Boolean);
  syncOldRoute();
}
function showPane(id) {
  if (id !== 'mapsearch') leaveMsMap(false);
  for (const p of PANES) $(p).hidden = p !== id;
  $('search').hidden = id === 'overview';
  toggleMapMenu(false);
  // Vervoer en kaartinstellingen staan bovenaan de planner en bovenin bij zoeken op kaart
  const row = $('moderow');
  if (id === 'mapsearch') $('mstop').appendChild(row);
  else if (id === 'overview' && row.parentElement !== $('overview')) $('overview').insertBefore(row, $('stops'));
  markModes();
  setPlanning(id === 'overview');
  if (id === 'overview') syncStopBtn();
}

// Planner open: geen snelheidsbalk en geen navigatiekaartjes, de kaart volgt je niet meer
// en toont de routes. Dicht: alles weer zoals het was.
function setPlanning(on) {
  if (on === planning()) return;
  document.body.classList.toggle('planning', on);
  syncLand();
  $('overview').classList.remove('peek');
  if (on) { closePlaceMenu(); stopFollowing(); }
  syncCar();
  renderBar();
  syncPlanLayers();
  drawNavJams();
  if (on) drawPreview();
}

function openSheet() {
  // Afspelen (zie simPlay) stopt zodra je de planner opent. Eerst liep het erachter door: de groene knop ging dan ook
  // afspelen in plaats van echt navigeren (22 dec)
  if (sim.on) simStop();
  // Begin van het plannen: onthouden wat er liep en of de kaart je volgde
  if (!inSearch()) {
    plan.live = !!(state.nav || state.concept);
    plan.wasFollowing = state.following;
  }
  plan.sig0 = '';
  plan.altPicked = false;
  plan.backHome = false;
  plan.from = null;
  plan.cam = null;
  foundBack = null;
  // File-informatie: alleen als je hem voor deze rit aanzet (onderweg wijzigen: zoals de rit had)
  plan.jams = !!(state.nav && state.nav.jams);
  $('search').hidden = false;
  closePlaceMenu();
  clearLook();
  homeControls(false);
  modeAtOpen = modeNow();
  setTravelMode(modeAtOpen);
  ovNew();
  savedPick = null;
  streetCtx = null;
  firstResult = null;
  firstRecent = null;
}

// Tekst zoeken voor één adresregel
const rowPlaceholder = (row, from) => from === 'start' ? 'Zoek plaats' : row === 0 && stops.length > 1 ? 'Vertreklocatie zoeken'
  : row === stops.length - 1 ? 'Bestemming zoeken' : 'Tussenstop zoeken';
function showText(row, from) {
  editRow = row;
  textFrom = from;
  // Altijd de laatst gekozen tab (ook bij Waar naartoe? en Zoek plaats)
  try { listTab = localStorage.getItem('listTab') || 'recent'; } catch (e) { /* geen opslag */ }
  showPane('textpane');
  // Leeg veld, zodat de tabs te zien zijn; het huidige adres staat er grijs in
  const s = stops[row];
  const q = $('q');
  q.value = '';
  q.placeholder = s ? withoutPostcode(s.name) : rowPlaceholder(row, from);
  streetCtx = null;
  updateClear();
  document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === listTab)));
  showRecent();
  // Op iOS opent het toetsenbord alleen als focus direct binnen de tik gebeurt. Bij elke tab: je kunt meteen
  // typen; een tik op een tab haalt het toetsenbord weg, dan zie je de hele lijst.
  q.focus();
}

// Waar naartoe?: alleen de bestemming invullen, vanaf het vertrekpunt boven het zoekveld.
// Zonder vertrekpunt (Zoek locatie): eerst het vertrekpunt kiezen.
function openSearch() {
  metroClose();
  openSheet();
  if (homeStart === false) {
    forgetPreview();
    stops = [null];
    showText(0, 'start');
    return;
  }
  stops = [homeStart || HERE, null];
  showText(1, 'home');
}

// Het gekozen vertrekpunt: terug naar het beginscherm, met Waar naartoe? en 'Vanaf …' erboven.
// De kaart gaat naar dat vertrekpunt (bij Huidige locatie: weer je eigen positie volgen).
// Zoek plaats: de kaart vliegt naar de gevonden plek, met Hier vandaan en Hier naartoe.
// Huidige locatie: vanaf je eigen positie, Waar naartoe? staat klaar.
function pickStart(d) {
  nearFrom = null;
  closeSearch();
  peek(false);
  // Huidige locatie: dat is gewoon Gaan (waar naartoe?)
  if (d.here) { clearLook(); follow(); homeGo(); return; }
  const p = cleanPlace(d);
  saveRecent(place(p));
  stopRoute(true);
  stopFollowing();
  showFound(p);
}

// Wat er nu gepland staat: de lopende route, de conceptroute of alleen een gekozen vertrekpunt.
// Zet ook het vervoer van die route. Niets gepland: null.
function plannedStops() {
  const n = state.nav, c = state.concept, o = ovLive();
  // Je loopt een stuk van een reis met OV: de planner toont die hele reis
  if (o) {
    setTravelMode('ov');
    return [...o.stops];
  }
  if (n) {
    setTravelMode(n.mode);
    // Langs een wandelpad blijft het het hele pad, niet een nieuwe route vanaf hier
    if (n.padStops) return n.padStops.map(place);
    if (!n.ride) return [HERE, ...n.legStops.slice(n.legIdx).map(place)];
    const k = n.ride.length - (n.legStops.length - n.legIdx);
    return n.ride.map((s, i) => ({ ...place(s), ...(i < k && { done: true }), ...(s.home && { home: true }) }));
  }
  if (c) {
    setTravelMode(c.mode);
    return c.stops.map(place);
  }
  // Geen vertrekpunt: een lege vertrekregel om in te vullen
  return homeStart ? [homeStart] : homeStart === false ? [null] : null;
}

// De hele rit bij vertrek: wat je al gehad hebt, en dan wat er komt. Vertrek je van je positie, dan is het begin die plek
// (home), zodat hij blijft staan als je verder bent
function wholeRide(list) {
  const old = passed().map(({ done, ...s }) => s), at = hereNow();
  if (old.length) return [...old, ...list.slice(1)];
  return list.map((s, i) => (s.here && at ? { lat: at.lat, lon: at.lon, name: i ? s.name : 'Vertrekpunt', ...(!i && { home: true }) } : s));
}
// Het stuk dat al achter je ligt, van het begin tot waar je nu bent; null als de regels die je gehad hebt niet meer bij deze rit horen
function drivenLine() {
  const n = state.nav, gone = passed();
  if (!n || !n.ride || !gone.length || dist(ll(gone[0]), ll(n.ride[0])) > 1) return null;
  return [...(n.past || []), ...n.shape.slice(0, n.idx + 1), ll(alongPoint(n, n.along))];
}
// Het adres van je vertrekpunt, een keer per rit, pas als je de planner opent
async function nameStart() {
  const a = state.nav && state.nav.ride && state.nav.ride[0];
  if (!a || !a.home || a.asked || a.name !== 'Vertrekpunt' || !navigator.onLine) return;
  a.asked = true;
  const name = await placeName(a.lat, a.lon);
  if (/^-?[\d.]+, -?[\d.]+$/.test(name)) { a.asked = false; return; }
  a.name = name;
  const row = stops.find(s => s && s.done && s.name === 'Vertrekpunt' && s.lat === a.lat && s.lon === a.lon);
  if (!row) return;
  row.name = name;
  if (planning()) renderStops();
}

// Potloodje: het overzicht van de route die loopt (of bekeken wordt)
function editRoute() {
  // Tijdens het afspelen: dezelfde route weer in het overzicht, om opnieuw af te spelen of echt te starten
  const played = sim.on ? sim.stops : null;
  openSheet();
  if (played) {
    setTravelMode(sim.mode);
    plan.backHome = true;
    stops = played;
    showOverview();
    return;
  }
  stops = plannedStops() || [HERE, null];
  const c = state.concept;
  if (state.nav && state.nav.padStops) savedPick = { nav: state.nav, sig: sigOf(state.nav.padStops, state.nav.mode), trail: true };
  else if (c && c.trail) savedPick = { nav: c.nav, sig: sigOf(c.stops, c.mode), trail: true };
  plan.sig0 = planSig();
  showOverview();
  nameStart();
}

function closeSearch() {
  const wasPlanning = planning();
  leaveMsMap(false);
  $('q').blur();
  $('search').hidden = true;
  $('overview').hidden = true;
  setPlanning(false);
  clearNearTrail();
  homeControls(true);
  mooiBusy('');
  previewSeq++;
  ms.seq++;
  previewTags.forEach(t => t.remove());
  previewTags = [];
  if (parkTag) { parkTag.remove(); parkTag = null; }
  // Na de planner: weer de route volgen (of de conceptroute tonen), of je positie als de kaart je volgde
  if (wasPlanning && state.nav) follow();
  else if (wasPlanning && state.concept) conceptView();
  else if (state.following && state.fix) updateCamera([state.fix.lon, state.fix.lat], 0);
  else if (wasPlanning && plan.wasFollowing) follow();
}

function describe(props) {
  const street = [props.street, props.housenumber].filter(Boolean).join(' ');
  const title = props.name || street || props.city || 'Onbekende plek';
  const sub = [props.name && street ? street : '', props.postcode, props.city || props.town || props.village, ['Nederland', 'Netherlands'].includes(props.country) ? '' : props.country]
    .filter(Boolean).join(', ');
  return { title, sub };
}

const isStreet = p => !p.housenumber && p.name && (p.type === 'street' || p.osm_key === 'highway');

// Dubbele resultaten samenvoegen (een straat met meerdere postcodes, of een gracht
// met dezelfde naam als de straat); de straat krijgt voorrang.
// Dezelfde plek twee keer (plaats en gemeentegrens, straatdelen): één keer tonen.
// Alleen binnen 30 km: Eindhoven in Chili is niet hetzelfde als Eindhoven hier.
function dedupe(features) {
  const out = [];
  for (const f of features) {
    const p = f.properties;
    const key = (describe(p).title + '|' + (p.housenumber ? p.postcode : '') + '|' + (p.city || p.town || p.village || '') + '|' + (p.countrycode || '')).toLowerCase();
    const i = out.findIndex(g => g.key === key && dist(g.f.geometry.coordinates, f.geometry.coordinates) < 30000);
    if (i < 0) out.push({ key, f });
    else if (!isStreet(out[i].f.properties) && isStreet(p)) out[i].f = f;
  }
  return out.map(g => g.f);
}

// Verre plekken onderaan: eerst alles binnen 300 km, dan binnen 1500 km, dan de rest (verder op volgorde van Photon).
// Staat het land in wat je typt ("Eindhoven, Chile"), dan telt de afstand niet.
function nearFirst(features, q) {
  const at = ll(searchFocus()), fq = fold(q);
  const tier = f => {
    const c = f.properties.country;
    if (c && fq.includes(fold(c))) return 0;
    const d = dist(at, f.geometry.coordinates);
    return d < 300000 ? 0 : d < 1500000 ? 1 : 2;
  };
  return features.map((f, i) => ({ f, i, t: tier(f) })).sort((a, b) => a.t - b.t || a.i - b.i).map(x => x.f);
}

// Bij een straat zonder huisnummer kun je het nummer er nog achter typen;
// de straat zelf staat dan als enige keuze in de lijst
function streetItem() {
  const li = document.createElement('li');
  li.innerHTML = '<div class="r1" data-nt></div><div class="r2">Typ het huisnummer, of tik hier voor de straat zelf</div>';
  li.querySelector('.r1').textContent = streetCtx.dest.name;
  const d = streetCtx.dest;
  li.addEventListener('click', () => { streetCtx = null; useChoice(d); });
  return li;
}

// Hoe ver inzoomen op een gekozen plek: een stad of dorp in zijn geheel, een adres van dichtbij
const PLACE_ZOOM = { country: 6, state: 8, province: 8, county: 10, city: 13, town: 13.5, municipality: 13.5, village: 14.5,
  suburb: 14.5, district: 15, borough: 14.5, hamlet: 15, quarter: 15, locality: 15, neighbourhood: 15.5 };
const zoomOf = p => (['place', 'boundary'].includes(p.osm_key) ? PLACE_ZOOM[p.osm_value] || PLACE_ZOOM[p.type] : undefined);

function choose(f) {
  if (f.go) { f.go(); return; }
  if (f.house) { useChoice(f.house, f.title); return; }
  if (f.airport) { chooseAirport(f.airport); return; }
  const p = f.properties;
  const { title, sub } = describe(p);
  const [lon, lat] = f.geometry.coordinates;
  const z = zoomOf(p);
  const dest = { lat, lon, name: [title, sub].filter(Boolean).join(', '), ...(z && { z }) };
  const q = field();
  if (isStreet(p)) {
    streetCtx = { street: p.name, city: p.city || p.town || p.village || '', dest };
    q.value = p.name + ' ';
    q.focus();
    q.setSelectionRange(q.value.length, q.value.length);
    updateClear();
    searchSeq++;
    $('results').replaceChildren(streetItem());
    return;
  }
  streetCtx = null;
  q.blur();
  // Een winkel, bedrijf of organisatie (geen adres of plaats): eerst het kaartje, met Bel, Kies en Start, en een x-je
  // terug naar de zoekresultaten. Net als in de lijsten onder Nabij.
  if (p.name && POI_KEYS.has(p.osm_key)) {
    openPoi({ ...dest, poi: hitKind(p) });
    return;
  }
  useChoice(dest);
}
const POI_KEYS = new Set(['shop', 'amenity', 'tourism', 'leisure', 'craft', 'office', 'healthcare', 'club']);

// Zoeken rond het gekozen vertrekpunt (of het adres ervoor), anders rond je eigen positie of de kaart.
// Zoom 14: wat dichtbij is telt flink mee (de standaard 12 gaf een Kerkstraat ver weg eerst)
function searchFocus() {
  const prev = textFrom === 'overview' && editRow > 0 ? stops[editRow - 1] && stopBefore(editRow) : textFrom === 'home' ? homeStart : null;
  if (prev && !prev.here && prev.lat != null) return { lat: prev.lat, lon: prev.lon };
  if (state.fix) return { lat: state.fix.lat, lon: state.fix.lon };
  const c = map.getCenter();
  return { lat: c.lat, lon: c.lng };
}
function focusParams(params) {
  // Namen zoals ze ter plekke heten (Museumplein), niet in de taal van de telefoon (Museum Square)
  params.set('lang', 'default');
  const at = searchFocus();
  params.set('lat', at.lat.toFixed(5));
  params.set('lon', at.lon.toFixed(5));
  params.set('zoom', '14');
}

function searchQuery() {
  let q = field().value.trim();
  if (streetCtx && streetCtx.city && !q.toLowerCase().includes(streetCtx.city.toLowerCase())) q += ', ' + streetCtx.city;
  return q;
}

// Plekken zoeken op tekst. Photon (komoot) is gratis maar soms traag of overbelast (30 seconden en meer).
// Na 6 seconden geven we het op en vragen we Nominatim (OpenStreetMap) hetzelfde; dat mag hooguit 1x per seconde
// en alleen voor de zoekvraag die nog actueel is. Het antwoord wordt omgezet naar de vorm van Photon.
// Een nieuwe zoekvraag breekt de vorige Photon-aanvraag af.
let photonCtl = null, nominatimAt = 0;
async function placeSearch(params, seq) {
  photonCtl?.abort();
  if (photonBusy()) return nominatimSearch(params, seq);
  const ctl = photonCtl = new AbortController();
  let late = false, status = 0;
  const timer = setTimeout(() => { late = true; ctl.abort(); }, 6000);
  try {
    const res = await fetch(`${PHOTON}?${params}`, { signal: ctl.signal });
    status = res.status;
    if (!res.ok) throw new Error('photon ' + status);
    const data = await res.json();
    photonOk();
    return data;
  } catch (e) {
    // Afgebroken omdat je verder typt is geen storing
    if ((late || !ctl.signal.aborted) && status !== 400) photonFail(status, late);
    if (seq !== searchSeq) return { features: [] };
    return nominatimSearch(params, seq);
  } finally {
    clearTimeout(timer);
  }
}
async function nominatimSearch(params, seq) {
  const wait = nominatimAt + 1100 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  if (seq !== searchSeq) return { features: [] };
  nominatimAt = Date.now();
  const lat = +params.get('lat'), lon = +params.get('lon');
  const q = new URLSearchParams({ q: params.get('q'), format: 'jsonv2', addressdetails: '1', limit: params.get('limit') || '10', 'accept-language': LANG });
  // Voorkeur voor de buurt van de kaart (geen harde grens)
  if (lat && lon) q.set('viewbox', [lon - 1, lat + 0.6, lon + 1, lat - 0.6].map(v => v.toFixed(3)).join(','));
  const list = await (await fetch(`https://nominatim.openstreetmap.org/search?${q}`)).json();
  const type = { road: 'street', house: 'house', building: 'house', city: 'city', town: 'city', village: 'city', municipality: 'city' };
  // Provincies en landen niet: daar navigeer je niet naartoe (en 'Utrecht' stond er dan twee keer)
  return { features: list.filter(r => !['state', 'province', 'region', 'country'].includes(r.addresstype)).map(r => {
    const a = r.address || {};
    return { type: 'Feature', geometry: { type: 'Point', coordinates: [+r.lon, +r.lat] }, properties: {
      name: r.name || '', street: a.road, housenumber: a.house_number, postcode: a.postcode,
      city: a.city || a.town || a.village || a.municipality, country: a.country, countrycode: (a.country_code || '').toUpperCase(),
      osm_key: r.category, osm_value: r.type, type: type[r.addresstype] || r.addresstype, osm_type: (r.osm_type || '')[0]?.toUpperCase(), osm_id: r.osm_id } };
  }) };
}

// Huisnummer achter een gekozen straat opzoeken
async function resolveHouse(num, seq, go) {
  const { street, city, dest: streetDest } = streetCtx;
  const params = new URLSearchParams({ q: `${street} ${num}, ${city}`, limit: '10' });
  focusParams(params);
  try {
    const data = await placeSearch(params, seq);
    if (seq !== searchSeq) return;
    const want = num.toLowerCase().replace(/\s+/g, '');
    const houses = data.features.filter(f => f.properties.housenumber && f.properties.street === street);
    const norm = f => f.properties.housenumber.toLowerCase().replace(/\s+/g, '');
    const f = houses.find(h => norm(h) === want) || houses.find(h => new RegExp('^' + want + '(\\D|$)').test(norm(h)));
    const ul = $('results');
    if (f) {
      const { title, sub } = describe(f.properties);
      const [lon, lat] = f.geometry.coordinates;
      const d = { lat, lon, name: [title, sub].filter(Boolean).join(', ') };
      if (go) { streetCtx = null; useChoice(d, title); return; }
      const li = document.createElement('li');
      li.innerHTML = '<div class="r1" data-nt></div><div class="r2"></div>';
      li.querySelector('.r1').textContent = title;
      li.querySelector('.r2').textContent = sub;
      li.addEventListener('click', () => { streetCtx = null; field().blur(); useChoice(d, title); });
      firstResult = { house: d, title };
      ul.replaceChildren(li, streetItem());
    } else {
      if (go) { streetCtx = null; useChoice(streetDest, `Nummer ${num} niet gevonden, route naar de straat`); return; }
      ul.replaceChildren(streetItem());
      ul.insertAdjacentHTML('afterbegin', `<li class="empty">Nummer ${num} niet gevonden</li>`);
    }
  } catch (e) {
    if (seq === searchSeq) $('results').innerHTML = '<li class="empty">Zoeken lukt nu niet. Controleer je verbinding.</li>';
  }
}

async function search() {
  const seq = ++searchSeq;
  const ul = $('results');
  const v = field().value;
  if (streetCtx && v.startsWith(streetCtx.street)) {
    const num = v.slice(streetCtx.street.length).trim();
    if (num) resolveHouse(num, seq, false);
    else ul.replaceChildren(streetItem());
    return;
  }
  const spot = spotIn(v);
  if (spot) {
    firstRecent = firstResult = null;
    ul.innerHTML = '';
    searchSpot(spot, seq);
    return;
  }
  const q = searchQuery();
  // Passende recente bestemmingen staan meteen bovenaan, nog voor de suggesties binnen zijn
  const recents = matchRecent(v);
  firstRecent = recents[0] || null;
  firstResult = null;
  ul.innerHTML = '';
  // Recente bestemmingen die passen: onder een eigen kopje, zodat duidelijk is waarom ze bovenaan staan
  if (recents.length) ul.appendChild(sectHead('Recent'));
  for (const d of recents) ul.appendChild(recentItem(d));
  if (q.length < 3) return;
  const known = new Set(recents.map(d => d.name));
  // Publieke gebouwen van de kaart: meteen (met icoon), straks bij de resultaten
  const local = publicMatches(v).filter(d => !known.has(d.name));
  for (const d of local) { const li = publicItem(d); li.dataset.prov = '1'; ul.appendChild(li); }
  const params = new URLSearchParams({ q, limit: '12' });
  focusParams(params);
  const airports = airportMatches(v).catch(() => []);
  const stationsP = stationMatches(v).catch(() => []);
  const exoP = exonymMatches(v).catch(() => []);
  // De eigen lijsten (luchthavens, treinstations, steden) meteen tonen; Photon kan traag zijn. Ze worden
  // vervangen door de complete lijst zodra die er is.
  let full = false;
  Promise.all([airports, stationsP, exoP]).then(([a, t, x]) => {
    if (full || seq !== searchSeq) return;
    const note = document.createElement('li');
    note.className = 'empty';
    note.textContent = 'Meer zoeken…';
    for (const li of [...a.map(airportItem), ...x.map(plainItem), ...t.map(f => iconItem(f, 'mi-station')), note]) {
      li.dataset.prov = '1';
      ul.appendChild(li);
    }
    if (!firstResult && !firstRecent) firstResult = a[0] || x[0] || t[0] || null;
  });
  try {
    const data = await placeSearch(params, seq);
    full = true;
    const found = await airports;
    const trains = await stationsP;
    // Een stad die Photon zelf ook vond (binnen 30 km) niet nog een keer
    const isPlace = f => ['place', 'boundary'].includes(f.properties.osm_key);
    const exos = (await exoP).filter(x => !data.features.some(f => isPlace(f) && dist(x.geometry.coordinates, f.geometry.coordinates) < 30000));
    if (seq !== searchSeq) return;
    ul.querySelectorAll('[data-prov]').forEach(li => li.remove());
    // Hetzelfde gebouw als uit de kaart (zelfde naam, vlakbij) niet nog een keer
    const same = f => local.some(d => d.name.toLowerCase() === describe(f.properties).title.toLowerCase() && dist([d.lon, d.lat], f.geometry.coordinates) < 300);
    const features = nearFirst(dedupe(data.features), q)
      .filter(f => { const { title, sub } = describe(f.properties); return !known.has([title, sub].filter(Boolean).join(', ')) && !same(f); })
      // Een station dat al uit de stationslijst komt niet nog een keer. Een plaats nooit: het midden van
      // Zwolle of Steenwijk ligt vlak bij het station met dezelfde naam, maar is iets anders
      .filter(f => isPlace(f) || !trains.some(t => dist(t.geometry.coordinates, f.geometry.coordinates) < 600
        && (isStationF(f) || fold(describe(f.properties).title) === fold(t.properties.name))))
      .slice(0, 8 - local.length);
    firstResult = features[0] || null;
    if (!firstResult && local.length) firstResult = local[0].feature;
    if (!firstResult && trains.length) firstResult = trains[0];
    // Precies 'Parijs' getypt en geen plaats met die naam van Photon: Enter kiest Parijs
    const exoExact = exos[0] && fold(exos[0].properties.name) === fold(v.trim());
    const photonExact = features[0] && isPlace(features[0]) && fold(describe(features[0].properties).title) === fold(v.trim());
    if (exoExact && !photonExact) firstResult = exos[0];
    if (!features.length && !recents.length && !local.length && !found.length && !trains.length && !exos.length) { ul.innerHTML = '<li class="empty">Niets gevonden</li>'; return; }
    // Stations en luchthavens van Photon krijgen ook hun icoontje
    // en winkels, bedrijven en organisaties het icoon van hun soort (staat al in het resultaat, dus niet trager)
    const item = f => (isStationF(f) ? iconItem(f, 'mi-station') : isAirportF(f) ? iconItem(f, 'mi-plane') : isPoiF(f) ? iconItem(f, poiIcon(f)) : plainItem(f));
    if (found.length) {
      // Luchthavens bovenaan, ook boven de recente. Kleine letters kunnen ook een plaatsnaam
      // zijn ("oss"): een plaats met precies die naam blijft dan de eerste.
      const exact = !/^[A-Z]{3}/.test(v.trim()) && features[0] && ['place', 'boundary'].includes(features[0].properties.osm_key)
        && fold(describe(features[0].properties).title) === fold(v.trim());
      const top = exact ? [features.shift()] : [];
      const names = new Set(found.map(f => { const { title, sub } = describe(f.properties); return [title, sub].filter(Boolean).join(', '); }));
      const rec = recents.filter(d => !names.has(d.name));
      ul.replaceChildren(...top.map(item), ...found.map(airportItem), ...(rec.length ? [sectHead('Recent')] : []), ...rec.map(d => recentItem(d)));
      firstRecent = null;
      firstResult = top[0] || found[0];
    }
    // Toon op kaart: alles, ook de recente die erboven staan. Staan die er, dan bij hun kopje (bovenaan)
    const all = [...found, ...local.map(d => d.feature), ...exos, ...trains, ...features];
    const recHead = [...ul.children].find(li => li.classList.contains('sect') && li.textContent === 'Recent');
    const fname = f => { const { title, sub } = describe(f.properties); return [title, sub].filter(Boolean).join(', '); };
    const recShown = !recHead ? [] : recents.filter(d => !found.some(f => fname(f) === d.name));
    let resHead = false;
    if (recHead && recShown.length && all.length + recShown.length > 1) {
      recHead.replaceWith(resultsMapLink(all, recShown, 'Recent'));
    } else if (all.length > 1) { ul.appendChild(resultsMapLink(all)); resHead = true; }
    // Stations boven de andere resultaten; een plaats met precies de getypte naam blijft bovenaan,
    // daaronder de buitenlandse stad met die naam in onze taal (Bergen: eerst Bergen NH, dan Mons)
    const city = features[0] && isPlace(features[0]) ? [features.shift()] : [];
    // Zonder kopje Resultaten (maar één resultaat, of Toon op kaart staat al bij Recent) en wel recente erboven: toch een kopje
    if (recents.length && !resHead && (features.length + local.length + found.length + trains.length + exos.length + city.length)) ul.appendChild(sectHead('Resultaten'));
    for (const f of [...city, ...exos]) ul.appendChild(item(f));
    for (const d of local) ul.appendChild(publicItem(d));
    for (const f of nearFirst([...trains, ...features], q)) ul.appendChild(f.station ? iconItem(f, 'mi-station') : item(f));
  } catch (e) {
    full = true;
    if (seq !== searchSeq) return;
    // Wat de eigen lijsten al vonden blijft staan; alleen de melding erbij
    const note = ul.querySelector('[data-prov].empty');
    if (note) note.textContent = 'Meer zoeken lukt nu niet.';
    else if (!ul.children.length) ul.innerHTML = '<li class="empty">Zoeken lukt nu niet. Controleer je verbinding.</li>';
  }
}

function sectHead(text) {
  const li = document.createElement('li');
  li.className = 'sect';
  li.innerHTML = '<span class="st"></span>';
  li.firstChild.textContent = text;
  return li;
}
// Toon op kaart: de gevonden plekken genummerd op de kaart; met de pin erop en ✓ kies je er een. Ook de passende
// recente plekken (19 dec: "die wil je ook zien"); dan staat de link al bij het kopje Recent, bovenaan
function resultsMapLink(features, recents = [], label = 'Resultaten') {
  const at = ll(searchFocus());
  const mine = recents.filter(d => !stopsOf(d) && d.lat != null).map(d => {
    const [title, ...sub] = (favLabel(d) ? [favLabel(d), d.name] : d.name.split(', '));
    return { lat: d.lat, lon: d.lon, title, sub: sub.join(', '), name: d.name, d: dist(at, [d.lon, d.lat]),
      icon: placeIcon(d) };
  });
  const list = mine.concat(features.map(f => mapItem(f, at)));
  const q = searchQuery();
  const head = document.createElement('li');
  head.className = 'sect link';
  head.setAttribute('role', 'button');
  head.innerHTML = '<span class="st"></span><span class="go">Toon op kaart<i class="ti ti-chevron-right" aria-hidden="true"></i></span>';
  head.firstChild.textContent = label;
  head.addEventListener('click', () => {
    $('q').blur();
    ms.nextStartPick = textFrom === 'start';
    openMapSearch('row', 'near', editRow, { list, cat: 'search', q });
  });
  return head;
}
// Een zoekresultaat als plek op de kaart
function mapItem(f, at) {
  const { title, sub } = describe(f.properties);
  const [lon, lat] = f.geometry.coordinates;
  // Met het icoon van hun soort op de kaart; winkels en bedrijven openen met een tik hun kaartje
  const poi = !f.station && isPoiF(f);
  const icon = f.station || isStationF(f) ? 'mi-station' : f.airport || isAirportF(f) ? 'mi-plane' : poi ? poiIcon(f) : 'ti-map-pin';
  return { lat, lon, title, sub, name: [title, sub].filter(Boolean).join(', '), d: dist(at, [lon, lat]), icon,
    ...(poi && { card: true, named: true, kind: hitKind(f.properties).kind, sub: f.properties.city || f.properties.town || f.properties.village || sub }) };
}

// ---------- Wandelpaden (proef): Waymarked Trails, uit OpenStreetMap ----------
// Niet in de zoekresultaten: paden vind je via In de buurt → Wandel.
const TRAILS = 'https://hiking.waymarkedtrails.org/api/v1';
const trailTitle = t => (t.ref && !fold(t.name).includes(fold(t.ref)) ? `${t.ref} · ${t.name}` : t.name);
// Waymarked Trails geeft de lijnen in webmercator (meters)
const merc = ([x, y]) => [x / 6378137 * 180 / Math.PI, (2 * Math.atan(Math.exp(y / 6378137)) - Math.PI / 2) * 180 / Math.PI];
// Losse wegstukken achter elkaar tot doorlopende lijnen: anders blijven er uitgezoomd alleen stipjes over
function joinLines(lines) {
  const eq = (a, b) => a[0] === b[0] && a[1] === b[1];
  const out = [];
  for (const l of lines) {
    const cur = out[out.length - 1];
    if (cur && eq(cur.at(-1), l[0])) cur.push(...l.slice(1));
    else if (cur && eq(cur.at(-1), l.at(-1))) cur.push(...l.slice(0, -1).reverse());
    else if (cur && cur.one && eq(cur[0], l[0])) { cur.reverse(); cur.push(...l.slice(1)); }
    else if (cur && cur.one && eq(cur[0], l.at(-1))) { cur.reverse(); cur.push(...l.slice(0, -1).reverse()); }
    else { const n = [...l]; n.one = true; out.push(n); continue; }
    cur.one = false;
  }
  return out;
}
let trail = null, trailMarks = [];
function clearTrail() {
  trail = null;
  trailMarks.forEach(m => m.remove());
  trailMarks = [];
  for (const id of ['trail', 'trailpts', 'trailnear']) if (map.getSource(id)) map.getSource(id).setData(EMPTY_FC);
}

// Alle gegevens van één pad: de lijnen (hoofdroute en zijpaden), etappes, begin en eind.
// 'max': in de lijst niet de grote paden binnenhalen (El Camí is 15 MB); is het groter, dan null
const trailMemo = new Map();
async function trailDetails(id, max = Infinity) {
  if (trailMemo.has(id)) return trailMemo.get(id);
  const r = await fetch(`${TRAILS}/details/relation/${id}`);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  let d;
  if (max < Infinity && r.body) {
    const rd = r.body.getReader(), parts = [];
    let n = 0;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      n += value.length;
      if (n > max) { rd.cancel(); return null; }
      parts.push(value);
    }
    d = JSON.parse(await new Blob(parts).text());
  } else d = await r.json();
  const info = trailInfo(d);
  if (trailMemo.size > 6) trailMemo.delete(trailMemo.keys().next().value);
  trailMemo.set(id, info);
  return info;
}
function trailInfo(d) {
  // Wegstukken van een (deel)route; de zijpaden (appendices) apart
  const walk = (n, out, side) => {
    if (n.geometry && n.geometry.type === 'LineString') out.push(n.geometry.coordinates.map(merc));
    for (const [k, v] of Object.entries(n)) {
      if (Array.isArray(v)) for (const c of v) if (c && c.route_type) walk(c, k === 'appendices' ? side : out, side);
    }
  };
  const main = [], side = [];
  if (d.route) walk(d.route, main, side);
  const lines = joinLines(main), tags = d.tags || {}, subs = d.subroutes || {};
  // Etappes: de deelroutes van de hoofdroute, in volgorde, elk met zijn beginpunt
  const stages = [];
  for (const c of (d.route && d.route.main) || []) {
    if (c.route_type !== 'route') continue;
    const ls = [];
    walk(c, ls, []);
    if (!ls.length) continue;
    const s = subs[c.id] || {};
    stages.push({ name: s.name || '', it: s.itinerary || [], len: c.length || 0, at: ls[0][0] });
  }
  const start = lines.length ? lines[0][0] : null, end = lines.length ? lines.at(-1).at(-1) : null;
  return { id: d.id, ref: d.ref || '', name: d.name || '', group: d.group, len: (d.route && d.route.length) || 0, official: d.official_length || 0,
    itinerary: d.itinerary || (tags.from || tags.to ? [tags.from, tags.to].filter(Boolean) : []), symbol: d.symbol_description || '', symbolId: d.symbol_id || '',
    note: d.description || tags.description || tags.note || '', wiki: d.wikipedia || {}, url: d.url || tags.website || '', nameNl: tags['name:nl'] || '',
    lines, side: joinLines(side), stages, start, end,
    round: tags.roundtrip === 'yes' || (tags.roundtrip !== 'no' && !!start && dist(start, end) < 300) };
}

// Een pad op de kaart, in zijn eigen kleur: de lijn, de zijpaden dun, etappes als genummerde rondjes.
// 'key': 'trail' voor het detailblad, 'walk' voor het pad dat na Start op de live kaart blijft staan
function trailLayers(key) {
  if (map.getSource(key)) return;
  map.addSource(key, { type: 'geojson', data: EMPTY_FC });
  map.addSource(key + 'near', { type: 'geojson', data: EMPTY_FC });
  map.addSource(key + 'pts', { type: 'geojson', data: EMPTY_FC });
  const before = map.getLayer('route-casing') ? 'route-casing' : undefined;
  map.addLayer({ id: key + '-casing', type: 'line', source: key, layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': mapDark() ? '#1c1c1e' : '#fff', 'line-width': 7, 'line-opacity': 0.9 } }, before);
  map.addLayer({ id: key + '-line', type: 'line', source: key, layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-width': ['case', ['get', 'side'], 2.5, 4] } }, before);
  // Van jou (of de plek waar je zocht) naar het dichtstbijzijnde punt van het pad: gestippeld
  map.addLayer({ id: key + '-near', type: 'line', source: key + 'near', paint: { 'line-color': '#1F6FE0', 'line-width': 2, 'line-dasharray': [1.5, 1.5] } }, before);
  // Uitgezoomd (heel Spanje) alleen stipjes; ingezoomd rondjes met het nummer
  map.addLayer({ id: key + '-stage', type: 'circle', source: key + 'pts',
    paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 6, 3, 9, 8], 'circle-color': '#fff',
      'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': ['interpolate', ['linear'], ['zoom'], 6, 1.5, 9, 2] } }, before);
  map.addLayer({ id: key + '-stagenr', type: 'symbol', source: key + 'pts', minzoom: 8.5,
    layout: { 'text-field': ['get', 'n'], 'text-font': ['Noto Sans Bold'], 'text-size': 9, 'text-padding': 4 },
    paint: { 'text-color': ['get', 'color'] } }, before);
}
function drawTrail(info, color, key = 'trail') {
  trailLayers(key);
  if (key === 'trail') clearTrail();
  map.getSource(key).setData({ type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { side: true, color }, geometry: { type: 'MultiLineString', coordinates: info.side } },
    { type: 'Feature', properties: { side: false, color }, geometry: { type: 'MultiLineString', coordinates: info.lines } }] });
  map.getSource(key + 'pts').setData({ type: 'FeatureCollection', features: info.stages.length > 1 ? info.stages.map((s, i) => (
    { type: 'Feature', properties: { n: String(i + 1), color }, geometry: { type: 'Point', coordinates: s.at } })) : [] });
}
// Een eigen markering op de kaart (vlag, pijltje), weg met clearTrail
function trailMark(html, at, opts = {}, list = trailMarks) {
  const el = document.createElement('div');
  el.innerHTML = html;
  const m = new maplibregl.Marker({ element: el.firstElementChild, ...opts }).setLngLat(at).addTo(map);
  list.push(m);
  return m;
}
// Begin- en eindvlag, en bij een rondje pijltjes voor de looprichting
function trailFlags(info, color, list = trailMarks) {
  if (!info.round) trailMark('<div class="tflag end"><i class="ti ti-flag-3"></i></div>', info.end, { anchor: 'bottom' }, list);
  trailMark(`<div class="tflag" style="background:${color}"><i class="ti ti-flag"></i></div>`, info.start, { anchor: 'bottom' }, list);
  if (!info.round) return;
  const L = info.lines[0], seg = L.slice(1).map((q, i) => dist(L[i], q)), tot = seg.reduce((a, x) => a + x, 0);
  for (let n = 1; n <= 5 && tot; n++) {
    let want = tot * n / 6, i = 0;
    while (want > seg[i] && i < seg.length - 1) want -= seg[i++];
    const a = L[i], c = L[i + 1], f = seg[i] ? Math.min(1, want / seg[i]) : 0;
    const brg = Math.atan2((c[0] - a[0]) * Math.cos(a[1] * Math.PI / 180), c[1] - a[1]) * 180 / Math.PI;
    trailMark(`<div class="tarrow" style="background:${color}"><i class="ti ti-chevron-up"></i></div>`,
      [a[0] + (c[0] - a[0]) * f, a[1] + (c[1] - a[1]) * f], { rotation: brg, rotationAlignment: 'map' }, list);
  }
}

// ---------- In de buurt → Wandel: wandelpaden binnen 10 km, dichtstbij eerst ----------
// Waymarked Trails geeft de paden in een vak rond de plek, en hun lijnen in dat vak: daarmee de afstand
const WALK_R = 10000;
const WALK_COLORS = ['#D7263D', '#7B3FE4', '#0F9D8A', '#F08C00', '#455A64', '#5C6BC0', '#C2185B', '#8C5A2B', '#2E7D32', '#00838F'];
const walkMemo = new Map();
const trailSymbol = id => `${TRAILS}/symbols/id/${encodeURIComponent(id)}.svg`;
function walkNear(at) {
  const key = at.lat.toFixed(3) + '|' + at.lon.toFixed(3);
  if (!walkMemo.has(key)) {
    walkMemo.set(key, (async () => {
      const [x, y] = toMerc(at.lon, at.lat), d = WALK_R / Math.cos(at.lat * Math.PI / 180);
      const bbox = [x - d, y - d, x + d, y + d].map(Math.round).join(',');
      const r = await fetch(`${TRAILS}/list/by_area?bbox=${bbox}&limit=80`);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      // Zonder echte naam (alleen een nummer) zijn het bordjes van een netwerk, geen pad
      const ts = ((await r.json()).results || []).filter(t => t.type === 'relation' && t.name && !/^\d+$/.test(t.name.trim()));
      if (!ts.length) return [];
      const g = await (await fetch(`${TRAILS}/list/segments?bbox=${bbox}&relations=${ts.map(t => t.id).join(',')}`)).json();
      const near = new Map();
      for (const f of g.features || []) {
        const ls = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates;
        for (const l of ls) for (const c of l) {
          const p = merc(c), m = dist([at.lon, at.lat], p), n = near.get(f.id);
          if (!n || m < n.d) near.set(f.id, { d: m, at: p });
        }
      }
      // Met hetzelfde nummer is het vaak een deel van een groter pad (El Camí en zijn Itinerari 1):
      // dan alleen het hele pad, dat even dichtbij ligt en hoger in rang staat
      const rank = t => ['INT', 'NAT', 'REG', 'LOC'].indexOf(t.group) + 1 || 5;
      const best = new Map();
      for (const t of ts) {
        if (!near.has(t.id) || near.get(t.id).d > WALK_R) continue;
        const u = { ...t, near: near.get(t.id).d, nearAt: near.get(t.id).at };
        const k = t.ref ? fold(t.ref).replace(/\s+/g, '') : 'id' + t.id, o = best.get(k);
        const score = x => Math.round(x.near / 100) * 10 + rank(x);
        if (!o || score(u) < score(o) || score(u) === score(o) && u.name.length < o.name.length) best.set(k, u);
      }
      return [...best.values()].sort((a, b) => a.near - b.near)
        .map((t, i) => ({ ...t, color: WALK_COLORS[i % WALK_COLORS.length] }));
    })().catch(e => { walkMemo.delete(key); throw e; }));
  }
  return walkMemo.get(key);
}
const TRAIL_LEVEL = { INT: 'Internationaal', NAT: 'Nationaal', REG: 'Regionaal', LOC: 'Lokaal' };
const kmText = m => { const k = m / 1000; return (k >= 100 ? String(Math.round(k)) : dec(Math.round(k * 10) / 10)) + ' km'; };
// De lengte: de officiële als die bekend is (de lijn in OpenStreetMap mist soms stukken)
const trailLen = info => info.official || info.len;

// De markering zoals hij langs het pad staat, met het nummer erin en in zijn eigen vorm (vaak rechthoekig).
// Waymarked Trails tekent er een gekleurde rand omheen (de soort pad): die halen we eraf.
// Alleen tekst (ref_…) is geen markering: dan een vlakje in de kleur van het pad.
const markMemo = new Map();
function trailMarkSrc(id) {
  if (!markMemo.has(id)) {
    markMemo.set(id, fetch(trailSymbol(id)).then(r => (r.ok ? r.text() : Promise.reject(new Error(r.status)))).then(svg => {
      const m = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
      if (!m) throw new Error('geen svg');
      const w = +m[1] - 2.4, h = +m[2] - 2.4;
      svg = svg.replace(/<path style="fill:none;stroke-width:1\.2;[^>]*d="M 0\.6[^>]*\/>/, '')
        .replace(/ width="[^"]*" height="[^"]*" viewBox="[^"]*"/, ` width="${w}" height="${h}" viewBox="1.2 1.2 ${w} ${h}"`);
      return { src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), ratio: w / h };
    }).catch(() => null));
  }
  return markMemo.get(id);
}
// Letters in het vlakje als er geen markering is: de tekst van het teken (ref_LOC_004300500054 = 'CPT'),
// anders het nummer of de beginletters van de naam ('Vells camins de Batet' = 'VCB')
function trailInitials(t) {
  const hex = /^ref_[A-Z]+_([0-9a-f]+)$/.exec(t.symbol_id || '');
  if (hex) {
    const txt = hex[1].match(/.{4}/g).map(h => String.fromCharCode(parseInt(h, 16))).join('');
    return (txt.length > 4 ? txt.replace(/[^\p{L}\d]/gu, '') : txt).slice(0, 4);
  }
  if (t.ref && t.ref.length <= 4) return t.ref;
  const words = (t.name || '').split(/[\s\-–·,]+/).filter(w => /^\p{Lu}/u.test(w) || /^\d/.test(w));
  const all = words.length ? words : (t.name || '').split(/\s+/).filter(w => w.length > 2);
  return all.slice(0, 3).map(w => w[0].toUpperCase()).join('');
}
// Het icoon van een pad: de markering (hoogte h, niet breder dan max), anders een vlakje in de kleur van het pad
function trailIcon(el, t, h = 20, max = 34) {
  el.style.setProperty('--c', t.color);
  el.classList.add('plain');
  const ini = trailInitials(t);
  el.innerHTML = '<b></b>';
  el.firstChild.textContent = ini;
  el.firstChild.classList.toggle('long', ini.length > 2);
  if (!t.symbol_id || !t.symbol_id.startsWith('osmc_')) return;
  trailMarkSrc(t.symbol_id).then(m => {
    if (!m) return;
    const img = new Image();
    img.alt = '';
    const hh = Math.min(h, max / m.ratio);
    img.style.height = hh + 'px';
    img.style.width = hh * m.ratio + 'px';
    img.src = m.src;
    el.classList.remove('plain');
    el.classList.add('mark');
    el.replaceChildren(img);
  });
}

// Plaatsnaam bij een punt (begin of eind van een pad zonder vermelde plaatsen)
const placeMemo = new Map();
function trailPlace(c) {
  const k = c[0].toFixed(3) + '|' + c[1].toFixed(3);
  if (!placeMemo.has(k)) {
    placeMemo.set(k, fetch(`${PHOTON.replace('/api/', '/reverse')}?lat=${c[1]}&lon=${c[0]}&limit=1`).then(r => r.json())
      .then(d => { const p = (d.features[0] || {}).properties || {}; return p.city || p.locality || p.district || p.name || ''; })
      .catch(() => { placeMemo.delete(k); return ''; }));
  }
  return placeMemo.get(k);
}
// Begin en eind als plaatsnamen: uit de gegevens van het pad, anders opgezocht bij het punt
async function trailEnds(info) {
  const it = info.itinerary;
  const from = it[0] || (info.start ? await trailPlace(info.start) : '');
  const to = info.round ? from : (it.length > 1 ? it.at(-1) : info.end ? await trailPlace(info.end) : '');
  return { from, to };
}
// Onder de naam: pijltje of rondje, lengte, en de plaatsen
function trailSubHtml(el, t, info, ends) {
  if (!info) {
    el.textContent = [TRAIL_LEVEL[t.group] && TRAIL_LEVEL[t.group] + ' wandelpad', (t.itinerary || []).join(' – ')].filter(Boolean).join(' · ');
    return;
  }
  const where = info.round ? (ends.from ? 'begin en eind: ' + ends.from : 'rondwandeling') : [ends.from, ends.to].filter(Boolean).join(' – ');
  el.innerHTML = `<i class="ti ${info.round ? 'ti-repeat' : 'ti-arrow-narrow-right'}" aria-hidden="true"></i>`;
  el.append([kmText(trailLen(info)), where].filter(Boolean).join(' · '));
}

function walkItem(t, at, list) {
  const li = document.createElement('li');
  li.className = 'recent walk';
  li.innerHTML = '<div class="row"><span class="tsym"></span><div class="rtext"><div class="r1" data-nt></div><div class="r2"></div></div><span class="dist"></span></div>';
  trailIcon(li.querySelector('.tsym'), t);
  li.querySelector('.r1').textContent = trailTitle(t);
  trailSubHtml(li.querySelector('.r2'), t);
  li.querySelector('.dist').textContent = fmtDist(t.near);
  li.addEventListener('click', () => openTrail(t, at, list));
  return li;
}

// Eén lijst rond je positie (of de plek in de regel die je invult)
async function showWalkNear(seq) {
  const ul = $('results');
  const { prev, next } = nearLeg();
  const cur = stops[editRow] && !stops[editRow].here ? stops[editRow] : null;
  const base = cur || nearAround(next) || editRow > 0 && prev;
  // 'from': waar de afstand vandaan is (in het detailblad: '1,2 km vanaf Olot')
  const at = base ? { lat: base.lat, lon: base.lon, from: base.here ? 'jou' : stopLabel(base), place: base.here ? null : base }
    : { ...nearCentre(), from: state.fix ? 'jou' : 'het midden van de kaart' };
  const sec = nearSection('Wandelpaden', base && !base.here ? 'rond ' + stopLabel(base) : 'binnen 10 km');
  ul.append(sec.head, sec.note);
  let list;
  try { list = await walkNear(at); } catch (e) { if (seq === searchSeq) sec.note.textContent = 'Zoeken lukt nu niet: ' + e.message; return; }
  if (seq !== searchSeq) return;
  if (!list.length) { sec.note.textContent = 'Geen wandelpaden binnen 10 km.'; return; }
  const items = list.map(t => walkItem(t, at, list));
  sec.note.replaceWith(...items);
  // Lengte, rondje en plaatsen pas als de regel in beeld komt (en niet de hele grote paden binnenhalen)
  const seen = new IntersectionObserver(es => es.forEach(async e => {
    if (!e.isIntersecting) return;
    seen.unobserve(e.target);
    const t = list[items.indexOf(e.target)];
    let info = null;
    try { info = await trailDetails(t.id, 800000); } catch (err) { /* dan zonder */ }
    if (!info || seq !== searchSeq) return;
    const r2 = e.target.querySelector('.r2');
    trailSubHtml(r2, t, info, { from: info.itinerary[0] || '', to: info.round ? info.itinerary[0] || '' : info.itinerary.length > 1 ? info.itinerary.at(-1) : '' });
    const ends = await trailEnds(info);
    if (seq === searchSeq) trailSubHtml(r2, t, info, ends);
  }));
  items.forEach(li => seen.observe(li));
}

// ---------- Detail van een pad ----------
// Een rij kaartjes onderin, één per pad uit de lijst; links en rechts piept het vorige en volgende.
// Opzij vegen gaat naar dat pad (op de kaart het hele pad). Met het greepje (of een tik op de kaart)
// klapt het in tot naam en soort; nog een keer omlaag sluit het.
let trailView = null;
const MARK_NL = { white: 'wit', red: 'rood', yellow: 'geel', blue: 'blauw', green: 'groen', black: 'zwart', orange: 'oranje', purple: 'paars', brown: 'bruin' };
// 'back': terug naar de lijst, met de kaart zoals hij was (niet na Start)
// 'smooth' (het kruisje of wegvegen): de kaart vliegt terug, net zo rustig als bij het openen
let trailBack = null;
function closeTrail(back = true, smooth = false) {
  document.querySelectorAll('.tsheet').forEach(el => el.remove());
  if (!trailView) return;
  const v = trailView;
  trailView = null;
  document.body.classList.remove('trailview');
  syncLand();
  clearTrail();
  if (!back) return;
  $('search').hidden = v.search;
  $('overview').hidden = v.overview;
  if (smooth && !v.following) {
    trailBack = { cam: v.cam, until: Date.now() + 700 };
    map.flyTo({ ...v.cam, duration: 700 });
    return;
  }
  // Volgde de kaart je, dan vliegt hij zelf terug naar waar je nu bent
  if (!smooth) map.jumpTo(v.cam);
  if (v.following) follow();
}
// Ingeklapt: van elk kaartje alleen de kop (naam en soort)
function lowTrail(on) {
  const v = trailView;
  if (!v) return;
  v.sh.classList.toggle('low', on);
  for (const c of v.cards) {
    const h = c.querySelector('.phead');
    if (on) c.scrollTop = 0;
    c.style.maxHeight = on ? h.getBoundingClientRect().bottom - c.getBoundingClientRect().top + 6 + 'px' : '';
  }
}
// 'make' en 'show': het kaartje maken en tonen (wandelpad, of een plek uit In de buurt: placeCard)
function openTrail(t, at, list = [t], make = trailCard, show = showTrailCard) {
  $('q').blur();
  closeTrail();
  const search = $('search').hidden;  // vanaf het menu op de kaart: terug naar de kaart, niet naar zoeken
  const sh = document.createElement('div');
  sh.className = 'tsheet';
  sh.setAttribute('role', 'dialog');
  sh.innerHTML = '<div class="tcards"></div>';
  const row = sh.firstChild;
  const v = trailView = { search, cam: trailBack && Date.now() < trailBack.until ? trailBack.cam : camNow(), following: state.following, overview: $('overview').hidden, sh, at, list, cards: [], idx: -1, show };
  stopFollowing();
  $('search').hidden = true;
  $('overview').hidden = true;
  document.body.classList.add('trailview');
  syncLand();
  v.cards = list.map(u => make(u, at));
  row.append(...v.cards);
  document.body.appendChild(sh);
  rowGestures(row);
  const centre = i => v.cards[i].offsetLeft - (row.clientWidth - v.cards[i].offsetWidth) / 2;
  // Zelf schuiven in plaats van 'smooth' (dat is traag en zacht): kort en vlot, net als de metrokaartjes,
  // met een klein beetje doorschieten en terugveren
  let anim = 0;
  v.scrollTo = (i, smooth = true) => {
    cancelAnimationFrame(anim);
    const to = Math.max(0, Math.min(row.scrollWidth - row.clientWidth, centre(i)));
    if (!smooth) { row.scrollLeft = to; return; }
    const from = row.scrollLeft, t0 = performance.now(), T = 260;
    row.style.scrollSnapType = 'none';
    const ease = x => { const c1 = 1.2, c3 = c1 + 1; return 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2; };
    const step = now => {
      const x = Math.min(1, (now - t0) / T);
      row.scrollLeft = from + (to - from) * ease(x);
      if (x < 1) anim = requestAnimationFrame(step); else row.style.scrollSnapType = '';
    };
    anim = requestAnimationFrame(step);
  };
  v.scrollTo(Math.max(0, list.indexOf(t)), false);
  show(Math.max(0, list.indexOf(t)));
  // Na het vegen: het kaartje dat in het midden staat. Na draaien van de telefoon (andere breedte)
  // blijft het kaartje dat je had in het midden.
  let wait = 0;
  row.addEventListener('scroll', () => {
    clearTimeout(wait);
    wait = setTimeout(() => {
      if (trailView !== v || v.dragging) return;
      if (Date.now() - v.resized < 700) { v.scrollTo(v.idx, false); return; }
      const gap = i => Math.abs(centre(i) - row.scrollLeft);
      const i = v.cards.reduce((b, c, j) => (gap(j) < gap(b) ? j : b), 0);
      if (i !== v.idx) v.show(i);
    }, 120);
  });
}
addEventListener('resize', () => {
  const v = trailView;
  if (!v) return;
  v.resized = Date.now();
  v.scrollTo(v.idx, false);
  if (v.sh.classList.contains('low')) lowTrail(true);
});
function trailCard(t, at) {
  const c = document.createElement('div');
  c.className = 'tcard';
  c.style.setProperty('--c', t.color);
  c.innerHTML = '<div class="tgrab"><div class="handle" aria-hidden="true"></div>'
    + '<button type="button" class="px" aria-label="Sluiten"><i class="ti ti-x" aria-hidden="true"></i></button></div>'
    + '<div class="phead"><span class="tsym big"></span><div class="ph"><div class="t1"></div><div class="t2"></div></div></div>'
    + '<div class="tchips"><span class="b" hidden></span><span><i class="ti ti-map-pin-down" aria-hidden="true"></i><span></span></span></div>'
    + '<div class="tbody"><div class="psrc">Pad laden…</div></div>';
  trailIcon(c.querySelector('.tsym'), t, 26, 46);
  c.querySelector('.t1').textContent = trailTitle(t);
  c.querySelector('.t2').textContent = TRAIL_LEVEL[t.group] ? TRAIL_LEVEL[t.group] + ' wandelpad' : 'Wandelpad';
  c.querySelector('.tchips span:last-child span').textContent = 'Nabijheid ' + fmtDist(t.near);
  // Sluiten al bij het loslaten: een tik terwijl de rij nog naschuift wordt anders geen klik
  const px = c.querySelector('.px');
  px.addEventListener('click', e => { e.stopPropagation(); closeTrail(true, true); });
  px.addEventListener('touchend', e => { e.preventDefault(); e.stopPropagation(); closeTrail(true, true); });
  cardGestures(c);
  return c;
}
// Tikken en vegen op een kaartje onderin (wandelpad of plek)
function cardGestures(c) {
  // Tik op een kaartje dat opzij piept: dat kaartje. Een veeg is geen tik.
  c.addEventListener('click', e => {
    const v = trailView, i = v ? v.cards.indexOf(c) : -1;
    if (v && Date.now() - (v.swiped || 0) < 80) { e.stopPropagation(); e.preventDefault(); return; }
    if (i >= 0 && i !== v.idx && !e.target.closest('.px')) { e.stopPropagation(); v.scrollTo(i); v.show(i); }
  }, true);
  // Greepje en kop: tikken klapt in en uit (vegen: zie rowGestures)
  const low = () => trailView && trailView.sh.classList.contains('low');
  c.querySelector('.handle').addEventListener('click', () => lowTrail(!low()));
  c.querySelector('.phead').addEventListener('click', () => { if (low()) lowTrail(false); });
}
// Vegen doen we zelf, op de hele rij kaartjes (ook de ruimte ertussen, zodat de kaart eronder niet meeschuift):
// opzij gaat naar het vorige of volgende kaartje (iOS liet het gewone schuiven van de rij na een paar
// kaartjes hangen). Al een korte, snelle veeg is genoeg. Voorbij het eerste of laatste kaartje veert de rij
// terug. Op greepje en kop klapt omlaag in (en daarna sluit het), omhoog uit. Elders op het kaartje schuift
// omhoog en omlaag gewoon de inhoud.
function rowGestures(row) {
  const low = () => trailView && trailView.sh.classList.contains('low');
  let g = null;
  const band = px => { row.style.transform = px ? `translateX(${px}px)` : ''; };
  row.addEventListener('pointerdown', e => {
    if (e.target.closest('.px, a, textarea') || !trailView || (e.pointerType === 'mouse' && e.button)) return;
    row.style.transition = '';
    g = { x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, t: performance.now(), id: e.pointerId, dir: null,
      left: row.scrollLeft, head: !!e.target.closest('.tgrab, .phead'), vx: 0, lt: performance.now() };
  });
  row.addEventListener('pointermove', e => {
    if (!g || e.pointerId !== g.id) return;
    const now = performance.now();
    g.vx = (e.clientX - g.lx) / Math.max(1, now - g.lt);
    g.lx = e.clientX;
    g.ly = e.clientY;
    g.lt = now;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (!g.dir && Math.hypot(dx, dy) > 6) {
      g.dir = Math.abs(dx) > Math.abs(dy) * 0.8 ? 'x' : 'y';
      if (g.dir === 'y' && !g.head) { g = null; return; }
      try { row.setPointerCapture(e.pointerId); } catch (err) { /* al los */ }
      if (g.dir === 'x') { row.style.scrollSnapType = 'none'; trailView.dragging = true; }
    }
    if (g.dir !== 'x') return;
    const want = g.left - dx, max = row.scrollWidth - row.clientWidth;
    row.scrollLeft = Math.max(0, Math.min(max, want));
    band(want < 0 ? -want * 0.35 : want > max ? -(want - max) * 0.35 : 0);
  });
  const end = e => {
    if (!g || e.pointerId !== g.id) return;
    const { dir, vx } = g, dx = g.lx - g.x, dy = g.ly - g.y, v = trailView;
    g = null;
    if (row.style.transform) { row.style.transition = 'transform .3s cubic-bezier(.2,.9,.3,1.2)'; band(0); }
    if (!dir || !v) return;
    v.swiped = Date.now();
    if (dir === 'y') {
      if (dy > 50) { if (low()) closeTrail(true, true); else lowTrail(true); } else if (dy < -40) lowTrail(false);
      return;
    }
    const step = dx < -30 || (dx < -10 && vx < -0.3) ? 1 : dx > 30 || (dx > 10 && vx > 0.3) ? -1 : 0;
    const i = Math.max(0, Math.min(v.cards.length - 1, v.idx + step));
    v.dragging = false;
    v.scrollTo(i);
    if (i !== v.idx) v.show(i);
  };
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', end);
}
// Het pad van kaartje i op de kaart, en het kaartje gevuld
async function showTrailCard(i) {
  const v = trailView;
  v.idx = i;
  v.cards.forEach((c, j) => c.classList.toggle('on', j === i));
  clearTrail();
  const t = v.list[i], c = v.cards[i], at = v.at;
  let info;
  try { info = await trailDetails(t.id); } catch (e) { info = null; }
  if (trailView !== v) return;
  fillTrailCard(c, t, info);
  if (v.idx !== i || !info || !info.lines.length) return;
  drawTrail(info, t.color);
  map.getSource('trailnear').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[at.lon, at.lat], t.nearAt] } });
  trailMarksFor(t, info, c.classList.contains('rev'));
  trailMark(`<div class="tnear"><i class="ti ti-map-pin-down" style="color:${t.color}"></i></div>`, t.nearAt);
  // Zonder je eigen stip op de kaart: een stip waar gezocht is
  if (at.from !== 'jou' || !markerOn) trailMark(`<div class="tme${at.from !== 'jou' ? ' from k-' + (at.kind || 'look') : ''}"></div>`, [at.lon, at.lat]);
  const all = [...info.lines.flat(), [at.lon, at.lat]];
  const b = all.reduce((bb, q) => bb.extend(q), new maplibregl.LngLatBounds(all[0], all[0]));
  const bottom = v.sh.classList.contains('low') ? 110 : innerHeight - c.getBoundingClientRect().top;
  map.jumpTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, bearing: 0, pitch: 0 });
  map.fitBounds(b, { padding: { top: 60, bottom: Math.min(innerHeight * 0.6, bottom + 24), left: 30, right: 30 }, duration: 900, maxZoom: 15 });
}
function fillTrailCard(c, t, info) {
  const body = c.querySelector('.tbody');
  if (c.dataset.done) return;
  if (!info || !info.lines.length) { body.firstChild.textContent = info ? 'Van dit pad is geen lijn bekend.' : 'Pad laden lukt nu niet.'; return; }
  c.dataset.done = '1';
  const km = c.querySelector('.tchips .b');
  km.textContent = kmText(trailLen(info));
  km.hidden = false;
  body.innerHTML = '<ul class="trows"></ul><div class="psrc"></div><div class="tacts">'
    + '<button type="button" data-act="dir"><i class="ti ti-arrows-exchange" aria-hidden="true"></i>Richting</button>'
    + '<button type="button" data-act="near"><i class="ti ti-map-pin-down" aria-hidden="true"></i>Dichtst&shy;bij</button>'
    + '<button type="button" data-act="save"><i class="ti ti-download" aria-hidden="true"></i>Bewaar</button>'
    + '<button type="button" data-act="go" class="tgo"><i class="ti ti-walk" aria-hidden="true"></i>Start</button></div>';
  const ul = body.querySelector('.trows');
  const row = (k, fill, wide) => {
    const li = document.createElement('li');
    if (wide) li.className = 'wide';
    li.innerHTML = '<span class="k"></span><span class="v"></span>';
    li.firstChild.textContent = k;
    if (typeof fill === 'string') li.lastChild.textContent = fill;
    else fill(li.lastChild);
    ul.appendChild(li);
  };
  if (info.stages.length > 1) {
    row(`${info.stages.length} etappes`, v => {
      // Ruimte voor de nummers: 1 tot 9, of tot 99
      v.style.setProperty('--nw', String(info.stages.length).length * 0.62 + 0.15 + 'em');
      const stage = (s, i) => {
        const e = document.createElement('div');
        e.className = 'et';
        e.innerHTML = '<b></b><span></span><span></span>';
        e.children[0].textContent = i + 1;
        e.children[1].textContent = s.it.length ? s.it.join(' → ') : s.name.replace(/^.*?[-:–]\s*/, '');
        e.children[2].textContent = s.len ? kmText(s.len) : '';
        return e;
      };
      info.stages.slice(0, 3).forEach((s, i) => v.appendChild(stage(s, i)));
      if (info.stages.length <= 3) return;
      // Openklappen: alle etappes
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'more';
      more.textContent = `+ nog ${info.stages.length - 3} etappes`;
      more.addEventListener('click', () => more.replaceWith(...info.stages.slice(3).map((s, i) => stage(s, i + 3))));
      v.appendChild(more);
    }, true);
  }
  if (info.symbol) {
    row('Markering', v => {
      if (info.symbolId) {
        const img = document.createElement('img');
        img.className = 'tmark';
        img.alt = '';
        v.appendChild(img);
        trailMarkSrc(info.symbolId).then(m => { if (m) img.src = m.src; else img.remove(); });
      }
      v.append(info.symbol.replace(/\b(white|red|yellow|blue|green|black|orange|purple|brown)\b/g, w => MARK_NL[w])
        .replace(/ strip(e)?/g, ' streep').replace(/on top of/g, 'boven').replace(/\bon\b/g, 'op'));
    });
  }
  row(info.round ? 'Rond' : 'Van – naar', v => {
    const put = e => { v.textContent = info.round ? 'Begin en eind: ' + (e.from || 'hetzelfde punt') : [e.from || '?', e.to || '?'].join(' → '); };
    put({ from: info.itinerary[0], to: info.itinerary.length > 1 ? info.itinerary.at(-1) : '' });
    trailEnds(info).then(put);
  });
  if (info.note) row('Opmerking', v => { v.className = 'v note'; v.textContent = info.note; }, info.note.length > 60);
  const wiki = Object.entries(info.wiki).sort((a, b) => [LANG, 'en'].indexOf(b[0]) - [LANG, 'en'].indexOf(a[0]))[0];
  if (wiki || info.url) {
    row('Meer', v => {
      const link = (href, txt) => {
        const a = document.createElement('a');
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = txt;
        if (v.childNodes.length) v.append(' · ');
        v.appendChild(a);
      };
      if (wiki) link(`https://${wiki[0]}.wikipedia.org/wiki/${encodeURIComponent(wiki[1])}`, `Wikipedia (${wiki[0]})`);
      if (/^https?:\/\//.test(info.url)) link(info.url, 'Website');
    });
  }
  body.querySelector('.psrc').textContent = `Bron: OpenStreetMap via Waymarked Trails · relatie ${info.id}`;
  const acts = body.querySelector('.tacts');
  acts.querySelector('[data-act="dir"]').addEventListener('click', e => {
    c.classList.toggle('rev');
    e.currentTarget.classList.toggle('on', c.classList.contains('rev'));
    e.currentTarget.setAttribute('aria-pressed', String(c.classList.contains('rev')));
    if (trailView && trailView.cards[trailView.idx] === c) trailMarksFor(t, info, c.classList.contains('rev'));
  });
  acts.querySelector('[data-act="near"]').addEventListener('click', () => trailNearest(t));
  acts.querySelector('[data-act="save"]').addEventListener('click', e => saveTrail(t, info, c.classList.contains('rev'), e.currentTarget));
  acts.querySelector('[data-act="go"]').addEventListener('click', () => startTrailNav(t, info, c.classList.contains('rev')));
}

// ---------- Architectuur ----------
// Gebouwen met een architect of bouwstijl, meestal met foto, uit Wikidata (CC0), door tools/architecture.py klaargezet in vakken
// van een halve graad op de branch arch-data. De foto's staan op Wikimedia Commons.
const ARCH = 'https://raw.githubusercontent.com/Nunc72/Snelheidsbalk/arch-data/v1/';
const archMemo = new Map();
function archFile(name) {
  if (!archMemo.has(name)) {
    const p = fetch(ARCH + name + '.json', { signal: AbortSignal.timeout(20000) }).then(r => { if (!r.ok) throw new Error('geen verbinding'); return r.json(); });
    archMemo.set(name, p);
    p.catch(() => archMemo.delete(name));
  }
  return archMemo.get(name);
}
// Alles binnen km, dichtstbij eerst, met het filter. Modern en Historisch samen is allebei; Vaak open en Bijzonder komen daar nog bovenop.
// top: alleen de bijzondere gebouwen, in grotere vakken; zonder km de bekendste van de hele wereld
async function archAround(at, km, top = false) {
  const [cells, words] = await Promise.all([archFile(top ? 'top-index' : 'index').then(l => new Set(l)), archFile('namen-' + LANG)]);
  const want = [];
  if (km === Infinity) want.push('top-wereld');
  else {
    const [w, s, e, n] = boxAround(at, km).map(v => Math.floor(top ? v / 2 : v * 2));
    for (let y = s; y <= n; y++) for (let x = w; x <= e; x++) if (cells.has(y + '_' + x)) want.push((top ? 'top-' : '') + y + '_' + x);
  }
  const pick = FILTER.arch.pick, ages = [pick.includes('modern') && 1, pick.includes('old') && 2].filter(Boolean), out = [];
  for (const row of (await Promise.all(want.map(archFile))).flat()) {
    const [lat, lon, base, names, year, architect, styles, types, age, open, photo, q, fame, special] = row, d = dist([at.lon, at.lat], [lon, lat]);
    if (d > km * 1000 || (ages.length && !ages.includes(age)) || (pick.includes('open') && !open) || (pick.includes('special') && !special)) continue;
    const title = names && names[LANG] || base, say = l => l.map(k => words[k]).filter(Boolean).join(', ');
    out.push({ lat, lon, title, name: title, d, sub: [architect || say(styles), year || ''].filter(Boolean).join(' · ') || say(types), kind: KIND_NL.architecture,
      icon: SHOP_ICON.architecture, named: true, architect, year, style: say(styles), type: say(types), age, open, photo, q, fame, special });
  }
  return out.sort((a, b) => a.d - b.d);
}
async function archNear(at, want) {
  const special = FILTER.arch.pick.includes('special');
  let l = [];
  for (const km of [5, 25, 100]) {
    l = await archAround(at, km, special);
    if (l.length >= want) return l.slice(0, 25);
  }
  // Verder weg vult hij aan met bijzondere gebouwen, zodat de lijst overal vol komt
  for (const km of [500, Infinity]) {
    const near = new Set(l.map(p => p.lat + ',' + p.lon + p.title));
    l = [...l, ...(await archAround(at, km, true)).filter(p => !near.has(p.lat + ',' + p.lon + p.title))].sort((a, b) => a.d - b.d);
    if (l.length >= want) break;
  }
  return l.slice(0, 25);
}
const archPhoto = (p, width) => `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(p.photo)}?width=${width}`;
function archThumb(icon, p) {
  const none = document.createElement('span');
  none.className = 'athumb';
  icon.replaceWith(none);
  none.append(icon);
  if (!p.photo) return;
  const img = document.createElement('img');
  img.className = 'athumb';
  img.alt = '';
  img.loading = 'lazy';
  img.src = archPhoto(p, 250);
  img.addEventListener('error', () => img.replaceWith(none));
  none.replaceWith(img);
}
// Het kaartje: de foto onder de naam, en onder de knoppen wat we van het gebouw weten
function archCard(c, p) {
  if (p.photo) {
    const box = document.createElement('div');
    box.className = 'aphoto';
    box.innerHTML = '<img alt="" loading="lazy"><a target="_blank" rel="noopener" hidden></a>';
    const img = box.firstChild;
    img.src = archPhoto(p, 960);
    img.addEventListener('error', () => box.remove());
    c.querySelector('.phead').after(box);
  }
  const info = document.createElement('div');
  info.className = 'shopinfo afacts';
  const chips = [p.special && ['ti-star', 'Bijzonder'], p.age === 1 && ['ti-building-skyscraper', 'Modern'], p.age === 2 && ['ti-building-arch', 'Historisch'], p.open && ['ti-door', 'Vaak open']].filter(Boolean);
  info.innerHTML = (chips.length ? `<div class="chips">${chips.map(([icon, text]) => `<span><i class="ti ${icon}" aria-hidden="true"></i>${text}</span>`).join('')}</div>` : '') + '<ul></ul>';
  for (const [k, v] of [['Architect', p.architect], ['Jaar', p.year], ['Stijl', p.style], ['Soort', p.type]]) if (v) archFact(info, k, v);
  c.querySelector('.shopinfo').before(info);
}
function archFact(box, k, v, href) {
  const li = document.createElement('li');
  li.innerHTML = `<span class="k">${k}</span><${href ? 'a target="_blank" rel="noopener"' : 'span'} class="v" data-nt></${href ? 'a' : 'span'}>`;
  li.lastChild.textContent = v;
  if (href) li.lastChild.href = href;
  box.querySelector('ul').append(li);
}
// Pas als het kaartje in beeld komt: de maker van de foto (Commons) en de link naar Wikipedia
function archMore(c, p) {
  const ask = (host, o) => fetch(`https://${host}/w/api.php?` + new URLSearchParams({ format: 'json', formatversion: '2', origin: '*', ...o }), { signal: AbortSignal.timeout(10000) }).then(r => r.json());
  if (p.photo) ask('commons.wikimedia.org', { action: 'query', prop: 'imageinfo', iiprop: 'url|extmetadata', iiextmetadatafilter: 'Artist|LicenseShortName', titles: 'File:' + p.photo }).then(j => {
    const i = j.query.pages[0].imageinfo[0], m = i.extmetadata || {}, a = c.querySelector('.aphoto a');
    if (!a) return;
    const who = new DOMParser().parseFromString(m.Artist?.value || '', 'text/html').body.textContent.trim().replace(/\s+/g, ' ');
    a.textContent = [who, m.LicenseShortName?.value].filter(Boolean).join(', ') || 'Wikimedia Commons';
    a.href = i.descriptionurl;
    a.hidden = false;
  }).catch(() => {});
  ask('www.wikidata.org', { action: 'wbgetentities', ids: 'Q' + p.q, props: 'sitelinks' }).then(j => {
    const l = j.entities['Q' + p.q].sitelinks || {}, wikis = Object.keys(l).filter(k => /^[a-z_]+wiki$/.test(k) && !/^(commons|species|meta|wikidata|simple)wiki$/.test(k));
    const k = [LANG + 'wiki', 'enwiki'].find(x => l[x]) || wikis[0];
    if (!k) return;
    const g = k.slice(0, -4).replace(/_/g, '-');
    archFact(c.querySelector('.afacts'), 'Wikipedia', l[k].title, `https://${g}.wikipedia.org/wiki/${encodeURIComponent(l[k].title)}`);
  }).catch(() => {});
}

// ---------- Plekken uit In de buurt als kaartjes (eerst Winkels) ----------
// Net als bij wandelpaden: onderin een kaartje per plek, opzij vegen gaat de lijst af. Op de kaart alle
// plekken met hun icoon, de gekozen groot, en een stippellijn vanaf je positie (of het midden van de kaart).
const PLACE_CARDS = new Set(['fav', 'shops', 'sport', 'out', 'food', 'shop', 'sleep', 'culture', 'money', 'arch']);
function openPlaces(p, list, loose = false) {
  // Vanaf het Nabij-punt van de lijst (je positie, of de plek waar je in de buurt zocht), net als bij wandelpaden
  let at = { ...(list.nearAt || cardFrom()), loose };
  // Een waypoint van de lopende route: het Nabij-punt precies op de stip van de route (die ligt op de weg), anders zie je er twee
  const n = state.nav;
  if (n && ['start', 'via', 'end'].includes(at.kind)) {
    const pts = [state.navStart || n.shape[0], ...n.legs.slice(n.legIdx, -1).map(l => n.shape[l.endIdx]), n.shape.at(-1)];
    const best = pts.map(c => ({ c, d: dist(c, [at.lon, at.lat]) })).sort((x, y) => x.d - y.d)[0];
    if (best && best.d < 150) at = { ...at, lon: best.c[0], lat: best.c[1] };
  }
  openTrail(p, at, list, placeCard, showPlaceCard);
}
function placeCard(p) {
  const c = document.createElement('div');
  c.className = 'tcard ncard';
  c.innerHTML = '<div class="tgrab"><div class="handle" aria-hidden="true"></div>'
    + '<button type="button" class="px" aria-label="Sluiten"><i class="ti ti-x" aria-hidden="true"></i></button></div>'
    + `<div class="phead"><span class="psym">${iconHtml(p.icon || 'ti-map-pin')}</span><div class="ph"><div class="t1"></div><div class="t2"></div></div></div>`
    + '<div class="paddr" hidden><i class="ti ti-map-pin" aria-hidden="true"></i><span></span></div>'
    + '<div class="tacts">'
    + '<button type="button" data-act="call" disabled><i class="ti ti-phone" aria-hidden="true"></i>Bel</button>'
    + '<button type="button" data-act="share"><i class="ti ti-share" aria-hidden="true"></i>Deel</button>'
    + '<button type="button" data-act="fav"></button>'
    + '<button type="button" data-act="pick" class="tkies"><i class="ti ti-check" aria-hidden="true"></i>Kies</button></div>'
    + '<div class="shopinfo"></div>';
  c.querySelector('.t1').textContent = p.title;
  c.querySelector('.t2').textContent = [fmtDist(p.d), p.own ? '' : p.q ? p.architect : p.kind || p.sub].filter(Boolean).join(' · ');
  if (p.q) archCard(c, p);
  if (p.own) pinCard(c, p);
  // Vanuit het menu op de kaart: Kies maakt er de gevonden plek van, maar niet tijdens een route of het plannen
  if (p.menu && !p.menu.home) c.querySelector('[data-act="pick"]').remove();
  const n = c.querySelectorAll('.tacts button').length;
  if (n < 4) c.querySelector('.tacts').classList.add(n < 3 ? 'two' : 'three');
  const px = c.querySelector('.px');
  px.addEventListener('click', e => { e.stopPropagation(); closeTrail(true, true); });
  px.addEventListener('touchend', e => { e.preventDefault(); e.stopPropagation(); closeTrail(true, true); });
  const call = c.querySelector('[data-act="call"]');
  if (call) call.addEventListener('click', () => { if (call.dataset.tel) location.href = 'tel:' + call.dataset.tel; });
  c.querySelector('[data-act="share"]').addEventListener('click', () => sharePlace(p.own ? { lat: p.lat, lon: p.lon, name: p.name, ...(p.fav.label && { title: p.fav.label }) } : { lat: p.lat, lon: p.lon, name: coordText(p), title: p.title }));
  const dest = p.fav ? place(p.fav) : { lat: p.lat, lon: p.lon, name: p.name, poi: { icon: p.icon || 'ti-building-store', kind: p.kind || '' } };
  favButton(c.querySelector('[data-act="fav"]'), p.fav || dest, '<span>Favo</span>');
  // Kies: de plek in het veld waar je mee bezig was (zoals de groene knop op de kaart). Vanaf het beginscherm
  // (Zoek) wordt het de gevonden plek, met Vanaf en Route. Geen Start: niet ongemerkt vanaf je positie.
  const home = () => textFrom === 'start';
  c.querySelector('[data-act="pick"]')?.addEventListener('click', () => {
    closeTrail();
    if (p.menu || home()) pickStart(dest); else useChoice(dest);
  });
  cardGestures(c);
  return c;
}
// Een eigen pin: geen telefoon en openingstijden, maar het adres (dat weten we al) en een notitie. De notitie blijft op de telefoon
// (en in je back-up) en gaat niet mee met Deel.
function pinCard(c, p) {
  c.querySelector('[data-act="call"]').remove();
  c.querySelector('.t1').setAttribute('data-nt', '');
  const addr = withoutPostcode(p.name);
  if (addr !== p.title) {
    c.querySelector('.paddr span').textContent = addr;
    c.querySelector('.paddr').hidden = false;
  }
  const box = document.createElement('textarea');
  box.className = 'pnote';
  box.rows = 4;
  box.placeholder = t('Notitie');
  box.setAttribute('aria-label', t('Notitie'));
  box.value = (favOf(p.fav) || p.fav).note || '';
  box.addEventListener('input', () => {
    const on = isFav(p.fav);
    noteFav(p.fav, box.value);
    if (!on) favButton(c.querySelector('[data-act="fav"]'), p.fav, '<span>Favo</span>');
    growNote(box);
  });
  c.querySelector('.shopinfo').replaceWith(box);
}
const growNote = box => { box.style.height = ''; box.style.height = Math.max(box.offsetHeight, box.scrollHeight) + 'px'; };
// Info in het menu van een pin: het kaartje van de winkel, het station of de eigen pin
function pinInfo(f) {
  const home = homeIdle();
  if (home && f.poi && f.poi.kind === 'Metrostation') { stopFollowing(); metroOpen(f.name.split(', ')[0], f.lat, f.lon); return; }
  const p = { ...favItem(f, cardFrom()), menu: { home } };
  openPlaces(p, [p], looseCard());
}
function showPlaceCard(i) {
  const v = trailView;
  v.idx = i;
  v.cards.forEach((c, j) => c.classList.toggle('on', j === i));
  clearTrail();
  const p = v.list[i], c = v.cards[i], at = v.at;
  // Alle plekken met hun icoon; een tik erop gaat naar dat kaartje
  v.list.forEach((q, j) => {
    const m = trailMark(`<button type="button" class="poimark poiicon${j === i ? ' on' : ' dim'}">${iconHtml(q.icon || 'ti-map-pin')}</button>`, ll(q));
    m.getElement().style.zIndex = j === i ? 30 : 10;
    m.getElement().addEventListener('click', e => { e.stopPropagation(); if (trailView === v && j !== v.idx) { v.scrollTo(j); v.show(j); } });
  });
  trailLayers('trail');
  if (!at.loose) map.getSource('trailnear').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[at.lon, at.lat], ll(p)] } });
  if (!at.loose && (at.from !== 'jou' || !markerOn)) trailMark(`<div class="tme${at.from !== 'jou' ? ' from k-' + (at.kind || 'look') : ''}"></div>`, [at.lon, at.lat]);
  if (p.own) growNote(c.querySelector('.pnote'));
  else if (!c.dataset.done) {
    c.dataset.done = '1';
    placeAddress(p).then(t => {
      const box = c.querySelector('.paddr');
      if (!t || !box) return;
      box.querySelector('span').textContent = t;
      box.hidden = false;
    });
    if (p.q) archMore(c, p);
    const call = c.querySelector('[data-act="call"]');
    fillShopInfo(c.querySelector('.shopinfo:not(.afacts)'), p, t => {
      const tel = t && (t.phone || t['contact:phone']);
      if (tel) { call.dataset.tel = tel.split(';')[0].replace(/[^+\d]/g, ''); call.disabled = false; }
    });
  }
  // De kaart één keer op alle plekken en het Nabij-punt; daarna verschuift vegen alleen de focus en het lijntje.
  // Alleen als de gekozen plek buiten beeld is geschoven (zelf de kaart verplaatst), schuift de kaart mee.
  const bottom = v.sh.classList.contains('low') ? 110 : innerHeight - c.getBoundingClientRect().top;
  const pad = { top: 70, bottom: Math.min(innerHeight * 0.6, bottom + 30), left: 40, right: 40 };
  if (!v.fitted) {
    v.fitted = true;
    // Net als Toon op kaart: de vijf dichtstbijzijnde en het Nabij-punt (en de gekozen plek), de rest erbuiten
    const b = at.loose ? new maplibregl.LngLatBounds(ll(p), ll(p)) : new maplibregl.LngLatBounds([at.lon, at.lat], [at.lon, at.lat]);
    [...v.list].sort((x, y) => dist(ll(at), ll(x)) - dist(ll(at), ll(y))).slice(0, 5).forEach(q => b.extend(ll(q)));
    b.extend(ll(p));
    map.jumpTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 }, bearing: 0, pitch: 0 });
    map.fitBounds(b, { padding: pad, duration: 700, maxZoom: at.loose ? Math.max(15, Math.min(17, map.getZoom())) : 16 });
  } else keepBoth(ll(p), at.loose ? ll(p) : [at.lon, at.lat], pad);
}
// Bladeren: de gekozen plek én het Nabij-punt (of je positie) samen in beeld boven het kaartje. Staan ze er
// allebei al in, dan blijft de kaart stil; anders schuift hij (en zoomt zo nodig uit, nooit in).
function keepBoth(a, b, pad) {
  if (inView(a, pad) && inView(b, pad)) return;
  const bb = new maplibregl.LngLatBounds(a, a).extend(b);
  const cam = map.cameraForBounds(bb, { padding: pad, maxZoom: map.getZoom() });
  if (cam) map.easeTo({ ...cam, bearing: map.getBearing(), duration: 500 });
}
// Ligt een punt in het zichtbare stuk kaart (zonder de randen die kaartjes en knoppen bedekken)?
function inView(lnglat, pad) {
  const q = map.project(lnglat), cv = map.getCanvas();
  return q.x > pad.left && q.x < cv.clientWidth - pad.right && q.y > pad.top && q.y < cv.clientHeight - pad.bottom;
}

// Een tik op de kaart klapt de kaartjes in (de kaart vrij) en weer uit
map.on('click', () => { if (trailView) lowTrail(!trailView.sh.classList.contains('low')); });

// Vlaggen (en bij een rondje de pijltjes) in de gekozen looprichting
function trailMarksFor(t, info, rev) {
  const v = trailView;
  if (!v) return;
  const old = v.flags || [];
  old.forEach(m => m.remove());
  trailMarks = trailMarks.filter(m => !old.includes(m));
  const n0 = trailMarks.length;
  const lines = rev ? info.lines.map(l => l.slice().reverse()).reverse() : info.lines;
  trailFlags(rev ? { ...info, lines, start: info.end, end: info.start } : info, t.color, trailMarks);
  v.flags = trailMarks.slice(n0);
}

// ---------- Het pad als route: Start, Bewaar en Dichtstbij ----------
// De punten op het pad: het begin, het begin van elke officiële etappe, het eind (geen extra punten),
// en het punt dichtbij de plek waar je zocht. Omgekeerde looprichting: alles andersom, het begin is het eind.
const TRAIL_SPEED = 4 / 3.6;  // m/s
const TRAIL_SAVE = 80000;  // Bewaar: vanaf het punt dichtbij zoveel meter (ook de kaart voor zonder bereik)
async function trailPlan(t, info, rev) {
  const shape = [];
  for (const l of info.lines) for (const q of l) { const p = shape.at(-1); if (!p || p[0] !== q[0] || p[1] !== q[1]) shape.push(q); }
  if (shape.length < 2) return null;
  if (rev) shape.reverse();
  const n = shape.length;
  const nearest = p => shape.reduce((b, q, i) => { const d = dist(p, q); return d < b.d ? { d, i } : b; }, { d: Infinity, i: 0 });
  const cum = [0];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + dist(shape[i - 1], shape[i]));
  // Begin en eind heten naar de plaats waar ze echt liggen: de lijn in OpenStreetMap loopt niet altijd
  // in de richting van de vermelde plaatsen, en mist soms een stuk (de GR 83 houdt boven Olot op)
  const ni = nearest(t.nearAt).i;
  const [first, last, near] = await Promise.all([trailPlace(shape[0]), trailPlace(shape.at(-1)), trailPlace(shape[ni])]);
  // Etappes zonder vermelde plaats: de plaats bij hun begin. Andersom begint etappe k waar k+1 begon.
  const N = info.stages.length;
  const stages = await Promise.all(info.stages.slice(1).map(async (s, k) => {
    const i = nearest(s.at).i, where = s.it[0] || await trailPlace(shape[i]);
    return { i, name: `Etappe ${rev ? k + 1 : k + 2}` + (where ? ' · ' + where : '') };
  }));
  const end = { i: n - 1, name: info.round ? 'Eind (terug bij begin)' : 'Eind' + (last ? ' · ' + last : '') };
  const nearPt = { i: ni, name: 'Dichtbij' + (near ? ' · ' + near : ''), near: true };
  let pts = [{ i: 0, name: 'Begin' + (first ? ' · ' + first : '') }, ...stages, end].sort((a, b) => a.i - b.i)
    .filter((w, k, a) => !k || k === a.length - 1 || cum[w.i] - cum[a[k - 1].i] > 200);
  if (pts.length > 2 && cum.at(-1) - cum[pts.at(-2).i] < 200) pts.splice(pts.length - 2, 1);
  // Het punt dichtbij: ligt er een ander punt vlak naast, dan wordt dat het punt dichtbij
  const close = pts.find(w => Math.abs(cum[w.i] - cum[ni]) < 200);
  if (close) close.near = true;
  else pts = [...pts, nearPt].sort((a, b) => a.i - b.i);
  return { shape, cum, pts, title: trailTitle(t) };
}

// Een route langs het pad zoals de planner hem maakt: per stuk tussen twee punten een etappe
function trailNav(line, pts, title) {
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + dist(line[i - 1], line[i]));
  const stopsList = pts.map(w => Object.assign({ lat: line[w.i][1], lon: line[w.i][0], name: w.name }, w.near && { near: true }));
  const nav = { shape: line, cum, maneuvers: [], legs: [], legStops: stopsList.slice(1), mode: 'pedestrian', trail: true, idx: 0, along: 0, off: 0, arrivedAt: 0, legIdx: 0 };
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1].i, b = pts[k].i, leg = k - 1;
    nav.maneuvers.push({ type: 1, instruction: 'Volg ' + title, street_names: [title], begin_shape_index: a, end_shape_index: b, leg },
      { type: 4, instruction: pts[k].name, begin_shape_index: b, end_shape_index: b, leg });
    nav.legs.push({ endIdx: b, time: (cum[b] - cum[a]) / TRAIL_SPEED, begin: cum[a], end: cum[b] });
  }
  nav.total = cum.at(-1);
  nav.time = nav.legs.reduce((s, l) => s + l.time, 0);
  return { nav, stops: stopsList };
}

// Uit de padweergave naar iets anders: het detail dicht, zonder terug naar de lijst
function leaveTrail() {
  closeTrail(false);
  closeSearch();
  clearLook();
  setHomeStart(false);
  state.zones = [];
}

// Start: ben je op het pad, dan gewoon live. Anders het hele pad gestippeld, net als een bewaarde route vanaf een ander vertrekpunt. Je positie
// doet niet mee en de lijn wordt niet opgegeten. De kaart gaat naar het punt dichtbij; vandaar veeg je
// vooruit of terug langs het pad.
async function startTrailNav(t, info, rev = false) {
  const plan = await trailPlan(t, info, rev);
  if (!plan) return;
  const { nav, stops: list } = trailNav(plan.shape, plan.pts, plan.title);
  leaveTrail();
  setTravelMode('pedestrian');
  const join = onRouteAt(nav);
  if (join != null) {
    nav.padStops = list;
    clearConcept(true);
    voiceFresh();
    voiceWake();
    voiceLoad();
    goLive(nav, list[list.length - 1], false, join);
    return;
  }
  showConcept({ nav, stops: list, mode: 'pedestrian', trail: true, view: plan.pts.findIndex(w => w.near) });
}

// Bewaar: vanaf het punt dichtbij (hooguit 80 km) bij Routes, met de kaart voor zonder bereik
async function saveTrail(t, info, rev, btn) {
  if (btn.classList.contains('busy')) return;
  const plan = await trailPlan(t, info, rev);
  if (!plan) return;
  const { shape, cum, pts } = plan, n = shape.length, j = pts.find(w => w.near).i;
  let line = info.round ? [...shape.slice(j), ...shape.slice(1, j + 1)] : shape.slice(j);
  let wps = [{ i: 0, name: pts.find(w => w.near).name }];
  for (const w of pts) {
    if (w.near || (info.round ? w.i === n - 1 || w.i === 0 : w.i <= j)) continue;
    wps.push({ i: w.i > j ? w.i - j : n - 1 - j + w.i, name: w.name });
  }
  if (info.round) wps.push({ i: line.length - 1, name: 'Eind (terug bij ' + (wps[0].name.split(' · ')[1] || 'het begin') + ')' });
  wps.sort((a, b) => a.i - b.i);
  // Langer dan 80 km: tot daar
  let m = 0, cut = line.length - 1;
  for (let i = 1; i < line.length; i++) { m += dist(line[i - 1], line[i]); if (m > TRAIL_SAVE) { cut = i; break; } }
  if (cut < line.length - 1) {
    line = line.slice(0, cut + 1);
    wps = wps.filter(w => w.i < cut);
    const at = await trailPlace(line[cut]);
    wps.push({ i: cut, name: 'Na 80 km' + (at ? ' · ' + at : '') });
  }
  const { nav, stops: list } = trailNav(line, wps, plan.title);
  const sig = sigOf(list, 'pedestrian');
  const old = loadSaved().find(r => savedSig(r) === sig);
  const r = { id: old ? old.id : Date.now().toString(36), stops: list, mode: 'pedestrian', km: Math.round(nav.total / 100) / 10,
    offline: false, bookmark: true, trail: true, sig, label: `${plan.title} · vanaf ${list[0].name.replace(/^Dichtbij · /, '')}` };
  storeSaved([r, ...loadSaved().filter(x => x.id !== r.id)]);
  try { await (await caches.open(ROUTE_CACHE)).put(routeUrl(r.id), new Response(JSON.stringify(nav))); } catch (e) { /* geen opslag */ }
  btn.classList.add('busy');
  const icon = btn.querySelector('.ti');
  icon.className = 'ti ti-loader-2';
  await downloadRoute(r, document.createElement('button'));
  btn.classList.remove('busy');
  const ok = loadSaved().some(x => x.id === r.id && x.offline);
  icon.className = 'ti ' + (ok ? 'ti-circle-check' : 'ti-download');
  btn.classList.toggle('on', ok);
}

// Dichtstbij: de planner naar het pad, vanaf de plek waar je zocht (anders je positie), met auto, fiets of lopen.
// Het pad blijft in zijn kleur op de kaart zolang je plant, ook als je een andere bestemming kiest;
// weg zodra je de route start of stopt.
let nearTrail = null;
async function trailNearest(t) {
  const v = trailView, from = (v && v.at.place) || HERE;
  let info = null;
  try { info = await trailDetails(t.id); } catch (e) { /* zonder lijn: alleen het punt */ }
  const nt = { t, info };
  const p = await trailStop(nt, travelMode);
  leaveTrail();
  nearTrail = nt;
  if (info) drawTrail(info, t.color, 'walk');
  placeTo(p, from);
}
function clearNearTrail() {
  if (!nearTrail) return;
  nearTrail = null;
  for (const id of ['walk', 'walkpts', 'walknear']) if (map.getSource(id)) map.getSource(id).setData(EMPTY_FC);
}
// De bestemming op het pad voor deze vervoerswijze. Lopend: het punt dichtbij. Met de auto of fiets:
// het punt van het pad dichtst daarbij dat vlak naast (30 m) een weg ligt waar je mag rijden.
async function trailStop(nt, mode) {
  const { t, info } = nt, at = t.nearAt;
  let q = at;
  if (mode !== 'pedestrian' && info) {
    const cands = [at];
    for (const l of info.lines) {
      let m = 0;
      for (let i = 1; i < l.length; i++) {
        m += dist(l[i - 1], l[i]);
        if (m >= 250 && dist(l[i], at) < 10000) { cands.push(l[i]); m = 0; }
      }
    }
    cands.sort((a, b) => dist(a, at) - dist(b, at));
    try {
      for (let k = 0, found = false; k < Math.min(cands.length, 80) && !found; k += 20) {
        const part = cands.slice(k, k + 20);
        const r = await fetch(`${VALHALLA}/locate`, { method: 'POST',
          body: JSON.stringify({ locations: part.map(([lon, lat]) => ({ lat, lon })), costing: mode, verbose: false }) });
        if (!r.ok) break;
        const hit = (await r.json()).findIndex(x => (x.edges || []).some(e => dist([e.correlated_lon, e.correlated_lat], [x.input_lon, x.input_lat]) < 30));
        if (hit >= 0) { q = part[hit]; found = true; }
      }
    } catch (e) { /* dan het punt dichtbij; de routedienst rekent naar de dichtstbijzijnde weg */ }
  }
  const where = await trailPlace(q);
  return { lat: q[1], lon: q[0], name: `${trailTitle(t)}${where ? ' · ' + where : ''}`, trailFor: mode };
}
// Andere vervoerswijze, bestemming nog het punt op het pad: een punt dat met deze vervoerswijze kan
async function retargetTrail() {
  const last = stops.at(-1);
  if (!nearTrail || !last || !last.trailFor || last.trailFor === travelMode) return;
  const mode = travelMode, p = await trailStop(nearTrail, mode);
  if (mode !== travelMode || stops.at(-1) !== last) return;
  stops[stops.length - 1] = p;
  renderStops();
  if (dist([p.lon, p.lat], [last.lon, last.lat]) > 50) toast(`Ander punt op het pad, bereikbaar ${{ auto: 'met de auto', bicycle: 'met de fiets', pedestrian: 'lopend' }[mode]}`, 4000);
}

// Publieke gebouwen op de kaart waarvan de naam past, dichtstbij eerst
function publicMatches(v) {
  const t = v.trim().toLowerCase();
  if (t.length < 3) return [];
  const at = ll(searchFocus());
  return publicPlaces.filter(d => d.name.toLowerCase().includes(t))
    .sort((a, b) => dist(at, [a.lon, a.lat]) - dist(at, [b.lon, b.lat])).slice(0, 3)
    .map(d => ({ ...d, feature: { properties: { name: d.name }, geometry: { coordinates: [d.lon, d.lat] } } }));
}
function publicItem(d) {
  const li = document.createElement('li');
  li.className = 'recent airport';
  li.innerHTML = `<div class="row">${iconHtml(d.icon || 'ti-building')}<div class="rtext"><div class="r1" data-nt></div><div class="r2"></div></div></div>`;
  li.querySelector('.r1').textContent = d.name;
  li.querySelector('.r2').textContent = d.kind;
  li.addEventListener('click', () => choose(d.feature));
  return li;
}

// ---------- Luchthavens ----------
// Een IATA-code (AMS, BCN, JFK) zet de luchthaven bovenaan, een stadscode (NYC, RIO) al zijn
// luchthavens. Met meer terminals staan die er los (BCN T1, BCN T2); "BCN T2" geeft alleen die.
// De lijst komt van tools/airports.py, de terminals uit OpenStreetMap (via Photon).
const AIRPORT_Q = /^([a-z]{3})(?:\s+(?:t|terminal)\s*(\d{1,2}|[a-h])?)?$/i;
// "Terminal 2", "T1", "Heathrow Terminal 5", "Terminal 2 (Building #4)"; geen 2A, pieren of "Former Terminal A"
const TERMINAL_RE = /^(?!(?:new|former|old)\b)(?:\S+\s+)?(?:terminal|t)\s*(?:de\s+passageiros\s+)?(\d{1,2}|[a-h])(?:\s*[-(].*)?$/i;
const SIDE_TERMINAL = /general aviation|cargo|vip|fbo|business|first ?class|royal|regierung|corporativ|ejecutiv|executive|airail|former/i;
let airportData = null;
const terminalCache = new Map();
function loadAirports() {
  return airportData ||= fetch(`airports.json?v=${VERSION}`).then(r => r.json()).catch(() => { airportData = null; return { a: {}, m: {} }; });
}
// De taal van de app (lang op <html>): bepaalt landnamen en welke stadsnamen we kennen (Parijs, Keulen)
const APP_LANG = LANG;
let regionNames = null;
try { regionNames = new Intl.DisplayNames([APP_LANG], { type: 'region' }); } catch (e) {}

// Buitenlandse steden in de taal van de app (tools/exonyms.py): Photon kent alleen de eigen naam
// (Paris), niet 'Parijs'. Pas geladen bij het eerste zoeken. [naam, lat, lon, land, inwoners], grootste eerst.
let exonymData = null;
const loadExonyms = () => exonymData ||= fetch(`exonyms/${APP_LANG}.json`).then(r => r.json()).catch(() => { exonymData = null; return []; });
async function exonymMatches(v) {
  const words = fold(v).split(/[\s,]+/).filter(Boolean);
  if (!words.length || words.join('').length < 3) return [];
  const list = await loadExonyms();
  const whole = fold(v.trim());
  return list.filter(([name]) => { const parts = fold(name).split(/[^\p{L}\p{N}]+/u); return words.every(w => parts.some(p => p.startsWith(w))); })
    // Precies de getypte naam eerst, dan de grootste stad
    .sort((a, b) => (fold(b[0]) === whole) - (fold(a[0]) === whole) || b[4] - a[4]).slice(0, 2)
    .map(([name, lat, lon, cc]) => ({ exonym: true, properties: { name, country: (regionNames && regionNames.of(cc)) || cc,
      osm_key: 'place', osm_value: 'city' }, geometry: { coordinates: [lon, lat] } }));
}

// De terminals rond een luchthaven, gesorteerd (T1, T2, … of A, B, C)
function terminalsOf(code, ap) {
  if (!terminalCache.has(code)) {
    const params = new URLSearchParams({ lat: ap[3], lon: ap[4], radius: '5', osm_tag: 'aeroway:terminal', limit: '40' });
    terminalCache.set(code, fetch(`${PHOTON.replace('/api/', '/reverse')}?${params}`).then(r => r.json()).then(data => {
      const main = new Map();
      let other = null;
      for (const f of data.features) {
        const name = (f.properties.name || '').trim();
        const m = name.match(TERMINAL_RE);
        if (m) { const ref = m[1].toUpperCase(); if (!main.has(ref)) main.set(ref, f.geometry.coordinates); }
        else if (!other && /terminal/i.test(name) && !SIDE_TERMINAL.test(name)) other = f.geometry.coordinates;
      }
      const list = [...main].map(([ref, at]) => ({ ref, at }))
        .sort((a, b) => (parseInt(a.ref) || 99) - (parseInt(b.ref) || 99) || a.ref.localeCompare(b.ref));
      // Eén hoofdterminal (of alleen een andere): dan is dat het punt van de luchthaven
      return list.length > 1 ? list : list.length ? [{ at: list[0].at }] : other ? [{ at: other }] : [];
    }).catch(() => { terminalCache.delete(code); return []; }));
  }
  return terminalCache.get(code);
}

// Als zoekresultaat, net als die van Photon (dan werken kiezen en Toon op kaart vanzelf)
function airportFeature(code, ap, { ref, at, metro } = {}) {
  const country = ap[2] === 'NL' ? '' : (regionNames && regionNames.of(ap[2])) || ap[2];
  const f = { properties: { name: `${code}${ref ? ' T' + ref : ''} · ${ap[0]}`, city: ap[1], country },
    geometry: { coordinates: at || [ap[4], ap[3]] } };
  if (metro) f.airport = code;
  return f;
}

async function airportMatches(v, { single = false } = {}) {
  const m = v.trim().match(AIRPORT_Q);
  if (!m) return [];
  const { a, m: metros } = await loadAirports();
  const code = m[1].toUpperCase();
  if (!single && metros[code] && !m[2]) return metros[code].map(c => airportFeature(c, a[c], { metro: true }));
  const ap = a[code];
  if (!ap) return [];
  const terms = await terminalsOf(code, ap);
  if (terms.length < 2) return [airportFeature(code, ap, { at: terms[0] && terms[0].at })];
  const want = m[2] && m[2].toUpperCase();
  const pick = terms.filter(t => t.ref === want);
  return (pick.length ? pick : terms).map(t => airportFeature(code, ap, t));
}
// Op een luchthaven bij een stadscode getikt: met meer terminals die laten kiezen, anders meteen gaan
async function chooseAirport(code) {
  const seq = ++searchSeq;
  const list = await airportMatches(code, { single: true });
  if (seq !== searchSeq) return;
  if (list.length === 1) { choose(list[0]); return; }
  const q = field();
  q.value = code;
  updateClear();
  const ul = $('results');
  ul.replaceChildren(resultsMapLink(list), ...list.map(airportItem));
  firstRecent = null;
  firstResult = list[0];
}
const airportItem = f => iconItem(f, 'mi-plane');
const isStationF = f => f.properties.osm_key === 'railway' && ['station', 'halt'].includes(f.properties.osm_value)
  || f.properties.osm_key === 'public_transport' && f.properties.osm_value === 'station' && /\b(trein|train|bahnhof|gare|station)\b/i.test(f.properties.name || '');
const isPoiF = f => !!f.properties && !!f.properties.name && POI_KEYS.has(f.properties.osm_key);
const poiIcon = f => hitKind(f.properties).icon;
const isAirportF = f => f.properties.osm_key === 'aeroway' && f.properties.osm_value === 'aerodrome';
// Een stad, dorp of wijk zelf (geen adres erin): het plaats-icoon
const PLACE_KINDS = new Set(['city', 'town', 'village', 'hamlet', 'municipality', 'borough', 'suburb', 'quarter', 'neighbourhood', 'island', 'isolated_dwelling']);
const isTownF = f => !!f.properties && !f.properties.housenumber && !f.properties.street
  && (f.exo || (f.properties.osm_key === 'place' && PLACE_KINDS.has(f.properties.osm_value))
    || (f.properties.osm_key === 'boundary' && f.properties.osm_value === 'administrative'));
function plainItem(f) {
  // Alles met een icoon vooraan, zodat de lijst recht onder elkaar staat: een plaats het plaats-icoon,
  // een adres of straat de speld
  return iconItem(f, isTownF(f) ? 'ti-building-community' : 'ti-map-pin');
}
function iconItem(f, icon) {
  const { title, sub } = describe(f.properties);
  const li = document.createElement('li');
  li.className = 'recent airport';
  li.innerHTML = `<div class="row">${iconHtml(icon)}<div class="rtext"><div class="r1" data-nt></div><div class="r2"></div></div></div>`;
  li.querySelector('.r1').textContent = title;
  li.querySelector('.r2').textContent = sub || (f.station ? 'Treinstation' : '');
  li.addEventListener('click', () => choose(f));
  return li;
}

function onSearchInput() {
  const v = field().value;
  if (streetCtx && !v.startsWith(streetCtx.street)) streetCtx = null;
  updateClear();
  clearTimeout(searchTimer);
  if (!v.trim()) {
    showRecent();
    return;
  }
  searchTimer = setTimeout(search, 300);
}

function submitSearch() {
  if (streetCtx) {
    const num = field().value.slice(streetCtx.street.length).trim();
    if (num) resolveHouse(num, ++searchSeq, true);
    else { const d = streetCtx.dest; streetCtx = null; useChoice(d); }
  } else if (firstRecent) chooseRecent(firstRecent);
  else if (firstResult) choose(firstResult);
}

// ---------- Planner: adresregels en de route ----------
let previewNav = null, previewSeq = 0, previewData = null;

const pointFeature = (pt, kind) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: pt }, properties: { kind } });
// Begin groen (ook als dat je eigen positie is; die staat er als blauw bolletje bovenop),
// tussenstops wit met blauwe rand, eind rood
function stopPoints(pts, kinds) {
  return { type: 'FeatureCollection', features: pts.map((p, i) => pointFeature(Array.isArray(p) ? p : [p.lon, p.lat],
    kinds && kinds.length === pts.length ? kinds[i] : i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'via')) };
}
// De soort van elke ingevulde regel, naar zijn plek in de lijst: met een leeg vertrekpunt is de ene plek die
// er staat de bestemming (rood), niet het begin
const rowKinds = () => stops.map((s, i) => (resolveStop(s) ? (i === 0 ? 'start' : i === stops.length - 1 ? 'end' : 'via') : null)).filter(Boolean);
// Begin en eind even groot (de maat van de eindstip)
function endsPaint(dark, start = 10, end = 10, via = 9, width = 4) {
  const blue = dark ? '#3D8BFF' : '#1F6FE0';
  // look: een plek die nog van alles kan worden (vertrek, bestemming of rondkijken): donkergrijs.
  // here: je eigen positie als doorschijnende blauwe druppel, zodat je een punt eronder nog ziet.
  return { 'circle-radius': ['match', ['get', 'kind'], ['start', 'here', 'look'], start, 'via', via, 'ghost', via, end], 'circle-stroke-width': ['match', ['get', 'kind'], 'here', 0, width],
    'circle-stroke-color': ['match', ['get', 'kind'], 'via', blue, 'ghost', '#A9B4C2', '#ffffff'],
    'circle-color': ['match', ['get', 'kind'], 'start', '#2E9E4F', 'here', '#1F6FE0', 'look', '#636366', 'via', '#ffffff', 'ghost', '#ffffff', '#E5484D'],
    'circle-opacity': ['match', ['get', 'kind'], 'ghost', 0.7, 'here', 1, 1], 'circle-stroke-opacity': ['match', ['get', 'kind'], 'ghost', 0.8, 'here', 0.7, 1] };
}

function renderStops(fresh = -1) {
  const ul = $('stops');
  ul.innerHTML = '';
  stops.forEach((s, i) => {
    const li = document.createElement('li');
    li.className = 'stop' + (s && s.done ? ' done' : '');
    li.dataset.i = i;
    const kind = i === 0 ? 'start' : i === stops.length - 1 ? 'end' : 'via';
    // Na Vanaf: de lege bestemming vraagt Waar naartoe?
    const ask = !s && kind === 'end' && !!stops[0];
    // Eén kruisje: de regel weghalen. Een lege regel alleen als er meer dan twee zijn.
    const canRemove = stops.length > 2 || (stops.length > 1 && !!s);
    li.innerHTML = '<span class="grip" aria-label="Verslepen"><i class="ti ti-grip-vertical" aria-hidden="true"></i></span>'
      + `<span class="sdot k-${kind}${s && s.here ? ' here' : ''}" aria-hidden="true"></span>`
      + `<span class="sbox${i === fresh ? ' new' : ''}"><button type="button" class="sfield${!s ? ' empty' : s.here ? ' here' : ''}${ask ? ' to' : ''}"></button>`
      + '<button type="button" class="sbtn" aria-label="Kies op de kaart">' + iconHtml('si-pinmap') + '</button></span>'
      + (canRemove ? '<button type="button" class="sbtn x" aria-label="Regel weghalen"><i class="ti ti-x" aria-hidden="true"></i></button>' : '<span class="xgap"></span>');
    const label = document.createElement('span');
    label.textContent = s ? withoutPostcode(s.name)
      : ask ? 'Waar naartoe?' : kind === 'start' ? 'Vertrekpunt' : kind === 'end' ? 'Bestemming' : 'Tussenstop';
    li.querySelector('.sfield').appendChild(label);
    li.querySelector('.sfield').addEventListener('click', () => { if (!li.dataset.swiped) showText(i, 'overview'); });
    // Een lege regel (Waar naartoe?): de kaart blijft waar hij staat; een ingevulde regel: naar die plek
    li.querySelector('.sbtn').addEventListener('click', () => { ms.keep = !stops[i]; openMapSearch('row', 'overview', i); });
    li.querySelector('.x')?.addEventListener('click', () => removeRow(i));
    makeDraggable(li, li.querySelector('.grip'), list => {
      const order = [...list.children].map(el => stops[+el.dataset.i]);
      const moved = order.some((s2, k) => s2 !== stops[k]);
      stops = order;
      // Een stop die je gehad hebt onder een stop gezet die nog komt: daar wil je nog een keer heen
      const k = stops.indexOf(s);
      if (s && s.done && stops.slice(0, k).some(x => x && !x.done)) { const { done, ...p } = s; stops[k] = p; }
      endAhead();
      renderStops();
      if (moved) { savedPick = null; computePreview(); }
    });
    ul.appendChild(li);
  });
  syncStopBtn();
  syncShare();
}

// Weghalen: elke regel mag weg, zolang er één overblijft. Gaat het vertrekpunt weg, dan wordt
// de volgende regel het vertrekpunt; gaat de bestemming weg, dan de regel ervoor.
function removeRow(i) {
  if (stops.length < 2) return;
  const was = stops[i];
  stops.splice(i, 1);
  endAhead();
  // Het laatste wat je gehad hebt weggehaald: je vertrekt gewoon van je positie
  if (was && was.done && !passed().length && stops.length && !stops[0]?.here) stops.unshift(HERE);
  savedPick = null;
  renderStops();
  computePreview();
}

// De grijze +: een lege regel vóór de bestemming; met alleen een vertrekpunt erachter
function addRow() {
  const at = stops.length > 1 ? stops.length - 1 : stops.length;
  stops.splice(at, 0, null);
  renderStops(at);
  const ul = $('stops');
  ul.scrollTop = ul.querySelector('.stop:nth-child(' + (at + 1) + ')').offsetTop - ul.clientHeight / 2;
}

// Richting omdraaien: alle adressen in omgekeerde volgorde. Een wandelpad of GPX houdt zijn eigen lijn, andersom.
async function flipRoute() {
  const list = filled(), old = savedPick && savedPick.trail && savedPick.sig === sigOf(list, travelMode) && !list.some(s => s.here) ? savedPick.nav : null;
  // Onderweg omdraaien: terug langs wat je gehad hebt, naar het begin
  if (passed().length) stops = stops.map(s => { if (!s || s.here) return s; const { done, ...p } = s; return done ? p : { ...p, done: true }; });
  stops.reverse();
  endAhead();
  savedPick = null;
  renderStops();
  if (!old) { computePreview(); return; }
  const seq = ++previewSeq, mode = travelMode, n = old.shape.length - 1, back = list.map(place).reverse();
  previewNav = null;
  $('qok').disabled = true;
  $('psum').textContent = 'Route berekenen…';
  // "Begin" en "Eind" wisselen mee; bij een rondje blijven ze staan
  const a = back[0], z = back.at(-1);
  if (/^Eind \(terug/.test(a.name)) [a.name, z.name] = [z.name, a.name];
  else { a.name = a.name.replace(/^Eind(?= ·|$)/, 'Begin'); z.name = z.name.replace(/^Begin(?= ·|$)/, 'Eind'); }
  const pts = [0, ...old.legs.map(l => l.endIdx)].reverse().map((i, k) => ({ i: n - i, name: back[k].name }));
  const title = (loadSaved().find(x => savedSig(x) === sigOf(list, mode)) || {}).label || (old.maneuvers[0].street_names || [])[0] || 'GPX';
  const line = old.shape.slice().reverse();
  const got = old.gpx == null ? trailNav(line, pts, title) : await gpxNav(line, pts, title, mode);
  if (seq !== previewSeq) return;
  stops = got.stops.map(place);
  savedPick = { nav: got.nav, sig: sigOf(stops, mode), trail: true };
  renderStops();
  computePreview();
}

function showOverview(note) {
  foundBack = null;
  showPane('overview');
  if (!stops.length) stops.push(null);
  renderStops();
  computePreview(note);
  nameStops();
}
// Plekken zonder naam, bijvoorbeeld uit een gedeelde route met alleen coordinaten: het adres erbij, anders staan er onderweg alleen
// cijfers (Rik, 2 jan). Een voor een. De lopende route gebruikt dezelfde plek, dus die krijgt de naam ook
let namingStops = false;
async function nameStops() {
  if (namingStops || savedPick || !navigator.onLine) return;
  namingStops = true;
  for (const p of stops.filter(s => s && !s.here && s.lat != null && !s.naming && s.name === coordText(s))) {
    const old = p.name, name = await placeName(p.lat, p.lon, 200);
    if (p.name !== old || name === old) continue;
    p.name = name;
    if (planning() && stops.includes(p)) renderStops();
  }
  namingStops = false;
}

// Geschat brandstofverbruik (liter): per stuk route de gemiddelde snelheid, met het
// zuinigste punt rond 75 km/u, plus wat extra voor optrekken na elke afslag
const STOP_TYPES = new Set([9, 10, 11, 12, 13, 14, 15, 16, 26]);
function fuel(nav) {
  let l = 0;
  for (const m of nav.maneuvers) {
    const km = m.length || 0;
    const v = m.time ? km / (m.time / 3600) : 50;
    l += km * (4.7 + 0.00055 * (v - 75) ** 2) / 100;
    if (STOP_TYPES.has(m.type)) l += 0.012;
  }
  return l;
}

// Plek voor het tijdlabel: zo ver mogelijk van de andere routes, maar niet op een ander label of op een stip (vertrek, tussenstop, bestemming)
function labelPoint(route, others, taken) {
  const step = r => Math.max(1, Math.floor(r.shape.length / 80));
  const pts = others.flatMap(r => r.shape.filter((_, i) => i % step(r) === 0));
  const cands = route.shape.filter((_, i) => i % step(route) === 0)
    .map(p => ({ p, d: pts.reduce((min, q) => Math.min(min, dist(p, q)), Infinity), px: map.project(p) }))
    .sort((a, b) => b.d - a.d);
  // Helemaal binnen het stuk kaart boven de planner (een label met percentage is zo'n 130 px breed)
  const pad = planPadding(), w = map.getContainer().clientWidth, h = map.getContainer().clientHeight;
  const inside = cands.filter(c => c.px.x > 72 && c.px.x < w - 72 && c.px.y > pad.top && c.px.y < h - pad.bottom + 30);
  const pool = inside.length ? inside : cands;
  const free = pool.filter(c => !taken.some(t => Math.abs(t.x - c.px.x) < 130 && Math.abs(t.y - c.px.y) < 28));
  const dots = [route, ...others].flatMap(r => [r.shape[0], ...(r.legs || []).map(l => r.shape[l.endIdx]), r.shape.at(-1)]).filter(Boolean).map(q => map.project(q));
  const clear = free.find(c => !dots.some(t => Math.abs(t.x - c.px.x) < 62 && Math.abs(t.y - c.px.y) < 28));
  return (clear || free[0] || pool[0]).p;
}

let previewTags = [];
// Geannuleerd of opnieuw beginnen: geen oude route meer in het overzicht of op de zoekkaart
function forgetPreview() {
  mooiBusy('');
  previewSeq++;
  previewNav = null;
  previewData = null;
  previewTags.forEach(t => t.remove());
  previewTags = [];
  hideParkChip();
  for (const id of ['proute', 'palts', 'pends']) if (map.getSource(id)) map.getSource(id).setData(EMPTY_FC);
}
function drawAltTags() {
  previewTags.forEach(t => t.remove());
  previewTags = [];
  const { routes, sel } = previewData;
  if (!routes || routes.length < 2) return;
  const fuels = routes.map(fuel);
  const auto = travelMode === 'auto';
  const fast = routes.reduce((a, r, i) => (withJams(r) < withJams(routes[a]) ? i : a), 0);
  const eco = fuels.indexOf(Math.min(...fuels));
  // Onder de 1% met één decimaal, zodat er nooit 0% staat
  const pctText = v => (v < 1 ? dec(v.toFixed(1)) : String(Math.round(v)));
  routes.forEach((r, i) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'alttag plantag' + (i === sel ? ' sel' : '');
    // Auto: de snelste een groen blaadje als hij ook de zuinigste is; elke andere route een blaadje
    // met hoeveel procent zuiniger (groen) of minder zuinig (oranje) dan de snelste
    let leaf = '';
    if (auto && i === fast) leaf = i === eco ? '<i class="ti ti-leaf" aria-label="Snelst en zuinigst"></i>' : '';
    else if (auto) {
      const d = (1 - fuels[i] / fuels[fast]) * 100, t = pctText(Math.abs(d));
      leaf = d >= 0 ? `<span class="ecopct">${t}%</span><i class="ti ti-leaf" aria-label="${t}% zuiniger dan de snelste"></i>`
        : `<span class="ecopct worse">−${t}%</span><i class="ti ti-leaf worse" aria-label="${t}% minder zuinig dan de snelste"></i>`;
    }
    // Fiets en lopen: een vogeltje bij de mooie route (zie mooiRoute)
    if (r.mooi) leaf = iconHtml('mi-bird').replace('aria-hidden="true"', 'aria-label="Mooie route" role="img"');
    el.innerHTML = leaf + fmtDuration(r.time + jamSec(jamsOf(r), 0, Infinity));
    el.addEventListener('click', e => { e.stopPropagation(); selectAlt(i); });
    shield(el);
    const at = labelPoint(r, routes.filter(o => o !== r), previewTags.map(t => map.project(t.getLngLat())));
    previewTags.push(new maplibregl.Marker({ element: el }).setLngLat(at).addTo(map));
  });
}

// De routes van de planner op de hoofdkaart: gekozen route blauw, de andere grijs, met begin, tussenstops en eind
const PLAN_LAYERS = ['palts-casing', 'palts-line', 'proute-casing', 'proute-line', 'pends'];
const PLAN_WIDTHS = { 'palts-casing': 9, 'palts-line': 5.5, 'proute-casing': 11, 'proute-line': 7 };
function addPlanLayers(m) {
  const dark = mapDark();
  const line = (id, src, color, w) => m.addLayer({ id, type: 'line', source: src, layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: { 'line-color': color, 'line-width': w } });
  m.addSource('palts', { type: 'geojson', data: EMPTY_FC });
  m.addSource('proute', { type: 'geojson', data: EMPTY_FC });
  line('palts-casing', 'palts', dark ? DARK_BG : '#ffffff', 9);
  // i -1: het stuk dat je al gereden hebt (zie drawPreview); donker iets lichter, anders valt het weg tussen de wegen
  line('palts-line', 'palts', dark ? ['case', ['==', ['get', 'i'], -1], '#8E8E93', '#5A6270'] : '#A9B4C2', 5.5);
  // Tijdens een route iets gewijzigd: de lopende route gestippeld eronder, zodat je het verschil ziet
  m.addLayer({ id: 'pold-line', type: 'line', source: 'route', layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: { 'line-color': dark ? '#3D8BFF' : '#1F6FE0', 'line-opacity': 0.6, 'line-width': 4, 'line-dasharray': [0.6, 2] } });
  addOvLayers(m);
  line('proute-casing', 'proute', dark ? DARK_BG : '#ffffff', 11);
  line('proute-line', 'proute', dark ? '#3D8BFF' : '#1F6FE0', 7);
}
function addPlanEnds(m) {
  m.addSource('pends', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'pends', type: 'circle', source: 'pends', layout: { visibility: 'none' },
    paint: { ...endsPaint(mapDark(), 9, 9, 7, 3.5), 'circle-pitch-alignment': 'map', 'circle-pitch-scale': 'viewport' } });
}
// Alleen zichtbaar zolang de planner open is; dan is de lopende route zelf even weg
function syncPlanLayers() {
  const on = planning();
  for (const id of [...PLAN_LAYERS, ...OV_LAYERS]) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  showMainLayers(!on && !msmap);
  syncOldRoute();
  syncWalk();
}
function syncOldRoute() {
  const on = planning() && plan.live && !!state.nav && planDirty();
  if (map.getLayer('pold-line')) map.setLayoutProperty('pold-line', 'visibility', on ? 'visible' : 'none');
}
// Ruimte rond de routes: boven de veilige rand, onder het kaartje met het potlood erboven
function planPadding() {
  const h = map.getContainer().clientHeight;
  const card = $('overview').getBoundingClientRect();
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;height:env(safe-area-inset-top)';
  document.body.appendChild(probe);
  const top = probe.offsetHeight;
  probe.remove();
  return { top: top + 30, bottom: Math.max(120, h - card.top + (ovOn ? 22 : 64)), left: 40, right: 40 };
}

// De stippen die achter een ronde knop of de planner zouden vallen (cam: zoals de kaart dan staat; zonder: zoals hij nu staat)
function hiddenDots(pts, cam) {
  const el = map.getContainer(), w = el.clientWidth, h = el.clientHeight, at = p => maplibregl.MercatorCoordinate.fromLngLat(p), R = 13;
  const mid = cam && at(cam.center), size = cam && 512 * 2 ** cam.zoom;
  const px = p => { if (!cam) return map.project(p); const m = at(p); return { x: w / 2 + (m.x - mid.x) * size, y: h / 2 + (m.y - mid.y) * size }; };
  const boxes = [...document.querySelectorAll('.pfloats .pfl, #mapset, #overview')].map(b => b.getBoundingClientRect()).filter(b => b.width);
  return pts.map(p => px([p.lon, p.lat])).some(q => boxes.some(b => q.x > b.left - R && q.x < b.right + R && q.y > b.top - R && q.y < b.bottom + R));
}
// Alle routes in beeld boven de planner, zo groot mogelijk, maar met elke stip helemaal zichtbaar (Rik, 2 jan):
// valt er een achter een ronde knop, dan blijft de strook rechts of onderaan vrij
function planFit(d) {
  const all = (d.routes || []).flatMap(r => r.shape);
  if (d.ov) all.push(...ovCoords());
  if (d.dots && passed().length) all.push(...d.past, ...d.dots.map(ll));
  if (!all.length) all.push(...(d.coords.length ? d.coords : d.pts.map(p => [p.lon, p.lat])));
  if (!all.length) return false;
  d.fitted = true;
  const b = all.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(all[0], all[0]));
  map.jumpTo({ padding: { top: 0, bottom: 0, left: 0, right: 0 } });
  const look = padding => { const cam = map.cameraForBounds(b, { padding, maxZoom: 16, bearing: 0 }); return { padding, zoom: cam ? cam.zoom : 0, ok: !!cam && !hiddenDots(d.dots || d.pts, cam) }; };
  let best = look(planPadding());
  if (!best.ok) {
    const box = $('overview').querySelector('.pfloats').getBoundingClientRect(), { padding } = best, w = map.getContainer().clientWidth, h = map.getContainer().clientHeight;
    const other = [{ ...padding, right: Math.min(w * 0.4, w - box.left + 16) }, { ...padding, bottom: Math.min(h - padding.top - 60, h - box.top + 16) }].map(look).filter(o => o.ok);
    if (other.length) best = other.sort((x, y) => y.zoom - x.zoom)[0];
  }
  map.fitBounds(b, { padding: best.padding, duration: 700, maxZoom: 16, bearing: 0, pitch: 0 });
  return true;
}
// Wordt de planner daarna hoger (parkeren, een waarschuwing) en schuift hij over een stip, dan past de kaart zich aan.
// Niet als je de kaart zelf hebt verschoven.
let planCheck = 0;
map.on('movestart', e => { if (e.originalEvent && previewData && planning()) previewData.moved = true; });
new ResizeObserver(() => {
  clearTimeout(planCheck);
  planCheck = setTimeout(() => {
    const d = previewData, o = $('overview');
    if (!d || !d.fitted || d.moved || !(d.routes || []).length || !planning() || msmap || trailView || o.hidden || o.classList.contains('peek')) return;
    if (map.isMoving()) { map.once('moveend', () => planRefit(d)); return; }
    planRefit(d);
  }, 200);
}).observe($('overview'));
function planRefit(d) {
  if (previewData !== d || d.moved || !planning() || !hiddenDots(d.dots || d.pts)) return;
  if (planFit(d)) map.once('moveend', () => { if (previewData === d && planning()) { drawAltTags(); drawParkTag(); } });
}

function drawPreview() {
  if (!previewData || !map.getSource('proute')) return;
  const d = previewData, { coords, pts, routes, sel } = d;
  map.getSource('proute').setData(lineFeature(coords));
  // Onderweg: wat je gehad hebt blijft op de kaart, de lijn grijs en de tussenstops met een grijze rand
  const gone = planning() ? passed() : [], line = gone.length ? drivenLine() : null, ahead = pts.filter(p => !p.here);
  d.dots = gone.length ? [...gone, ...ahead] : pts;
  d.past = line || [];
  map.getSource('palts').setData({ type: 'FeatureCollection', features: [...(line ? [{ ...lineFeature(line), properties: { i: -1 } }] : []),
    ...(routes || []).map((r, i) => ({ ...lineFeature(r.shape), properties: { i } })).filter((_, i) => i !== sel)] });
  map.getSource('pends').setData(stopPoints(d.dots, gone.length ? [...gone.map((_, i) => (i ? 'ghost' : 'start')), ...ahead.map((_, i) => (i === ahead.length - 1 ? 'end' : 'via'))]
    : planning() ? rowKinds() : null));
  syncWalk();
  ovDraw();
  if (!planning()) return;
  drawNavJams();
  // Eén keer inzoomen op nieuwe routes; daarna blijft de kaart waar jij hem neerzet
  // Eén punt zonder route (Vanaf, Vertrekpunt): de kaart blijft precies staan
  if (!d.fitted && !(routes || []).length && !coords.length && pts.length === 1) d.fitted = true;
  if (!d.fitted) planFit(d);
  // De labels pas als de kaart stilstaat, anders staan ze op de verkeerde plek
  const tags = () => { if (previewData === d && planning()) { drawAltTags(); drawParkTag(); } };
  if (map.isMoving()) map.once('moveend', tags); else tags();
}

function previewSummary(note, time, d) {
  const n = filled().length - 2;
  time += previewJamLine();
  // Fiets aan de hand: hoeveel je loopt
  const w = travelMode === 'bicycle' && previewNav && previewNav.walk >= 10 ? previewNav.walk : 0;
  $('psum').textContent = (note ? note + ' · ' : '') + `${fmtDuration(time)} · ${fmtDist(d)} · ${MODE_LABEL[travelMode]}`
    + (w ? `, ${fmtDist(w)} lopen` : '')
    + (n > 0 ? ` · ${n} ${n === 1 ? 'tussenstop' : 'tussenstops'}` : '');
  updateParkChip();
}

// Andere route kiezen: tik op het label of op de grijze lijn
function selectAlt(i) {
  const d = previewData;
  if (!d || !d.routes || i === d.sel) return;
  d.sel = i;
  d.coords = d.routes[i].shape;
  previewNav = d.routes[i];
  plan.altPicked = true;
  d.userSel = true;
  drawPreview();
  previewSummary(d.note, previewNav.time, previewNav.total);
  previewWx();
  syncStopBtn();
}

// Tik op een grijze route kiest hem (ruim raken: een lijn is smal)
map.on('click', e => {
  if (!planning() || !map.getLayer('palts-line')) return;
  const { x, y } = e.point;
  const f = map.queryRenderedFeatures([[x - 18, y - 18], [x + 18, y + 18]], { layers: ['palts-line'] })[0];
  if (f && f.properties.i >= 0) { selectAlt(f.properties.i); return; }
  // Een tik op de kaart klapt de planner in (de hele kaart in beeld) en weer uit;
  // niet als de tik een menu van lang drukken sluit
  if (Date.now() < lp.eatUntil || placeMenu || msmap || $('overview').hidden) return;
  // Nog een lege regel (Vanaf: Waar naartoe?): de tik kiest die plek op de kaart, net als het pinnetje,
  // maar de kaart blijft waar hij staat. Ook een tik op een station of luchthaven.
  const row = stops.findIndex(s => !s);
  if (row >= 0 && !$('overview').classList.contains('peek')) {
    const p = snapAt(e.point);
    e.msTap = true;
    ms.keep = true;
    openMapSearch('row', 'overview', row);
    if (msmap) msGoTo(p, e.lngLat);
    return;
  }
  if (e.iconTap) return;
  planPeek(!$('overview').classList.contains('peek'));
});

// Planner ingeklapt: alleen een randje met een greepje, het potlood zweeft erboven
function planPeek(on) {
  const card = $('overview');
  if (card.classList.contains('peek') === on) return;
  if (on) toggleMapMenu(false);
  ovLift();
  card.classList.toggle('peek', on);
}
$('overview').addEventListener('click', e => {
  if (!$('overview').classList.contains('peek') || e.target.closest('.pfloats')) return;
  e.stopPropagation();
  e.preventDefault();
  planPeek(false);
}, true);
// Omlaag vegen klapt hem in, omhoog vegen haalt hem terug
let planY = null;
$('overview').addEventListener('pointerdown', e => { planY = e.target.closest('.stops, .mapmenu, .pfloats, .ovlist.scrolls, .ovrows') ? null : e.clientY; });
$('overview').addEventListener('pointerup', e => {
  if (planY == null) return;
  const dy = e.clientY - planY;
  planY = null;
  if (dy < -20) planPeek(false);
  else if (dy > 30) planPeek(true);
});
$('overview').addEventListener('pointercancel', () => { planY = null; });

// Maar één plek (geen route): de groene knop wordt een blauwe verrekijker
const lookMode = () => stops.length === 1 && !!stops[0] && !stops[0].here;
function syncOk() {
  // OV: een grijze knop naar de stappen van de reis; daar staat de groene (zie ov.js)
  const look = lookMode(), steps = ovOn && !look, b = $('qok');
  b.classList.toggle('okbig', !look && !steps);
  b.classList.toggle('addbig', steps);
  b.classList.toggle('lookbig', look);
  b.innerHTML = iconHtml(look ? 'ti-binoculars' : steps ? 'si-steps' : 'ti-arrow-ramp-right');
  syncStopBtn();
}

// Verrekijker: naar het eerste (of enige) punt op de live kaart, met een pin erop
let lookMarker = null;
let found = null;
function clearLook() {
  if (lookMarker) { lookMarker.remove(); lookMarker = null; }
  if (found) { found = null; syncFound(); }
}
// Het beginscherm met de gevonden plek: naam, en Hier vandaan / Hier naartoe in plaats van het zoekveld
function syncFound() {
  $('found').hidden = !found;
  $('foundshare').hidden = !found;
  $('whererow').hidden = !!found;
  $('fromrow').hidden = !!found || homeStart === false;
  if (found) $('foundname').textContent = withoutPostcode(found.name);
  placeRecenter();
}
// fly: false bij een tik op de kaart (de kaart blijft staan)
function showFound(p, fly = true) {
  setHomeStart(false);
  if (trail && p.name !== trail.name) clearTrail();
  if (p.naming) p.naming.then(() => { delete p.naming; if (found === p) syncFound(); });
  lookPin(p, fly);
  found = p;
  syncFound();
}
function lookAt() {
  const p = resolveStop(filled()[0]);
  if (!p) return;
  saveRecent(place(p));
  closeSearch();
  // Een lopende route (of conceptroute) maakt plaats voor deze plek
  stopRoute(true);
  stopFollowing();
  showFound(cleanPlace(p));
}
function lookPin(p, fly = true) {
  const el = document.createElement('div');
  el.className = 'lookpin';
  el.innerHTML = '<svg viewBox="0 0 36 48" aria-hidden="true"><path d="M18 46.5C18 46.5 34 28.5 34 17A16 16 0 0 0 2 17C2 28.5 18 46.5 18 46.5Z"/><circle cx="18" cy="17" r="6"/></svg>';
  clearLook();
  // Een tik op de pin zelf: het kaartje met de keuzes (in de planner en bij het kiezen op de kaart telt de tik voor de kaart)
  el.addEventListener('click', e => {
    if (!homeIdle() || Date.now() < lp.eatUntil) return;
    e.stopPropagation();
    if (placeMenu) closePlaceMenu(); else openPlaceMenu(p, favAt(p), p);
  });
  lookMarker = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([p.lon, p.lat]).addTo(map);
  // Iets verder uitgezoomd dan de plek zelf, voor wat stad of bergen eromheen (land en provincie blijven zo)
  const z = p.z || 16;
  // Verder weg: langer vliegen, zodat de kaart de tegels onderweg kan laden en je ziet waar je heen gaat
  // (dichtbij 1,6 s, 100 km 3 s, 500 km en verder 4,5 s)
  const km = dist(map.getCenter().toArray(), [p.lon, p.lat]) / 1000;
  if (fly) map.flyTo({ center: [p.lon, p.lat], zoom: z >= 10 ? z - LOOK_OUT : z, bearing: 0, pitch: camPitch(), padding: camPadding(),
    duration: Math.min(4500, 1600 + 900 * Math.log2(1 + km / 50)), curve: 1.3, essential: true });
}

async function computePreview(note) {
  const list = filled();
  $('qok').disabled = true;
  previewNav = null;
  const seq = ++previewSeq;
  mooiBusy('');
  syncStopBtn();
  const pts = list.map(resolveStop);
  // wait: de route komt er zo aan, dan pas inzoomen
  const noRoute = (msg, wait = false) => {
    previewData = { coords: [], pts: pts.filter(Boolean), routes: null, sel: 0, note, fitted: wait };
    drawPreview();
    $('psum').textContent = msg;
    $('pjamrow').hidden = true;
    previewWxSeq++;
    $('pwx').hidden = true;
    hideParkChip();
  };
  syncOk();
  ovClear();
  if (lookMode()) {
    noRoute('Eén plek: bekijk hem op de kaart');
    $('qok').disabled = false;
    return;
  }
  if (list.length < 2) { noRoute(list.length && stops.length === 1 ? 'Vul nog een adres in' : ''); return; }
  if (pts.some(p => !p)) { noRoute('Nog geen GPS-positie voor "Huidige locatie"'); return; }
  if (ovOn) {
    const l = ov.keep || ovLive();
    ov.keep = null;
    noRoute('', true);
    if (l && l.stops.length === stops.length && l.stops.every((s, i) => s === stops[i])) {
      ovRestore(l);
      previewData = { coords: [], pts, routes: null, sel: 0, note, ov: true };
      $('qok').disabled = false;
      ovRender();
      drawPreview();
    } else ovLoad(seq, pts, { note });
    return;
  }
  // Een route langs een wandelpad (Start of Bewaar bij een pad), ongewijzigd: de lijn van het pad zelf,
  // niet opnieuw berekenen (dat zou de kortste weg tussen de punten worden)
  const tp = savedPick && savedPick.trail && savedPick.sig === sigOf(list, travelMode) ? freshNav(savedPick.nav) : null;
  if (tp) {
    previewNav = tp;
    previewData = { coords: tp.shape, pts, routes: [tp], sel: 0, note };
    drawPreview();
    previewSummary(note, tp.time, tp.total);
    $('pjamrow').hidden = true;
    previewWx();
    $('qok').disabled = false;
    return;
  }
  noRoute('Route berekenen…', true);
  // Fiets en lopen: de lijn van de mooie route meteen vragen, tegelijk met de gewone routes; die tonen we niet later
  // dan nodig, de mooie route komt erbij als hij klaar is (zie laterMooi)
  const line = navigator.onLine && mooiOk(pts) ? mooiLine(pts).catch(() => null) : null;
  if (line) mooiBusy('zoek');
  try {
    // Gedownloade route: alleen zonder internet uit de opslag (of als berekenen niet lukt).
    // Met internet gewoon opnieuw, met alternatieven: misschien is er nu een betere.
    const sp = savedPick && savedPick.sig === sigOf(list, travelMode) ? savedPick : null;
    const routes = sp && !navigator.onLine ? [freshNav(sp.nav)]
      : await fetchWithShort(pts).catch(e => { if (sp) return [freshNav(sp.nav)]; throw e; });
    if (seq !== previewSeq) return;
    for (const r of routes) r.legStops = pts.slice(1);
    const fetched = [...routes];
    if (routes.length > 1) routes.splice(0, routes.length, ...shownRoutes(routes));
    previewNav = routes[0];
    previewData = { coords: previewNav.shape, pts, routes, sel: 0, note };
    drawPreview();
    for (const r of routes) r.jams = plan.jams;
    previewSummary(note, previewNav.time, previewNav.total);
    previewWx();
    $('qok').disabled = false;
    previewJams();
    if (line) laterMooi(seq, pts, line, fetched);
    else if (navigator.onLine && mooiFit(pts)) mooiBusy('ver');
  } catch (e) {
    if (seq === previewSeq) { mooiBusy(''); noRoute('Route berekenen lukt niet: ' + e.message); }
  }
}
// Het vogeltje boven het kaartje: 'zoek' zolang de mooie route nog komt, 'niks' als er geen is en 'ver' als de
// rit er te lang voor is (allebei 4 seconden), '' weg
let mooiBusyT = 0;
function mooiBusy(s) {
  clearTimeout(mooiBusyT);
  const el = $('pmooi');
  el.hidden = !s;
  el.classList.toggle('busy', s === 'zoek');
  if (s) el.innerHTML = iconHtml('mi-bird') + `<span>${{ zoek: 'Mooie route zoeken…', niks: 'Geen mooiere route gevonden', ver: travelMode === 'pedestrian' ? 'Alleen tot 20 km' : 'Alleen tot 60 km' }[s]}</span>`;
  if (s && s !== 'zoek') mooiBusyT = setTimeout(() => { el.hidden = true; }, 4000);
}
// De mooie route erbij zodra hij klaar is, zolang je nog naar dezelfde routes kijkt (niet na Start of
// andere stops). Gaat een getoonde route al grotendeels dezelfde weg, dan krijgt die het vogeltje. Anders
// een route erbij; bij drie routes in plaats van de laatste, tenzij je die gekozen hebt. De gekozen route
// blijft gekozen en de kaart blijft staan.
async function laterMooi(seq, pts, line, all) {
  const [m] = await mooiRoute(pts, line, all).catch(() => []);
  const d = previewData;
  if (seq !== previewSeq) return;
  const r = m || all.find(x => x.mooi);
  mooiBusy(r ? '' : 'niks');
  if (!r || !previewNav || !d || !d.routes || !planning()) return;
  r.mooi = true;
  if (!d.routes.includes(r)) {
    r.legStops = pts.slice(1);
    r.jams = plan.jams;
    const cut = d.routes.length >= 3 ? [...d.routes.keys()].reverse().find(i => i !== d.sel && i > 0) : undefined;
    if (cut !== undefined) d.routes.splice(cut, 1, r); else d.routes.push(r);
    d.sel = d.routes.indexOf(previewNav);
  }
  drawPreview();
}

// Naam van een plek: dichtstbijzijnde adres, anders de coördinaten
async function placeName(lat, lon, max = Infinity) {
  try {
    const data = await (await fetch(`${PHOTON.replace('/api/', '/reverse')}?lat=${lat}&lon=${lon}&limit=1`)).json();
    const f = data.features[0];
    if (f && dist([lon, lat], f.geometry.coordinates) < max) {
      const { title, sub } = describe(f.properties);
      return [title, sub].filter(Boolean).join(', ');
    }
  } catch (e) { /* valt terug op coördinaten */ }
  return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

// Een gestarte of afgespeelde route: bij Recent, en onthouden voor de tab Routes
function rememberStart(list, nav) {
  // Onderweg iets gewijzigd: de hele rit, niet alleen wat er nog komt
  if (passed().length) {
    const all = wholeRide(list);
    if (all[0].home) all[0] = { here: true, name: HERE.name, lat: all[0].lat, lon: all[0].lon };
    saveRecent(all[0].here && all.length === 2 ? place(all[1]) : routeEntry(all, travelMode));
    const line = drivenLine() || [], more = line.reduce((m, p, i) => (i ? m + dist(line[i - 1], p) : 0), 0);
    rememberRoute(all, travelMode, { ...nav, total: nav.total + more });
    return;
  }
  saveRecent(list[0].here && list.length === 2 ? place(list[1]) : routeEntry(list, travelMode));
  rememberRoute(nav.legStops ? [resolveStop(list[0]), ...nav.legStops] : list.map(resolveStop), travelMode, nav);
}
function confirmPreview() {
  if (!previewNav) return;
  const list = filled();
  let nav = previewNav;
  previewNav = null;
  const fromHere = list[0].here, ride = wholeRide(list), past = drivenLine();
  // Een ander vertrekpunt, maar je bent al onderweg (Rik, 28 dec: ook dan gewoon live). Niet op de gekozen route maar wel op
  // een andere die in beeld staat: dan die
  let join = fromHere ? null : onRouteAt(nav);
  if (!fromHere && join == null && !nav.trail) {
    const other = ((previewData && previewData.routes) || []).find(x => onRouteAt(x) != null);
    if (other) { nav = other; join = onRouteAt(nav); }
  }
  // Vlak naast de route (parkeerplaats, parallelweg): ook live, meteen met een nieuwe route vanaf waar je bent
  const beside = !fromHere && join == null && !nav.trail;
  if (beside) join = onRouteAt(nav, JOIN_NEAR);
  state.zones = list.flatMap(st => { const r = resolveStop(st), z = r && ZONES.get(zoneKey(r)); return z ? z.shape : []; });
  // Afspelen (simPlay) heeft dit al gedaan, met je echte positie
  if (!sim.on) rememberStart(list, nav);
  setHomeStart(false);
  closeSearch();
  // Eigen vertrekpunt: de route alleen tonen (gestippeld), niet navigeren. Ben je al ergens op die route, dan gewoon live,
  // ook op een bewaard wandelpad (Rik, 28 dec)
  if (nav.trail) nav.padStops = list; else { nav.ride = ride; nav.past = past; }
  if (!fromHere && join == null) {
    showConcept({ nav, stops: list, mode: travelMode, trail: !!nav.trail });
    return;
  }
  clearConcept(true);
  // Een andere dan de snelste route gekozen: punten op zijn eigen stuk vastzetten, zodat herberekenen
  // onderweg (of meteen bij vertrek, net naast de lijn) niet terugvalt op de snelste route
  const pd = previewData;
  if (pd && pd.routes && pd.routes.length > 1 && pd.routes[0] !== nav && !(nav.via && nav.via.length)) pinChoice(nav, pd.routes.filter(r => r !== nav));
  voiceFresh();
  voiceWake();
  voiceLoad();
  // Zelfde bestemming opnieuw berekend: het blauwe beginpunt blijft waar je vertrok
  const dest = list[list.length - 1];
  const same = state.nav && state.dest && state.dest.name === dest.name;
  goLive(nav, dest, same, join);
  if (beside && state.nav === nav) reroute();
}
// Waar je nu op deze route bent (meter vanaf het begin; reach: ook als je er zover naast bent), of null als je er niet op bent. Komt de route twee keer langs
// dezelfde plek: het stuk in je rijrichting, anders het eerste. Bij het eind (de laatste 150 m) niet: dan plan je een
// rit naar waar je al bent
const JOIN_NEAR = 300;
function onRouteAt(nav, reach = 0) {
  const f = state.fix;
  // Sta je stil, dan geeft de telefoon soms een tijdje geen nieuwe positie
  if (!f || Date.now() - state.fixAt > 120000) return null;
  const p = [f.lon, f.lat], max = reach || Math.max(35, Math.min(60, f.acc * 1.5)), hd = state.speedKmh > 5 ? state.heading : null;
  const hits = [];
  for (let i = 0; i < nav.shape.length - 1; i++) {
    const r = projectOnSegment(p, nav.shape[i], nav.shape[i + 1]);
    if (r.d > max || !(nav.cum[i + 1] > nav.cum[i])) continue;
    const turn = hd == null ? 0 : Math.abs((bearing(nav.shape[i], nav.shape[i + 1]) - hd + 540) % 360 - 180);
    const at = nav.cum[i] + dist(nav.shape[i], r.pt);
    if (nav.total - at >= 150) hits.push({ d: r.d + (turn > 60 ? 1000 : 0), at });
  }
  if (!hits.length) return null;
  const near = Math.min(...hits.map(h => h.d));
  return hits.find(h => h.d <= near + 10).at;
}
// De conceptroute op de kaart en je bent er inmiddels op (drie posities achter elkaar): dan gaat hij live. Ook lopend: de grens
// van 5 km/u die hier stond haalt een wandelaar vaak niet
let joinCount = 0;
function conceptJoin() {
  const c = state.concept;
  if (!c || planning()) { joinCount = 0; return; }
  const at = onRouteAt(c.nav);
  joinCount = at == null ? 0 : joinCount + 1;
  if (joinCount < 3) return;
  joinCount = 0;
  if (c.trail) c.nav.padStops = c.stops; else c.nav.ride = [...c.stops];
  clearConcept(true);
  goLive(c.nav, c.stops[c.stops.length - 1], false, at);
}
// De route starten; join: je bent al onderweg op dit punt van de route (stops die je al voorbij bent tellen niet meer)
function goLive(nav, dest, same, join = null) {
  state.navStart = nav.past && nav.past[0] || same && state.navStart || nav.shape[0];
  state.dest = dest;
  state.nav = nav;
  nav.legIdx = 0;
  if (join != null) {
    nav.along = join;
    nav.idx = Math.max(0, nav.cum.findIndex(x => x > join) - 1);
    while (nav.legIdx < nav.legs.length - 1 && join >= nav.legs[nav.legIdx].end - 30) nav.legIdx++;
  }
  // Nieuwe route: de spraak praat weer (uitzetten geldt voor één rit)
  if (!same) voice.muted = false;
  // Een route die je zelf kiest: de stem praat weer (zie reroute)
  state.lost = null;
  state.reroutes = [];
  shownLeg = -1;
  state.lastRouteAt = Date.now();
  if (DEMO) demo.along = 0;
  // Meteen de hele lijn; updateNav knipt het gereden stuk eraf zodra je op de route zit.
  // Anders bleef de kaart leeg als je positie (nog) niet op de nieuwe route lag.
  setRouteLine(nav.shape);
  drawRouteEnds();
  setMode('nav');
  drawNavZone();
  // Vertrek uit een betaald gebied: parkeeractie gestopt?
  if (nav.mode === 'auto' && state.fix && !NAVDEMO) parkAsk(state.fix);
  // Echte navigatie: de live kaart volgt meteen je eigen positie, gekanteld en in de rijrichting
  follow();
  if (state.fix) updateNav([state.fix.lon, state.fix.lat]);
}

// ---------- Zoeken op kaart ----------
// De pin staat vast in het midden; je schuift de kaart eronder. Drie soorten:
// 'build' (vanaf home: punten zetten en verder kiezen), 'edit' (de hele route aanpassen)
// en 'row' (één adresregel kiezen, met de route erbij).
let msmap = null;
const ms = { kind: 'build', back: 'home', row: 0, prefix: [], pts: [], legs: [], action: null, hover: { type: 'free' }, seq: 0, ui: '', pois: null };
const ll = p => [p.lon, p.lat];

// 'pois' (alleen bij 'row'): plekken uit In de buurt, genummerd op de kaart, met hun route
async function openMapSearch(kind, back, row = 0, pois = null) {
  ms.kind = kind;
  ms.pois = pois;
  // Het vertrekpunt van het beginscherm kiezen (Zoek locatie): ✓ gaat terug naar het beginscherm
  ms.startPick = !!ms.nextStartPick;
  ms.nextStartPick = false;
  msMarkers();
  ms.back = back;
  ms.row = row;
  ms.action = null;
  ms.hover = { type: 'free' };
  ms.ui = '';
  ms.seq++;
  ms.prefix = [];
  ms.pts = [];
  ms.legs = [];
  // Een nieuwe route maak je meteen; een bestaande bekijk je eerst (potlood), met + ga je toevoegen
  ms.adding = kind === 'build';
  // front: met de grote + punten vóór het vertrekpunt zetten (de route groeit naar achteren)
  ms.front = false;
  ms.fresh = null;
  ms.snap = null;
  const list = filled();
  if (kind !== 'row') {
    // Nieuwe route of bestaande aanpassen werkt hetzelfde: je eigen positie is het eerste punt.
    // Zonder GPS kan die niet op de kaart; hij blijft dan gewoon vooraan.
    if (list[0] && list[0].here && !state.fix) ms.prefix = [list[0]];
    ms.pts = list.slice(ms.prefix.length).map(resolveStop).filter(Boolean);
    // De berekende route meteen tonen, per etappe; anders etappe voor etappe uitrekenen
    const n = kind === 'edit' && previewData && previewData.routes && previewData.routes[previewData.sel];
    ms.legs = ms.pts.slice(1).map(() => null);
    if (n && n.legs && n.legs.length === ms.legs.length && !ms.prefix.length) {
      let from = 0;
      ms.legs = n.legs.map(l => { const s = n.shape.slice(from, l.endIdx + 1); from = l.endIdx; return s; });
    }
  } else {
    ms.pts = list.map(resolveStop).filter(Boolean);
  }
  showPane('mapsearch');
  // Eén regel kiezen: onderin alleen die regel, met het adres onder de pin; geen vervoer bovenin
  const rowPick = kind === 'row' && !pois;
  $('mapsearch').classList.toggle('rowpick', rowPick);
  // Vervoer kiezen alleen bij het aanpassen van de route (potlood)
  $('mapsearch').classList.toggle('nomode', kind !== 'edit');
  ms.mode0 = modeNow();
  ms.moved = false;
  $('msagain').hidden = true;
  $('msrow').hidden = !rowPick;
  ms.pts0 = ms.pts.length;
  msPin();
  ensureMsMap();
  if (!msmap) return;
  // Waar de kaart begint
  const target = pois ? null : kind === 'row' ? stops[row] && resolveStop(stops[row]) || resolveStop(stops[row - 1] && stopBefore(row)) || hereNow()
    : kind === 'build' ? resolveStop(stops[0]) || hereNow() : null;
  const routeCoords = kind === 'row' && previewData ? previewData.coords : ms.legs.flat();
  // Plekken met kaartjes: zo ingezoomd dat je de vijf dichtstbijzijnde ziet en je eigen positie
  // Eerst inzoomen op de vijf dichtstbijzijnde en het Nabij-punt (bij elke soort, behalve parkeerzones en zoekresultaten)
  const near5 = pois && !['parking', 'search'].includes(pois.cat);
  const o = pois && (pois.list.nearAt || (state.fix && { lon: state.fix.lon, lat: state.fix.lat }));
  const all = near5 ? [...pois.list.slice(0, 5).map(ll), ...(o ? [[o.lon, o.lat]] : [])]
    : pois ? pois.list.map(ll) : [...routeCoords, ...ms.pts.map(ll)];
  // Vanaf het beginscherm blijft de kaart precies staan zoals hij stond
  const keep = ms.keep;
  ms.keep = false;
  if (keep) msTilt(false, msmap.getPitch());
  else msmap.jumpTo({ pitch: 0, bearing: 0 });
  if (keep) { /* niets verschuiven */ }
  // Ruim uitgezoomd: eerst overzicht, inzoomen doe je zelf
  else if (target) msmap.jumpTo({ center: ll(target), zoom: 12.5 });
  else if (all.length) {
    const b = all.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(all[0], all[0]));
    // Tarieflabels zijn breder dan een nummer
    const side = pois && pois.list.some(p => p.rate) ? 60 : 40;
    msmap.fitBounds(b, { padding: { top: pois ? 130 : 90, bottom: 190, left: side, right: side }, duration: 0, maxZoom: 16 });
  } else {
    const c = map.getCenter();
    msmap.jumpTo({ center: c, zoom: 15 });
  }
  if (!keep) msTilt(false);
  // Een plek uit de lijst getikt: de pin er meteen op
  if (pois && pois.focus) msmap.jumpTo({ center: ll(pois.focus), zoom: Math.max(msmap.getZoom(), 15) });
  ms.start = { c: msmap.getCenter(), z: msmap.getZoom() };
  ms.view = { ...ms.start };
  msDraw();
  msMarkers();
  ms.legs.forEach((l, i) => { if (!l) computeLeg(i); });
  if (rowPick) msRowName();
}

// Een plek (POI, plaats, pin) of een punt onder de pin zetten; een tik ernaast is gewoon dat punt
function msGoTo(p, at) {
  ms.snap = p || null;
  ms.snapSub = '';
  msmap.easeTo({ center: p ? ll(p) : at, duration: 350 });
}
// Kiest een tik op de kaart nu een plek? Bij één adresregel, en op de wijzigkaart bij plus of verplaatsen
const msTapPick = () => !!msmap && !ms.pois && (ms.kind === 'row' ? !ms.action
  : ms.action ? ms.action.type !== 'remove' : ms.adding);
// Staat de pin nog op de gekozen plek?
function msSnapped() {
  if (!ms.snap) return null;
  const q = msmap.project(ll(ms.snap)), cv = msmap.getCanvas();
  if (Math.hypot(q.x - cv.clientWidth / 2, q.y - cv.clientHeight / 2) < 3) return ms.snap;
  ms.snap = null;
  return null;
}
// Naam onder de pin: vet de plek of straat, klein de plaats
function msRowShow(title, sub) {
  $('msrowtxt').textContent = title;
  $('msrowsub').textContent = sub || '';
  $('msrowsub').hidden = !sub;
}
// Het kaartje onderin. Getikt op een POI of plaatsnaam: meteen, met die naam. Geschoven of
// ernaast getikt: pas als de kaart 2 s stilstaat het adres (✓ kan ook meteen).
let msRowSeq = 0, msRowTimer = 0;
function msRowName() {
  clearTimeout(msRowTimer);
  const seq = ++msRowSeq;
  const snap = msSnapped();
  $('msrow').classList.toggle('wait', !snap);
  if (snap) msRowShow(snap.name, ms.snapSub);
  msRowTimer = setTimeout(async () => {
    if (!msmap || $('msrow').hidden) return;
    const c = msmap.getCenter();
    const [title, ...rest] = withoutPostcode(await placeName(c.lat, c.lng)).split(', ');
    if (seq !== msRowSeq || !msmap) return;
    // Bij een gekozen plek: alleen de plaats eronder (niet de straat ernaast)
    if (snap) {
      const sub = rest[rest.length - 1] || '';
      ms.snapSub = sub && sub !== snap.name ? sub : '';
      msRowShow(snap.name, ms.snapSub);
    } else msRowShow(title, rest.join(', '));
    $('msrow').classList.remove('wait');
  }, snap ? 0 : 2000);
}
map.on('movestart', () => { if (msmap && !$('msrow').hidden) { clearTimeout(msRowTimer); msRowSeq++; $('msrow').classList.add('wait'); } });
map.on('moveend', () => { if (msmap && !$('msrow').hidden) msRowName(); });

// Zoeken op de kaart gebruikt de hoofdkaart zelf: die verhuist zolang naar het zoekscherm.
// Geen tweede kaart die moet laden (geen flits) en geen extra geheugen.
const MAIN_LAYERS = ['route-casing', 'route-line', 'route-ends', 'concept-line', 'concept-ends', 'pzone-fill', 'pzone-line'];
function showMainLayers(on) {
  for (const id of MAIN_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
}
const MS_LAYERS = ['mszone-fill', 'mszone-line', 'old-line', 'ms-casing', 'ms-line', 'guide', 'pts'];
const MS_SOURCES = ['mszone', 'old', 'msroute', 'guide', 'pts'];

function ensureMsMap() {
  if (msmap) return;
  // Een lopende kaartbeweging eerst stoppen, anders verspringt het beeld. Vloog de kaart
  // net terug naar je positie, dan meteen naar waar hij heen ging.
  map.stop();
  if (state.following && state.fix && Date.now() < (state.easeUntil || 0)) {
    map.jumpTo({ center: [state.fix.lon, state.fix.lat], zoom: state.zoom, bearing: camBearing(),
      pitch: camPitch(), padding: camPadding() });
  }
  // Hoe de kaart stond, om hem zo terug te zetten
  ms.saved = { cam: { center: map.getCenter(), zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing(), padding: map.getPadding() },
    following: state.following, maxPitch: map.getMaxPitch() };
  msmap = map;
  // De pin staat midden in beeld: zonder de ruimte boven die je eigen positie lager zet,
  // maar met hetzelfde beeld
  const el = map.getContainer();
  const mid = map.unproject([el.clientWidth / 2, el.clientHeight / 2]);
  $('msmap').appendChild(el);
  map.resize();
  map.jumpTo({ center: mid, padding: { top: 0, bottom: 0, left: 0, right: 0 } });
  showCar();
  showMainLayers(false);
  if (map.style && map.style._loaded && !map.getSource('pts')) addMsLayers(map);
  if (!ms.moveHook) {
    ms.moveHook = true;
    let raf = 0;
    map.on('move', () => { if (msmap && !raf) raf = requestAnimationFrame(() => { raf = 0; if (msmap) msMove(); }); });
  }
}

// Terug naar het beginscherm. stay: blijft de kaart waar je hem hebt neergezet
// (alleen als je hem verschoven hebt); anders staat hij weer zoals voor het zoeken.
function leaveMsMap(stay) {
  if (!msmap) return;
  const sv = ms.saved;
  ms.pois = null;
  msMarkers();
  (ms.dots || []).forEach(m => m.remove());
  ms.dots = null;
  for (const id of MS_LAYERS) if (map.getLayer(id)) map.removeLayer(id);
  for (const id of MS_SOURCES) if (map.getSource(id)) map.removeSource(id);
  map.setMaxPitch(sv.maxPitch);
  msmap = null;
  // Terug in de planner: daar blijft de lopende route verborgen
  syncPlanLayers();
  $('mapsearch').classList.remove('over');
  document.body.insertBefore(map.getContainer(), document.body.firstChild);
  map.resize();
  const moved = ms.start && (Math.abs(map.getZoom() - ms.start.z) > 0.05 || dist(map.getCenter().toArray(), ms.start.c.toArray()) > 10);
  if (stay && moved) {
    state.following = true;   // zodat stopFollowing het pijltje op de kaart zet
    stopFollowing();
    return;
  }
  map.jumpTo(sv.cam);
  if (sv.following) {
    state.following = true;
    $('recenter').hidden = true;
    showCar();
  } else {
    state.following = true;
    stopFollowing();
  }
}

// Kantelen kan alleen in 3D: twee vingers samen omhoog of omlaag. De kaart opent altijd
// plat (en met het noorden boven, behalve vanaf het beginscherm: daar blijft hij zoals hij stond).
// Draaien kan altijd; het kompas zet het noorden weer boven.
function msTilt(animate, keep) {
  if (!msmap) return;
  msmap.setMaxPitch(mapKind === 'terrain' ? 70 : Math.min(70, keep || 0));
}

function addMsLayers(m) {
  const dark = mapDark();
  m.addSource('old', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'old-line', type: 'line', source: 'old', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': dark ? '#5A6270' : '#A9B4C2', 'line-width': 6 } });
  // Parkeerzones uit In de buurt → Park: de vlakken onder de nummers
  m.addSource('mszone', { type: 'geojson', data: EMPTY_FC });
  // De zone onder de pin licht op
  const hl = (on, off) => ['case', ['boolean', ['feature-state', 'hl'], false], on, off];
  m.addLayer({ id: 'mszone-fill', type: 'fill', source: 'mszone', paint: { 'fill-color': dark ? '#3D8BFF' : '#1F6FE0', 'fill-opacity': hl(0.36, 0.12) } });
  m.addLayer({ id: 'mszone-line', type: 'line', source: 'mszone', paint: { 'line-color': dark ? '#3D8BFF' : '#1F6FE0', 'line-width': hl(3, 1.4), 'line-opacity': hl(1, 0.7) } });
  m.addSource('msroute', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'ms-casing', type: 'line', source: 'msroute',
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': dark ? DARK_BG : '#ffffff', 'line-width': 10 } });
  m.addLayer({ id: 'ms-line', type: 'line', source: 'msroute',
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': dark ? '#3D8BFF' : '#1F6FE0', 'line-width': 6 } });
  m.addSource('guide', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'guide', type: 'line', source: 'guide', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': dark ? '#f2f2f7' : '#1c1c1e', 'line-width': 2.2, 'line-dasharray': [3, 2.5], 'line-opacity': 0.75 } });
  m.addSource('pts', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'pts', type: 'circle', source: 'pts', paint: { ...endsPaint(dark, 8, 8, 7, 3.5), 'circle-pitch-alignment': 'map', 'circle-pitch-scale': 'viewport' } });
  scaleLines(m, { 'ms-casing': 10, 'ms-line': 6, 'old-line': 6, guide: 2.2 });
}

// Tekent de route, de punten en (tijdens een wijziging) de oude stukken in grijs
function msDraw() {
  if (!msmap || !msmap.getSource('pts')) return;
  const a = ms.action;
  const oldLegs = new Set();
  if (a && a.type === 'insert') oldLegs.add(a.i);
  if (a && a.type === 'move') { oldLegs.add(a.i - 1); oldLegs.add(a.i); }
  let solid;
  // Plekken uit In de buurt: de hele route uit het overzicht, niet alleen het stuk waarlangs gezocht is
  const whole = previewData && previewData.coords.length ? previewData.coords : null;
  if (ms.kind === 'row' && whole) solid = [lineFeature(whole)];
  else if (ms.pois && ms.pois.route) solid = [lineFeature(ms.pois.route)];
  else if (ms.kind === 'row') solid = [];
  else solid = ms.legs.map((l, i) => (l && !oldLegs.has(i) ? lineFeature(l) : null)).filter(Boolean);
  msmap.getSource('msroute').setData({ type: 'FeatureCollection', features: solid });
  // id = plek in de lijst, zodat de zone onder de pin kan oplichten
  msmap.removeFeatureState({ source: 'mszone' });
  const zones = ms.pois ? ms.pois.list.map((p, i) => [p, i]).filter(([p]) => p.zone && p.zone.shape.length) : [];
  msmap.getSource('mszone').setData({ type: 'FeatureCollection', features: zones.map(([p, i]) => ({ type: 'Feature', id: i, properties: {},
    geometry: { type: 'MultiPolygon', coordinates: p.zone.shape.map(r => [[...r, r[0]]]) } })) });
  ms.hl = null;
  msmap.getSource('old').setData({ type: 'FeatureCollection',
    features: [...oldLegs].filter(i => ms.legs[i]).map(i => lineFeature(ms.legs[i])) });
  const fc = stopPoints(ms.pts, ms.kind === 'row' ? rowKinds() : null);
  if (a && a.type === 'move') fc.features[a.i].properties.kind = 'ghost';
  // De plek waarvandaan je kiest (Nabij vanaf het beginscherm) is nog niks: grijs
  const f0 = ms.kind === 'row' && ms.startPick && fc.features[ms.row];
  if (f0 && !(ms.pts[ms.row] || {}).here) f0.properties.kind = 'look';
  // Je eigen positie altijd als blauwe stip, ook als die (nog) geen adresregel is
  const me = hereNow();
  if (me) fc.features.push(pointFeature(ll(me), 'here'));
  // Met plekken op de kaart (HTML) moeten de bolletjes daarboven: dan ook als HTML
  (ms.dots || []).forEach(m => m.remove());
  // Je eigen positie altijd als HTML: een glazen bolletje (dat kan de kaartlaag niet)
  const html = f => ms.pois || f.properties.kind === 'here';
  ms.dots = fc.features.filter(html).map(f => {
    const el = document.createElement('div');
    el.className = 'msdot k-' + f.properties.kind;
    return new maplibregl.Marker({ element: el }).setLngLat(f.geometry.coordinates).addTo(msmap);
  });
  // Om je positie het ademende kringetje van de GPS-nauwkeurigheid, net als op de gewone kaart
  ms.acc = null;
  if (me) {
    // In een hoesje: MapLibre zet de plek met transform op het element zelf, het ademen zit op het kringetje
    const wrap = document.createElement('div');
    wrap.className = 'msaccwrap';
    wrap.innerHTML = '<div class="msacc"></div>';
    ms.acc = wrap.firstElementChild;
    sizeAcc(ms.acc, msmap);
    ms.dots.push(new maplibregl.Marker({ element: wrap }).setLngLat(ll(me)).addTo(msmap));
    if (!msmap.accZoom) { msmap.accZoom = true; msmap.on('zoom', () => { if (msmap && ms.acc) sizeAcc(ms.acc, msmap); }); }
  }
  msmap.getSource('pts').setData({ type: 'FeatureCollection', features: fc.features.filter(f => !html(f)) });
  msMove(true);
}

// Waar staat de pin: op een punt, op de route, of vrij. Daarbij hoort het actiekaartje.
function msHover() {
  const cv = msmap.getCanvas();
  const c = { x: cv.clientWidth / 2, y: cv.clientHeight / 2 };
  // Plekken uit In de buurt: staat de pin erop, dan kies je die plek
  if (ms.pois && !ms.action) {
    let best = null;
    ms.pois.list.forEach((p, i) => {
      const q = msmap.project(ll(p));
      const d = Math.hypot(q.x - c.x, q.y - c.y);
      if (d < 24 && (!best || d < best.d)) best = { type: 'poi', i, d };
    });
    if (best) return best;
    // Pin binnen een parkeerzone: die zone is gekozen (de best passende als ze overlappen)
    const at = msmap.getCenter().toArray();
    const i = ms.pois.list.findIndex(p => p.zone && p.zone.shape.some(r => inRing(at, r)));
    if (i >= 0) return { type: 'poi', i, d: 0 };
  }
  if (ms.kind === 'row' || ms.action) return { type: 'free' };
  // Net een punt neergezet: pas wijzigen als je er weggeweest bent en terugkomt
  if (ms.fresh) {
    const q = msmap.project(ll(ms.fresh));
    if (ms.pts.includes(ms.fresh) && Math.hypot(q.x - c.x, q.y - c.y) < 24) return { type: 'free' };
    ms.fresh = null;
  }
  let best = null;
  ms.pts.forEach((p, i) => {
    // Alleen je eigen positie, nog zonder route: daar valt niets te wijzigen
    if (ms.pts.length === 1 && p.here) return;
    const q = msmap.project(ll(p));
    const d = Math.hypot(q.x - c.x, q.y - c.y);
    if (d < 24 && (!best || d < best.d)) best = { type: 'wp', i, d };
  });
  if (best) return best;
  ms.legs.forEach((l, i) => {
    const line = l || [ll(ms.pts[i]), ll(ms.pts[i + 1])];
    const step = Math.max(1, Math.ceil(line.length / 400));
    let prev = msmap.project(line[0]);
    for (let k = step; k < line.length + step - 1; k += step) {
      const q = msmap.project(line[Math.min(k, line.length - 1)]);
      const dx = q.x - prev.x, dy = q.y - prev.y, len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((c.x - prev.x) * dx + (c.y - prev.y) * dy) / len2)) : 0;
      const d = Math.hypot(prev.x + t * dx - c.x, prev.y + t * dy - c.y);
      if (d < 16 && (!best || d < best.d)) best = { type: 'seg', i, d };
      prev = q;
    }
  });
  return best || { type: 'free' };
}

// Het punt of de plek op de lijn onder een tik (ruim: een vinger is groter dan de lijn); anders null
function msRouteAt(pt) {
  let best = null;
  ms.pts.forEach(p => {
    if (ms.pts.length === 1 && p.here) return;
    const q = msmap.project(ll(p)), d = Math.hypot(q.x - pt.x, q.y - pt.y);
    if (d < 28 && (!best || d < best.d)) best = { d, at: ll(p) };
  });
  if (best) return best.at;
  ms.legs.forEach((l, i) => {
    const line = l || [ll(ms.pts[i]), ll(ms.pts[i + 1])];
    const step = Math.max(1, Math.ceil(line.length / 400));
    let a = line[0], prev = msmap.project(a);
    for (let k = step; k < line.length + step - 1; k += step) {
      const b = line[Math.min(k, line.length - 1)], q = msmap.project(b);
      const dx = q.x - prev.x, dy = q.y - prev.y, len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((pt.x - prev.x) * dx + (pt.y - prev.y) * dy) / len2)) : 0;
      const d = Math.hypot(prev.x + t * dx - pt.x, prev.y + t * dy - pt.y);
      if (d < 22 && (!best || d < best.d)) best = { d, at: msmap.unproject([prev.x + t * dx, prev.y + t * dy]).toArray() };
      a = b; prev = q;
    }
  });
  return best && best.at;
}

function msMove(force) {
  if (!msmap || !msmap.getSource('guide')) return;
  ms.hover = msHover();
  const c = msmap.getCenter().toArray();
  const a = ms.action, P = ms.pts;
  let guide = [];
  if (a && a.type === 'insert') guide = [[ll(P[a.i]), c, ll(P[a.i + 1])]];
  else if (a && a.type === 'move') guide = [[P[a.i - 1] && ll(P[a.i - 1]), c, P[a.i + 1] && ll(P[a.i + 1])].filter(Boolean)];
  // Toevoegen: hulplijn vanaf het laatste punt van de route, zonder punten vanaf je telefoon
  else if (!a && ms.adding && ms.kind !== 'row' && ms.hover.type === 'free') {
    const from = P.length ? ll(P[ms.front ? 0 : P.length - 1]) : hereNow() && ll(hereNow());
    if (from) guide = [[from, c]];
  }
  // Eén adresregel wijzigen: hulplijn van de regel ervoor, via de pin, naar de regel erna
  else if (!a && ms.kind === 'row' && !ms.pois) {
    const prev = resolveStop(stops[ms.row - 1] && stopBefore(ms.row)), next = resolveStop(stops[ms.row + 1]);
    guide = [[prev && ll(prev), c, next && ll(next)].filter(Boolean)];
  }
  // Terug bij het vertrekpunt: de hulplijn blijft, ✓ maakt er een rondje van
  else if (!a && roundTrip()) guide = [[ll(P[ms.front ? 0 : P.length - 1]), ll(P[ms.front ? P.length - 1 : 0])]];
  // Etappes die nog berekend worden: een rechte hulplijn
  if (ms.kind !== 'row') ms.legs.forEach((l, i) => { if (!l) guide.push([ll(P[i]), ll(P[i + 1])]); });
  msmap.getSource('guide').setData({ type: 'FeatureCollection', features: guide.filter(g => g.length > 1).map(lineFeature) });
  msUi(force);
}

const actBtn = (cls, icon, label, fn) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'roundbtn ' + cls;
  b.setAttribute('aria-label', label);
  b.innerHTML = `<i class="ti ${icon}" aria-hidden="true"></i>`;
  b.addEventListener('click', e => { e.stopPropagation(); fn(); });
  return b;
};
const ACT_TEXT = { insert: ['ti-plus', 'Punt'], move: ['ti-arrows-move', 'Verplaats'] };

// ---------- Winkels: openingstijden, telefoon, website en kenmerken ----------
// Uit OpenStreetMap via Nominatim (extratags), pas als de pin op een winkel staat: één aanvraag per winkel,
// en onthouden. Zonder naam (of als Nominatim niets vindt) blijft het bij naam, soort en afstand.
const shopInfoMemo = new Map();
// Het adres van een plek: uit hetzelfde antwoord als de gegevens hierboven, anders het adres op die plek
const shopAddrMemo = new Map();
const shopAddrBusy = new Map();
let shopAddrQueue = Promise.resolve();
// Het hele antwoord (straat, plaats, postcode, land); een voor een, en elke plek maar een keer
function addressOf(p) {
  const key = p.lat.toFixed(5) + '|' + p.lon.toFixed(5);
  if (shopAddrMemo.has(key)) return Promise.resolve(shopAddrMemo.get(key));
  if (shopAddrBusy.has(key)) return shopAddrBusy.get(key);
  const job = shopAddrQueue.then(async () => {
    const wait = nominatimAt + 1100 - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    nominatimAt = Date.now();
    const q = new URLSearchParams({ lat: p.lat, lon: p.lon, format: 'jsonv2', zoom: '18', addressdetails: '1', 'accept-language': LANG });
    const a = (await (await fetch(`https://nominatim.openstreetmap.org/reverse?${q}`, { signal: AbortSignal.timeout(8000) })).json()).address || null;
    shopAddrMemo.set(key, a);
    return a;
  }).catch(() => null).finally(() => shopAddrBusy.delete(key));
  shopAddrBusy.set(key, job);
  shopAddrQueue = job;
  return job;
}
const addrStreet = a => [a.road || a.pedestrian || a.footway || a.square, a.house_number].filter(Boolean).join(' ');
const addrTown = a => a.city || a.town || a.village || a.municipality || '';
async function placeAddress(p) {
  await shopInfo(p);
  const a = await addressOf(p);
  return a ? [addrStreet(a), addrTown(a)].filter(Boolean).join(', ') : '';
}
function shopInfo(p) {
  const key = p.lat.toFixed(5) + '|' + p.lon.toFixed(5);
  if (!p.named) return Promise.resolve(null);
  if (!shopInfoMemo.has(key)) shopInfoMemo.set(key, (async () => {
    const wait = nominatimAt + 1100 - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    nominatimAt = Date.now();
    const q = new URLSearchParams({ q: p.find || p.title, format: 'jsonv2', extratags: '1', addressdetails: '1', bounded: '1', limit: '5',
      viewbox: [p.lon - 0.0015, p.lat + 0.001, p.lon + 0.0015, p.lat - 0.001].map(v => v.toFixed(5)).join(',') });
    const list = await (await fetch(`https://nominatim.openstreetmap.org/search?${q}`)).json();
    // De dichtstbijzijnde met deze naam
    const best = list.map(r => ({ r, d: dist([+r.lon, +r.lat], ll(p)) })).sort((a, b) => a.d - b.d)[0];
    if (best && best.d < 120) shopAddrMemo.set(key, best.r.address || null);
    return best && best.d < 120 ? best.r.extratags || {} : null;
  })().catch(() => { shopInfoMemo.delete(key); return null; }));
  return shopInfoMemo.get(key);
}

// Openingstijden (OSM-notatie) per weekdag, ma = 0: [[van, tot] in minuten], [] = gesloten, null = onbekend.
// De gewone vormen: 'Mo-Sa 09:00-21:00; Su 10:00-21:00', 'Tu-Fr 10:00-18:00, Sa 10:00-17:00', '08:00-17:00',
// '24/7', 'Su off'. Een latere regel gaat voor. Regels met maanden, feestdagen of 'Su[1]' tellen niet mee.
const OH_DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
function parseHours(oh) {
  if (!oh) return null;
  const week = Array(7).fill(null);
  if (oh.trim() === '24/7') return week.map(() => [[0, 1440]]);
  const rules = oh.split(';').flatMap(r => r.split(/(?<=\d),\s*(?=(?:Mo|Tu|We|Th|Fr|Sa|Su)\b)/)).map(r => r.trim()).filter(Boolean);
  let any = false, skipped = false;
  for (const r of rules) {
    const m = r.match(/^((?:(?:Mo|Tu|We|Th|Fr|Sa|Su)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?,?)+)?\s*(.*)$/);
    if (!m) { skipped = true; continue; }
    const [, dayPart, rest] = m;
    const days = [];
    if (!dayPart) days.push(0, 1, 2, 3, 4, 5, 6);
    else for (const d of dayPart.split(',').filter(Boolean)) {
      const [a, b] = d.split('-').map(x => OH_DAYS.indexOf(x));
      for (let i = a; ; i = (i + 1) % 7) { days.push(i); if (b < 0 || b === undefined || i === b) break; }
    }
    let times;
    if (/^(off|closed)$/i.test(rest)) times = [];
    else {
      const ranges = rest.split(',').map(t => t.trim().match(/^(\d\d):(\d\d)-(\d\d):(\d\d)$/));
      if (!ranges.length || ranges.some(x => !x)) { skipped = true; continue; }
      times = ranges.map(([, h1, m1, h2, m2]) => [h1 * 60 + +m1, (h2 * 60 + +m2) || 1440]);
    }
    for (const d of days) week[d] = times;
    any = true;
  }
  // Alles gelezen: dagen die nergens genoemd worden zijn dicht
  return !any ? null : skipped ? week : week.map(t => t || []);
}
const ohTime = m => String(Math.floor(m / 60) % 24).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const ohDay = t => (t == null ? '' : !t.length ? 'Gesloten' : t[0][0] === 0 && t[0][1] === 1440 ? 'Hele dag'
  : t.map(([a, b]) => ohTime(a) + '–' + ohTime(b)).join(', '));
// Dagnamen in de taal van de app, maandag eerst (1 januari 2024 was een maandag)
const dayNames = style => Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(LOCALE, { weekday: style }).replace(/\.$/, ''));
// Kort hooguit 3 letters (Portugees geeft anders "segunda")
const OH_NL = dayNames('long'), DAY_SHORT = dayNames('short').map(d => (d.length > 4 ? d.slice(0, 3) : d));
// 9:00, 10:30 (zonder voorloopnul, zoals je het zegt)
const ohClock = m => Math.floor(m / 60) % 24 + ':' + String(m % 60).padStart(2, '0');
// Nu open of dicht, met de eerstvolgende tijd
// Open of dicht, in de tijd van de plek zelf ('off': seconden voor UTC daar; null = de tijd van dit toestel).
// Scheelt dat met de tijd hier, dan staat erachter hoeveel uur je erbij telt voor de tijd hier:
// "opent morgen om 14:00 uur (+6)" in New York.
function shopClock(off) {
  if (off == null) { const n = new Date(); return { day: (n.getDay() + 6) % 7, min: n.getHours() * 60 + n.getMinutes(), diff: '' }; }
  const n = new Date(Date.now() + off * 1000);
  // Zoveel uur later is het hier: New York 14:00 is hier 20:00, dus (+6)
  const h = -(off + new Date().getTimezoneOffset() * 60) / 3600;
  const diff = !h ? '' : ` (${h > 0 ? '+' : '−'}${Math.floor(Math.abs(h))}${Math.abs(h) % 1 ? ':' + String(Math.round(Math.abs(h) % 1 * 60)).padStart(2, '0') : ''})`;
  return { day: (n.getUTCDay() + 6) % 7, min: n.getUTCHours() * 60 + n.getUTCMinutes(), diff };
}
function hoursNow(week, off = null) {
  const { day: d, min: m, diff } = shopClock(off), today = week[d];
  if (today == null) return null;
  const open = today.find(([a, b]) => m >= a && m < b);
  if (open) return { open: true, text: open[1] === 1440 && open[0] === 0 ? 'hele dag' : 'tot ' + ohTime(open[1]) + diff };
  const later = today.find(([a]) => a > m);
  if (later) return { open: false, text: 'opent om ' + ohClock(later[0]) + ' uur' + diff };
  // Niet meer vandaag: de eerstvolgende dag dat hij opengaat (morgen, of de dag van de week)
  for (let k = 1; k <= 7; k++) {
    const w = week[(d + k) % 7];
    if (w == null) return { open: false, text: '' };
    if (w.length) return { open: false, text: `opent ${k === 1 ? 'morgen' : OH_NL[(d + k) % 7]} om ${ohClock(w[0][0])} uur${diff}` };
  }
  return { open: false, text: '' };
}
// De tijdzone van een plek (verschil met UTC in seconden), via Open-Meteo; per 0,1 graad onthouden
const tzMemo = new Map();
function placeTz(p) {
  const key = p.lat.toFixed(1) + '|' + p.lon.toFixed(1);
  if (!tzMemo.has(key)) {
    const q = new URLSearchParams({ latitude: p.lat.toFixed(2), longitude: p.lon.toFixed(2), timezone: 'auto', forecast_days: 1, current: 'is_day' });
    tzMemo.set(key, fetch(`${WX_URL}?${q}`).then(r => r.json()).then(d => (typeof d.utc_offset_seconds === 'number' ? d.utc_offset_seconds : null))
      .catch(() => { tzMemo.delete(key); return null; }));
  }
  // Niet langer dan 3 seconden wachten; dan maar met de tijd van dit toestel
  return Promise.race([tzMemo.get(key), new Promise(ok => setTimeout(() => ok(null), 3000))]);
}
const phoneText = t => t.split(';')[0].trim().replace(/^\+31\s*\(?0?\)?\s*/, '0');
const webText = u => u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/.*$/, '');

// De details in een kaartje, zodra ze er zijn. 'done(t)': daarna (bijvoorbeeld de belknop aanzetten)
function fillShopInfo(box, p, done = () => {}) {
  Promise.all([shopInfo(p), placeTz(p)]).then(([t, off]) => {
    done(t);
    if (!t || !box.isConnected) return;
    const week = parseHours(t.opening_hours), now = week && hoursNow(week, off);
    const chips = [];
    if (t.wheelchair === 'yes') chips.push('<span class="wc" role="img" aria-label="Rolstoeltoegankelijk"><i class="ti ti-disabled" aria-hidden="true"></i></span>');
    const yes = k => /^(yes|only)$/.test(t[k] || '');
    for (const [k, icon, text] of [['service:bicycle:repair', 'ti-tool', 'Reparatie'], ['service:bicycle:rental', 'ti-key', 'Verhuur'],
      ['second_hand', 'ti-recycle', 'Tweedehands'], ['organic', 'ti-leaf', 'Biologisch'], ['diet:vegan', 'ti-leaf', 'Vegan']])
      if (yes(k)) chips.push(`<span><i class="ti ${icon}" aria-hidden="true"></i>${text}</span>`);
    const phone = t.phone || t['contact:phone'], web = t.website || t['contact:website'];
    const today = shopClock(off).day;
    box.innerHTML = (now ? `<div class="oh"><b class="${now.open ? 'ok' : 'shut'}">${now.open ? 'Open' : 'Gesloten'}</b>${now.text ? ' · ' + now.text : ''}</div>` : '')
      + (chips.length ? `<div class="chips">${chips.join('')}</div>` : '')
      + '<ul>'
      + (phone ? `<li><span class="k">Telefoon</span><a class="v" href="tel:${phone.split(';')[0].replace(/[^+\d]/g, '')}"></a></li>` : '')
      + (web ? `<li><span class="k">Website</span><a class="v web" target="_blank" rel="noopener"></a></li>` : '')
      + (week ? `<li><span class="v week" role="group" aria-label="Deze week">${week.map((w, d) =>
        `<span${d === today ? ' class="now"' : ''}>${DAY_SHORT[d]}</span><span${d === today ? ' class="now"' : ''}>${ohDay(w) || '?'}</span>`).join('')}</span></li>` : '')
      + '</ul>';
    if (phone) box.querySelector('a[href^="tel:"]').textContent = phoneText(phone);
    if (web) { const a = box.querySelector('a.web'); a.href = /^https?:/.test(web) ? web : 'https://' + web; a.textContent = webText(web); }
    if (!box.querySelector('li')) box.querySelector('ul').remove();
  });
}

// Knoppen en hint; alleen opnieuw opbouwen als er iets verandert
// De kleur van de pin: één regel kiezen in de kleur van die regel (vertrekpunt groen, bestemming rood,
// tussenstop wit). Vanaf het beginscherm, zolang je nog niks hebt gekozen, grijs: dan weet je nog niet of
// het een bestemming, een vertrekpunt of alleen rondkijken wordt. Daarna rood: de volgende bestemming.
function msPin() {
  const home = ms.back === 'home' || ms.back === 'text', a = ms.action;
  // Een punt verslepen: de kleur van dat punt; een punt op de route erbij: een tussenstop;
  // met de + vóór het vertrekpunt: het nieuwe vertrekpunt
  const at = i => (i === 0 && !ms.prefix.length ? 'start' : i === ms.pts.length - 1 ? 'end' : 'via');
  const kind = a ? (a.type === 'insert' ? 'via' : a.type === 'move' ? at(a.i) : '')
    : ms.kind === 'row' ? ((home || ms.pois) && ms.startPick ? 'look'
      : ms.row === 0 ? 'start' : ms.row === stops.length - 1 ? 'end' : 'via')
    : home && ms.kind === 'build' && ms.pts.length <= ms.pts0 ? 'look'
    : ms.adding && ms.front ? 'start' : '';
  $('mapsearch').dataset.pin = kind;
  // Het stipje voor het adres onder de pin: dezelfde kleur
  if (ms.kind === 'row' && kind) $('msrowdot').className = 'sdot k-' + kind;
}
function msUi(force) {
  const a = ms.action, h = ms.hover;
  msPin();
  const key = [ms.kind, a && a.type, h.type, h.i, ms.pts.length, ms.adding, ms.front].join('|');
  msZoneHl(h.type === 'poi' ? h.i : null);
  if (key === ms.ui && !force) return;
  ms.ui = key;
  $('mbtns').classList.toggle('dim', !!a);
  if (ms.markers) ms.markers.forEach((m, i) => m.getElement().classList.toggle('on', h.type === 'poi' && h.i === i));
  $('mapsearch').classList.toggle('poisel', h.type === 'poi');
  $('mapsearch').classList.toggle('over', !a && (h.type === 'wp' || h.type === 'seg' || (!ms.adding && ms.kind !== 'row')));
  // Aan het toevoegen: + blauw en ✓ groen
  const adding = ms.adding && ms.kind !== 'row';
  $('msadd').className = 'roundbtn ' + (adding ? 'viewbig' : 'addbig');
  $('msok').className = 'roundbtn ' + (adding || h.type === 'poi' || (ms.kind === 'row' && !ms.pois) ? 'okbig' : 'addbig');
  $('msadd').hidden = ms.kind === 'row' || !!a || h.type !== 'free';
  const card = $('actcard');
  card.replaceChildren();
  if (a) {
    const [icon, text] = ACT_TEXT[a.type];
    const lbl = document.createElement('span');
    lbl.className = 'lbltxt';
    lbl.innerHTML = `<i class="ti ${icon}" aria-hidden="true"></i>${text}`;
    const sep = document.createElement('span');
    sep.className = 'sep';
    card.append(lbl, sep, actBtn('addbig', 'ti-arrow-back-up', 'Annuleren', msCancel), actBtn('okbig', 'ti-check', 'Bevestigen', msConfirm));
  } else if (h.type === 'poi') {
    const p = ms.pois.list[h.i];
    const lbl = document.createElement('span');
    lbl.className = 'lbltxt poitxt';
    lbl.innerHTML = iconHtml(p.icon || (NEAR[ms.pois.cat] || { icon: 'ti-map-pin' }).icon) + '<span class="pt"><b></b><small></small></span>';
    lbl.querySelector('b').textContent = p.title;
    lbl.querySelector('small').textContent = [p.extra != null ? fmtExtra(p.extra) : fmtDist(p.d), (availOf(p) || {}).text, p.sub].filter(Boolean).join(' · ');
    card.append(lbl);
    // Plekken met kaartjes (Winkels): een tik op het naamkaartje opent ze, bij deze plek
    if (PLACE_CARDS.has(ms.pois.cat) || p.metro != null || p.card) {
      const go = document.createElement('span');
      go.className = 'pgo';
      go.innerHTML = '<i class="ti ti-chevron-right" aria-hidden="true"></i>';
      card.append(go);
    }
  } else if (h.type === 'seg') {
    card.append(actBtn('viewbig', 'ti-plus', 'Hier een routepunt invoegen', () => msStart({ type: 'insert', i: h.i })));
  } else if (h.type === 'wp') {
    card.append(actBtn('yellowbig', 'ti-minus', 'Dit punt verwijderen', () => msRemove(h.i)),
      actBtn('addbig', 'ti-arrows-move', 'Dit punt verplaatsen', () => msStart({ type: 'move', i: h.i })));
    // Vertrek- of eindpunt: vanaf daar verder 'plussen' met de grote +
    const n = ms.pts.length, end = h.i === 0 ? 'front' : h.i === n - 1 ? 'back' : null;
    if (n > 1 && end && !(ms.adding && ms.front === (end === 'front'))) {
      card.append(actBtn('viewbig', 'ti-plus', end === 'front' ? 'Punten toevoegen vóór het vertrekpunt' : 'Punten toevoegen na het eindpunt',
        () => msFrom(end === 'front')));
    }
  }
  const hp = h.type === 'poi' && ms.pois?.list[h.i];
  const placeTap = !a && hp && (PLACE_CARDS.has(ms.pois.cat) || hp.metro != null || hp.card);
  card.classList.toggle('tap', !!placeTap);
  card.onclick = placeTap ? () => {
    const { list } = ms.pois;
    showPane('textpane');
    if (hp.metro != null) metroGo(hp, list.filter(q => q.metro != null), list.nearAt);
    else if (hp.card) { const cards = list.filter(q => q.card); cards.nearAt = list.nearAt; openPlaces(hp, cards); }
    else openPlaces(hp, list);
  } : null;
  card.hidden = !card.childElementCount;
  const hint = a && a.type === 'insert' ? 'Tik op het nieuwe punt of schuif de kaart'
    : a && a.type === 'move' ? 'Tik op de nieuwe plek of schuif de kaart'
    : ms.pois ? (h.type === 'poi' ? '' : 'Tik op een plek of schuif de kaart')
    : !ms.pts.some(p => !p.here) ? 'Schuif de kaart tot de pin goed staat' : '';
  $('mshint').textContent = hint;
  $('mshint').hidden = !hint || !$('msagain').hidden;
}

// Aan het toevoegen en de pin staat op het andere uiteinde van de route
const roundTrip = () => ms.adding && ms.kind !== 'row' && ms.hover.type === 'wp' && ms.pts.length > 1
  && ms.hover.i === (ms.front ? ms.pts.length - 1 : 0);

// Toevoegen vanaf het vertrekpunt (front) of vanaf het eindpunt
function msFrom(front) {
  ms.adding = true;
  ms.front = front;
  // De pin staat nu op dat punt: pas iets doen als je wegschuift
  ms.fresh = ms.pts[front ? 0 : ms.pts.length - 1];
  msMove(true);
}

function msStart(action) {
  ms.action = action;
  msDraw();
}
// Verwijderen hoeft niet bevestigd te worden
function msRemove(i) {
  ms.action = { type: 'remove', i };
  msConfirm();
}
function msCancel() {
  ms.action = null;
  msDraw();
}

// Een nieuw punt op de plek van de pin; de naam (het adres) komt erachteraan.
// Getikt op een POI, plaats of eigen pin: die naam.
function pinPlace() {
  const snap = msSnapped();
  if (snap) return { lat: snap.lat, lon: snap.lon, name: snap.name };
  const { lng: lon, lat } = msmap.getCenter();
  return placeAt(lat, lon);
}
function placeAt(lat, lon) {
  const p = { lat, lon, name: `${lat.toFixed(5)}, ${lon.toFixed(5)}` };
  p.naming = placeName(lat, lon).then(n => { p.name = n; });
  return p;
}

function msConfirm() {
  const a = ms.action;
  if (!a) return;
  const P = ms.pts, L = ms.legs;
  const redo = [];
  if (a.type === 'insert') {
    P.splice(a.i + 1, 0, ms.fresh = pinPlace());
    L.splice(a.i, 1, null, null);
    redo.push(a.i, a.i + 1);
  } else if (a.type === 'move') {
    P[a.i] = ms.fresh = pinPlace();
    if (a.i > 0) { L[a.i - 1] = null; redo.push(a.i - 1); }
    if (a.i < L.length) { L[a.i] = null; redo.push(a.i); }
  } else {
    P.splice(a.i, 1);
    if (a.i === 0) L.splice(0, 1);
    else if (a.i >= L.length) L.splice(a.i - 1, 1);
    else { L.splice(a.i - 1, 2, null); redo.push(a.i - 1); }
  }
  ms.action = null;
  msDraw();
  redo.forEach(computeLeg);
}

// De blauwe +: hier een punt zetten en verder kiezen; het stuk ernaartoe wordt meteen berekend
function msAdd() {
  if (ms.action || ms.kind === 'row') return;
  // De eerste tik zet het toevoegen aan: pin en hulplijn verschijnen
  if (!ms.adding) { ms.adding = true; ms.front = false; msMove(true); return; }
  // Vóór het vertrekpunt: het nieuwe punt wordt het vertrekpunt
  if (ms.front) {
    ms.pts.unshift(ms.fresh = pinPlace());
    if (ms.pts.length > 1) { ms.legs.unshift(null); computeLeg(0); }
  } else {
    ms.pts.push(ms.fresh = pinPlace());
    if (ms.pts.length > 1) {
      ms.legs.push(null);
      computeLeg(ms.legs.length - 1);
    }
  }
  msDraw();
}

// Eén etappe over de weg uitrekenen; klopt de etappe daarna niet meer (punt verplaatst), dan vervalt hij
async function computeLeg(i) {
  const a = ms.pts[i], b = ms.pts[i + 1], seq = ms.seq;
  // OV: de rechte hulplijnen; de reis zelf komt op het overzicht
  if (!a || !b || ovOn) return;
  try {
    const [r] = await fetchRoutes([a, b], 0);
    if (seq !== ms.seq) return;
    const j = ms.pts.findIndex((p, k) => p === a && ms.pts[k + 1] === b);
    if (j < 0 || j >= ms.legs.length) return;
    ms.legs[j] = r.shape;
    msDraw();
  } catch (e) { /* de rechte hulplijn blijft staan */ }
}

function msZoneHl(i) {
  if (ms.hl === i || !msmap || !msmap.getSource('mszone')) return;
  if (ms.hl != null) msmap.setFeatureState({ source: 'mszone', id: ms.hl }, { hl: false });
  ms.hl = ms.pois && ms.pois.list[i] && ms.pois.list[i].zone ? i : null;
  if (ms.hl != null) msmap.setFeatureState({ source: 'mszone', id: ms.hl }, { hl: true });
}

// Genummerde plekken (1 = minste omweg); tikken schuift de kaart erheen, ✓ kiest
function msMarkers() {
  (ms.markers || []).forEach(m => m.remove());
  ms.markers = null;
  if (!ms.pois || !msmap) return;
  ms.markers = ms.pois.list.map((p, i) => {
    const el = document.createElement('button');
    el.type = 'button';
    // Parkeerzones: alleen het tarief; winkels het icoon van hun soort; andere plekken een nummer
    const withIcon = p.icon && !p.rate && (PLACE_CARDS.has(ms.pois.cat) || ms.pois.cat === 'search');
    el.className = p.rate ? 'poimark poizone' : withIcon ? 'poimark poiicon' : 'poimark';
    if (withIcon) el.innerHTML = iconHtml(p.icon);
    else el.textContent = p.rate || i + 1;
    el.addEventListener('click', e => { e.stopPropagation(); msmap.easeTo({ center: ll(p) }); });
    const m = new maplibregl.Marker({ element: el }).setLngLat(ll(p)).addTo(msmap);
    // De beste bovenop als ze overlappen
    el.style.zIndex = 20 - i;
    el.setAttribute('aria-label', p.rate ? p.title + ', ' + p.rate : (i + 1) + ': ' + p.title);
    return m;
  });
  ms.ui = '';
  msUi();
}

// ---------- Hier opnieuw zoeken ----------
// Plekken op de kaart (Kaart of Toon op kaart) en je schuift of zoomt uit: een knop om in dit stuk kaart opnieuw te zoeken
map.on('movestart', e => { if (msmap && ms.pois && e.originalEvent) ms.moved = true; });
// Te ver uitgezoomd (meer dan ongeveer een provincie): niet zoeken. Zoeken op tekst en stations kan altijd: dat is een vraag of de eigen lijst.
const HERE_MAX = 75;
const hereHalf = box => dist([box.getWest(), box.getSouth()], [box.getEast(), box.getNorth()]) / 2000;
const hereFar = () => !['search', 'train', 'parking', 'fav'].includes(ms.pois.cat) && hereHalf(map.getBounds()) > HERE_MAX;
map.on('moveend', () => {
  const b = $('msagain');
  if (!msmap || !ms.pois || !ms.view || b.dataset.busy) return;
  if (b.hidden) {
    const q = map.project(ms.view.c), cv = map.getCanvas();
    if (ms.view.z - map.getZoom() < 0.4 && !(ms.moved && Math.hypot(q.x - cv.clientWidth / 2, q.y - cv.clientHeight / 2) > 70)) return;
  }
  const far = hereFar();
  b.textContent = far ? 'Zoom in om hier te zoeken' : 'Hier opnieuw zoeken';
  b.disabled = far;
  b.hidden = false;
  $('mshint').hidden = true;
});
// De plekken in het stuk kaart dat je ziet. Klein stuk: gewoon rond het midden. Groot stuk: ook rond vier punten eromheen, anders
// liggen de 25 dichtstbijzijnde allemaal bij het midden.
async function poisHere(pois, at, box) {
  const { cat } = pois, f = pois.list[0], inBox = p => box.contains(ll(p));
  const near = l => l.map(p => ({ ...p, d: dist(ll(at), ll(p)), extra: undefined })).sort((a, b) => a.d - b.d);
  if (cat === 'search') return near(await searchHere(pois, at, box));
  if (cat === 'fav') return favItems(at).filter(inBox);
  if (cat === 'parking') return (await (f.zone ? parkZonesNear(at) : parkGaragesNear(at))).filter(p => p.zone || inBox(p));
  if (cat === 'train') return near((await stationsNear(at, 25, true, box)).filter(p => (f.metro != null ? p.metro != null : p.metro == null && (p.icon === 'mi-plane') === (f.icon === 'mi-plane'))));
  const w = box.getWest(), e = box.getEast(), s = box.getSouth(), n = box.getNorth(), half = hereHalf(box);
  if (cat === 'arch') {
    // Passen ze niet allemaal, dan bij een groot stuk kaart de bekendste
    const all = (await archAround(at, half * 1.5)).filter(inBox);
    return near((half <= 3 ? all : all.sort((a, b) => b.fame - a.fame)).slice(0, 25));
  }
  if (half <= 3) return near((await nearList(cat, at, 25)).filter(inBox));
  const pts = [at, ...[[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([x, y]) => ({ lon: w + x * (e - w), lat: s + y * (n - s) }))];
  const picks = [...FILTER.sport.pick], tags = picks.length ? sportTags(picks) : [...SPORT_WIDE, ...sportTags([])];
  // Sporten die we ook op naam zoeken hoeven niet nog eens rond elk punt
  const spots = cat === 'sport' && picks.length && picks.every(k => SPORTS[k][3]) ? [at] : pts;
  const jobs = spots.map((p, i) => async () => (cat !== 'sport' ? photonNear(cat, p, Math.max(1, Math.round(half / 2)), null, !i)
    : tags.length ? sportList(await sportRound(p, half / 2, tags), p, picks) : []));
  if (cat === 'sport' && picks.length) {
    jobs.push(async () => {
      const [x] = await sportRound(at, 100, SPORT_WIDE).catch(() => []);
      return sportList((await sportNamed(at, picks, x && x.properties.countrycode, [w, s, e, n])).flatMap(r => r.value || []), at, picks);
    });
  }
  if (cat === 'charging') jobs.push(() => ndwChargers(s, w, n, e).then(l => near(l)));
  const got = await oneByOne(jobs);
  if (got.every(x => x.status === 'rejected')) throw got[0].reason;
  // Om de beurt van elk punt de volgende, tot er 25 zijn
  const rows = got.map(x => (x.value || []).filter(inBox)), out = [];
  for (let i = 0; out.length < 25 && rows.some(r => i < r.length); i++) {
    for (const r of rows) if (r[i] && out.length < 25 && !out.some(q => dist(ll(q), ll(r[i])) < 40)) out.push(r[i]);
  }
  return near(out);
}
// Dezelfde zoektekst, maar alleen in dit stuk kaart; wat er al stond en in beeld ligt blijft
async function searchHere(pois, at, box) {
  const params = new URLSearchParams({ q: pois.q, limit: '25', lang: 'default', lat: at.lat.toFixed(5), lon: at.lon.toFixed(5), zoom: '14',
    bbox: [box.getWest(), box.getSouth(), box.getEast(), box.getNorth()].map(v => v.toFixed(5)).join(',') });
  const [data, trains] = await Promise.all([placeSearch(params, searchSeq), stationMatches(pois.q).catch(() => [])]);
  const out = [];
  for (const p of [...pois.list, ...[...trains, ...dedupe(data.features)].map(f => mapItem(f, ll(at)))]) {
    if (box.contains(ll(p)) && !out.some(q => q.title === p.title && dist(ll(q), ll(p)) < 300) && !(p.icon === 'mi-station' && out.some(q => q.icon === p.icon && dist(ll(q), ll(p)) < 600))) out.push(p);
  }
  return out.slice(0, 25);
}
$('msagain').addEventListener('click', async e => {
  e.stopPropagation();
  const b = $('msagain'), pois = ms.pois, seq = ms.seq;
  if (!msmap || !pois || b.disabled) return;
  b.disabled = true;
  b.dataset.busy = '1';
  b.textContent = 'Zoeken…';
  const c = map.getCenter(), z = map.getZoom(), at = { lat: c.lat, lon: c.lng };
  let list = null;
  try { list = await poisHere(pois, at, map.getBounds()); } catch (err) { /* melding hieronder */ }
  delete b.dataset.busy;
  if (!msmap || ms.pois !== pois || ms.seq !== seq) return;
  if (!list || !list.length) {
    toast(list ? 'Niets gevonden.' : 'Zoeken lukt nu niet. Controleer je verbinding.');
    b.disabled = false;
    b.textContent = 'Hier opnieuw zoeken';
    return;
  }
  // Afstanden en stippellijn nu vanaf het midden van dit stuk kaart
  list.nearAt = { ...at, from: 'het midden van de kaart', kind: 'look' };
  ms.pois = { ...pois, list, route: null, focus: null };
  ms.view = { c, z };
  ms.moved = false;
  b.hidden = true;
  msDraw();
  msMarkers();
});

const cleanPlace = p => (p.here ? HERE : { lat: p.lat, lon: p.lon, name: p.name, ...(p.z && { z: p.z }), ...(p.poi && { poi: p.poi }) });

async function msOk() {
  if (ms.action || !msmap) return;
  if (ms.kind === 'row') {
    const poi = ms.hover.type === 'poi' && ms.pois.list[ms.hover.i], snap = !poi && msSnapped();
    const old = stops[ms.row];
    stops[ms.row] = poi ? { lat: poi.lat, lon: poi.lon, name: poi.name, ...(poi.icon && poi.kind && { poi: { icon: poi.icon, kind: poi.kind } }) }
      : snap ? { lat: snap.lat, lon: snap.lon, name: [snap.name, ms.snapSub].filter(Boolean).join(', ') } : pinPlace();
    if (old && old.done) stops[ms.row].done = true;
    streetCtx = null;
  } else {
    // Aan het toevoegen en de pin staat vrij: die plek is het laatste punt (de hulplijn liep ernaartoe)
    const last = ms.pts[ms.front ? 0 : ms.pts.length - 1];
    const c = msmap.getCenter().toArray();
    const put = q => (ms.front ? ms.pts.unshift(q) : ms.pts.push(q));
    if (ms.adding && ms.hover.type === 'free' && (!last || dist(ll(last), c) > 15)) put(pinPlace());
    // Rondje: de route komt terug bij het andere uiteinde (als vaste plek, ook als dat je eigen positie was)
    else if (roundTrip()) {
      const s = ms.pts[ms.front ? ms.pts.length - 1 : 0];
      put(s.here ? placeAt(s.lat, s.lon) : { lat: s.lat, lon: s.lon, name: s.name });
    }
    if (ms.prefix.length + ms.pts.length < 2) { toast('Schuif de kaart naar je bestemming en tik op ✓.'); return; }
    // Onderweg: wat je gehad hebt stond niet op deze kaart, maar hoort er nog bij
    const gone = passed(), list = [...ms.prefix, ...ms.pts];
    stops = gone.length ? [...gone, ...list.filter(s => !s.here)] : list;
  }
  const naming = stops.filter(s => s && s.naming).map(s => s.naming);
  if (naming.length) {
    $('msok').disabled = true;
    await Promise.all(naming);
    $('msok').disabled = false;
  }
  stops = stops.map(s => s && { ...keepDone(cleanPlace(s), s), ...(s.home && { home: true }) });
  endAhead();
  if (ms.startPick && ms.kind === 'row') {
    const d = stops[ms.row];
    leaveMsMap(true);
    pickStart(d);
    return;
  }
  savedPick = null;
  showOverview();
}

function msBack() {
  if (ms.action) { msCancel(); return; }
  ms.seq++;
  if (ms.back === 'overview') {
    showPane('overview');
    renderStops();
    // Op de kaart ander vervoer gekozen: de routes op het overzicht horen daarbij
    if (ms.mode0 !== modeNow()) computePreview();
    return;
  }
  if (ms.back === 'text') { showPane('textpane'); $('q').focus(); return; }
  if (ms.back === 'near') { showPane('textpane'); return; }
  setTravelMode(modeAtOpen);
  leaveMsMap(true);
  closeSearch();
}

// Ander vervoer op de kaart: alle etappes opnieuw
function msRecompute() {
  ms.seq++;
  ms.legs = ms.legs.map(() => null);
  msDraw();
  ms.legs.forEach((_, i) => computeLeg(i));
}

$('where').addEventListener('click', openSearch);
// Gaan: vanaf je eigen positie meteen een bestemming zoeken, dan het overzicht
function homeGo() {
  metroClose();
  if (!inSearch()) openSheet();
  forgetPreview();
  // Terug (ook vanuit het overzicht): weer het beginscherm, niet de bestemming als plek
  plan.backHome = true;
  stops = [HERE, null];
  showText(1, 'home');
}
$('homego').addEventListener('click', homeGo);
$('edit').addEventListener('click', editRoute);
// Regel leeggemaakt met het x-je en zonder kiezen terug: de oude route hoort er dan niet meer bij
let rowCleared = false;
$('qback').addEventListener('click', () => {
  const cleared = rowCleared;
  rowCleared = false;
  if (foundBack) {
    const p = foundBack;
    foundBack = null;
    setTravelMode(modeAtOpen);
    closeSearch();
    showFound(p, false);
    return;
  }
  if (textFrom === 'overview') {
    $('q').blur();
    showPane('overview');
    renderStops();
    if (cleared) computePreview();
    return;
  }
  setTravelMode(modeAtOpen);
  closeSearch();
  if (textFrom === 'start' && nearFrom) showFound(nearFrom, false);
  nearFrom = null;
});
$('qmap').addEventListener('click', () => {
  $('q').blur();
  // Vanaf het beginscherm opent de kaart waar je hem het laatst bekeek
  if (textFrom !== 'overview' || !stops[editRow]) ms.keep = true;
  if (textFrom === 'overview') openMapSearch('row', 'text', editRow);
  else if (textFrom === 'start') { ms.nextStartPick = true; openMapSearch('row', 'text', 0); }
  else openMapSearch('build', 'text');
});
// Een conceptroute stoppen: de kaart blijft op dezelfde plek
// Rode knop: de route annuleren; vertrekpunt, bestemming en tussenstops zijn weg
$('stop').addEventListener('click', () => {
  // Tijdens een route iets gewijzigd: de grijze pijl gooit de wijziging weg, de route loopt door
  if (plan.live && planDirty()) {
    setTravelMode(modeAtOpen);
    stops = [];
    savedPick = null;
    forgetPreview();
    closeSearch();
    return;
  }
  // Geen route live: de grijze pijl gaat terug naar de gezochte plek (met Vanaf en Route).
  // Er wordt niets geannuleerd. Kwam je via Gaan of lang drukken, dan terug naar het beginscherm.
  if (!plan.live) {
    const back = !plan.backHome && (plan.from || [...stops].reverse().find(s => s && !s.here));
    const cam = back && back === plan.from && plan.cam;
    setTravelMode(modeAtOpen);
    forgetPreview();
    closeSearch();
    if (back) {
      stopFollowing();
      showFound(cleanPlace(resolveStop(back) || back), !cam);
      if (cam) map.easeTo({ ...cam, duration: 800, essential: true });
    }
    return;
  }
  // Navigatie onderweg gestopt (bijvoorbeeld eerder geparkeerd): betaald parkeren hier?
  if (state.nav && state.nav.mode === 'auto' && !state.nav.arrivedAt && state.fix) parkArrive(state.fix);
  stopRoute(!!state.concept && !state.nav);
  stops = [];
  savedPick = null;
  forgetPreview();
  closeSearch();
  clearLook();
  setHomeStart(false);
});
$('qadd').addEventListener('click', addRow);
$('qflip').addEventListener('click', flipRoute);
// Groene knop: niets gewijzigd tijdens een route, dan gewoon doorrijden; anders de (nieuwe) route starten
$('qok').addEventListener('click', () => {
  if (plan.live && !planDirty()) { closeSearch(); return; }
  if (lookMode()) lookAt(); else confirmPreview();
});
// De kaart blijft staan zoals hij stond (ook ingezoomd); de hele route zie je door zelf uit te zoomen
$('pedit').addEventListener('click', e => { e.stopPropagation(); ms.keep = true; openMapSearch('edit', 'overview'); });
// Op het overzicht: naar je positie, zonder het overzicht te verlaten
$('pme').addEventListener('click', e => {
  e.stopPropagation();
  if (!state.fix) { toast('Nog geen GPS-positie'); return; }
  map.easeTo({ center: [state.fix.lon, state.fix.lat], zoom: Math.max(map.getZoom(), 15), padding: planPadding(), bearing: 0, pitch: 0, duration: 600 });
});
$('msback').addEventListener('click', msBack);
$('msadd').addEventListener('click', msAdd);
$('msok').addEventListener('click', msOk);
$('pickme').addEventListener('click', () => { if (state.fix && msmap) msmap.easeTo({ center: [state.fix.lon, state.fix.lat] }); });

// Richtknop altijd los boven het onderste paneel, hoe hoog dat ook is (kleine iPhones)
const bottomCards = ['bottom-idle', 'bottom-nav'].map($);
function placeRecenter() {
  const h = Math.max(0, ...bottomCards.filter(c => !c.hidden).map(c => (c.classList.contains('peek') ? 4 : c.offsetHeight)));
  document.documentElement.style.setProperty('--bottomh', h + 'px');
}
// Telefoon liggend tijdens navigeren of afspelen (Rik, 28 dec): links de kleurbalk, instructie en tijden, rechts de kaart.
// De kaart wordt dan half zo breed; meteen doorgeven, anders rekent de camera nog met de oude maat
const landMq = matchMedia('(orientation: landscape) and (max-height: 500px)');
const landOn = () => document.body.classList.contains('land');
function syncLand() {
  const c = document.body.classList, on = landMq.matches && c.contains('livenav') && !c.contains('planning') && !c.contains('trailview');
  if (on === landOn()) return;
  c.toggle('land', on);
  map.resize();
}
// Gedraaid: de instructie en de camera meteen goed, ook als je stilstaat
function turned() {
  syncLand();
  map.resize();
  if (!state.nav || !state.fix || planning()) return;
  updateNav([state.fix.lon, state.fix.lat]);
  if (state.following) map.jumpTo({ padding: camPadding() });
}
addEventListener('resize', turned);
// De iPhone geeft de nieuwe maat soms pas na de melding dat je draaide, zonder nog iets te laten weten: dan bleef het beeld staand
// (Rik, 2 jan). Daarom nog een paar keer kijken, en alleen iets doen als het niet klopt
const turnCheck = () => {
  const c = map.getContainer(), before = landOn();
  syncLand();
  if (landOn() !== before || Math.abs(c.clientWidth - turnCheck.w) > 1 || Math.abs(c.clientHeight - turnCheck.h) > 1) turned();
  turnCheck.w = c.clientWidth;
  turnCheck.h = c.clientHeight;
};
const turnSoon = () => [0, 150, 400, 900, 1800].forEach(ms => setTimeout(turnCheck, ms));
addEventListener('orientationchange', turnSoon);
landMq.addEventListener('change', turnSoon);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') turnSoon(); });
const bottomWatch = new ResizeObserver(placeRecenter);
bottomCards.forEach(c => bottomWatch.observe(c));

// iPhone: na het toetsenbord (of na het delen) blijft de pagina soms een stukje verschoven. Alles lijkt dan goed te staan, maar
// een tik komt er net naast (23 dec: het menu en de duimknop, "je moet er net naast klikken"). De pagina zelf hoort nooit te
// scrollen: terugzetten zodra je niet meer typt
const vvOff = () => [Math.round(scrollY), Math.round(document.body.scrollTop), Math.round(window.visualViewport ? visualViewport.offsetTop : 0)];
const typing = () => { const a = document.activeElement; return !!a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable); };
function fixViewport() {
  if (typing() || !vvOff().some(x => x)) return;
  document.body.scrollTop = 0;
  window.scrollTo(0, 1);
  window.scrollTo(0, 0);
}
const fixViewportSoon = () => [60, 350, 800].forEach(ms => setTimeout(fixViewport, ms));
document.addEventListener('focusout', fixViewportSoon);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') fixViewportSoon(); });
addEventListener('orientationchange', fixViewportSoon);
if (window.visualViewport) ['resize', 'scroll'].forEach(k => visualViewport.addEventListener(k, fixViewportSoon));

// Vallen er na een tik regels weg (stem uit: ook de keuze van de stem), dan schoof het gescrolde menu op. De knop waar je op tikte
// blijft staan: onderin zolang wat lege ruimte
$('mapmenu').addEventListener('click', e => {
  const el = $('mapmenu'), b = e.target.closest('button');
  if (!b || !el.scrollTop) return;
  const y = b.getBoundingClientRect().top;
  setTimeout(() => {
    const d = b.getBoundingClientRect().top - y;
    if (el.hidden || !b.offsetParent || d <= 0 || d > 120) return;
    el.style.paddingBottom = parseFloat(getComputedStyle(el).paddingBottom) + d + 'px';
    el.scrollTop += d;
  }, 0);
}, true);

// Kaartsoort kiezen met het tandwiel naast het vervoer
function toggleMapMenu(open) {
  $('mapmenu').hidden = !open;
  $('mapset').setAttribute('aria-expanded', String(open));
  if (!open) { $('voicelist').hidden = true; $('voicepick').setAttribute('aria-expanded', 'false'); }
  if (!open) { $('langlist').hidden = true; $('langpick').setAttribute('aria-expanded', 'false'); }
  $('mapmenu').querySelectorAll('button[data-kind]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.kind === mapKind)));
  syncParkMenu();
  syncTraffic();
  $('trailleg').hidden = !(open && travelMode === 'pedestrian');
  if (!$('trailleg').hidden) showTrailLegend();
  // Open menu boven alle kaartjes; past het niet tot onderin het scherm, dan scrollen
  document.body.classList.toggle('menuopen', open);
  // Even breed als bij het openen: de legenda van de wandelroutes komt pas na een paar seconden binnen, en dan
  // verschoof het hele menu net als je ergens op wilde tikken. In de planner klapt het menu omhoog: daar ook even
  // hoog (wat er later bij komt, kun je naar scrollen), anders schoof alles omhoog
  const el = $('mapmenu');
  el.style.width = '';
  el.style.height = '';
  // Zolang het menu open is, blijft het staan waar het stond. De knop zakt anders mee als de instructiebalk of de
  // planner verschijnt of verdwijnt, en dan verspringt het menu net als je wilt tikken ("Meldingen delen", 17 en 18 dec)
  const ctl = $('mapctl');
  ctl.style.top = '';
  if (open && ctl.contains(el)) ctl.style.top = ctl.offsetTop + 'px';
  if (open) {
    fixViewport();
    el.style.paddingBottom = '';
    el.scrollTop = 0;
    fitMapMenu();
    const r = el.getBoundingClientRect();
    el.style.width = Math.ceil(r.width) + 'px';
    if (el.closest('.planner')) el.style.height = Math.ceil(r.height) + 'px';
  }
}
// Zelf Stem of Taal openklappen mag het menu wel groter maken
$('mapmenu').addEventListener('click', e => { if (e.target.closest('#voicepick, #langpick')) $('mapmenu').style.height = ''; }, true);
function fitMapMenu() {
  const el = $('mapmenu');
  // De hoogte niet eerst loslaten: dan paste even alles, sprong het gescrolde menu na elke tik terug naar boven en zat je
  // volgende tik op een andere regel (23 dec: "de items verspringen"). De boven- of onderkant staat toch al vast
  const r = el.getBoundingClientRect();
  // In de planner klapt het menu omhoog; ruimte voor de rand boven- of onderin de iPhone (de 'safe area')
  const up = !!el.closest('.planner');
  const probe = document.createElement('div');
  probe.style.cssText = `position:fixed;visibility:hidden;height:env(safe-area-inset-${up ? 'top' : 'bottom'})`;
  document.body.appendChild(probe);
  const safe = probe.offsetHeight;
  probe.remove();
  el.style.maxHeight = Math.max(160, up ? r.bottom - 12 - safe : innerHeight - r.top - 12 - safe) + 'px';
}

// Legenda van de wandelroutes: alleen de soorten die in dit kaartdeel voorkomen
let legendSeq = 0;
async function showTrailLegend() {
  const seq = ++legendSeq;
  const rows = $('legrows');
  rows.replaceChildren();
  $('legnote').textContent = 'zoeken…';
  let present;
  try {
    // Alleen 3 km rond de bestemming (zonder bestemming: rond het midden van de kaart).
    // De lijst per gebied geeft maximaal 100 routes, dus we kijken ook in de routetegels zelf.
    const at = (!$('search').hidden && lastPlace()) || state.dest || (({ lng, lat }) => ({ lon: lng, lat }))(map.getCenter());
    // Elke soort route die door de cirkel van 3 km loopt, ook als er geen knikpunt in ligt
    const c = [at.lon, at.lat], dLat = 3000 / 111320, dLon = dLat / Math.cos(rad(at.lat));
    const crosses = l => l.some((p, i) => i && projectOnSegment(c, l[i - 1], p).d <= 3000);
    present = new Set();
    for (let x = tileX(at.lon - dLon); x <= tileX(at.lon + dLon); x++) {
      for (let y = tileY(at.lat + dLat); y <= tileY(at.lat - dLat); y++) {
        for (const f of await loadTrailTile(x, y)) {
          if (present.has(f.properties.g)) continue;
          const lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates;
          if (lines.some(crosses)) present.add(f.properties.g);
        }
      }
    }
  } catch (e) {
    present = new Set(TRAIL_TYPES.map(t => t.key));
  }
  if (seq !== legendSeq) return;
  const types = TRAIL_TYPES.filter(t => present.has(t.key));
  $('legnote').textContent = types.length ? 'binnen 3 km' : 'geen binnen 3 km';
  for (const t of types) {
    const row = document.createElement('label');
    row.className = 'legrow';
    row.innerHTML = `<span class="sw" style="background:${t.color}"></span><span class="lt">${t.label}<small>${t.sub}</small></span>`
      + '<input type="checkbox" role="switch">';
    const box = row.querySelector('input');
    box.checked = !trailOff.includes(t.key);
    box.addEventListener('change', () => setTrailType(t.key, box.checked));
    rows.appendChild(row);
  }
}

$('mapset').addEventListener('click', e => { e.stopPropagation(); toggleMapMenu($('mapmenu').hidden); });
$('mapmenu').addEventListener('click', e => {
  e.stopPropagation();
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.kind !== mapKind) setMapKind(b.dataset.kind);
  toggleMapMenu(false);
});
document.addEventListener('click', () => { if (!$('mapmenu').hidden) toggleMapMenu(false); });

// ---------- Rechtsboven op de kaart: kaartsoort en kompas ----------
const mapsetEl = document.querySelector('.mapset');
// Het menu (kaartsoort en instellingen) staat altijd rechtsboven op de kaart
function homeControls(on) {
  // Het menu staat altijd rechtsboven op de kaart, ook tijdens het plannen
  if (mapsetEl.parentElement !== $('mapctl')) $('mapctl').prepend(mapsetEl);
  toggleMapMenu(false);
  syncCompass();
}

// Kompas alleen zonder navigatie, als de kaart gedraaid of gekanteld is
function syncCompass() {
  const b = map.getBearing(), p = map.getPitch();
  const show = !state.nav && !state.concept && !msmap && (Math.abs(b) > 0.5 || p > 0.5);
  $('compass').hidden = !show;
  if (show) $('compass').firstElementChild.style.transform = `rotate(${-b}deg)`;
  // Zoekkaart: alleen gedraaid; de kanteling (3D) blijft
  const ms2 = !!msmap && Math.abs(b) > 0.5;
  $('mscompass').hidden = !ms2;
  if (ms2) $('mscompass').firstElementChild.style.transform = `rotate(${-b}deg)`;
}
map.on('rotate', syncCompass);
map.on('pitch', syncCompass);
map.on('moveend', syncCompass);
$('compass').addEventListener('click', () => map.easeTo({ bearing: 0, pitch: 0, duration: 400 }));
$('mscompass').addEventListener('click', () => map.easeTo({ bearing: 0, duration: 400 }));

// Tijdens het rijden weg, bij stilstand terug (met wat marge, zodat het niet knippert)
// Weer en instellingen verdwijnen pas na 5 seconden rijden, en alleen tijdens het navigeren met de kaart die je volgt
// (zonder route blijven ze staan, ook als je beweegt: in de trein of als bijrijder)
let driveTimer = 0;
function syncDriving() {
  syncWake();
  const was = document.body.classList.contains('driving');
  const fast = !!state.nav && state.following && state.speedKmh > (was || driveTimer ? 3 : 8);
  if (!fast) {
    clearTimeout(driveTimer); driveTimer = 0;
    if (was) document.body.classList.remove('driving');
    return;
  }
  if (was || driveTimer) return;
  // Een open menu blijft open (zie body.menuopen): het ging vanzelf dicht als je weer ging rijden, net als je wilde tikken
  driveTimer = setTimeout(() => { driveTimer = 0; document.body.classList.add('driving'); }, 5000);
}

// ---------- Weer (Open-Meteo, wereldwijd, zonder sleutel) ----------
// Linksboven het weer in het midden van de kaart; een tik geeft vandaag en de week
const WX_URL = 'https://api.open-meteo.com/v1/forecast';
const WX_MOVE = 5000, WX_AGE = 20 * 60000;
const wx = { data: null, at: 0, c: null, busy: false, timer: 0 };
const WX_CODES = [
  [[0], 'Onbewolkt', 'sun'], [[1], 'Vrijwel onbewolkt', 'sun'], [[2], 'Half bewolkt', 'cloud'], [[3], 'Bewolkt', 'cloud'],
  [[45, 48], 'Mist', 'ti-mist'], [[51, 53, 55], 'Motregen', 'ti-cloud-rain'], [[56, 57], 'IJzel', 'ti-cloud-rain'],
  [[61], 'Lichte regen', 'ti-cloud-rain'], [[63], 'Regen', 'ti-cloud-rain'], [[65], 'Zware regen', 'ti-cloud-rain'], [[66, 67], 'IJzel', 'ti-cloud-rain'],
  [[71], 'Lichte sneeuw', 'ti-cloud-snow'], [[73], 'Sneeuw', 'ti-cloud-snow'], [[75], 'Zware sneeuw', 'ti-cloud-snow'], [[77], 'Sneeuwkorrels', 'ti-cloud-snow'],
  [[80], 'Buien', 'ti-cloud-rain'], [[81], 'Buien', 'ti-cloud-rain'], [[82], 'Zware buien', 'ti-cloud-rain'], [[85, 86], 'Sneeuwbuien', 'ti-cloud-snow'],
  [[95], 'Onweer', 'ti-cloud-storm'], [[96, 99], 'Onweer met hagel', 'ti-cloud-storm'],
];
function wxCode(code, day = 1) {
  const c = WX_CODES.find(([cs]) => cs.includes(code)) || [[], 'Bewolkt', 'cloud'];
  const icon = c[2] === 'sun' ? (day ? 'ti-sun' : 'ti-moon') : c[2] === 'cloud' ? 'ti-cloud' : c[2];
  const tone = icon === 'ti-sun' ? 'sun' : /rain|snow|storm/.test(icon) ? 'wet' : '';
  return { text: c[1], icon, tone };
}
const wxIcon = (code, day, cls = '') => { const c = wxCode(code, day); return `<i class="ti ${c.icon} ${c.tone} ${cls}" aria-hidden="true"></i>`; };
const BFT = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118];
const bft = kmh => BFT.findIndex(v => kmh < v) < 0 ? 12 : BFT.findIndex(v => kmh < v);
const compassNL = d => ['N', 'NO', 'O', 'ZO', 'Z', 'ZW', 'W', 'NW'][Math.round(((d % 360) + 360) % 360 / 45) % 8];
const UV_LEVELS = [[3, 'laag', 'uv1'], [6, 'matig', 'uv2'], [8, 'hoog', 'uv3'], [11, 'zeer hoog', 'uv4'], [99, 'extreem', 'uv5']];
const uvLevel = uv => UV_LEVELS.find(([m]) => uv < m);
// Kleur bij een temperatuur: paars bij strenge vorst, blauw rond nul, groen bij 10°, oranje bij 20°, rood bij 30°
const WX_HUES = [[-10, [123, 97, 255]], [0, [94, 160, 255]], [10, [52, 199, 89]], [20, [242, 157, 11]], [30, [229, 72, 77]]];
function wxColor(t) {
  const k = WX_HUES.findIndex(([v]) => t < v);
  if (k <= 0) return `rgb(${WX_HUES[k < 0 ? WX_HUES.length - 1 : 0][1]})`;
  const [[v0, c0], [v1, c1]] = [WX_HUES[k - 1], WX_HUES[k]], f = (t - v0) / (v1 - v0);
  return `rgb(${c0.map((c, i) => Math.round(c + (c1[i] - c) * f))})`;
}
const wxDeg = t => `${Math.round(t) === 0 ? 0 : Math.round(t)}°`;

// Wat een waarschuwing waard is, per uur: gladheid, veel regen, storm, onweer
// Wind: van lichtgrijs (stil) naar zwart (storm); regen: van leeg druppeltje naar heel donkerblauw
const wxDark = () => matchMedia('(prefers-color-scheme: dark)').matches;
function wxMix(a, b, f) {
  f = Math.max(0, Math.min(1, f));
  const x = parseInt(a.slice(1), 16), y = parseInt(b.slice(1), 16);
  return '#' + [16, 8, 0].map(s => Math.round(((x >> s) & 255) + (((y >> s) & 255) - ((x >> s) & 255)) * f).toString(16).padStart(2, '0')).join('');
}
function wxWindCol(b) { return wxDark() ? wxMix('#55555a', '#ffffff', b / 9) : wxMix('#c7c7cc', '#000000', b / 9); }
// Geleidelijk tot 40 mm, zodat 9 en 36 mm duidelijk verschillen
function wxRainCol(mm) { const f = (Math.min(mm, 40) / 40) ** 0.7; return wxDark() ? wxMix('#b3d0fb', '#2f6bff', f) : wxMix('#b3d0fb', '#0a2463', f); }
function wxSnowCol(cm) { const f = (Math.min(cm, 20) / 20) ** 0.7; return wxDark() ? wxMix('#c9d8f2', '#6f9be8', f) : wxMix('#b9cdee', '#2f5aa8', f); }
// Soort neerslag op dag k: hagel (bij onweer), sneeuw (als er meer sneeuw dan regen valt) of regen
function wxKind(day, k) {
  if ([96, 99].includes(day.weather_code[k])) return 'hail';
  const cm = day.snowfall_sum?.[k] || 0;
  return cm >= 0.5 && cm * 0.7 > (day.rain_sum?.[k] || 0) + (day.showers_sum?.[k] || 0) ? 'snow' : 'rain';
}
const wxCm = cm => Math.max(1, Math.round(cm));
const wxFlake = cm => `<i class="ti ti-snowflake" style="color:${wxSnowCol(cm)}" aria-hidden="true"></i>`;
const WX_HAIL = '<i class="ti ti-circles wxhail" aria-hidden="true"></i>';
function wxDrop(mm) {
  return mm < 0.5 ? '<i class="ti ti-droplet wxdry" aria-hidden="true"></i>'
    : `<i class="ti ti-droplet-filled" style="color:${wxRainCol(mm)}" aria-hidden="true"></i>`;
}
function wxRisk(h, i) {
  const t = h.temperature_2m[i], p = h.precipitation[i], code = h.weather_code[i], g = h.wind_gusts_10m[i];
  if ([56, 57, 66, 67].includes(code) || (t <= 1 && (p > 0.1 || [71, 73, 75, 77, 85, 86].includes(code)))) return 'Kans op gladheid';
  if ([96, 99].includes(code)) return 'Kans op onweer met hagel';
  if (code === 95) return 'Kans op onweer';
  if (g >= 75) return 'Storm';
  if (p >= 10) return 'Veel regen';
  if ([71, 73, 75, 77, 85, 86].includes(code)) return 'Sneeuw';
  // Mist pas bij minder dan 200 m zicht (zoals het KNMI); 'mist' van het weermodel is al alles onder 1 km
  const vis = h.visibility ? h.visibility[i] : null;
  if ((code === 45 || code === 48) && vis != null && vis < 200) return 'Dichte mist';
  return null;
}
// Per waarschuwing: de ingesproken zin en het icoontje (in volgorde van belang)
const WX_WARN = { 'Kans op gladheid': ['gladheid', 'snowflake'], 'Kans op onweer met hagel': ['hagel', 'cloud-storm'],
  'Kans op onweer': ['onweer', 'cloud-storm'], 'Storm': ['windstoten', 'wind'], 'Veel regen': ['zware-regen', 'cloud-rain'],
  'Sneeuw': ['sneeuw', 'cloud-snow'], 'Dichte mist': ['mist', 'mist'] };
const WX_ORDER = Object.keys(WX_WARN);
// Wat een waarschuwing betekent (in het bubbeltje bij een tik op het driehoekje)
const WX_MEANS = { 'Kans op gladheid': 'Vorst met neerslag of ijzel: wegen en fietspaden kunnen glad zijn',
  'Kans op onweer met hagel': 'Onweersbuien met hagel en harde windstoten', 'Kans op onweer': 'Onweersbuien, vaak met harde windstoten',
  'Storm': 'Windstoten van 75 km/u of harder', 'Veel regen': '10 mm of meer in een uur: kans op water op de weg',
  'Sneeuw': 'Sneeuwval: minder zicht en kans op een witte weg', 'Dichte mist': 'Zicht minder dan 200 meter' };
// Bubbeltje met uitleg, boven (of onder) het getikte element; een volgende tik of scrollen sluit het
function wxTip(anchor, lines) {
  document.querySelectorAll('.wxtip').forEach(t => t.remove());
  const tip = document.createElement('div');
  tip.className = 'wxtip';
  tip.setAttribute('role', 'tooltip');
  for (const [b, t] of lines) {
    const row = document.createElement('div');
    row.innerHTML = '<b></b><span></span>';
    row.firstChild.textContent = b;
    row.lastChild.textContent = t;
    tip.appendChild(row);
  }
  document.body.appendChild(tip);
  const r = anchor.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight, vw = innerWidth;
  const left = Math.max(8, Math.min(vw - w - 8, r.left + r.width / 2 - w / 2));
  const top = r.top - h - 8 > 8 ? r.top - h - 8 : r.bottom + 8;
  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
  tip.style.setProperty('--ax', (r.left + r.width / 2 - left) + 'px');
  tip.classList.toggle('below', top > r.top);
  const close = () => { tip.remove(); document.removeEventListener('pointerdown', close, true); document.removeEventListener('scroll', close, true); };
  setTimeout(() => { document.addEventListener('pointerdown', close, true); document.addEventListener('scroll', close, true); }, 0);
}
const wxTipLines = list => list.map(a => [a.from ? `${a.what}, ${a.from}–${a.to}` : a.what, a.means || WX_MEANS[a.what] || '']);

// ---------- Weer langs de route ----------
// Op een paar plekken langs de route het weer op het uur dat je daar langskomt (vertrek nu).
// Eén vraag aan Open-Meteo voor alle plekken. Uitkomst: [{ what, at }], belangrijkste eerst.
const routeWxMemo = new WeakMap();
function routeWx(n) {
  if (!n || !n.cum || !n.shape || n.shape.length < 2) return Promise.resolve([]);
  if (routeWxMemo.has(n)) return routeWxMemo.get(n);
  const fr = n.total > 20000 ? [0, 0.25, 0.5, 0.75, 1] : n.total > 3000 ? [0, 0.5, 1] : [0];
  const pts = fr.map(f => pointAlong(n, n.total * f).pt);
  const t0 = Date.now();
  const q = new URLSearchParams({ latitude: pts.map(p => p[1].toFixed(3)).join(','), longitude: pts.map(p => p[0].toFixed(3)).join(','),
    timezone: 'auto', forecast_days: 3, hourly: 'temperature_2m,weather_code,precipitation,wind_gusts_10m,visibility' });
  const p = fetch(`${WX_URL}?${q}`).then(r => r.json()).then(res => {
    const list = Array.isArray(res) ? res : [res], found = new Map();
    list.forEach((d, k) => {
      if (!d.hourly) return;
      const at = new Date(t0 + (n.time || 0) * 1000 * fr[k]);
      const key = new Date(at.getTime() + (d.utc_offset_seconds || 0) * 1000).toISOString().slice(0, 13) + ':00';
      const i = d.hourly.time.indexOf(key);
      const what = i >= 0 && wxRisk(d.hourly, i);
      if (what && !found.has(what)) found.set(what, { what, at });
    });
    return WX_ORDER.filter(w => found.has(w)).map(w => found.get(w));
  });
  p.catch(() => routeWxMemo.delete(n));
  routeWxMemo.set(n, p);
  return p;
}
// Overzicht: één regel met het weer onderweg, alleen als er iets is om op te letten
let previewWxSeq = 0;
function previewWx() {
  const el = $('pwx'), n = previewNav, seq = ++previewWxSeq;
  el.hidden = true;
  if (!n) return;
  routeWx(n).then(list => {
    if (seq !== previewWxSeq || previewNav !== n || !list.length) return;
    const [a, b] = list;
    el.innerHTML = `<i class="ti ti-${WX_WARN[a.what][1]}" aria-hidden="true"></i><span></span>`;
    el.lastChild.textContent = `${a.what} onderweg` + (b ? ` · ${b.what.replace('Kans op ', '').toLowerCase()}` : '');
    el.hidden = false;
  }).catch(() => {});
}
// Waarschuwingen in een reeks uren, met van–tot
function wxAlerts(d, from, to) {
  const h = d.hourly, out = new Map();
  for (let i = from; i < Math.min(to, h.time.length); i++) {
    const r = wxRisk(h, i);
    if (!r) continue;
    // Van het begin van het eerste uur tot het eind van het laatste
    const t = h.time[i].slice(11, 16), end = (h.time[i + 1] || h.time[i]).slice(11, 16);
    if (!out.has(r)) out.set(r, { what: r, from: t, to: end, i });
    else out.get(r).to = end;
  }
  return [...out.values()];
}
function wxNowIdx(d) { const i = d.hourly.time.indexOf(d.current.time.slice(0, 13) + ':00'); return i < 0 ? 0 : i; }

// Voorbeeld (?wxdemo=1): de echte verwachting met alle soorten waarschuwingen erin, om te bekijken
const WX_DEMO = new URLSearchParams(location.search).has('wxdemo');
function wxDemo(d) {
  const h = d.hourly, i = wxNowIdx(d), set = (k, f) => { if (h.time[i + k]) f(i + k); };
  [1, 2, 3].forEach(k => set(k, j => { h.weather_code[j] = 45; h.visibility[j] = 150; }));
  set(5, j => { h.weather_code[j] = 66; h.temperature_2m[j] = -1; h.precipitation[j] = 0.4; });
  set(8, j => { h.wind_gusts_10m[j] = 88; });
  set(10, j => { h.weather_code[j] = 95; });
  set(12, j => { h.precipitation[j] = 14; h.weather_code[j] = 65; });
  set(14, j => { h.weather_code[j] = 96; });
  set(17, j => { h.weather_code[j] = 73; h.temperature_2m[j] = 2; });
  set(40, j => { h.weather_code[j] = 45; h.visibility[j] = 120; });
  set(64, j => { h.wind_gusts_10m[j] = 95; });
  if (d.daily.precipitation_sum[4] != null) d.daily.precipitation_sum[4] = 31;
}
const wxShown = () => homeIdle() && !document.body.classList.contains('driving');
async function wxFetch() {
  if (wx.busy || !wxShown()) return;
  const c = map.getCenter().toArray();
  if (wx.data && Date.now() - wx.at < WX_AGE && dist(c, wx.c) < WX_MOVE) return;
  wx.busy = true;
  try {
    const q = new URLSearchParams({ latitude: c[1].toFixed(3), longitude: c[0].toFixed(3), timezone: 'auto', forecast_days: 7,
      current: 'temperature_2m,apparent_temperature,weather_code,is_day,precipitation,snowfall,wind_speed_10m,wind_gusts_10m,wind_direction_10m,uv_index',
      hourly: 'temperature_2m,weather_code,precipitation,wind_gusts_10m,is_day,visibility',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,rain_sum,showers_sum,snowfall_sum,uv_index_max,wind_speed_10m_max,wind_gusts_10m_max,wind_direction_10m_dominant' });
    const d = await (await fetch(`${WX_URL}?${q}`)).json();
    if (!d.current) throw new Error(d.reason || 'geen weer');
    if (WX_DEMO) wxDemo(d);
    Object.assign(wx, { data: d, at: Date.now(), c, name: null });
    wxChip();
    wxName();
  } catch (e) { /* geen weer: het chipje blijft zoals het was */ }
  wx.busy = false;
}
function wxChip() {
  const d = wx.data;
  $('wx').hidden = !d;
  if (!d) return;
  const c = wxCode(d.current.weather_code, d.current.is_day);
  $('wxic').className = `ti ${c.icon} ${c.tone}`;
  $('wxt').textContent = wxDeg(d.current.temperature_2m);
  const i = wxNowIdx(d);
  $('wxalert').hidden = !wxAlerts(d, i, i + 12).length;
  wxClock();
  const time = $('wxtime').textContent;
  $('wx').setAttribute('aria-label', `${c.text}, ${wxDeg(d.current.temperature_2m)}${time ? `, ${time}` : ''}`);
}
// Is het daar nu een andere tijd dan hier: de tijd van daar, klein en grijs onder het icoon en de temperatuur (Rik, 26 dec)
const wxThere = d => typeof d.utc_offset_seconds === 'number' && d.utc_offset_seconds !== -new Date().getTimezoneOffset() * 60;
function wxClock() {
  const d = wx.data, on = d && wxThere(d);
  $('wxtime').hidden = !on;
  $('wxtime').textContent = on ? new Date(Date.now() + d.utc_offset_seconds * 1000)
    .toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) : '';
}
// Gelijk met de klok verspringen
(function tick() { setTimeout(() => { wxClock(); tick(); }, 60000 - Date.now() % 60000 + 50); })();
function wxSoon() { clearTimeout(wx.timer); wx.timer = setTimeout(wxFetch, 700); }
map.on('moveend', wxSoon);
map.once('load', wxSoon);
setInterval(wxFetch, 60000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { wxClock(); wxSoon(); } });

// Plaatsnaam bij het weer: de stad of het dorp, buiten Nederland met het land
// De plaatsnaam boven het weerpaneel. Photon is soms traag of overbelast: dan na 4 s Nominatim.
async function wxPlace(c) {
  const label = (town, country) => [town, ['Nederland', 'Netherlands'].includes(country) ? '' : country].filter(Boolean).join(', ') || null;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 4000);
  try {
    const p = (await (await fetch(`${PHOTON.replace('/api/', '/reverse')}?lat=${c[1]}&lon=${c[0]}&limit=1`, { signal: ctl.signal })).json()).features[0].properties;
    const n = label(p.city || p.town || p.village || p.district || p.county || p.name || p.state, p.country);
    if (n) return n;
  } catch (e) { /* door naar Nominatim */ } finally { clearTimeout(timer); }
  try {
    const wait = nominatimAt + 1100 - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    nominatimAt = Date.now();
    const q = new URLSearchParams({ lat: c[1].toFixed(4), lon: c[0].toFixed(4), format: 'jsonv2', zoom: '10', 'accept-language': LANG });
    const a = (await (await fetch(`https://nominatim.openstreetmap.org/reverse?${q}`)).json()).address || {};
    return label(a.city || a.town || a.village || a.municipality || a.county || a.state, a.country);
  } catch (e) { return null; }
}
// Alvast opzoeken zodra er weer is, zodat de naam er staat als je het paneel opent
function wxName() {
  const d = wx.data;
  if (!d || wx.name || wx.naming === d) return;
  wx.naming = d;
  wxPlace(wx.c).then(n => {
    if (wx.data !== d) return;
    wx.naming = null;
    if (!n) return;
    wx.name = n;
    const head = document.querySelector('.psheet.wxsheet .t1');
    if (head) head.textContent = n;
  });
}

// De neerslagtegel: regen, sneeuw of hagel
function wxPrecipTile(day, cur) {
  const kind = wxKind(day, 0), rain = day.precipitation_sum[0], cm = day.snowfall_sum?.[0] || 0;
  const nu = cur.snowfall >= 0.05 ? `nu ${dec(cur.snowfall.toFixed(1))} cm`
    : cur.precipitation >= 0.05 ? `nu ${dec(cur.precipitation.toFixed(1))} mm` : 'nu droog';
  if (kind === 'hail') return `<div class="wxtile hail"><div class="wxl">Hagel</div><div class="wxv">${WX_HAIL}kans</div><div class="wxs">bij onweer</div></div>`;
  if (kind === 'snow') return `<div class="wxtile"><div class="wxl">Sneeuw</div><div class="wxv">${wxFlake(cm)}${wxCm(cm)} <small>cm</small></div><div class="wxs">${nu}</div></div>`;
  return `<div class="wxtile"><div class="wxl">Neerslag</div><div class="wxv">${wxDrop(rain)}${Math.round(rain)} <small>mm</small></div><div class="wxs">${nu}</div></div>`;
}

// Zonsopgang, hoogste stand en zonsondergang vandaag, in minuten van de dag in de tijd van daar ('off': seconden voor UTC).
// Formules van NOAA, voor het midden van de kaart zelf (het weer geldt voor een vak van kilometers, dat scheelt al gauw een minuut).
// Zon de hele dag op of onder: geen op- en ondergang (null)
function sunTimes(lat, lon, off, now = Date.now()) {
  const day0 = Math.floor((now + off * 1000) / 864e5) * 864e5 - off * 1000, S = x => Math.sin(rad(x)), C = x => Math.cos(rad(x));
  // Declinatie (graden) en tijdsvereffening (minuten) op een moment
  const sun = ms => {
    const T = (ms / 864e5 - 10957.5) / 36525, L = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360, M = 357.52911 + T * (35999.05029 - T * 0.0001537);
    const e = 0.016708634 - T * 0.000042037, c = S(M) * (1.914602 - T * 0.004817) + S(2 * M) * 0.019993 + S(3 * M) * 0.000289;
    const om = 125.04 - 1934.136 * T, lam = L + c - 0.00569 - 0.00478 * S(om), eps = 23.439291 - T * 0.0130042 + 0.00256 * C(om);
    const y = Math.tan(rad(eps / 2)) ** 2;
    return { dec: Math.asin(S(eps) * S(lam)), eq: 4 / rad(1) * (y * S(2 * L) - 2 * e * S(M) + 4 * e * y * S(M) * C(2 * L) - y * y / 2 * S(4 * L) - 1.25 * e * e * S(2 * M)) };
  };
  // side: -1 op, 0 hoogste stand, 1 onder; een paar keer, met de zon zoals hij op dat moment staat
  const at = side => {
    let m = 720;
    for (let k = 0; k < 4; k++) {
      const { dec, eq } = sun(day0 + m * 6e4), h = (S(-0.833) - S(lat) * Math.sin(dec)) / (C(lat) * Math.cos(dec));
      if (side && Math.abs(h) > 1) return null;
      m = 720 - 4 * lon - eq + off / 60 + (side ? side * 4 * Math.acos(h) / rad(1) : 0);
    }
    return ((Math.round(m) % 1440) + 1440) % 1440;
  };
  return { up: at(-1), noon: at(0), down: at(1) };
}

// Luchtkwaliteit per dag: de hoogste waarde van de Europese index (EAQI), voor de hele wereld dezelfde. Pas opgehaald als je het
// weer opent. De verwachting gaat een dag of vier, vijf vooruit; een dag met minder dan 12 uren telt niet mee
const AIR_URL = 'https://air-quality-api.open-meteo.com/v1/air-quality';
const AIR_LEVELS = [[40, 'uv1'], [60, 'uv2'], [80, 'uv3'], [100, 'uv4'], [Infinity, 'uv5']];
async function wxAir(d) {
  if (d.air) return d.air;
  const q = new URLSearchParams({ latitude: wx.c[1].toFixed(3), longitude: wx.c[0].toFixed(3), timezone: 'auto', forecast_days: 7, hourly: 'european_aqi' });
  const r = await fetch(`${AIR_URL}?${q}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('geen luchtkwaliteit');
  const h = (await r.json()).hourly;
  return d.air = d.daily.time.map(t => {
    const l = h.european_aqi.filter((v, i) => v != null && h.time[i].startsWith(t));
    return l.length < 12 ? null : Math.round(Math.max(...l));
  });
}
// Deeltjes: drie stipjes van verschillende grootte
const airIcon = cls => `<i class="ti ${cls}" aria-hidden="true"><svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor"><circle cx="15.6" cy="8" r="5"/><circle cx="6.4" cy="12.4" r="4.2"/><circle cx="14.4" cy="18.8" r="3.5"/></svg></i>`;
const AIR_NONE = airIcon('wxnone') + '–';
// De rij onder de week invullen; lukt het niet, dan verdwijnt hij
function wxAirFill(body, d) {
  const cells = [...body.querySelectorAll('.wxair')];
  wxAir(d).then(air => {
    if (air.every(v => v == null)) throw new Error('geen luchtkwaliteit');
    cells.forEach((el, k) => {
      const v = air[k];
      if (v != null) el.innerHTML = airIcon(AIR_LEVELS.find(([m]) => v <= m)[1]) + v;
    });
  }).catch(() => { cells.forEach(el => el.remove()); body.querySelector('.wxairx')?.remove(); });
}

async function openWeather() {
  const d = wx.data;
  if (!d) return;
  const cur = d.current, day = d.daily, now = wxNowIdx(d), c = wxCode(cur.weather_code, cur.is_day);
  // In een andere tijdzone: de tijden zijn die van daar
  const there = wxThere(d);
  const body = parkSheetShell('Weer', `Bijgewerkt ${cur.time.slice(11, 16)}${there ? ' (tijd daar)' : ''}`, `<span class="wxbig">${wxIcon(cur.weather_code, cur.is_day)}</span>`);
  body.closest('.psheet').classList.add('wxsheet');
  const head = body.closest('.psheet').querySelector('.t1');
  if (wx.name) head.textContent = wx.name;
  else wxName();

  const alerts = wxAlerts(d, now, now + 24);
  // Begint het pas morgen (in de tijd van daar), dan staat dat erbij (Rik, 31 dec)
  const morrow = a => (d.hourly.time[a.i].slice(0, 10) > cur.time.slice(0, 10) ? `${t('morgen')} ` : '');
  const wind = bft(cur.wind_speed_10m), uv = Math.round(day.uv_index_max[0]), lvl = uvLevel(uv);
  let html = `<div class="wxnow"><span class="wxtemp">${wxDeg(cur.temperature_2m)}</span><div><div class="wxdesc">${c.text}</div>`
    + `<div class="wxfeel">Voelt als ${wxDeg(cur.apparent_temperature)} · ${wxDeg(day.temperature_2m_min[0])} tot ${wxDeg(day.temperature_2m_max[0])}</div></div></div>`;
  for (const a of alerts) html += `<div class="wxwarn" data-wx="${a.what}" role="button" tabindex="0"><i class="ti ti-alert-triangle" aria-hidden="true"></i><span>${a.what}, ${morrow(a)}${a.from}–${a.to}</span></div>`;
  html += '<div class="wxtiles">'
    + wxPrecipTile(day, cur)
    + `<div class="wxtile"><div class="wxl">UV</div><div class="wxv"><i class="ti ti-uv-index ${lvl[2]}" aria-hidden="true"></i>${uv}</div><div class="wxs">${lvl[1]}</div></div>`
    + `<div class="wxtile"><div class="wxl">Wind</div><div class="wxv"><i class="ti ti-arrow-up wxarrow" style="color:${wxWindCol(wind)};transform: rotate(${cur.wind_direction_10m + 180}deg)" aria-hidden="true"></i>${wind} <small>Bft</small></div>`
    + `<div class="wxs">uit het ${compassNL(cur.wind_direction_10m)}</div></div>`
    + '</div>';
  // De komende uren
  const h = d.hourly;
  html += '<div class="wxhours">';
  for (let i = now; i < Math.min(now + 24, h.time.length); i++) {
    const r = wxRisk(h, i);
    html += `<div class="wxh${r ? ' risk' : ''}"${r ? ` data-wx="${r}" role="button" tabindex="0"` : ''}><span class="wxw">${r ? '<i class="ti ti-alert-triangle" aria-hidden="true"></i>' : ''}</span><span>${i === now ? 'Nu' : h.time[i].slice(11, 13)}</span>${wxIcon(h.weather_code[i], h.is_day[i])}<b>${wxDeg(h.temperature_2m[i])}</b>`
      + `<span class="wxp">${h.precipitation[i] >= 0.1 ? dec(h.precipitation[i].toFixed(1)) : ''}</span></div>`;
  }
  html += '</div>';
  // De week, met een balkje van laagste tot hoogste temperatuur
  const lo = Math.min(...day.temperature_2m_min), hi = Math.max(...day.temperature_2m_max), span = Math.max(1, hi - lo);
  const tips = {};
  html += '<div class="wxweek">';
  day.time.forEach((t, k) => {
    const [y, m, dd] = t.split('-').map(Number);
    const name = k === 0 ? 'Vand.' : new Date(y, m - 1, dd).toLocaleDateString(LOCALE, { weekday: 'short' }).replace('.', '');
    const di = h.time.indexOf(`${t}T00:00`);
    const dayAlerts = di >= 0 ? wxAlerts(d, k === 0 ? now : di, di + 24) : [];
    if (day.precipitation_sum[k] >= 25 && !dayAlerts.some(a => a.what === 'Veel regen'))
      dayAlerts.push({ what: 'Veel regen', means: `${Math.round(day.precipitation_sum[k])} mm op een dag: kans op water op de weg` });
    const warn = dayAlerts.length;
    if (warn) tips[k] = dayAlerts;
    const mn = day.temperature_2m_min[k], mx = day.temperature_2m_max[k];
    const top = (hi - mx) / span * 100, bot = (mn - lo) / span * 100;
    const b = bft(day.wind_speed_10m_max[k]), u = Math.round(day.uv_index_max[k]), mm = day.precipitation_sum[k];
    html += `<div class="wxcol${k ? '' : ' today'}"${warn ? ` data-day="${k}" role="button" tabindex="0"` : ''}><span class="wxw">${warn ? '<i class="ti ti-alert-triangle" aria-hidden="true"></i>' : ''}</span>`
      + `<span class="wxdn">${name}</span>${wxIcon(day.weather_code[k], 1)}`
      + `<b class="wxhi">${wxDeg(mx)}</b><span class="wxvbar"><i style="top:${top}%;bottom:${bot}%;background:linear-gradient(0deg,${wxColor(mn)},${wxColor((mn + mx) / 2)},${wxColor(mx)})"></i></span><span class="wxlo">${wxDeg(mn)}</span>`
      + `<span class="wxex">${{ hail: `${WX_HAIL}hagel`, snow: `${wxFlake(day.snowfall_sum[k])}${wxCm(day.snowfall_sum[k])} cm` }[wxKind(day, k)] || `${wxDrop(mm)}${Math.round(mm)}`}</span>`
      + `<span class="wxex"><i class="ti ti-arrow-up wxarrow" style="color:${wxWindCol(b)};transform:rotate(${day.wind_direction_10m_dominant[k] + 180}deg)" aria-hidden="true"></i>${b} ${compassNL(day.wind_direction_10m_dominant[k])}</span>`
      + `<span class="wxex"><i class="ti ti-uv-index ${uvLevel(u)[2]}" aria-hidden="true"></i>${u}</span>`
      + `<span class="wxex wxair">${AIR_NONE}</span></div>`;
  });
  // Zon: op, op zijn hoogst en onder
  const zon = sunTimes(wx.c[1], wx.c[0], d.utc_offset_seconds || 0);
  html += '</div><div class="wxsun">' + [['Zonsopgang', 'ti-sunrise', zon.up], ['Hoogste stand', 'ti-sun', zon.noon], ['Zonsondergang', 'ti-sunset', zon.down]]
    .map(([l, icon, m]) => `<div><div class="wxl">${l}</div><div class="wxv"><i class="ti ${icon} sun" aria-hidden="true"></i>${m == null ? '–' : ohTime(m)}</div></div>`).join('');
  html += '</div><div class="vexpl">Weer van Open-Meteo, voor het midden van de kaart. Waarschuwingen zijn een eigen inschatting, geen officiële code.</div>'
    + '<div class="vexpl wxairx">Luchtkwaliteit van CAMS, volgens de Europese index: hoe lager, hoe schoner.</div>';
  body.innerHTML = html;
  wxAirFill(body, d);
  // Tik op een uur of dag met een driehoekje: wat de waarschuwing betekent
  body.querySelectorAll('.wxh[data-wx]').forEach(el => el.addEventListener('click', () =>
    wxTip(el.querySelector('.wxw') || el, wxTipLines([{ what: el.dataset.wx }]))));
  body.querySelectorAll('.wxcol[data-day]').forEach(el => el.addEventListener('click', () =>
    wxTip(el.querySelector('.wxw') || el, wxTipLines(tips[el.dataset.day]))));
  body.querySelectorAll('.wxwarn[data-wx]').forEach(el => el.addEventListener('click', () =>
    wxTip(el, wxTipLines([{ what: el.dataset.wx }]))));
}
$('wx').addEventListener('click', e => { e.stopPropagation(); openWeather(); });

// ---------- Waar naartoe?: zakt weg als je de kaart verschuift ----------
function peek(on) {
  const idle = $('bottom-idle');
  if (idle.classList.contains('peek') === on) return;
  idle.classList.toggle('peek', on);
  placeRecenter();
}
map.on('dragstart', e => { if (e.originalEvent && !inSearch() && !$('bottom-idle').hidden) peek(true); });
// Ingeklapt: een tik op het randje haalt hem terug, niet de knoppen eronder
$('bottom-idle').addEventListener('click', e => {
  if (!$('bottom-idle').classList.contains('peek')) return;
  e.stopPropagation();
  e.preventDefault();
  peek(false);
}, true);
// Omhoog vegen haalt hem terug, omlaag vegen klapt hem in
let peekY = null;
$('bottom-idle').addEventListener('pointerdown', e => { peekY = e.clientY; });
$('bottom-idle').addEventListener('pointerup', e => {
  if (peekY == null) return;
  const dy = e.clientY - peekY;
  peekY = null;
  if (dy < -20) peek(false);
  else if (dy > 30) peek(true);
});
$('bottom-idle').addEventListener('pointercancel', () => { peekY = null; });

// ---------- Eigen vertrekpunt vanaf de kaart ----------
// null: vanaf je huidige locatie (standaard); een plek; of false: nog geen vertrekpunt (Zoek locatie)
let homeStart = null, startMarker = null;
function setHomeStart(p) {
  homeStart = p;
  if (p && p.naming) p.naming.then(() => { if (homeStart === p) { delete p.naming; setHomeStart(p); } });
  const none = p === false;
  $('fromrow').hidden = none;
  $('fromname').textContent = p ? withoutPostcode(p.name) : 'huidige locatie';
  $('fromrow').firstElementChild.className = 'ti ' + (p ? 'ti-flag' : 'ti-current-location');
  if (startMarker) { startMarker.remove(); startMarker = null; }
  if (p) {
    const el = document.createElement('div');
    el.className = 'startmark';
    startMarker = new maplibregl.Marker({ element: el }).setLngLat([p.lon, p.lat]).addTo(map);
  }
  placeRecenter();
}
// Kruisje: niet vanaf hier vertrekken; dan eerst een vertrekpunt zoeken
$('fromx').addEventListener('click', e => { e.stopPropagation(); setHomeStart(false); });
// Tik op de Vanaf-regel: de kaart gaat naar het vertrekpunt (of weer naar je eigen positie)
$('fromrow').addEventListener('click', () => {
  if (!homeStart) { follow(); return; }
  stopFollowing();
  map.flyTo({ center: ll(homeStart), zoom: Math.max(map.getZoom(), 15), bearing: 0, pitch: 0,
    padding: camPadding(), duration: 1200, essential: true });
});
setHomeStart(false);
// Hoe de kaart stond toen je vanaf de gevonden plek verder ging: annuleren zet hem zo terug
const camNow = () => ({ center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch(), padding: map.getPadding() });
// Vanaf: de plek wordt het vertrekpunt; in de planner eronder Waar naartoe? De kaart blijft staan.
function placeFrom(p) {
  const cam = camNow();
  clearLook();
  openSheet();
  plan.from = p;
  plan.cam = cam;
  stops = [p, null];
  showOverview();
}
// Route: meteen de planner, vanaf je eigen positie (die komt erboven)
function placeTo(p, from = HERE) {
  const cam = camNow();
  clearLook();
  openSheet();
  plan.from = p;
  plan.cam = cam;
  stops = [from, p];
  showOverview();
}
// Nabij: In de buurt rond deze plek; wat je kiest vervangt de plek (via het vertrekpunt-kiezen)
let nearFrom = null;  // de plek waar Nabij vandaan kwam: terug zonder kiezen = weer die plek
function placeNear(p) {
  openSheet();
  forgetPreview();
  stops = [p];
  nearFrom = p;
  showText(0, 'start');
  // Meteen In de buurt, zonder de bewaarde tab te veranderen
  listTab = 'near';
  document.querySelectorAll('.tabs button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === 'near')));
  field().blur();
  showRecent();
}
// De neutrale plek (na Zoek of Pin): Vanaf zoekt een bestemming, Route zoekt een vertrekpunt; daarna het overzicht.
// Terug zonder te kiezen: weer deze plek.
let foundBack = null;
function placeAsk(p, row) {
  const cam = camNow();
  clearLook();
  openSheet();
  plan.from = p;
  plan.cam = cam;
  foundBack = p;
  stops = row ? [p, null] : [null, p];
  showText(row, 'overview');
}
// Nabij: In de buurt rond de gevonden plek
$('foundnear').addEventListener('click', () => { const p = found; clearLook(); metroClose(); placeNear(p); });
$('foundshare').addEventListener('click', () => sharePlace(found));
$('foundfrom').addEventListener('click', () => placeAsk(found, 1));
$('foundto').addEventListener('click', () => placeAsk(found, 0));
// Tik op de gevonden plek: een andere plaats zoeken
// Een tik op de gekozen plek: zoeken, met die plek grijs in het veld (het x-je haalt hem weg) en Nabij vanaf daar.
// Terug zonder iets te kiezen: weer die plek.
$('foundfield').addEventListener('click', () => {
  const p = found;
  clearLook();
  if (!p) { openSearch(); return; }
  metroClose();
  openSheet();
  forgetPreview();
  stops = [p];
  nearFrom = p;
  showText(0, 'start');
});
$('qhere').addEventListener('click', () => {
  if (!gpsOn) startGps();
  useChoice(HERE);
});
$('foundx').addEventListener('click', () => { clearLook(); clearTrail(); });

// ---------- Lang drukken op de kaart: route, vertrekpunt of een pin ----------
// Tikken in een menu of op een pin is niet ook een tik (of sleep) op de kaart
const shield = el => ['pointerdown', 'mousedown', 'touchstart', 'click', 'dblclick', 'wheel', 'contextmenu', 'keydown']
  .forEach(t => el.addEventListener(t, e => e.stopPropagation(), { passive: true }));

let placeMenu = null;
function closePlaceMenu() {
  if (!placeMenu) return;
  placeMenu.remove();
  placeMenu = null;
}

// De favoriet die precies op deze plek staat (binnen een meter of twee)
const favAt = p => favPlaces().find(q => dist([q.lon, q.lat], [p.lon, p.lat]) < 2) || null;
// known: een plek waarvan we de naam al hebben (de grijze zoekpin); anders zoeken we het adres op
function openPlaceMenu(at, pin = null, known = null) {
  closePlaceMenu();
  const el = document.createElement('div');
  el.className = 'pmenu';
  el.innerHTML = '<div class="pcard"><div class="ptitle"></div>'
    + '<button type="button" data-act="route"><i class="ti ti-route" aria-hidden="true"></i>Route hier naartoe</button>'
    + '<button type="button" data-act="start"><i class="ti ti-flag" aria-hidden="true"></i>Vertrekpunt</button>'
    + '<button type="button" data-act="near"><i class="ti ti-map-search" aria-hidden="true"></i>Zoek nabij</button>'
    + (pin ? '<button type="button" data-act="info"><i class="ti ti-info-circle" aria-hidden="true"></i>Info</button>' : '')
    + '<button type="button" data-act="share"><i class="ti ti-share" aria-hidden="true"></i>Deel</button>'
    + (pin ? '<button type="button" data-act="del" class="del"><i class="ti ti-trash" aria-hidden="true"></i>Uit favorieten halen</button>'
      : '<button type="button" data-act="pin"><i class="ti ti-map-pin-plus" aria-hidden="true"></i>Plaats pin</button>')
    + '<form class="pinform" hidden><input type="text" enterkeyhint="done" placeholder="Naam van de pin" autocomplete="off" autocorrect="off" autocapitalize="sentences">'
    + '<button type="submit" aria-label="Pin plaatsen"><i class="ti ti-check" aria-hidden="true"></i></button></form>'
    + '</div><div class="ptail"></div>';
  shield(el);
  if (known && known.term) el.querySelector('input').value = known.name;
  const p = pin ? { lat: pin.lat, lon: pin.lon, name: pin.label || pin.name, ...(pin.poi && { poi: pin.poi }) } : known ? { lat: known.lat, lon: known.lon, name: known.name, naming: known.naming, ...(known.poi && { poi: known.poi }) } : placeAt(at.lat, at.lon);
  const title = el.querySelector('.ptitle');
  title.textContent = pin ? pin.label || withoutPostcode(pin.name) : known && !known.naming ? withoutPostcode(known.name) : 'Adres zoeken…';
  if (p.naming) p.naming.then(() => { if (known) p.name = known.name; title.textContent = withoutPostcode(p.name); });
  // Bovenaan het scherm klapt het menu naar onderen
  const below = map.project([at.lon, at.lat]).y < 300;
  el.classList.toggle('below', below);
  placeMenu = new maplibregl.Marker({ element: el, anchor: below ? 'top' : 'bottom' }).setLngLat([at.lon, at.lat]).addTo(map);
  // Niet buiten het scherm: het kaartje schuift opzij, het puntje blijft op de plek
  const card = el.querySelector('.pcard'), r = card.getBoundingClientRect();
  const dx = r.left < 8 ? 8 - r.left : r.right > innerWidth - 8 ? innerWidth - 8 - r.right : 0;
  card.style.transform = `translateX(${dx}px)`;
  // Alle keuzes in beeld: past het kaartje niet tussen de bovenrand en het paneel onderin, dan schuift de kaart mee
  const top = Math.min(innerHeight, ...[...document.querySelectorAll('.card.bottom')].filter(c => !c.hidden && c.offsetHeight).map(c => c.getBoundingClientRect().top));
  const dy = r.top < 8 || r.height > top - 16 ? r.top - 8 : Math.max(0, r.bottom - (top - 8));
  if (Math.abs(dy) > 1) { stopFollowing(); map.panBy([0, dy], { duration: 250 }); }
  el.addEventListener('click', e => {
    // Het menu kan onder de vinger opengaan: loslaten na lang drukken is geen keuze
    if (Date.now() < lp.eatUntil) return;
    const b = e.target.closest('button[data-act]');
    if (b) placeAction(b.dataset.act, p, pin, el);
  });
  el.querySelector('form').addEventListener('submit', e => {
    e.preventDefault();
    addPin(p, el.querySelector('input').value.trim());
    closePlaceMenu();
  });
}

function placeAction(act, p, pin, el) {
  if (act === 'pin') {
    // Eerst een naam; de pin komt er pas bij bevestigen
    el.querySelectorAll('button[data-act]').forEach(b => { b.hidden = true; });
    const form = el.querySelector('form');
    form.hidden = false;
    form.querySelector('input').focus();
    form.querySelector('input').select();
    return;
  }
  closePlaceMenu();
  if (act === 'info') { pinInfo(pin); return; }
  if (act === 'share') { sharePlace(pin && pin.label ? { ...p, name: pin.name, title: pin.label } : p); return; }
  // Een wandelpad (het detail of de bekeken route) vergeten: dit is iets nieuws
  if (trailView) leaveTrail();
  if (state.concept && state.concept.trail) { stopRoute(true); stops = []; savedPick = null; }
  if (act === 'del') { removeFav(pin); return; }
  if (act === 'near') { placeNear(p); return; }
  if (p.naming) p.naming.then(() => { delete p.naming; if (!$('overview').hidden && stops.includes(p)) renderStops(); });
  // In de planner: de plek vervangt de bestemming of het vertrekpunt
  if (planning()) {
    if (act === 'start') { if (stops[0] && stops[0].done) p.done = true; stops[0] = p; }
    else if (stops.length < 2) stops.push(p);
    else stops[stops.length - 1] = p;
    if (stops.length < 2) stops.push(null);
    savedPick = null;
    planPeek(false);
    renderStops();
    computePreview();
    return;
  }
  // Vertrekpunt: de planner met de plek bovenaan en Waar naartoe? eronder.
  // Route hier naartoe: de planner vanaf het vertrekpunt van wat er gepland staat, anders vanaf je eigen positie.
  // Terug (grijze pijl) gaat dan naar de kaart.
  const planned = plannedStops();
  openSheet();
  plan.backHome = true;
  stops = act === 'start' ? [p, null] : [(planned && planned[0] && !planned[0].done && planned[0]) || HERE, p];
  showOverview();
}

// ---------- Een plek als code: coordinaten, plus code en geo-link ----------
// Plus codes (Open Location Code, open standaard): paren van 20 tekens, elk paar 20 keer zo fijn; na tien tekens een raster van 4 bij 5.
const PLUS = '23456789CFGHJMPQRVWX';
function plusCode(lat, lon) {
  let y = Math.floor(+((Math.min(89.9999, Math.max(-90, lat)) + 90) * 8000).toFixed(4)), x = Math.floor(+((((lon + 180) % 360 + 360) % 360) * 8000).toFixed(4)), code = '';
  for (let i = 0; i < 5; i++) {
    code = PLUS[y % 20] + PLUS[x % 20] + code;
    y = Math.floor(y / 20);
    x = Math.floor(x / 20);
  }
  return code.slice(0, 8) + '+' + code.slice(8);
}
function plusPlace(code) {
  const c = code.toUpperCase().replace('+', '');
  let lat = -90, lon = -180, h = 20, w = 20, i = 0;
  for (; i < Math.min(10, c.length - 1); i += 2) {
    if (i) { h /= 20; w /= 20; }
    lat += PLUS.indexOf(c[i]) * h;
    lon += PLUS.indexOf(c[i + 1]) * w;
  }
  for (; i < c.length; i++) {
    h /= 5;
    w /= 4;
    lat += Math.floor(PLUS.indexOf(c[i]) / 4) * h;
    lon += PLUS.indexOf(c[i]) % 4 * w;
  }
  return lat + h / 2 <= 90 && lon + w / 2 <= 180 ? { lat: lat + h / 2, lon: lon + w / 2 } : null;
}
// Een korte code (7F96+4XG) hoort bij een plaats: het vakje met die code dat het dichtst bij die plaats ligt
function plusNear(code, at) {
  const cut = 8 - code.indexOf('+'), size = 20 ** (2 - cut / 2), p = plusPlace(plusCode(at.lat, at.lon).slice(0, cut) + code);
  if (!p) return null;
  for (const k of ['lat', 'lon']) {
    if (p[k] - at[k] > size / 2) p[k] -= size;
    else if (at[k] - p[k] > size / 2) p[k] += size;
  }
  return p;
}
const coordText = p => `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;
// Staat er een plek in deze tekst? Geeft { lat, lon, name } of, bij een korte plus code, { code, town }
function spotIn(text) {
  const v = text.trim(), ok = (lat, lon, name = '') => (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon, name: /\p{L}/u.test(name) ? name.replace(/^[\s,;(]+|[\s,;(]+$/gu, '') : '' } : null);
  let m = /geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)[^?\s]*(?:\?(\S.*))?$/i.exec(v);
  // Staan de coordinaten er ook gewoon in (onze eigen gedeelde tekst), dan die: met de naam ervoor
  if (m && (/^geo:|:\/\//i.test(v) || !/\d\.\d{3,}\s*,\s+-?\d+\.\d{3,}/.test(v))) {
    let q = /(?:^|&)q=([^&]*)/.exec(m[3] || '')?.[1] || '';
    try { q = decodeURIComponent(q.replace(/\+/g, ' ')); } catch (e) { q = ''; }
    // Android: geo:0,0?q=52.37,4.90(Naam)
    const at = /^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)(?:\s*\((.*)\))?$/.exec(q);
    return at ? ok(+at[1], +at[2], at[3]) : +m[1] || +m[2] ? ok(+m[1], +m[2], q) : null;
  }
  if (/:\/\//.test(v)) return null;
  // Graden, minuten en seconden: 42°16'04.1"N 2°27'44.9"E, of graden en minuten: N 42° 16.069 E 2° 27.748
  const part = String.raw`([NSEWO]?)\s*(-?\d{1,3})\s*°\s*(\d{1,2}(?:[.,]\d+)?)\s*(?:['’′]\s*(?:(\d{1,2}(?:[.,]\d+)?)\s*(?:["”″]|['’′]{2}))?)?\s*([NSEWO]?)`;
  m = new RegExp(`${part}[\\s,;]*${part}`, 'i').exec(v);
  if (m) {
    const num = x => +(x || '0').replace(',', '.');
    const [lat, lon] = [1, 6].map(i => {
      const side = (m[i] || m[i + 4]).toUpperCase(), n = Math.abs(+m[i + 1]) + num(m[i + 2]) / 60 + num(m[i + 3]) / 3600;
      // De O is oost in het Nederlands en Duits, en west in de Romaanse talen
      return m[i + 1][0] === '-' || side === 'S' || side === 'W' || (side === 'O' && !['nl', 'de', 'en'].includes(LANG)) ? -n : n;
    });
    return ok(lat, lon, v.slice(0, m.index));
  }
  // Decimaal, ergens in de tekst (drie cijfers of meer achter de punt)
  const deg = d => `(-?\\d{1,3}\\.\\d{${d},})\\s*°?\\s*`;
  m = new RegExp(`(^|[^\\d.\\-])${deg(3)}([NS])?\\s*[,;\\s]\\s*${deg(3)}([EWO])?(?![\\d.])`, 'i').exec(v)
    || new RegExp(`^(\\(?)${deg(1)}([NS])?\\s*[,;\\s]\\s*${deg(1)}([EWO])?\\)?$`, 'i').exec(v);
  if (m) {
    const west = /w/i.test(m[5] || '') || (/o/i.test(m[5] || '') && !['nl', 'de', 'en'].includes(LANG));
    return ok(/s/i.test(m[3] || '') ? -Math.abs(m[2]) : +m[2], west ? -Math.abs(m[4]) : +m[4], m[1] === '(' ? v.slice(0, m.index).replace(/(^|[\s,;])geo\s*$/i, '') : v.slice(0, m.index));
  }
  // Met een komma als decimaalteken
  m = /^\(?(-?\d{1,2}),(\d{2,})\s*[;\s]\s*(-?\d{1,3}),(\d{2,})\)?$/.exec(v);
  if (m) return ok(+`${m[1]}.${m[2]}`, +`${m[3]}.${m[4]}`);
  m = new RegExp(`(^|[\\s,(])((?:[${PLUS}]{2}){1,4}\\+[${PLUS}]{2,7})(?=$|[\\s,)])`, 'i').exec(v);
  if (!m) return null;
  const rest = (v.slice(0, m.index) + ' ' + v.slice(m.index + m[0].length)).replace(/^[\s,()]+|[\s,()]+$/g, '');
  if (m[2].indexOf('+') < 8) return { code: m[2], town: rest };
  const p = plusPlace(m[2]);
  return p && ok(p.lat, p.lon, v.slice(0, m.index));
}
// Het zoekresultaat van zo'n plek: precies dat punt, met als naam het adres dat erbij ligt (anders de coordinaten)
async function searchSpot(spot, seq) {
  const ul = $('results');
  let p = spot;
  if (spot.code) {
    let at = searchFocus();
    if (spot.town) {
      let f = null;
      try { f = (await placeSearch(new URLSearchParams({ q: spot.town, limit: '1' }), seq)).features[0]; }
      catch (e) { if (seq === searchSeq) ul.innerHTML = '<li class="empty">Zoeken lukt nu niet. Controleer je verbinding.</li>'; return; }
      at = f && { lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] };
    }
    p = at && plusNear(spot.code, at);
  }
  if (seq !== searchSeq) return;
  if (!p) { ul.innerHTML = '<li class="empty">Niets gevonden</li>'; return; }
  const show = name => {
    const [title, ...sub] = name.split(', '), bare = name === coordText(p), d = { lat: p.lat, lon: p.lon, name };
    const li = document.createElement('li');
    li.className = 'recent airport';
    li.innerHTML = `<div class="row">${iconHtml('ti-map-pin')}<div class="rtext"><div class="r1" data-nt></div><div class="r2" data-nt></div></div></div>`;
    li.querySelector('.r1').textContent = bare ? name : title;
    li.querySelector('.r2').textContent = bare ? plusCode(p.lat, p.lon) : [sub.join(', '), coordText(p)].filter(Boolean).join(' · ');
    li.addEventListener('click', () => { field().blur(); useChoice(d); });
    firstResult = { house: d };
    ul.replaceChildren(li);
  };
  show(p.name || coordText(p));
  if (p.name) return;
  const name = await placeName(p.lat, p.lon, 200);
  if (seq === searchSeq) show(name);
}

// ---------- Delen (Rik, 29 dec: overal hetzelfde, zonder Verlocidad-link) ----------
// Overal gewone tekst: naam en adres, dan de coordinaten, de plus code en de geo-link. Daar kan elke kaart-app mee overweg, en ons eigen zoekveld ook.
// Via het deelmenu van de telefoon (Web Share, een open webstandaard): je kiest zelf WhatsApp, mail, Signal enzovoort.
async function shareText(text) {
  if (navigator.share) {
    try { await navigator.share({ text }); } catch (e) { if (e.name !== 'AbortError') toast('Delen lukt niet. Probeer het opnieuw.'); }
    return;
  }
  try { await navigator.clipboard.writeText(text); toast('Adres gekopieerd'); } catch (e) { toast('Kopiëren lukt niet.'); }
}
// Landnamen in de talen van de app -> landcode (de zoekdienst geeft ze vaak in het Engels, een geplakte tekst in de taal van de ander)
let landCodes = null;
function landCode(name) {
  if (!landCodes) {
    landCodes = new Map();
    const abc = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    for (const l of ['en', 'nl', 'de', 'fr', 'es', 'it', 'pt']) try {
      const names = new Intl.DisplayNames([l], { type: 'region', fallback: 'none' });
      for (const x of abc) for (const y of abc) { const n = names.of(x + y); if (n && !landCodes.has(fold(n))) landCodes.set(fold(n), x + y); }
    } catch (e) { /* dan blijft het land zoals het er staat */ }
  }
  return landCodes.get(fold(name));
}
const landName = cc => (regionNames && regionNames.of(cc)) || '';
// Altijd dezelfde opbouw (Rik, 29 dec: soms met land, soms niet, soms straat en stad dubbel): eerst de naam, als de plek er een heeft,
// dan een regel "straat nummer, postcode plaats, land". De naam in de app bevat vaak al delen van dat adres; die gaan voor, a (het adres
// dat bij de plek hoort) vult alleen aan wat ontbreekt.
function spotLines(p, a) {
  const same = (x, y) => !!x && !!y && fold(x) === fold(y);
  const parts = p.name === coordText(p) ? [] : p.name.split(',').map(x => x.trim()).filter(Boolean);
  let cc = a && a.country_code ? a.country_code.toUpperCase() : '', land = '', zip = '', town = '';
  if (parts.length > 1) {
    const last = parts.at(-1), c = landCode(last);
    if (cc ? (c && landName(c) === landName(cc)) || same(last, a.country) : c) { land = parts.pop(); cc = cc || c; }
  }
  // De postcode, los of (uit een geplakte tekst) samen met de plaats
  for (let i = parts.length - 1; i > 0 && !zip; i--) {
    const x = parts[i], m = /^(\d{4} ?[A-Z]{2}|\d{4,5}) (\D+)$/.exec(x), own = a && a.postcode;
    if (x.length <= 10 && /\d/.test(x) && !/[a-z]/.test(x)) { zip = x; town = parts[i + 1] || ''; parts.splice(i, 2); }
    else if (own && x.startsWith(own + ' ')) { zip = own; town = x.slice(own.length + 1); parts.splice(i, 1); }
    else if (m) { [, zip, town] = m; parts.splice(i, 1); }
  }
  // Een Nederlandse postcode (1012 JS) hoort altijd bij Nederland, ook als het adres niet op tijd binnen is
  if (!cc && !land && /^\d{4} ?[A-Z]{2}$/.test(zip)) cc = 'NL';
  land = (cc && landName(cc)) || land || (a && a.country) || '';
  const road = a ? a.road || a.pedestrian || a.footway || a.square : '';
  if (!town && parts.length > 1 && !hasStreet(parts.at(-1)) && !same(parts.at(-1), road)) town = parts.pop();
  let street = parts.length > 1 || (parts.length && (hasStreet(parts[0]) || same(parts[0], road))) ? parts.pop() : '';
  const title = p.title || parts.join(', ');
  // Een stad of dorp: alleen de naam en het land
  const place = !street && (p.z || (a && same(title, addrTown(a))));
  if (a && !place) {
    street = street || addrStreet(a);
    town = town || addrTown(a) || a.hamlet || a.county || '';
    zip = zip || a.postcode || '';
  }
  zip = zip.replace(/^(\d{4}) ?([A-Z]{2})$/, '$1 $2');
  const city = [place ? '' : zip, town].filter(Boolean).join(' '), end = same(land, town) ? '' : land;
  if (place) return [[title, same(title, town) ? '' : city, same(title, land) ? '' : end].filter(Boolean).join(', ')];
  return [same(title, street) ? '' : title, [street, city, end].filter(Boolean).join(', ')].filter(Boolean);
}
const geoText = p => `geo (${coordText(p)})`, plusText = p => plusCode(p.lat, p.lon);
const spotText = (p, a) => [...spotLines(p, a), geoText(p), plusText(p)].join('\n');
// Een route (Rik, 2 jan): elk adres op een eigen regel, met daarin wat je hebt aangevinkt. Een adres zonder eigen naam heet naar zijn straat.
const SHARE_PARTS = { name: 'Naam', addr: 'Adres', geo: 'Geo', plus: 'Plus code' };
let sharePick = [];   // ingelezen bij store
function stopPart(p, a, k) {
  if (k === 'geo') return geoText(p);
  if (k === 'plus') return plusText(p);
  const l = spotLines(p, a);
  return k === 'addr' ? l.at(-1) || '' : l.length > 1 ? l[0] : (l[0] || '').split(', ')[0];
}
function stopText(p, a) {
  const on = k => sharePick.includes(k), part = k => stopPart(p, a, k);
  // Zonder eigen naam staat de naam al vooraan in het adres
  const name = on('name') && !(on('addr') && spotLines(p, a).length < 2);
  return [name && part('name'), on('addr') && part('addr'), on('geo') && part('geo'), on('plus') && part('plus')].filter(Boolean).join(', ') || geoText(p);
}
// De adressen erbij; duurt het te lang, dan zonder: het deelmenu mag alleen vlak na de tik open
async function sharePlaces(list, show = spotText) {
  const late = new Promise(r => setTimeout(r, 2500, null));
  const found = await Promise.all(list.map(p => Promise.race([Promise.all([addressOf(p), p.naming]).then(x => x[0], () => null), late])));
  shareText(list.map((p, i) => show(p, found[i])).join('\n'));
}
const sharePlace = p => sharePlaces([p]);
// Vanuit de planner: de bestemming, de route als tekst (alle adressen onder elkaar), of de route als GPX: de open standaard voor
// routes, voor een fietscomputer of een andere route-app. Nooit je huidige locatie.
// Onderweg de hele rit, met het begin en wat je gehad hebt
const shareStops = () => stops.filter(s => s && !s.here);
const shareDest = () => { const l = filled().at(-1); return l && !l.here ? l : null; };
// Zit er een straat met huisnummer in de naam?
const hasStreet = name => name.split(',').some(x => /\p{L}.*\s\d/u.test(x.trim()));
function syncShare() {
  const d = shareDest();
  $('pshare').hidden = !d && shareStops().length < 2;
  // De adressen alvast ophalen: het deelmenu mag alleen vlak na de tik open
  shareStops().reverse().forEach(addressOf);
}
// Met de lijn zoals die op de kaart staat (adressen als punten erbij); is er geen lijn, dan alleen de adressen als route.
// Een stuk van of naar je huidige locatie gaat niet mee.
function routeGpx(list) {
  const x = v => String(v).replace(/[\u0000-\u001f]/g, ' ').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const name = `<name>${x(list.map(p => p.name.split(', ')[0]).join(' → '))}</name>`, at = (tag, lat, lon, more = '') => `<${tag} lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}">${more}</${tag}>\n`;
  const all = filled(), n = previewNav, past = drivenLine(), segs = past ? [{ pts: past, end: 0 }] : [];
  if (n && !ovOn && n.legs.length === all.length - 1) {
    n.legs.forEach((l, k) => {
      if (all[k].here && !(past && !k) || all[k + 1].here) return;
      const from = k ? n.legs[k - 1].endIdx : 0, part = n.shape.slice(from, l.endIdx + 1);
      if (segs.length && segs.at(-1).end === from) { segs.at(-1).pts.push(...part.slice(1)); segs.at(-1).end = l.endIdx; }
      else segs.push({ pts: part, end: l.endIdx });
    });
  }
  const points = tag => list.map(p => at(tag, p.lat, p.lon, `<name>${x(p.name)}</name>`)).join('');
  return '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Verlocidad" xmlns="http://www.topografix.com/GPX/1/1">\n'
    + (segs.length ? `${points('wpt')}<trk>${name}<type>${{ auto: 'driving', bicycle: 'cycling' }[travelMode] || 'walking'}</type>\n`
      + segs.map(g => `<trkseg>\n${g.pts.map(([lon, lat]) => at('trkpt', lat, lon)).join('')}</trkseg>\n`).join('') + '</trk>\n'
      : `<rte>${name}\n${points('rtept')}</rte>\n`) + '</gpx>\n';
}
async function shareGpx(list) {
  const file = new File([routeGpx(list)], 'route.gpx', { type: 'application/gpx+xml' });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); return; }
    // Kan de browser geen GPX delen: het bestand bewaren
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (e) { if (e.name !== 'AbortError') toast('Delen lukt niet. Probeer het opnieuw.'); }
}
// ---------- Een route van iemand anders: een GPX-bestand of een geplakte gedeelde route ----------
// Tekst met twee of meer plekken: de regels tot en met de coordinaten zijn de naam; plus code en geo-link van dezelfde plek tellen niet nog eens
function spotsIn(text) {
  const out = [];
  let name = [];
  for (const line of text.split(/[\r\n]+/).map(x => x.trim()).filter(Boolean)) {
    const p = spotIn(line);
    if (!p || p.code) { name.push(line); continue; }
    const last = out.at(-1);
    if (last && !name.length && !p.name && dist(ll(last), ll(p)) < 30) continue;
    out.push({ lat: p.lat, lon: p.lon, name: [...name, p.name].filter(Boolean).join(', ').slice(0, 160) || coordText(p) });
    name = [];
  }
  return out;
}
function readGpx(text, file = '') {
  const doc = new DOMParser().parseFromString(text.replace(/^[^<]+/, ''), 'text/xml'), all = (el, tag) => [...el.getElementsByTagNameNS('*', tag)];
  const kid = (el, tag) => { const c = el && [...el.children].find(x => x.localName === tag); return c ? c.textContent.trim() : ''; };
  const pts = list => list.map(e => ({ lat: +e.getAttribute('lat'), lon: +e.getAttribute('lon'), name: kid(e, 'name') }))
    .filter(p => Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 && (p.lat || p.lon));
  const trk = all(doc, 'trk'), rte = all(doc, 'rte')[0], meta = all(doc, 'metadata')[0];
  // Meer sporen: achter elkaar zolang ze op elkaar aansluiten
  let line = [];
  for (const seg of trk.flatMap(t => all(t, 'trkseg'))) {
    const c = pts(all(seg, 'trkpt')).map(ll);
    if (line.length && c.length && seg.parentNode !== trk[0] && dist(line.at(-1), c[0]) > 500) break;
    line.push(...c);
  }
  const via = rte ? pts(all(rte, 'rtept')) : [];
  let named = [...pts(all(doc, 'wpt')), ...via].filter(p => p.name);
  // Een route met veel punten is zelf de lijn; met een paar punten zijn het de adressen
  if (line.length < 2 && via.length > 25) line = via.map(ll);
  if (via.length > 25) named = named.filter(p => !via.includes(p));
  line = line.filter((p, i) => !i || p[0] !== line[i - 1][0] || p[1] !== line[i - 1][1]);
  const type = (kid(trk[0], 'type') || kid(rte, 'type')).toLowerCase();
  const mode = /cycl|bik|fiets|velo/.test(type) ? 'bicycle' : /driv|car|auto|motor/.test(type) ? 'auto' : /walk|hik|run|foot|wandel|lopen/.test(type) ? 'pedestrian' : travelMode;
  const title = kid(trk[0], 'name') || kid(rte, 'name') || kid(meta, 'name') || file.replace(/\.[a-z]+$/i, '') || 'GPX';
  if (line.length > 1) return { title, mode, line, named };
  return via.length > 1 ? { title, mode, stops: via.map(p => ({ ...p, name: p.name || coordText(p) })) } : null;
}
// Minder punten zonder dat de lijn meer dan 4 m verschuift (een opname heeft er vaak een per seconde)
function thinLine(line, keep) {
  const on = new Set([0, line.length - 1, ...keep]), marks = [...on].sort((a, b) => a - b), todo = marks.slice(1).map((b, k) => [marks[k], b]);
  const kx = Math.cos(rad(line[0][1])) * 111320, ky = 110540;
  while (todo.length) {
    const [a, b] = todo.pop(), ux = (line[b][0] - line[a][0]) * kx, uy = (line[b][1] - line[a][1]) * ky, l2 = ux * ux + uy * uy;
    let far = 4, at = -1;
    for (let i = a + 1; i < b; i++) {
      const x = (line[i][0] - line[a][0]) * kx, y = (line[i][1] - line[a][1]) * ky, f = l2 ? Math.max(0, Math.min(1, (x * ux + y * uy) / l2)) : 0, d = Math.hypot(x - f * ux, y - f * uy);
      if (d > far) { far = d; at = i; }
    }
    if (at > 0) { on.add(at); todo.push([a, at], [at, b]); }
  }
  return [...on].sort((a, b) => a - b);
}
const GPX_SPEED = { pedestrian: TRAIL_SPEED, bicycle: 16 / 3.6, auto: 60 / 3.6 };
// Van een lijn een route: precies die lijn (dus niet herberekenen, net als een wandelpad), zo mogelijk door de routedienst op de
// kaart gelegd, zodat de afslagen en de stem erbij komen. Lukt dat niet (los terrein, te lang), dan alleen de lijn
async function gpxRoute(g) {
  const line = g.line, n = line.length - 1, at = p => { let b = 0, d = Infinity; line.forEach((q, i) => { const x = dist(q, ll(p)); if (x < d) { d = x; b = i; } }); return { i: b, d }; };
  const round = dist(line[0], line[n]) < 100, near = (p, i) => p && dist(ll(p), line[i]) < 100, names = new Map(), list = g.named;
  if (near(list.at(-1), n) && (list.length > 1 || !round)) names.set(n, list.at(-1).name);
  if (near(list[0], 0) && (list.length > 1 || !names.size)) names.set(0, list[0].name);
  if (list.length <= 25) for (const p of list) {
    const x = at(p);
    if (x.d < 100 && ![...names].some(([i, name]) => i === x.i || name === p.name)) names.set(x.i, p.name);
  }
  const [a, b] = await Promise.all([names.has(0) ? '' : trailPlace(line[0]).catch(() => ''), names.has(n) || round ? '' : trailPlace(line[n]).catch(() => '')]);
  if (!names.has(0)) names.set(0, 'Begin' + (a ? ' · ' + a : ''));
  if (!names.has(n)) names.set(n, round ? 'Eind (terug bij begin)' : 'Eind' + (b ? ' · ' + b : ''));
  return gpxNav(line, [...names].map(([i, name]) => ({ i, name })).sort((x, y) => x.i - y.i), g.title, g.mode);
}
async function gpxNav(line, pts, title, mode) {
  const keep = thinLine(line, pts.map(p => p.i)), idx = new Map(keep.map((i, k) => [i, k]));
  line = keep.map(i => line[i]);
  const bare = trailNav(line, pts.map(p => ({ i: idx.get(p.i), name: p.name })), title), stopsList = bare.stops;
  const marks = [0, ...bare.nav.legs.map(l => l.endIdx)];
  let nav = await walkTrace(line, stopsList, marks, mode).catch(() => null);
  if (nav && (Math.abs(nav.total / bare.nav.total - 1) > .1 || strays(nav, bare.nav) || strays(bare.nav, nav))) nav = null;
  const voiced = !!nav;
  nav = nav || bare.nav;
  if (!voiced || mode === 'bicycle') {
    for (const l of nav.legs) l.time = (l.end - l.begin) / GPX_SPEED[mode];
    nav.time = nav.legs.reduce((t, l) => t + l.time, 0);
  }
  return { nav: Object.assign(nav, { mode, trail: true, gpx: voiced }), stops: stopsList };
}
// Bewaren bij Routes en openen in de planner
async function openGpx(g) {
  if (g.stops) { openStops(g.stops, g.mode); return; }
  toast('Route berekenen…', 20000);
  const { nav, stops: list } = await gpxRoute(g);
  const same = loadSaved().find(r => savedSig(r) === sigOf(list, g.mode));
  // Een andere route met dezelfde plekken: de titel erbij, anders halen we ze door elkaar
  if (same && same.label !== g.title) list[0].name += ` (${g.title})`;
  const sig = sigOf(list, g.mode), old = loadSaved().find(r => savedSig(r) === sig);
  const r = { id: old ? old.id : Date.now().toString(36), stops: list.map(place), mode: g.mode, km: Math.round(nav.total / 100) / 10, offline: false, bookmark: true, trail: true, sig, label: g.title };
  await (await caches.open(ROUTE_CACHE)).put(routeUrl(r.id), new Response(JSON.stringify(freshNav(nav))));
  storeSaved([r, ...loadSaved().filter(x => x.id !== r.id)]);
  $('toast').hidden = true;
  await openSaved(r);
}
function openStops(list, mode) {
  stops = list.map(place);
  if (mode) setTravelMode(mode);
  savedPick = null;
  plan.backHome = true;
  plan.from = null;
  showOverview();
}
const gpxFail = () => toast('Deze route kan ik niet lezen');
async function gpxFile(file) {
  const g = readGpx(await file.text(), file.name);
  if (!g) { gpxFail(); return; }
  try { await openGpx(g); } catch (e) { gpxFail(); }
}
// Bovenaan de tab Routes: een GPX-bestand van je telefoon. Zonder soort bestand erbij: de iPhone maakt een .gpx anders grijs
function gpxItem() {
  const li = document.createElement('li');
  li.className = 'recent airport';
  li.innerHTML = `<label class="row gpxrow">${iconHtml('ti-file-import')}<div class="rtext"><div class="r1">GPX openen</div></div><input type="file" aria-label="GPX openen"></label>`;
  li.querySelector('input').addEventListener('change', e => { const f = e.target.files[0]; if (f) gpxFile(f).catch(gpxFail); e.target.value = ''; });
  return li;
}
// Geplakt in het zoekveld: een route als enig resultaat. Geeft false als het geen route is
function pasteRoute(text) {
  const gpx = /<gpx[\s>]/i.test(text), g = gpx ? readGpx(text) : null, list = gpx ? [] : spotsIn(text);
  if (gpx ? !g : list.length < 2) return false;
  clearTimeout(searchTimer);
  searchSeq++;
  firstRecent = null;
  const title = g ? g.title : list.map(p => (p.name === coordText(p) ? p.name : p.name.split(', ')[0])).join(' → '), li = document.createElement('li');
  const go = () => { field().blur(); if (g) openGpx(g).catch(gpxFail); else openStops(list); };
  li.className = 'recent airport';
  li.innerHTML = `<div class="row">${iconHtml('ti-route')}<div class="rtext"><div class="r1" data-nt></div><div class="r2" data-nt></div></div></div>`;
  li.querySelector('.r1').textContent = title;
  li.querySelector('.r2').textContent = g ? (g.line ? 'GPX · ' + fmtDist(g.line.slice(1).reduce((t, p, i) => t + dist(g.line[i], p), 0)) : 'GPX') : list.map(coordText).join(' → ');
  li.addEventListener('click', go);
  firstResult = { go };
  field().value = title;
  updateClear();
  $('results').replaceChildren(li);
  return true;
}
// Route als tekst: aanvinken wat er per adres in komt, met het eerste adres als voorbeeld. Minstens een blijft aan; de keuze blijft bewaard.
function openRouteShare(list) {
  const body = parkSheetShell('Route', '', '<i class="ti ti-share bkic" aria-hidden="true"></i>'), ul = document.createElement('ul'), p = list[0];
  ul.className = 'vlist shparts';
  const rows = Object.entries(SHARE_PARTS).map(([k, label]) => {
    const li = document.createElement('li');
    li.dataset.part = k;
    li.setAttribute('role', 'checkbox');
    li.innerHTML = `<div class="vt"><div>${label}</div><div class="v2" data-nt></div></div><i class="ti ti-check shcheck" aria-hidden="true"></i>`;
    li.addEventListener('click', () => {
      const next = Object.keys(SHARE_PARTS).filter(x => (x === k) !== sharePick.includes(x));
      if (!next.length) return;
      sharePick = next;
      store.set('sharePick', next.join(','));
      show();
    });
    ul.append(li);
    return li;
  });
  const show = a => rows.forEach(li => {
    li.setAttribute('aria-checked', String(sharePick.includes(li.dataset.part)));
    if (a !== undefined) li.querySelector('.v2').textContent = stopPart(p, a, li.dataset.part);
  });
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'shgo';
  go.innerHTML = '<i class="ti ti-share" aria-hidden="true"></i>Deel';
  go.addEventListener('click', () => { closeParkSheet(); sharePlaces(list, stopText); });
  body.append(ul, go);
  show(null);
  addressOf(p).then(a => { if (a && ul.isConnected) show(a); });
}
$('pshare').addEventListener('click', e => {
  e.stopPropagation();
  const d = shareDest(), list = shareStops();
  if (list.length < 2) { if (d) sharePlace(d); return; }
  // Meer adressen: kiezen tussen alleen de bestemming en de hele route
  const body = parkSheetShell('Deel', '', '<i class="ti ti-share bkic" aria-hidden="true"></i>');
  const ul = document.createElement('ul');
  ul.className = 'vlist';
  const row = (icon, title, sub, fn) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'button');
    li.innerHTML = `<i class="ti ${icon} vic" aria-hidden="true"></i><div class="vt"><div></div><div class="v2" data-nt></div></div>`;
    li.querySelector('.vt > div').textContent = title;
    li.querySelector('.v2').textContent = sub;
    li.addEventListener('click', () => { closeParkSheet(); fn(); });
    ul.append(li);
  };
  if (d) row('ti-map-pin', 'Bestemming', withoutPostcode(d.name), () => sharePlace(d));
  const names = list.map(p => p.name.split(', ')[0]).join(' → ');
  row('ti-route', 'Route', names, () => openRouteShare(list));
  row('ti-file-export', 'Route (GPX)', names, () => shareGpx(list));
  body.append(ul);
});

// Veel adressen op een klein scherm: de drie ronde knoppen naast elkaar, anders vallen ze over de menuknop
new ResizeObserver(() => { const o = $('overview'); if (o.offsetHeight) o.classList.toggle('tall', innerHeight - o.offsetHeight < 250); }).observe($('overview'));

function placeFromLink(hash) {
  const m = /^#geo:(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)(?:\?q=([^&]*))?/.exec(hash || '');
  if (!m || Math.abs(m[1]) > 90 || Math.abs(m[2]) > 180) return null;
  let name = '';
  try { name = decodeURIComponent(m[3] || '').trim().slice(0, 120); } catch (e) { /* kapotte link: dan het adres */ }
  return name ? { lat: +m[1], lon: +m[2], name } : placeAt(+m[1], +m[2]);
}
// Een plek uit een link van voor v558 openen: op de kaart, met Vanaf en Route. Tijdens het rijden laten we de route met rust.
function openPlaceLink() {
  const p = placeFromLink(location.hash);
  if (!p) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (!homeIdle()) return;
  stopFollowing();
  showFound(p);
  peek(false);
}
addEventListener('hashchange', openPlaceLink);

// Lang drukken op een naam of icoon op de kaart: dat is de plek (Rik, 1 jan). Ernaast: het adres van dat punt.
function holdAt(pt, at) {
  const p = termAt(pt, at) || snapAt(pt, 14) || publicAt(pt);
  if (p) openPlaceMenu(p, favAt(p), { ...p, term: true, poi: termPoi(p) });
  else openPlaceMenu({ lat: at.lat, lon: at.lng });
}
// Lang drukken: 0,55 s stil op één plek. Met de muis werkt rechtsklikken ook.
const lp = { timer: 0, x: 0, y: 0, opened: false, eatUntil: 0 };
const canvasBox = map.getCanvasContainer();
const lpCancel = () => { clearTimeout(lp.timer); lp.timer = 0; };
canvasBox.addEventListener('pointerdown', e => {
  lpCancel();
  lp.opened = false;
  if (!e.isPrimary || msmap || !$('search').hidden || (e.pointerType === 'mouse' && e.button !== 0)) return;
  lp.x = e.clientX;
  lp.y = e.clientY;
  lp.timer = setTimeout(() => {
    lp.timer = 0;
    const r = canvasBox.getBoundingClientRect();
    const at = map.unproject([lp.x - r.left, lp.y - r.top]);
    lp.opened = true;
    holdAt(map.project(at), at);
  }, 550);
});
canvasBox.addEventListener('pointermove', e => { if (lp.timer && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10) lpCancel(); });
const lpEnd = () => {
  lpCancel();
  // De tik die bij het loslaten volgt, sluit het menu niet meteen weer
  if (lp.opened) { lp.opened = false; lp.eatUntil = Date.now() + 500; }
};
canvasBox.addEventListener('pointerup', lpEnd);
canvasBox.addEventListener('pointercancel', lpEnd);
map.on('movestart', e => { if (e.originalEvent) lpCancel(); });
map.on('contextmenu', e => {
  if (msmap || !$('search').hidden) return;
  lpCancel();
  lp.opened = true;
  holdAt(e.point, e.lngLat);
});
// Een tik op de kaart vanaf het beginscherm kiest geen plek: dat gaat via het zoekveld (of het pinnetje erin)
// of door lang te drukken. Even wachten: een dubbele tik is inzoomen.
const homeIdle = () => !planning() && $('search').hidden && !msmap && !state.nav && !state.concept && !trailView;
let tapTimer = 0;
map.on('click', e => {
  clearTimeout(tapTimer);
  if (Date.now() < lp.eatUntil) return;
  if (placeMenu) { closePlaceMenu(); return; }
  // Een plek kiezen op de kaart (adresregel, plus of verplaatsen): de getikte plek (of de POI of plaats eronder) onder de pin
  if (msTapPick()) {
    if (e.msTap) return;
    const p = snapAt(e.point), at = e.lngLat;
    tapTimer = setTimeout(() => { if (msmap) msGoTo(p, at); }, 250);
    return;
  }
  // Route wijzigen (potlood): een tik op een punt of op de lijn zet het potlood daar
  const onRoute = msmap && ms.kind !== 'row' && !ms.action && !ms.pois && !e.msTap && msRouteAt(e.point);
  if (onRoute) {
    tapTimer = setTimeout(() => { if (msmap) msmap.easeTo({ center: onRoute, duration: 350 }); }, 250);
    return;
  }
  if (e.foundTap) {
    tapTimer = setTimeout(() => {
      if (!found || !homeIdle() || Date.now() < lp.eatUntil) return;
      stopFollowing();
      showFound(e.foundTap, false);
      peek(false);
    }, 280);
    return;
  }
  // Een tik op de kaart (niet op een station of halte) laat het kaartje zakken, nog een tik haalt het terug;
  // net als bladeren over de kaart. Zo werken het metrokaartje, het zoekkaartje en dat met de vier knoppen.
  if (e.metroTap || e.iconTap) return;
  if (!$('mcard').hidden) {
    tapTimer = setTimeout(() => { if (!$('mcard').hidden) metroLow(!$('mcard').classList.contains('low')); }, 280);
    return;
  }
  // Het beginscherm: een tik vult het zoekveld niet (dat doen het zoekveld, het pinnetje en lang drukken)
  if (homeIdle()) {
    tapTimer = setTimeout(() => { if (homeIdle()) peek(!$('bottom-idle').classList.contains('peek')); }, 280);
    return;
  }
  if (!found) clearLook();
});
map.on('movestart', e => { if (e.originalEvent) clearTimeout(tapTimer); });

// Wat er onder een tik op de kaart ligt: een eigen pin, station, luchthaven, gebouw (POI) of plaatsnaam.
// Alleen als je er echt op tikt (op het icoontje of de naam); anders null.
// S: speling in pixels rond het icoontje of de naam
function snapAt(pt, S = 6) {
  const PLACES = ['city', 'town', 'village', 'suburb', 'quarter'];
  let best = null;
  const take = (lon, lat, name, d, layer) => { if (name && (!best || d < best.d)) best = { d, p: { lat, lon, name, ...(layer && { layer }) } }; };
  const near = (lon, lat, dy = 0) => { const q = map.project([lon, lat]); return Math.hypot(q.x - pt.x, q.y - dy - pt.y); };
  for (const pin of favPlaces()) {
    const d = near(pin.lon, pin.lat);
    if (d <= 16) take(pin.lon, pin.lat, pin.label || withoutPostcode(pin.name), d);
  }
  // Icoontjes en namen op de kaart: geraakt als de tik binnen hun vakje valt (met een paar pixels speling)
  const ids = (map.getStyle().layers || []).filter(l => l.type === 'symbol' && ['poi', 'place'].includes(l['source-layer'])).map(l => l.id);
  const layers = [...ICON_LAYERS, 'public-label', ...ids].filter(id => map.getLayer(id));
  if (layers.length) {
    for (const f of map.queryRenderedFeatures([[pt.x - S, pt.y - S], [pt.x + S, pt.y + S]], { layers })) {
      if (f.sourceLayer === 'place' && !PLACES.includes(f.properties.class)) continue;
      // Een openbaar gebouw: het midden van het gebouw
      const ring = f.geometry.type === 'Polygon' ? f.geometry.coordinates[0] : f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates[0][0] : null;
      if (f.geometry.type !== 'Point' && !ring) continue;
      const [lon, lat] = ring ? [0, 1].map(k => ring.reduce((s, c) => s + c[k], 0) / ring.length) : f.geometry.coordinates;
      take(lon, lat, f.properties['name:nl'] || f.properties.name, near(lon, lat), f.layer.id);
    }
  }
  if (best) return best.p;
  // Uitgezoomd past niet elke plaatsnaam op de kaart: vlak bij het punt van zo'n plaats telt ook
  if (map.getZoom() < 13) {
    for (const f of map.querySourceFeatures('openmaptiles', { sourceLayer: 'place' })) {
      if (f.geometry.type !== 'Point' || !['city', 'town', 'village'].includes(f.properties.class)) continue;
      const [lon, lat] = f.geometry.coordinates, d = near(lon, lat);
      if (d <= 18) take(lon, lat, f.properties['name:nl'] || f.properties.name, d);
    }
  }
  return best && best.p;
}

// De naam die op de kaart onder het punt staat, zoals hij er staat: plaats, wijk, straat, water, station, gebouw.
// Een straat of water heeft geen middelpunt: dan telt de aangewezen plek zelf.
function termAt(pt, at) {
  const layers = map.getStyle().layers.filter(l => l.type === 'symbol' && JSON.stringify((l.layout || {})['text-field'] || '').includes('"name')).map(l => l.id);
  const box = [[pt.x - 4, pt.y - 4], [pt.x + 4, pt.y + 4]];
  for (const f of map.queryRenderedFeatures(box, { layers: [...layers, 'stations-3', 'metrostops'].filter(id => map.getLayer(id)) })) {
    const name = f.properties['name:latin'] || f.properties.name;
    if (!name) continue;
    const [lon, lat] = f.geometry.type === 'Point' ? f.geometry.coordinates : [at.lng, at.lat];
    return { lat, lon, name, layer: f.layer.id };
  }
  return null;
}

// Is het een bekende soort plek (station, museum), dan krijgt de pin dat icoon en het kaartje met informatie
function termPoi(p) {
  const id = p.layer || '';
  if (/^metro/.test(id)) return { icon: 'mi-metro', kind: 'Metrostation' };
  if (/^stations/.test(id)) return { icon: 'mi-station', kind: 'Station' };
  if (/^airports/.test(id)) return { icon: 'mi-plane', kind: 'Luchthaven' };
  const q = (!id || id === 'public-label') && publicPlaces.find(q => q.name === p.name && dist(ll(q), ll(p)) < 500);
  return q ? { icon: q.icon, kind: q.kind } : undefined;
}

// Een openbaar gebouw (donkerder op de kaart) onder de tik, ook naast de naam
function publicAt(pt) {
  const f = map.getLayer('public-building') && map.queryRenderedFeatures([pt.x, pt.y], { layers: ['public-building'] }).find(f => f.properties.name);
  if (!f) return null;
  const at = map.unproject(pt);
  return { lat: at.lat, lon: at.lng, name: f.properties['name:nl'] || f.properties.name };
}

// ---------- Favorieten op de kaart: een klein ruitje (Rik, 1 jan) ----------
// Een tik toont de naam ernaast, een tweede tik (ook op de naam) het menu. Een tik ergens anders haalt de naam weg.
function favName(el, f) {
  document.querySelectorAll('.favmark.named').forEach(x => { x.classList.remove('named'); x.replaceChildren(); });
  if (!el) return;
  const l = document.createElement('span');
  l.className = 'favlbl';
  l.setAttribute('data-nt', '');
  l.textContent = f.label || f.name.split(', ')[0];  // alleen de naam, niet ook het adres (Rik, 1 jan)
  el.classList.add('named');
  el.append(l);
  // Past hij rechts niet op het scherm, dan links van het ruitje
  el.classList.toggle('left', l.getBoundingClientRect().right > innerWidth - 8);
}
document.addEventListener('click', e => { if (!e.target.closest('.favmark.named')) favName(null); }, true);
const favMarks = new Map();
function favMark(f) {
  const el = document.createElement('div');
  el.className = 'favmark';
  el.setAttribute('role', 'button');
  shield(el);
  // Lang drukken: meteen het menu
  let held = 0, eat = false;
  el.addEventListener('pointerdown', () => { eat = false; held = setTimeout(() => { eat = true; if (!msmap && $('search').hidden) openPlaceMenu(f, f); }, 550); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(t => el.addEventListener(t, () => { clearTimeout(held); if (eat) lp.eatUntil = Date.now() + 500; }));
  el.addEventListener('contextmenu', e => e.preventDefault());
  el.addEventListener('click', () => {
    if (eat) return;
    const at = { lat: f.lat, lon: f.lon, name: f.label || withoutPostcode(f.name) };
    // Een plek aan het kiezen op de kaart: de favoriet wordt die plek
    if (msTapPick()) { msGoTo(at); return; }
    // Planner met een lege regel (Waar naartoe?): naar de kaart om die regel te kiezen, op deze plek
    const row = stops.findIndex(s => !s);
    if (!msmap && planning() && !$('overview').hidden && !$('overview').classList.contains('peek') && row >= 0 && !placeMenu) {
      ms.keep = true;
      openMapSearch('row', 'overview', row);
      if (msmap) msGoTo(at);
      return;
    }
    if (msmap || !$('search').hidden) return;
    if (placeMenu) { closePlaceMenu(); return; }
    if (!el.classList.contains('named')) { favName(el, f); return; }
    favName(null);
    openPlaceMenu(f, f);
  });
  const m = new maplibregl.Marker({ element: el }).setLngLat([f.lon, f.lat]).addTo(map);
  el.setAttribute('aria-label', f.label || withoutPostcode(f.name));  // de kaart zet er zelf 'Map marker' in
  map.getCanvas().after(el);  // onder de pinnen, de route en je positie
  return m;
}
drawFavs = () => {
  const now = new Map(favPlaces().map(f => [favKey(f) + '|' + (f.label || ''), f]));
  for (const [k, m] of favMarks) if (!now.has(k)) { m.remove(); favMarks.delete(k); }
  for (const [k, f] of now) if (!favMarks.has(k)) favMarks.set(k, favMark(f));
  map.getSource('favs')?.setData({ type: 'FeatureCollection', features: [...now.values()].map(f => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [f.lon, f.lat] } })) });
};
// Plaats pin: een favoriet met een eigen naam
async function addPin(p, label) {
  const f = { lat: p.lat, lon: p.lon, name: p.name, label: label && label !== p.name ? label : undefined, pin: Date.now(), ...(p.poi && { poi: p.poi }) };
  saveFavs([...loadFavs(), f]);
  if (!p.naming) return;
  await p.naming;
  saveFavs(loadFavs().map(x => (x.pin === f.pin ? { ...x, name: p.name } : x)));
}
// Pins van vroeger (tot v584 een eigen lijst): eenmalig bij Favorieten. De oude lijst blijft staan, met 'fav' erbij.
try {
  const old = JSON.parse(localStorage.getItem('pins')) || [], fresh = old.filter(q => !q.fav);
  if (fresh.length) {
    const favs = loadFavs(), add = fresh.filter(q => !favs.some(f => f.pin === q.id));
    localStorage.setItem('favorites', JSON.stringify([...favs, ...add.map(q => ({ lat: q.lat, lon: q.lon, name: q.name, label: q.label || undefined, pin: q.id }))]));
    localStorage.setItem('pins', JSON.stringify(old.map(q => ({ ...q, fav: 1 }))));
  }
} catch (e) { /* geen opslag */ }
drawFavs();
homeControls(true);
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => setListTab(b.dataset.tab)));
$('qclear').addEventListener('click', () => {
  // Niets getypt: dan maakt het x-je de locatie van de regel leeg (het grijze adres in het veld)
  if (!$('q').value && stops[editRow]) {
    stops[editRow] = null;
    if (textFrom === 'start') nearFrom = null;
    savedPick = null;
    rowCleared = true;
    $('q').placeholder = rowPlaceholder(editRow, textFrom);
    updateClear();
    showRecent();
    return;
  }
  $('q').value = '';
  streetCtx = null;
  updateClear();
  showRecent();
  $('q').focus();
});
$('q').addEventListener('focus', () => { if (!$('q').value.trim() && !$('textpane').hidden) showRecent(); });
$('qform').addEventListener('submit', e => { e.preventDefault(); submitSearch(); });
$('q').addEventListener('input', onSearchInput);
// Een gedeelde plek plakken: het zoekveld laat regeleinden weg, en dan loopt het huisnummer in de coordinaten over
$('q').addEventListener('paste', e => {
  const file = [...(e.clipboardData?.files || [])].find(f => /\.gpx$/i.test(f.name)), text = (e.clipboardData?.getData('text') || '').trim();
  if (file) { e.preventDefault(); gpxFile(file).catch(gpxFail); return; }
  if (/<gpx[\s>]/i.test(text)) { e.preventDefault(); if (!pasteRoute(text)) gpxFail(); return; }
  if (!/[\r\n]/.test(text)) return;
  e.preventDefault();
  if (pasteRoute(text)) return;
  const [p] = spotsIn(text), put = p ? (p.name === coordText(p) ? p.name : `${p.name}, ${coordText(p)}`) : text.replace(/\s*[\r\n]+\s*/g, ', ');
  field().setRangeText(put, field().selectionStart, field().selectionEnd, 'end');
  onSearchInput();
});
document.querySelectorAll('.modes button').forEach(b => b.addEventListener('click', () => {
  if (b.dataset.mode === modeNow()) return;
  setTravelMode(b.dataset.mode);
  savedPick = null;
  if (!$('mapsearch').hidden) msRecompute();
  else if (nearTrail && stops.at(-1) && stops.at(-1).trailFor) retargetTrail().then(() => computePreview());
  else computePreview();
}));

// ---------- Parkeren: tarieven op straat en je vergunning (alleen Auto) ----------
// Uit het Nationaal Parkeer Register (RDW open data) en de open data van steden in het buitenland,
// elke nacht klaargezet door tools/parking.py op de branch parking-data, in vakjes van 0,05 graad.
const PARK = 'https://raw.githubusercontent.com/Nunc72/Snelheidsbalk/parking-data/';
const PARK_GRID = 0.05, PARK_SOON = 120, PARK_AWAY = 150;
const PARK_DAYS = ['ZONDAG', 'MAANDAG', 'DINSDAG', 'WOENSDAG', 'DONDERDAG', 'VRIJDAG', 'ZATERDAG'];
// Zondag eerst, zoals getDay()
const PARK_SHORT = [DAY_SHORT[6], ...DAY_SHORT.slice(0, 6)];
const parkMemo = new Map();
function parkTile(lat, lon) {
  const path = `p/${Math.floor(lat / PARK_GRID)}_${Math.floor(lon / PARK_GRID)}.json`;
  const hit = parkMemo.get(path);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.p;
  // Geen vakje (geen betaald parkeren, of buitenland): leeg
  const p = fetch(PARK + path).then(r => (r.ok ? r.json() : r.status === 404 ? null : Promise.reject(new Error('Parkeren ' + r.status))))
    // Elk tarief kent zijn munt (buitenland: CHF, £), zodat het overal goed op het scherm komt
    .then(t => {
      if (!t) return t;
      for (const a of t.a) for (const f of a.f) f.c = a.c || 'EUR';
      for (const a of [...t.a, ...t.v]) if (a.sg) a.r = a.sg.map(sg => streetStrip(a.o, sg));
      return t;
    });
  p.catch(() => parkMemo.delete(path));
  parkMemo.set(path, { at: Date.now(), p });
  return p;
}
// Een straatdeel (Barcelona) als vlak: 75 m opzij en 20 m voorbij de uiteinden. De stad geeft alleen de stukken
// stoep waar je mag parkeren, geen zones; zo valt ook een adres midden in een huizenblok (113 m) erin.
// Het deel komt binnen als [x, y, dx, dy] in 1/100.000 graad vanaf o.
function streetStrip(o, [x, y, dx, dy], side = 75, end = 20) {
  const lon = o[0] + x / 1e5, lat = o[1] + y / 1e5;
  const ky = 1 / 111320, kx = ky / Math.cos(lat * Math.PI / 180);
  const mx = dx / 1e5 / kx, my = dy / 1e5 / ky, L = Math.hypot(mx, my) || 1, ux = mx / L, uy = my / L;
  const a = [-ux * end, -uy * end], b = [mx + ux * end, my + uy * end], n = [-uy * side, ux * side];
  return [[a, 1], [b, 1], [b, -1], [a, -1]].map(([p, sgn]) => [lon + (p[0] + sgn * n[0]) * kx, lat + (p[1] + sgn * n[1]) * ky]);
}
// Binnen een gebied: een oneven aantal ringen om het punt (zo tellen gaten en losse delen mee).
// Bij losse stukjes die mogen overlappen (Barcelona: een vlak per straatdeel) is één genoeg.
const inArea = (pt, a) => (a.u ? a.r.some(r => inRing(pt, r)) : a.r.reduce((n, r) => n + inRing(pt, r), 0) % 2 === 1);

// Wat er op een plek geldt: het betaalde gebied, de vergunninggebieden en de speciale dagen
// Gebieden overlappen soms (een straat die bij twee buurten hoort): het kleinste eerst
function areaSize(a) {
  if (a._size == null) a._size = a.r.reduce((sum, r) => sum + Math.abs(r.reduce((s, p, i) => {
    const q = r[(i + 1) % r.length];
    return s + p[0] * q[1] - q[0] * p[1];
  }, 0)), 0);
  return a._size;
}
const bySize = (a, b) => areaSize(a) - areaSize(b);

async function parkingAt(p) {
  const t = await parkTile(p.lat, p.lon).catch(() => null);
  if (!t) return null;
  const pt = [p.lon, p.lat];
  const paid = t.a.filter(a => inArea(pt, a)).sort(bySize)[0] || null, permit = t.v.filter(v => inArea(pt, v)).sort(bySize);
  if (!paid && !permit.length) return null;
  return { paid, permit, special: t.s, mine: isMine(paid, permit) };
}

const ymdKey = d => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
const dayStart = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const atMin = (day, min) => { const x = new Date(day); x.setMinutes(min); return x; };
// De betaalde tijdvakken van één dag, in minuten na middernacht. Op een speciale dag (feestdag,
// koopzondag) de tijdvakken daarvan, als het gebied die heeft.
function paidSpans(a, special, day) {
  const sp = special && special[a.m] && special[a.m][ymdKey(day)];
  const frames = (sp && a.w[sp]) || a.w[PARK_DAYS[day.getDay()]] || [];
  // Betaald: een bedrag, een bedrag na de gratis uren (Antwerpen), of alleen de naam van een zone (Zürich)
  return frames.map(([s, e, i]) => ({ s, e, f: a.f[i] })).filter(x => x.f && (x.f.h > 0 || x.f.zn || (x.f.s || []).some(st => st[1] > 0)));
}
// Tot wanneer het aan één stuk betaald is, ook over middernacht heen
function paidUntil(a, special, day, span) {
  let d = day, end = span.e;
  for (let i = 0; i < 4; i++) {
    if (end >= 1440) { d = addDays(d, 1); end -= 1440; }
    const more = paidSpans(a, special, d).find(x => x.s === end && x.e > end);
    if (!more) break;
    end = more.e;
  }
  return atMin(d, end);
}
// Wat parkeren kost op een moment: betaald (tarief en tot wanneer), straks betaald
// (binnen 2 uur), of gratis
function parkStatus(a, special, at) {
  const day = dayStart(at), m = at.getHours() * 60 + at.getMinutes();
  const today = paidSpans(a, special, day);
  const now = today.find(x => x.s <= m && m < x.e);
  if (now) return { kind: 'paid', f: now.f, until: paidUntil(a, special, day, now) };
  const next = [...today.filter(x => x.s > m).map(x => ({ ...x, at: x.s })),
    ...paidSpans(a, special, addDays(day, 1)).map(x => ({ ...x, at: x.s + 1440 }))].sort((p, q) => p.at - q.at)[0];
  const from = next ? atMin(day, next.at) : null;
  if (next && next.at - m <= PARK_SOON) return { kind: 'soon', f: next.f, from };
  return { kind: 'free', from };
}
// Bedrag in de munt ter plekke, niet omgerekend: "€ 4,50", "CHF 3,00", "£ 1,65"
const CURRENCY = { EUR: '€', GBP: '£' };
const euro = (c, cur = 'EUR') => (CURRENCY[cur] || cur) + '\u00a0' + (c / 100).toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// "€ 4,50 (per uur)", of bij een tarief per blok "€ 12,00 per 12 uur"
// Zonder bedrag: de naam van de zone ("Hochtarifzone", "Betaald") of een tekst ("2 u gratis")
function rateText(f, perHour = false) {
  if (f.zn || f.t) return f.zn || f.t;
  if (f.b) return `${euro(Math.round(f.h * f.b / 60), f.c)} per ${f.b % 60 ? f.b + ' min' : f.b / 60 + ' uur'}`;
  // ± : een staffel of een goedkoper eerste uur, dus een gemiddelde over de eerste twee uur
  const h = hourly(f);
  return (h !== f.h ? '±\u00a0' : '') + euro(h, f.c) + (perHour ? ' per uur' : '');
}
// De uurprijs: gemiddeld over de eerste twee uur (of korter, als je maar zo lang mag staan).
// Zo tellen een goedkoper eerste uur (Brussel, Delft) en een staffel (Parijs, Rotterdam) eerlijk mee.
// Bij een tarief per blok (dagkaart): gewoon het uurtarief.
function hourly(f) {
  if (f.b || (!f.s && f.l == null)) return f.h;
  const dur = Math.min(120, f.mx || 120);
  const cost = f.l != null ? f.l * Math.min(dur, 60) / 60 + (dur > 60 ? fareSpan(f, 60, dur) : 0) : fareSpan(f, 0, dur);
  return Math.round(cost * 60 / dur);
}
// Maximale parkeerduur van een tarief (Parijs 6 uur, Brussel rood 2 uur), als die niet langer is dan een dag
const maxText = (f, unit = 'u') => {
  if (!f || !f.mx || f.mx > 1440) return '';
  const h = Math.floor(f.mx / 60), m = f.mx % 60;
  return 'max\u00a0' + (!h ? m + '\u00a0min' : h + '\u00a0' + unit + (m ? '\u00a0' + m : ''));
};
// Wat het tarief kost van minuut "from" tot "to" na aankomst, met de stappen meegerekend
function fareSpan(f, from, to) {
  let c = 0;
  for (let k = from; k < to; k++) { const st = (f.s || []).filter(([after]) => after <= k).pop(); c += (st ? st[1] : f.h) / 60; }
  return Math.round(c);
}
const hhmm = min => { const h = Math.floor(min / 60) % 24, m = min % 60; return String(h).padStart(2, '0') + (m ? ':' + String(m).padStart(2, '0') : ''); };
// Eén dag in het blad: de tijden (een avond tot 1:00 telt bij die dag) en het tarief
function dayText(a, special, day) {
  const spans = paidSpans(a, special, day);
  const fromYesterday = paidSpans(a, special, addDays(day, -1)).some(x => x.e === 1440);
  const tomorrow = paidSpans(a, special, addDays(day, 1)).find(x => x.s === 0 && x.e <= 360);
  const shown = [];
  for (const x of spans) {
    if (x.s === 0 && x.e <= 360 && fromYesterday && spans.length > 1) continue;
    const last = shown[shown.length - 1];
    if (last && last.e === x.s) last.e = x.e;
    else shown.push({ s: x.s, e: x.e });
  }
  if (!shown.length) return null;
  const last = shown[shown.length - 1];
  const times = shown.length === 1 && last.s === 0 && last.e === 1440 ? 'hele dag'
    : shown.map(x => `${hhmm(x.s)}–${hhmm(x === last && x.e === 1440 && tomorrow ? tomorrow.e : x.e)}`).join(', ');
  const rates = [...new Set(spans.map(x => hourly(x.f)))].sort((p, q) => p - q);
  const blk = spans.find(x => x.f.b || x.f.t);
  // Alleen een zone (Zürich): de tijden zijn genoeg, de naam staat al bovenaan
  if (spans.some(x => x.f.zn)) return { times, rate: '', low: false };
  const cur = a.c || 'EUR', top = euro(rates[rates.length - 1], cur);
  const rate = blk ? rateText(blk.f) : rates.length > 1 ? `${euro(rates[0], cur)}–${top.slice(top.indexOf('\u00a0') + 1)}` : euro(rates[0], cur);
  return { times, rate, low: rates[rates.length - 1] < Math.max(...a.f.map(hourly)) };
}

// ---------- In de buurt → Parkeren: zones op straat binnen 500 m, en garages ----------
const ZONE_NEAR = 1500, GARAGE_NEAR = 1500;
// Alle vakjes met parkeerdata binnen 'm' meter van een punt
async function parkTilesNear(p, m) {
  const dLat = m / 111320, dLon = dLat / Math.cos(rad(p.lat)), seen = new Set(), out = [];
  for (const la of [p.lat - dLat, p.lat + dLat]) for (const lo of [p.lon - dLon, p.lon + dLon]) {
    const k = Math.floor(la / PARK_GRID) + '_' + Math.floor(lo / PARK_GRID);
    if (seen.has(k)) continue;
    seen.add(k);
    const t = await parkTile(la, lo).catch(() => null);
    if (t) out.push(t);
  }
  return out;
}
// Het dichtstbijzijnde punt op een lijnstuk a–b (lengtegraad, breedtegraad), in meters vlak gerekend
function nearestOnSeg(p, a, b) {
  const kx = 111320 * Math.cos(rad(p[1])), ky = 111320;
  const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky, bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const u = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
  return { d: Math.hypot(ax + u * dx, ay + u * dy), pt: [p[0] + (ax + u * dx) / kx, p[1] + (ay + u * dy) / ky] };
}
// De lijnen van een gebied: de randen, of bij Barcelona de straatdelen zelf
function areaLines(a) {
  if (a.sg) return a.sg.map(([x, y, dx, dy]) => [[a.o[0] + x / 1e5, a.o[1] + y / 1e5], [a.o[0] + (x + dx) / 1e5, a.o[1] + (y + dy) / 1e5]]);
  return a.r.flatMap(r => r.map((q, i) => [q, r[(i + 1) % r.length]]));
}
// Afstand van een punt tot een gebied (0 als je erin staat) en het punt van het gebied het dichtst erbij
function areaNearest(p, a) {
  const pt = [p.lon, p.lat];
  if (!a.sg && inArea(pt, a)) return { d: 0, pt };
  let best = { d: Infinity, pt };
  for (const [q, r] of areaLines(a)) { const n = nearestOnSeg(pt, q, r); if (n.d < best.d) best = n; }
  return best;
}
// Wat een zone tekent op de kaart: de vlakken, of bij Barcelona smalle strookjes langs de stoep
const zoneShape = a => (a.sg ? a.sg.map(sg => streetStrip(a.o, sg, 6, 3)) : a.r);
const ZONES = new Map();
const zoneKey = p => p.lat.toFixed(5) + ',' + p.lon.toFixed(5);
// Gekozen zone als bestemming: wat daar geldt is die zone, ook als het punt op de rand ligt
function zoneInfo(d) {
  const z = d && ZONES.get(zoneKey(d));
  return z && z.a ? { paid: z.a, permit: [], special: z.special, mine: isMine(z.a, []) } : null;
}
// Een punt net binnen de zone, en waar deze zone ook de zone is die de app daar kiest (het kleinste
// gebied). Liever niet op de rand: daar telt de buurzone mee.
function insidePoint(p, a, areas) {
  const own = pt => inArea(pt, a) && !areas.some(b => b !== a && areaSize(b) < areaSize(a) && inArea(pt, b));
  if (own([p.lon, p.lat])) return [p.lon, p.lat];
  const kx = 111320 * Math.cos(rad(p.lat)), ky = 111320;
  const cands = areaLines(a).map(([q, r]) => ({ q, r, n: nearestOnSeg([p.lon, p.lat], q, r) })).sort((x, y) => x.n.d - y.n.d).slice(0, 40);
  for (const { q, r, n } of cands) {
    const dx = (r[0] - q[0]) * kx, dy = (r[1] - q[1]) * ky, L = Math.hypot(dx, dy) || 1;
    for (const step of [6, 15, 30]) for (const side of [1, -1]) {
      const pt = [n.pt[0] - side * dy / L * step / kx, n.pt[1] + side * dx / L * step / ky];
      if (own(pt)) return pt;
    }
  }
  return null;
}

// Wat een uur parkeren nu kost (0 = gratis), of null als het bedrag onbekend is
function zoneRate(a, special, at) {
  const st = parkStatus(a, special, at);
  if (st.kind === 'free') return 0;
  return st.f.zn || st.f.nc ? null : hourly(st.f);
}
// De zones rond een plek, dichtstbij eerst: tot tien verschillende, binnen 1,5 km
async function parkZonesNear(p, at = new Date()) {
  const tiles = await parkTilesNear(p, ZONE_NEAR + 100);
  const areas = tiles.flatMap(t => t.a);
  const groups = new Map();
  for (const t of tiles) for (const a of t.a) {
    const n = areaNearest(p, a);
    if (n.d > ZONE_NEAR) continue;
    const lab = parkLabel({ paid: a, permit: [], special: t.s, mine: false }, at);
    const key = [a.g, a.n, lab.say].join('|');
    const g = groups.get(key) || { a, special: t.s, lab, d: Infinity, shape: [] };
    if (n.d < g.d) Object.assign(g, { a, special: t.s, d: n.d });
    g.shape.push(...zoneShape(a));
    groups.set(key, g);
  }
  const out = [];
  for (const g of [...groups.values()].sort((x, y) => x.d - y.d)) {
    // Alle zones in de buurt, dichtstbij eerst (tot tien): ook duurdere, dan kies je zelf
    if (out.length >= 10) break;
    // Het punt waar de route heen gaat: net binnen de zone (barcelona: op de stoep zelf)
    const pt = g.a.sg ? areaNearest(p, g.a).pt : insidePoint(p, g.a, areas);
    if (!pt) continue;
    out.push({ lat: pt[1], lon: pt[0], d: g.d, title: g.a.n, zone: { shape: g.shape, a: g.a, special: g.special }, rate: g.lab.say,
      sub: [g.a.g, g.lab.say].filter(Boolean).join(' · '), name: `${g.a.n}, ${g.a.g}` });
  }
  // In Brussel heeft elke gemeente een eigen Groene en Grijze zone, met eigen tarieven en tijden:
  // komt een naam vaker voor, dan de gemeente in de titel
  for (const z of out) {
    const same = out.filter(q => q.zone.a.n === z.zone.a.n);
    if (new Set(same.map(q => q.zone.a.g)).size > 1 && z.zone.a.g) {
      z.title = `${z.zone.a.n} ${z.zone.a.g}`;
      z.sub = z.sub.replace(z.zone.a.g + ' · ', '');
    }
  }
  return out;
}

async function parkGaragesNear(p, at = new Date()) {
  const [tiles, osm] = await Promise.all([parkTilesNear(p, GARAGE_NEAR), tileNear('parking', p, 8).catch(() => ({ items: [] }))]);
  const list = [];
  for (const t of tiles) for (const g of t.g || []) {
    const d = dist(ll(p), g.p);
    if (d > GARAGE_NEAR) continue;
    let rate = '';
    if (g.f) { for (const f of g.f) f.c = g.c || 'EUR'; const st = parkStatus(g, t.s, at); rate = st.kind === 'paid' ? rateText(st.f, true) : 'Nu gratis'; }
    list.push({ lat: g.p[1], lon: g.p[0], d, title: g.n, sub: [rate, g.g].filter(Boolean).join(' · '), name: [g.n, g.g].filter(Boolean).join(', ') });
  }
  // Uit de kaart: parkeerplaatsen met een naam (garages, P+R, grote terreinen), zonder tarief
  for (const o of osm.items) {
    if (o.title === KIND_NL.parking || o.d > GARAGE_NEAR || list.some(q => dist(ll(q), ll(o)) < 80)) continue;
    list.push(o);
  }
  return list.sort((x, y) => x.d - y.d).slice(0, 8);
}

// Bij de bestemming van de etappe (of je positie): eerst de zones op straat, dan de garages
async function showParkNear(seq) {
  const ul = $('results');
  // Rond de plek in de regel die je aanpast (je bestemming vervangen door een zone ernaast), anders
  // rond de bestemming erna, anders rond het adres ervoor of je positie
  const { prev, next } = nearLeg();
  const cur = stops[editRow] && !stops[editRow].here ? stops[editRow] : null;
  const at = cur || next || (editRow > 0 && prev) || nearCentre();
  const where = cur || next ? stopLabel(cur || next) : prev && editRow > 0 && !prev.here ? stopLabel(prev) : 'je positie';
  const zs = nearSection('Op straat', 'bij ' + where), gs = nearSection('Garages', 'bij ' + where);
  // Tarieven op je aankomsttijd, net als op het overzicht (zonder route: nu)
  const when = new Date(Date.now() + (previewNav && travelMode === 'auto' ? previewNav.time * 1000 : 0));
  ul.append(zs.head, zs.note, gs.head, gs.note);
  const fail = (sec, e) => { if (seq === searchSeq) sec.note.textContent = 'Zoeken lukt nu niet: ' + e.message; };
  await Promise.all([
    parkZonesNear(at, when).then(l => { if (seq === searchSeq) zs.fill(l, 'parking', null, true); }, e => fail(zs, e)),
    parkGaragesNear(at, when).then(l => { if (seq === searchSeq) gs.fill(l, 'parking', null, true); }, e => fail(gs, e)),
  ]);
}

// De gekozen zone op de live kaart, zolang je erheen rijdt
function addZoneLayers(m) {
  const dark = mapDark();
  m.addSource('pzone', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'pzone-fill', type: 'fill', source: 'pzone', paint: { 'fill-color': dark ? '#3D8BFF' : '#1F6FE0', 'fill-opacity': 0.16 } });
  m.addLayer({ id: 'pzone-line', type: 'line', source: 'pzone', paint: { 'line-color': dark ? '#3D8BFF' : '#1F6FE0', 'line-width': 2, 'line-opacity': 0.8 } });
  drawNavZone();
}
// (een zone als bestemming of als tussenstop, net als andere plekken uit In de buurt)
function drawNavZone() {
  const src = map.getSource('pzone');
  if (!src) return;
  const z = (state.nav || state.concept) && state.zones;
  src.setData(z && z.length ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'MultiPolygon', coordinates: z.map(r => [[...r, r[0]]]) } }] } : EMPTY_FC);
}

// ---------- Vergunning: alleen op de telefoon, per gebied ----------
// Tot v92 gold een regeling als "Vergunning" voor de hele gemeente (Amsterdam); alleen een regeling
// die een gebied noemt ("Vergunningen gebied 1") geldt voor meer gebieden. De oude vallen weg.
const stalePermit = p => /^\d+:R:/.test(p.k) && !/\bgebied\s*\d/i.test(p.n || '');
function loadPermits() { try { return (JSON.parse(localStorage.getItem('parkPermits')) || []).filter(p => !stalePermit(p)); } catch (e) { return []; } }
function savePermits(list) { try { localStorage.setItem('parkPermits', JSON.stringify(list)); } catch (e) { /* geen opslag */ } }
function noPermit() { try { return localStorage.getItem('parkNoPermit') === '1'; } catch (e) { return false; } }
function setNoPermit(on) { try { if (on) localStorage.setItem('parkNoPermit', '1'); else localStorage.removeItem('parkNoPermit'); } catch (e) { /* geen opslag */ } }
const areaKey = a => `${a.m}:A:${a.id}`;
function isMine(paid, permit) {
  const keys = new Set(loadPermits().map(p => p.k));
  return permit.some(v => keys.has(v.k)) || !!(paid && keys.has(areaKey(paid)));
}
// Het gebied van je vergunning: het vergunninggebied, en anders het betaalde gebied zelf
function permitOf(info) {
  const v = info.permit[0];
  return v ? { k: v.k, n: v.n, g: v.g } : { k: areaKey(info.paid), n: info.paid.n, g: info.paid.g };
}
// c: een punt in het gebied ([lon, lat]), om het later op de kaart te tonen
function addPermit(p, from, c) {
  savePermits([...loadPermits().filter(x => x.k !== p.k), { ...p, from, at: Date.now(), ...(c && { c }) }]);
  setNoPermit(false);
}
function removePermit(k) { savePermits(loadPermits().filter(x => x.k !== k)); }

// ---------- Het label bij de route en het blad met tarieven ----------
let parkSeq = 0, parkData = null, parkTag = null;
// Het P-label: alleen de P in de kleur van wat er geldt; bedrag, tijden en zone staan in het blad.
// 'say' is de tekst voor voorlezen en voor de lijst In de buurt (die heeft geen gekleurde P).
function parkLabel(info, at) {
  if (info.mine) return { cls: 'mine', text: '', say: 'Vergunning' };
  if (!info.paid) return { cls: 'grey', text: '', say: 'Alleen vergunning' };
  const st = parkStatus(info.paid, info.special, at);
  // Paars: we weten de zone, niet het bedrag; grijs: alleen dat er betaald wordt
  const cls = st.f && st.f.zn ? (st.f.lv === 3 ? 'plain' : 'zone') : '';
  // Betaald nu, of binnen twee uur na aankomst: het bedrag van het eerste betaalde uur
  if (st.kind === 'paid' || st.kind === 'soon') return { cls, text: '', say: rateText(st.f) };
  return { cls: 'free', text: '', say: 'Gratis' };
}
function hideParkChip() {
  parkSeq++;
  parkData = null;
  $('pchip').hidden = true;
  if (parkTag) { parkTag.remove(); parkTag = null; }
}
// Wat parkeren op de bestemming kost als je aankomt
async function updateParkChip() {
  hideParkChip();
  const seq = parkSeq, list = filled(), dest = list[list.length - 1];
  if (travelMode !== 'auto' || !previewNav || list.length < 2 || !dest || dest.here) return;
  const at = new Date(Date.now() + previewNav.time * 1000);
  const info = zoneInfo(dest) || await parkingAt(dest);
  if (seq !== parkSeq || !info) return;
  const lab = parkLabel(info, at);
  const chip = $('pchip');
  chip.className = 'pchip ' + lab.cls;
  chip.innerHTML = '<span class="psq">P</span><span class="pct"></span><i class="ti ti-chevron-right" aria-hidden="true"></i>';
  chip.querySelector('.pct').textContent = lab.text;
  chip.setAttribute('aria-label', 'Parkeren: ' + lab.say);
  chip.hidden = false;
  parkData = { info, at, dest, lab };
  drawParkTag();
}
// Hetzelfde label klein op de kaart, bij de bestemming
function drawParkTag() {
  if (parkTag) { parkTag.remove(); parkTag = null; }
  if (!parkData || !planning()) return;
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'ptag plantag ' + parkData.lab.cls;
  shield(el);
  el.innerHTML = '<span class="psq">P</span><span></span>';
  el.lastChild.textContent = parkData.lab.text;
  el.addEventListener('click', e => { e.stopPropagation(); openParkSheet(); });
  parkTag = new maplibregl.Marker({ element: el, anchor: 'left', offset: [12, 0] }).setLngLat([parkData.dest.lon, parkData.dest.lat]).addTo(map);
}

function closeParkSheet() { document.querySelectorAll('.pdim, .psheet').forEach(el => el.remove()); }
function parkSheetShell(title, sub, icon = '<span class="psq big">P</span>') {
  closeParkSheet();
  const dim = document.createElement('div');
  dim.className = 'pdim';
  dim.addEventListener('click', closeParkSheet);
  const sh = document.createElement('div');
  sh.className = 'psheet';
  sh.setAttribute('role', 'dialog');
  sh.innerHTML = '<div class="handle" aria-hidden="true"></div><div class="phead">' + icon
    + '<div class="ph"><div class="t1"></div><div class="t2"></div></div>'
    + '<button type="button" class="px" aria-label="Sluiten"><i class="ti ti-x" aria-hidden="true"></i></button></div><div class="pbody"></div>';
  sh.querySelector('.t1').textContent = title;
  sh.querySelector('.t2').textContent = sub;
  sh.querySelector('.px').addEventListener('click', closeParkSheet);
  // Omlaag vegen sluit het blad
  let y0 = null;
  sh.addEventListener('pointerdown', e => { y0 = e.clientY; });
  sh.addEventListener('pointerup', e => { if (y0 != null && e.clientY - y0 > 60) closeParkSheet(); y0 = null; });
  document.body.append(dim, sh);
  return sh.querySelector('.pbody');
}

// Tik op het label: bij aankomst, en per dag van deze week wanneer het betaald is
function openParkSheet() {
  if (!parkData) return;
  const { info, at, dest } = parkData;
  const a = info.paid, area = a || info.permit[0];
  const body = parkSheetShell(withoutPostcode(dest.name).split(',')[0], [area.g, area.n].filter(Boolean).join(' · '));
  const now = document.createElement('div');
  now.className = 'pnow';
  now.innerHTML = '<div class="l"></div><div class="v"></div><div class="s"></div>';
  now.querySelector('.l').textContent = `Bij aankomst · ${PARK_SHORT[at.getDay()]} ${fmtClock(at)}`;
  const v = now.querySelector('.v'), s = now.querySelector('.s');
  if (info.mine) {
    v.textContent = 'Vergunning ✓';
    const own = info.permit.find(x => loadPermits().some(p => p.k === x.k));
    s.textContent = (own && own.t) || 'Met je vergunning parkeer je hier gratis.';
    now.classList.add('mine');
  } else if (!a) {
    v.textContent = 'Alleen vergunning';
    s.textContent = 'Hier mogen alleen bewoners met een vergunning parkeren.';
    now.classList.add('grey');
  } else {
    const st = parkStatus(a, info.special, at);
    if (st.kind === 'paid' && st.f.zn) {
      v.textContent = rateText(st.f);
      s.textContent = st.f.bad ? 'Het tarief in de data klopt niet: zie de automaat of de borden.' : 'Het tarief staat niet in de data: zie de automaat of de borden.';
      now.classList.add(st.f.lv === 3 ? 'grey' : 'zone');
      body.parentElement.querySelector('.phead .psq').classList.add(st.f.lv === 3 ? 'plain' : 'zone');
    } else if (st.kind === 'paid') {
      // Loopt de prijs op (of is het eerste uur goedkoper), dan staat erbij dat het een gemiddelde is
      const avg = !st.f.b && hourly(st.f) !== st.f.h;
      v.innerHTML = st.f.t ? '' : `${rateText(st.f)}${st.f.b ? '' : ` <small>per uur${avg ? ', gemiddeld eerste 2 uur' : ''}</small>`}`;
      if (st.f.t) v.textContent = rateText(st.f);
      s.textContent = [st.until - at >= 24 * 3600e3 ? 'Altijd betaald' : `Betaald tot ${fmtClock(st.until)}`,
        maxText(st.f, 'uur')].filter(Boolean).join(' · ');
    } else {
      v.textContent = 'Gratis';
      now.classList.add('free');
      s.textContent = st.from ? `Betaald vanaf ${st.kind === 'soon' || dayStart(st.from).getTime() === dayStart(at).getTime() ? '' : PARK_SHORT[st.from.getDay()] + ' '}${fmtClock(st.from)}` : '';
    }
  }
  body.appendChild(now);
  // Zonder tijden (München: alleen dat er betaald wordt) ook geen balken per dag
  if (!a || a.f.every(f => f.lv === 3)) return;
  // Een tarief dat oploopt (Parijs, Straatsburg): een trapje met wat elk uur kost. Het tarief op je
  // aankomsttijd, en anders het eerste dat oploopt.
  const stNow = parkStatus(a, info.special, at);
  const rising = stNow.f && stNow.f.s && !stNow.f.b ? stNow.f : a.f.find(f => f.s && !f.b);
  if (rising) {
    const n = Math.min(8, Math.floor((rising.mx || 360) / 60));
    const per = [...Array(n)].map((_, i) => fareSpan(rising, i * 60, Math.min((i + 1) * 60, rising.mx || 1e9)));
    const top = Math.max(...per);
    body.insertAdjacentHTML('beforeend', '<div class="pstairt">Prijs per uur, oplopend</div><div class="pstair">'
      + per.map(c => `<div style="height:${Math.round(c / top * 100)}%">${(c / 100).toLocaleString(LOCALE, { maximumFractionDigits: 2 })}</div>`).join('')
      + '</div><div class="pstairl">' + per.map((_, i) => `<span>${i ? i + 1 + 'e' : '1e uur'}</span>`).join('') + '</div>');
  }
  // Per dag een balk van 0 tot 24 uur: blauw betaald (lichter: goedkoper), groen gratis
  const days = document.createElement('div');
  days.className = 'pdays';
  const first = dayStart(at), today = dayStart(new Date());
  for (let i = 0; i < 7; i++) {
    const day = addDays(first, i), rel = Math.round((day - today) / 864e5);
    const row = document.createElement('div');
    row.className = 'pday' + (i === 0 ? ' first' : '');
    const top = Math.max(...a.f.map(hourly));
    const bars = paidSpans(a, info.special, day).map(x => `<span class="paid${hourly(x.f) < top ? ' low' : ''}" style="left:${x.s / 14.4}%;width:${(x.e - x.s) / 14.4}%"></span>`).join('');
    const mark = i === 0 ? `<span class="arr" style="left:${(at.getHours() * 60 + at.getMinutes()) / 14.4}%"></span>` : '';
    const sp = info.special && info.special[a.m] && info.special[a.m][ymdKey(day)];
    const t = dayText(a, info.special, day);
    row.innerHTML = `<span class="d"></span><span class="track">${bars}${mark}</span><span class="p"></span>`;
    row.querySelector('.d').textContent = rel === 0 ? 'Vandaag' : rel === 1 ? 'Morgen' : PARK_SHORT[day.getDay()] + ' ' + day.getDate();
    if (sp) row.title = sp.toLowerCase();
    const p = row.querySelector('.p');
    if (t) {
      p.innerHTML = `${t.times} <b></b>`;
      p.querySelector('b').textContent = t.rate;
    } else {
      p.textContent = 'Gratis';
      p.classList.add('free');
    }
    days.appendChild(row);
  }
  body.appendChild(days);
  body.insertAdjacentHTML('beforeend', '<div class="pticks"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div>'
    + '<div class="plegend"><span><i class="sw paid"></i>Betaald</span><span><i class="sw free"></i>Gratis</span><span><i class="sw arr"></i>Aankomst</span></div>'
    + `<div class="psrc">Bron: ${a.src ? a.src + '. Alleen wat de stad publiceert.' : 'Nationaal Parkeer Register (RDW).'}</div>`);
}

// ---------- Meldingen: betaald parkeren bij aankomst, en "afgerond?" bij vertrek ----------
let parkToastAt = null, parkToastTimer = 0;
function hideParkToast() {
  clearTimeout(parkToastTimer);
  $('ptoast').hidden = true;
  parkToastAt = null;
  document.documentElement.style.setProperty('--ptoasth', '0px');
}
function parkToast({ kind = '', title, sub, at, links = null, undo = null, ttl = 0 }) {
  const el = $('ptoast');
  clearTimeout(parkToastTimer);
  el.className = 'ptoast ' + kind;
  el.innerHTML = '<span class="psq big">P</span><div class="pt"><div class="tt"></div><div class="ts"></div></div>';
  const tt = el.querySelector('.tt');
  title.split('\n').forEach((line, i) => { if (i) tt.appendChild(document.createElement('br')); tt.appendChild(document.createTextNode(line)); });
  el.querySelector('.ts').textContent = sub;
  if (links) {
    const box = document.createElement('div');
    box.className = 'plinks';
    box.innerHTML = '<button type="button" class="yes">Ik heb hier een vergunning</button><button type="button" class="no">Ik heb geen vergunning</button>';
    box.querySelector('.yes').addEventListener('click', () => {
      const p = permitOf(links);
      addPermit(p, 'melding', at && [at.lon, at.lat]);
      parkToast({ kind: 'done', title: 'Vergunning onthouden', sub: `${[p.g, p.n].filter(Boolean).join(' · ')}. Hier krijg je geen melding meer.`,
        at, undo: () => { removePermit(p.k); hideParkToast(); }, ttl: 6000 });
    });
    box.querySelector('.no').addEventListener('click', () => { setNoPermit(true); hideParkToast(); });
    el.querySelector('.pt').appendChild(box);
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  if (undo) {
    btn.className = 'pundo';
    btn.textContent = 'Ongedaan';
    btn.addEventListener('click', undo);
  } else {
    btn.className = 'px';
    btn.setAttribute('aria-label', 'Melding sluiten');
    btn.innerHTML = '<i class="ti ti-x" aria-hidden="true"></i>';
    btn.addEventListener('click', hideParkToast);
  }
  el.appendChild(btn);
  el.hidden = false;
  parkToastAt = at ? { lat: at.lat, lon: at.lon } : null;
  document.documentElement.style.setProperty('--ptoasth', el.offsetHeight + 12 + 'px');
  if (ttl) parkToastTimer = setTimeout(hideParkToast, ttl);
}
// Weggereden: de melding hoort bij de plek waar je stond
function parkMoved(f) {
  if (parkToastAt && !$('ptoast').hidden && dist([f.lon, f.lat], ll(parkToastAt)) > PARK_AWAY) hideParkToast();
}
// Aangekomen, of de navigatie gestopt: betaald parkeren hier (nu of binnen 2 uur)?
async function parkArrive(p) {
  const info = await parkingAt(p);
  if (!info || !info.paid || info.mine) return;
  const now = new Date(), st = parkStatus(info.paid, info.special, now);
  if (st.kind === 'paid') {
    if (voice.on && state.nav) voicePlay(['parkeren-starten'], true);
    parkToast({ kind: st.f.zn ? (st.f.lv === 3 ? 'plain' : 'zone') : '', title: 'Betaald parkeren\n' + rateText(st.f, true), at: p,
      sub: st.f.zn ? 'Tarief: zie de automaat'
        : [st.until - now >= 24 * 3600e3 ? 'De hele dag betaald' : `Tot ${fmtClock(st.until)}, daarna gratis`, maxText(st.f, 'uur')].filter(Boolean).join(' · ') });
  } else if (st.kind === 'soon') {
    parkToast({ title: 'Betaald parkeren\nvanaf ' + fmtClock(st.from), sub: rateText(st.f, true), at: p });
  }
}
// Navigatie gestart in een betaald gebied (op elk tijdstip): parkeeractie gestopt?
async function parkAsk(p) {
  const info = await parkingAt(p);
  if (!info || !info.paid || info.mine) return;
  const ask = !loadPermits().length && !noPermit();
  if (voice.on) voicePlay(['parkeren-stoppen'], true);
  parkToast({ kind: 'ask', title: 'Betaald parkeren afgerond?', sub: 'Je staat in een betaald parkeergebied', at: p, links: ask ? info : null });
}

// ---------- Vergunning beheren: menu → Parkeervergunning ----------
function openPermitSheet() {
  const body = parkSheetShell('Parkeervergunning', 'Hier krijg je geen melding "afgerond?"');
  const ul = document.createElement('ul');
  ul.className = 'vlist';
  for (const p of loadPermits()) {
    const li = document.createElement('li');
    li.innerHTML = '<i class="ti ti-map-2 vic" aria-hidden="true"></i><div class="vt"><div class="v1"></div><div class="v2"></div></div>'
      + '<button type="button" class="vdel" aria-label="Weghalen"><i class="ti ti-trash" aria-hidden="true"></i></button>';
    li.querySelector('.v1').textContent = [p.g, p.n].filter(Boolean).join(' · ');
    li.querySelector('.v2').textContent = `${p.from === 'kaart' ? 'Gekozen op de kaart' : 'Toegevoegd vanuit de melding'}, ${new Date(p.at).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short' })}`;
    li.querySelector('.vdel').addEventListener('click', () => { removePermit(p.k); openPermitSheet(); syncParkMenu(); });
    ul.appendChild(li);
  }
  if (noPermit()) {
    const li = document.createElement('li');
    li.innerHTML = '<i class="ti ti-circle-off vic" aria-hidden="true"></i><div class="vt"><div class="v1">Geen vergunning</div><div class="v2">De melding vraagt er niet meer naar</div></div>'
      + '<button type="button" class="vagain">Weer vragen</button>';
    li.querySelector('.vagain').addEventListener('click', () => { setNoPermit(false); openPermitSheet(); });
    ul.appendChild(li);
  }
  if (loadPermits().length) {
    const see = document.createElement('li');
    see.className = 'vadd';
    see.setAttribute('role', 'button');
    see.innerHTML = '<i class="ti ti-map" aria-hidden="true"></i>Bekijk op de kaart';
    see.addEventListener('click', openPermitMap);
    ul.appendChild(see);
  }
  const add = document.createElement('li');
  add.className = 'vadd';
  add.setAttribute('role', 'button');
  add.innerHTML = '<i class="ti ti-plus" aria-hidden="true"></i>Gebied toevoegen op de kaart';
  add.addEventListener('click', openZonePick);
  ul.appendChild(add);
  body.appendChild(ul);
  body.insertAdjacentHTML('beforeend', '<div class="vexpl">Een gebied is een parkeerzone van de gemeente, uit het Nationaal Parkeer Register. '
    + 'Je adres of kenteken wordt niet bewaard, en alles blijft op je telefoon. Rijd je naar je eigen gebied, dan staat er '
    + '<b class="mine">P Vergunning ✓</b> bij de route.</div>');
}
function syncParkMenu() {
  const n = loadPermits().length;
  $('parkmenu').hidden = $('parksep').hidden = travelMode !== 'auto';
  $('parkcnt').textContent = n ? String(n) : '';
}
$('parkmenu').addEventListener('click', e => { e.stopPropagation(); toggleMapMenu(false); openPermitSheet(); });
$('pchip').addEventListener('click', openParkSheet);
// Tik op de regel: met files de lijst, anders de verkeersinformatie aan of uit
$('pjam').addEventListener('click', () => { if ($('pjam').classList.contains('jam')) openJamList(); else toggleJams(); });
$('trafficmenu').addEventListener('click', e => { e.stopPropagation(); setTrafficOn(!trafficOn); toggleMapMenu(false); });
map.on('click', 'tinc', e => { lp.eatUntil = Date.now() + 400; incidentTap(e.features[0]); });

// Gebied kiezen op de kaart: de pin staat vast in het midden, het vlak eronder kleurt blauw
let zmap = null, zoneHit = null, zoneSeq = 0;
async function openZonePick() {
  closeParkSheet();
  $('zonepick').classList.remove('view');
  $('ztop').textContent = 'Kies je vergunninggebied';
  $('zonepick').hidden = false;
  const at = state.fix ? [state.fix.lon, state.fix.lat] : map.getCenter().toArray();
  await ensureZmap(at);
}
async function ensureZmap(at) {
  if (!zmap) {
    const style = await currentStyle(true);
    zmap = new maplibregl.Map({ container: 'zmap', style, center: at, zoom: 14, attributionControl: false, ...SMALL_MAP });
    capitalDot(zmap);
    lineData(zmap);
    zmap.on('style.load', () => {
      zmap.addSource('zones', { type: 'geojson', data: EMPTY_FC });
      zmap.addLayer({ id: 'zones-fill', type: 'fill', source: 'zones', paint: { 'fill-color': '#1F6FE0', 'fill-opacity': ['case', ['get', 'hit'], 0.28, 0.05] } });
      zmap.addLayer({ id: 'zones-line', type: 'line', source: 'zones', paint: { 'line-color': '#1F6FE0', 'line-width': ['case', ['get', 'hit'], 3, 1.2], 'line-opacity': ['case', ['get', 'hit'], 1, 0.5] } });
      zoneUpdate();
    });
    zmap.on('moveend', zoneUpdate);
  } else {
    zmap.resize();
    zmap.jumpTo({ center: at, zoom: 14 });
  }
}
async function zoneUpdate() {
  if (!zmap || !zmap.getSource('zones') || $('zonepick').classList.contains('view')) return;
  const seq = ++zoneSeq, c = zmap.getCenter(), pt = [c.lng, c.lat];
  const t = await parkTile(c.lat, c.lng).catch(() => null);
  if (seq !== zoneSeq) return;
  // Vergunninggebieden; heeft de gemeente die niet, dan de betaalde gebieden
  const zones = t ? (t.v.length ? t.v : t.a) : [];
  zoneHit = zones.filter(z => inArea(pt, z)).sort(bySize)[0] || null;
  const near = zones.filter(z => z.r.some(r => r.some(p => Math.abs(p[0] - c.lng) < 0.03 && Math.abs(p[1] - c.lat) < 0.02)));
  zmap.getSource('zones').setData({ type: 'FeatureCollection', features: near.map(z => ({ type: 'Feature', properties: { hit: z === zoneHit },
    geometry: { type: 'MultiPolygon', coordinates: z.r.map(r => [r]) } })) });
  const paid = t && t.a.find(a => inArea(pt, a));
  $('zonelbl').hidden = !zoneHit;
  $('zonelbl').textContent = zoneHit ? zoneHit.n : '';
  $('zone1').textContent = zoneHit ? [zoneHit.g, zoneHit.n].filter(Boolean).join(' · ') : 'Hier is geen parkeergebied';
  const today = paid && dayText(paid, t.s, dayStart(new Date()));
  $('zone2').textContent = zoneHit ? (today ? `Vandaag betaald ${today.times} · ${today.rate} per uur` : 'Vandaag gratis') : 'Schuif de kaart naar je straat';
  $('zoneok').disabled = !zoneHit;
}
// Je vergunninggebieden samen op de kaart (menu → Parkeervergunning → Bekijk op de kaart).
// Elk gebied zoeken we in de parkeervakjes rond het bewaarde punt; vergunningen van voor v243 hebben
// dat punt niet: dan rond je positie, je vertrekpunt en de kaart (en daarna bewaren we het punt alsnog).
async function permitZones() {
  const list = loadPermits();
  const around = ([lon, lat]) => [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => [lon + dx * PARK_GRID, lat + dy * PARK_GRID]));
  const guess = [state.fix && [state.fix.lon, state.fix.lat], homeStart && homeStart.lat != null && [homeStart.lon, homeStart.lat],
    map.getCenter().toArray()].filter(Boolean);
  const found = await Promise.all(list.map(async p => {
    for (const c of p.c ? [p.c] : guess) {
      const tiles = await Promise.all(around(c).map(([lon, lat]) => parkTile(lat, lon).catch(() => null)));
      for (const t of tiles.filter(Boolean)) {
        const z = [...t.v, ...t.a].find(a => (a.k || areaKey(a)) === p.k);
        if (z) return { p, z };
      }
    }
    return { p, z: null };
  }));
  // Het punt alsnog bewaren, dan gaat het de volgende keer meteen goed
  const fix = found.filter(f => f.z && !f.p.c);
  if (fix.length) savePermits(loadPermits().map(p => { const f = fix.find(x => x.p.k === p.k); return f ? { ...p, c: f.z.r[0][0] } : p; }));
  return found;
}
async function openPermitMap() {
  closeParkSheet();
  $('zonepick').classList.add('view');
  $('ztop').textContent = 'Je vergunninggebieden';
  $('zone1').textContent = 'Gebieden zoeken…';
  $('zone2').textContent = '';
  $('zonepick').hidden = false;
  await ensureZmap(state.fix ? [state.fix.lon, state.fix.lat] : map.getCenter().toArray());
  const found = await permitZones();
  if ($('zonepick').hidden || !$('zonepick').classList.contains('view')) return;
  const ok = found.filter(f => f.z), miss = found.length - ok.length;
  const show = () => {
    zmap.getSource('zones').setData({ type: 'FeatureCollection', features: ok.map(({ z }) => ({ type: 'Feature', properties: { hit: true },
      geometry: { type: 'MultiPolygon', coordinates: z.r.map(r => [r]) } })) });
    const all = ok.flatMap(({ z }) => z.r.flat());
    if (all.length) {
      const b = all.reduce((bb, c) => bb.extend(c), new maplibregl.LngLatBounds(all[0], all[0]));
      zmap.fitBounds(b, { padding: { top: 90, bottom: 230, left: 40, right: 40 }, duration: 0, maxZoom: 16 });
    }
  };
  if (zmap.getSource('zones')) show(); else zmap.once('style.load', () => setTimeout(show));
  $('zone1').textContent = ok.length ? ok.map(({ p }) => [p.g, p.n].filter(Boolean).join(' · ')).join(', ') : 'Gebieden niet gevonden';
  $('zone2').textContent = miss ? `${miss === 1 ? 'Eén gebied' : miss + ' gebieden'} niet gevonden op de kaart` : `${ok.length === 1 ? '1 gebied' : ok.length + ' gebieden'}`;
}
$('zoneback').addEventListener('click', () => { $('zonepick').hidden = true; openPermitSheet(); });
$('zoneok').addEventListener('click', () => {
  if (!zoneHit) return;
  const z = zoneHit;
  addPermit(z.k ? { k: z.k, n: z.n, g: z.g } : { k: areaKey(z), n: z.n, g: z.g }, 'kaart', zmap.getCenter().toArray());
  $('zonepick').hidden = true;
  syncParkMenu();
  openPermitSheet();
});
$('zonehere').addEventListener('click', () => { if (state.fix && zmap) zmap.easeTo({ center: [state.fix.lon, state.fix.lat] }); });

// ---------- NDW: laadpalen (vrij of bezet) en afsluitingen ----------
// Open data van NDW, elke 5 minuten klaargezet door tools/ndw.py (GitHub Action) op de
// branch ndw-data: laadpalen in vakjes van 0,05 graad, en de afsluitingen van nu.
const NDW = 'https://raw.githubusercontent.com/Nunc72/Snelheidsbalk/ndw-data/';
const NDW_GRID = 0.05, NDW_FRESH = 4 * 60 * 1000;
const ndwMemo = new Map();
function ndwGet(path) {
  const hit = ndwMemo.get(path);
  if (hit && Date.now() - hit.at < NDW_FRESH) return hit.p;
  // Een vakje zonder laadpalen (zee, buitenland) bestaat niet: dan leeg
  const p = fetch(NDW + path, { cache: 'no-cache' })
    .then(r => (r.ok ? r.json() : r.status === 404 ? null : Promise.reject(new Error('NDW ' + r.status))));
  p.catch(() => ndwMemo.delete(path));
  if (ndwMemo.size > 300) ndwMemo.delete(ndwMemo.keys().next().value);
  ndwMemo.set(path, { at: Date.now(), p });
  return p;
}

// Laadpalen binnen een vak (zuid, west, noord, oost)
async function ndwChargers(s, w, n, e) {
  const keys = [];
  for (let r = Math.floor(s / NDW_GRID); r <= Math.floor(n / NDW_GRID); r++)
    for (let c = Math.floor(w / NDW_GRID); c <= Math.floor(e / NDW_GRID); c++) keys.push(`c/${r}_${c}.json`);
  if (keys.length > 40) return [];
  const tiles = await Promise.all(keys.map(ndwGet));
  return tiles.flatMap(t => t || []).filter(([lat, lon]) => lat >= s && lat <= n && lon >= w && lon <= e).map(chargerItem);
}
function chargerItem([lat, lon, addr, city, op, total, free, busy, kw]) {
  const title = addr || op || 'Laadpaal';
  const power = kw ? kw + ' kW' + (kw >= 50 ? ' snellader' : '') : '';
  return { lat, lon, title, sub: [addr ? op : '', power, city].filter(Boolean).join(' · '),
    name: [title, city].filter(Boolean).join(', '), total, free, busy };
}
// Rond een punt, steeds ruimer tot er genoeg zijn (tot 12 km)
async function ndwNear(at, want) {
  for (const km of [2, 5, 12]) {
    const dLat = km / 111.32, dLon = dLat / Math.cos(rad(at.lat));
    const items = (await ndwChargers(at.lat - dLat, at.lon - dLon, at.lat + dLat, at.lon + dLon))
      .map(p => ({ ...p, d: dist(ll(at), ll(p)) })).filter(p => p.d <= km * 1000).sort((a, b) => a.d - b.d);
    if (items.length >= want || km === 12) return items.slice(0, 25);
  }
  return [];
}
// Laadpalen van NDW aangevuld met die van de kaart die NDW niet heeft (niet binnen 30 m van
// een NDW-laadpaal). Die van de kaart heten 'Laadpaal', met de aanbieder eronder.
function mergeChargers(nd, osm) {
  const extra = osm.filter(p => p.total == null && !nd.some(q => dist(ll(p), ll(q)) < 30)).map(p => {
    const op = p.title !== 'Laadpaal' ? p.title : '';
    const place = p.sub.replace(/^Laadpaal( · )?/, '');
    return { ...p, title: 'Laadpaal', sub: [op, place].filter(Boolean).join(' · '), name: ['Laadpaal', op, place].filter(Boolean).join(', ') };
  });
  return [...nd, ...extra].sort((a, b) => a.d - b.d);
}
// '2 van 4 vrij', 'Bezet' of 'Status onbekend' (alleen bij laadpalen van NDW)
function availOf(p) {
  if (p.total == null) return null;
  if (p.free) return { cls: 'ok', text: `${p.free} van ${p.total} vrij` };
  if (p.busy) return { cls: 'busy', text: 'Bezet' };
  return { cls: 'unk', text: 'Status onbekend' };
}

// Afsluitingen: alleen waar een hele rijbaan, toe- of afrit of weg dicht is. Rood op de kaart,
// en de autoroute gaat eromheen.
let closures = [];
const closureActive = (c, t = Date.now() / 1000) => (!c.s || c.s <= t) && (!c.e || t <= c.e)
  && (!c.p || c.p.some(([a, b]) => (!a || a <= t) && (!b || t <= b)));
function closureData() {
  return { type: 'FeatureCollection', features: closures.filter(c => closureActive(c))
    .map(c => ({ type: 'Feature', geometry: { type: 'MultiLineString', coordinates: c.l }, properties: { w: c.w, c: c.c } })) };
}
function addClosureLayer(m, before) {
  const dark = mapDark();
  m.addSource('closures', { type: 'geojson', data: closureData() });
  m.addLayer({ id: 'closures', type: 'line', source: 'closures', minzoom: 8,
    layout: { 'line-cap': 'butt', 'line-join': 'round' },
    paint: { 'line-color': dark ? '#FF6369' : '#E5484D', 'line-opacity': 0.9, 'line-dasharray': [1.4, 0.8],
      'line-width': ['interpolate', ['linear'], ['zoom'], 8, 2.5, 13, 4, 16, 6] } }, before);
}
async function loadClosures() {
  try {
    const list = await ndwGet('closures.json');
    if (!Array.isArray(list)) return;
    closures = list;
    if (map.getSource('closures')) map.getSource('closures').setData(closureData());
  } catch (e) { /* volgende keer opnieuw */ }
}
loadClosures();
setInterval(loadClosures, 5 * 60 * 1000);

// Waar de route niet langs mag: elke 1,5 km van een afsluiting een punt, met de rijrichting
// (de routedienst sluit dan alleen die kant van de weg af). Alleen rond de route, hooguit 50.
function closureExcludes(pts) {
  const t = Date.now() / 1000;
  const lats = pts.map(p => p.lat), lons = pts.map(p => p.lon), pad = 0.15;
  const s = Math.min(...lats) - pad, n = Math.max(...lats) + pad;
  const w = Math.min(...lons) - pad * 1.6, e = Math.max(...lons) + pad * 1.6;
  const out = [];
  for (const c of closures) {
    if (!closureActive(c, t)) continue;
    for (const line of c.l) {
      const cum = [0];
      for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + dist(line[i - 1], line[i]));
      const len = cum[cum.length - 1];
      const at = len <= 1500 ? [len / 2] : Array.from({ length: Math.floor(len / 1500) }, (_, k) => 750 + k * 1500);
      for (const a of at) {
        let i = 1;
        while (i < line.length - 1 && cum[i] < a) i++;
        const f = (a - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
        const lon = line[i - 1][0] + f * (line[i][0] - line[i - 1][0]), lat = line[i - 1][1] + f * (line[i][1] - line[i - 1][1]);
        if (lat < s || lat > n || lon < w || lon > e) continue;
        out.push({ lat: +lat.toFixed(6), lon: +lon.toFixed(6), heading: Math.round((bearing(line[i - 1], line[i]) + 360) % 360), heading_tolerance: 45 });
      }
    }
  }
  if (out.length <= 50) return out;
  // Te veel: de punten het dichtst bij de rechte lijn langs alle adressen
  const off = q => Math.min(...pts.slice(1).map((p, i) => segDist(ll(q), ll(pts[i]), ll(p))));
  return out.map(q => ({ q, d: off(q) })).sort((a, b) => a.d - b.d).slice(0, 50).map(x => x.q);
}
// Afstand (ongeveer, in graden) van punt p tot het lijnstuk a-b
function segDist(p, a, b) {
  const k = Math.cos(rad(p[1]));
  const [px, py, ax, ay, bx, by] = [p[0] * k, p[1], a[0] * k, a[1], b[0] * k, b[1]];
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const u = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - ax - u * dx, py - ay - u * dy);
}

// ---------- Verkeer: files en meldingen (TomTom) ----------
// Op de kaart: langzaam (oranje), file (rood) en stilstand (donkerrood), met rondjes voor
// ongevallen en werk. Op de route: de vertraging zit in de aankomsttijd, en onderweg één
// melding per file, een waarschuwing vlak voor de staart en een label zolang je erin staat.
// De sleutel van TomTom staat in de worker (backup/worker.js), niet hier.
const JAM_COLOR = { slow: '#F08C00', jam: '#E5484D', stop: '#9B1C1F' };
const magColor = m => (m >= 3 ? JAM_COLOR.stop : m === 2 ? JAM_COLOR.jam : JAM_COLOR.slow);
// Icoon per soort melding (zelfde nummers als bij TomTom)
const INC_ICON = { 1: 'car-crash', 6: 'car', 7: 'traffic-cone', 8: 'road-off', 9: 'traffic-cone', 14: 'car' };
const incIcon = c => INC_ICON[c] || 'alert-triangle';
const INC_NAME = { 1: 'Ongeval', 6: 'File', 7: 'Rijstrook dicht', 8: 'Weg dicht', 9: 'Werkzaamheden', 14: 'Pechgeval' };
const incColor = c => (c === 7 || c === 9 ? JAM_COLOR.slow : c === 8 ? JAM_COLOR.stop : JAM_COLOR.jam);

// Rondjes voor op de kaart, getekend met het icoon uit het lettertype van de knoppen
async function incidentImages(m) {
  try { await document.fonts.load('20px tabler-icons'); } catch (e) { /* dan zonder icoon */ }
  const probe = document.createElement('i');
  probe.style.cssText = 'position:absolute;visibility:hidden';
  document.body.appendChild(probe);
  for (const c of [0, 1, 6, 7, 8, 9]) {
    const id = 'inc-' + c;
    if (m.hasImage(id)) continue;
    probe.className = 'ti ti-' + incIcon(c);
    const ch = getComputedStyle(probe, '::before').content.replace(/^"|"$/g, '');
    const s = 2, cv = document.createElement('canvas');
    cv.width = cv.height = 30 * s;
    const g = cv.getContext('2d');
    g.scale(s, s);
    g.fillStyle = '#fff';
    g.beginPath(); g.arc(15, 15, 14, 0, Math.PI * 2); g.fill();
    g.fillStyle = incColor(c);
    g.beginPath(); g.arc(15, 15, 11.5, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#fff';
    g.font = '15px tabler-icons';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    if (ch && ch !== 'none') g.fillText(ch, 15, 15.5);
    if (!m.hasImage(id)) m.addImage(id, g.getImageData(0, 0, cv.width, cv.height), { pixelRatio: s });
  }
  probe.remove();
}

function addTrafficLayers(m) {
  if (!trafficReady()) return;
  const dark = mapDark();
  m.addSource('tflow', { type: 'vector', maxzoom: 18,
    tiles: [`${TT}/map/4/tile/flow/relative/{z}/{x}/{y}.pbf?roadTypes=[0,1,2,3,4,5]&tags=[traffic_level,road_closure]`] });
  m.addSource('tinc', { type: 'vector', maxzoom: 18,
    tiles: [`${TT}/map/4/tile/incidents/{z}/{x}/{y}.pbf?language=${LOCALE}&tags=[icon_category,description,delay,magnitude,id,end_date]`] });
  const lvl = ['to-number', ['get', 'traffic_level'], 1];
  // Soort melding: bij één melding heet het veld icon_category_0
  const incCat = ['to-number', ['coalesce', ['get', 'icon_category'], ['get', 'icon_category_0'], 0]];
  m.addLayer({ id: 'tflow', type: 'line', source: 'tflow', 'source-layer': 'Traffic flow', minzoom: 6,
    filter: ['<', lvl, 0.75],
    layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' },
    paint: { 'line-color': ['step', lvl, JAM_COLOR.stop, 0.15, JAM_COLOR.jam, 0.45, JAM_COLOR.slow],
      'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.5, 10, 2.5, 14, 4, 17, 6], 'line-opacity': dark ? 0.85 : 0.9 } }, 'route-casing');
  m.addLayer({ id: 'tinc', type: 'symbol', source: 'tinc', 'source-layer': 'Traffic incident POI', minzoom: 8,
    // Alleen het begin van een melding (TomTom zet er ook een rondje aan het eind)
    filter: ['all', ['!', ['has', 'cluster_id']], ['!=', ['get', 'poi_type'], 'end_poi']],
    layout: { visibility: 'none', 'icon-image': ['match', incCat, [1, 6, 7, 8, 9], ['concat', 'inc-', ['to-string', incCat]], 'inc-0'],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 8, 0.7, 13, 1], 'icon-allow-overlap': true,
      'symbol-sort-key': ['-', 0, ['coalesce', ['get', 'delay'], 0]] } });
  incidentImages(m);
}
function syncTraffic() {
  const vis = trafficReady() && trafficOn && trafficMode() ? 'visible' : 'none';
  for (const id of ['tflow', 'tinc']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', vis);
  const b = $('trafficmenu');
  if (b) {
    b.hidden = !trafficReady() || travelMode !== 'auto';
    b.setAttribute('aria-checked', String(trafficOn));
  }
}
function setTrafficOn(on) {
  trafficOn = on;
  try { localStorage.setItem('traffic', on ? '1' : '0'); } catch (e) { /* geen opslag */ }
  syncTraffic();
}

// ---------- Files langs de route, uit de verkeerslaag ----------
// De verkeerstegels (de gekleurde lijnen op de kaart) geven per stuk weg hoe hard het verkeer
// nu gaat, als deel van de normale snelheid. Langs de route opgeteld: de vertraging. Dat kost
// alleen kaarttegels (ruim budget bij TomTom), geen losse filemeldingen. Dezelfde adressen als
// de kaartlaag, dus de worker kan ze delen.
const FLOW_Z = 11, FLOW_MAX = 80;
const flowMemo = new Map();
function flowTile(x, y) {
  const key = x + '/' + y, hit = flowMemo.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.p;
  const p = fetch(`${TT}/map/4/tile/flow/relative/${FLOW_Z}/${x}/${y}.pbf?roadTypes=[0,1,2,3,4,5]&tags=[traffic_level,road_closure]`)
    .then(r => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('TomTom ' + r.status))))
    .then(buf => decodeFlow(new Uint8Array(buf), x, y));
  p.catch(() => flowMemo.delete(key));
  if (flowMemo.size > 200) flowMemo.delete(flowMemo.keys().next().value);
  flowMemo.set(key, { at: Date.now(), p });
  return p;
}
// Verkeerstegel (vector) uitlezen: alleen de trage stukken en afsluitingen, als lijnen in lon/lat.
// De lijnen liggen per rijbaan en wijzen in de rijrichting.
function decodeFlow(b, tx, ty) {
  let pos = 0;
  const varint = () => { let r = 0, m = 1, x; do { x = b[pos++]; r += (x & 0x7f) * m; m *= 128; } while (x & 0x80); return r; };
  const skip = wt => { if (wt === 0) varint(); else if (wt === 1) pos += 8; else if (wt === 2) pos += varint(); else if (wt === 5) pos += 4; };
  const str = () => { const len = varint(), t = utf8.decode(b.subarray(pos, pos + len)); pos += len; return t; };
  const zz = v => (v % 2 ? -(v + 1) / 2 : v / 2);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const value = end => {
    let v = null;
    while (pos < end) {
      const k = varint(), t = k >> 3, w = k & 7;
      if (t === 1 && w === 2) v = str();
      else if (t === 2 && w === 5) { v = dv.getFloat32(pos, true); pos += 4; }
      else if (t === 3 && w === 1) { v = dv.getFloat64(pos, true); pos += 8; }
      else if (t === 6 && w === 0) v = zz(varint());
      else if (t === 7 && w === 0) v = !!varint();
      else if (w === 0) v = varint();
      else skip(w);
    }
    return v;
  };
  const n = 2 ** FLOW_Z, out = [];
  while (pos < b.length) {
    const key = varint();
    if (key >> 3 !== 3 || (key & 7) !== 2) { skip(key & 7); continue; }
    const end = varint() + pos;
    let extent = 4096;
    const keys = [], vals = [], feats = [];
    while (pos < end) {
      const k = varint(), t = k >> 3, w = k & 7;
      if (t === 2 && w === 2) { const l = varint(); feats.push([pos, pos + l]); pos += l; }
      else if (t === 3 && w === 2) keys.push(str());
      else if (t === 4 && w === 2) { const l = varint(); vals.push(value(pos + l)); }
      else if (t === 5 && w === 0) extent = varint();
      else skip(w);
    }
    for (const [s, e] of feats) {
      pos = s;
      const tags = [], g = [];
      while (pos < e) {
        const k = varint(), t = k >> 3, w = k & 7;
        if (t === 2 && w === 2) { const ee = varint() + pos; while (pos < ee) tags.push(varint()); }
        else if (t === 4 && w === 2) { const ee = varint() + pos; while (pos < ee) g.push(varint()); }
        else skip(w);
      }
      const pr = {};
      for (let i = 0; i + 1 < tags.length; i += 2) pr[keys[tags[i]]] = vals[tags[i + 1]];
      const lvl = +pr.traffic_level, closed = pr.road_closure === true || pr.road_closure === 'true';
      if (!(lvl < 0.75) && !closed) continue;
      const toLL = (px, py) => [(tx + px / extent) / n * 360 - 180, Math.atan(Math.sinh(Math.PI * (1 - 2 * (ty + py / extent) / n))) * 180 / Math.PI];
      let cx = 0, cy = 0, i = 0, cur = null;
      while (i < g.length) {
        const cmd = g[i] & 7, cnt = g[i] >> 3;
        i++;
        if (cmd === 7) continue;
        for (let c = 0; c < cnt && i + 1 < g.length + 1; c++) {
          cx += zz(g[i++]); cy += zz(g[i++]);
          if (cmd === 1) { cur = [toLL(cx, cy)]; out.push({ pts: cur, lvl: closed ? 0 : lvl, closed }); }
          else if (cur) cur.push(toLL(cx, cy));
        }
      }
    }
    pos = end;
  }
  return out.filter(l => l.pts.length > 1);
}

// De tegels waar de route (van from tot upto meter) doorheen gaat, in volgorde
function flowTiles(shape, from = 0, upto = Infinity, cum = null) {
  const n = 2 ** FLOW_Z, seen = new Set(), out = [];
  const add = ([lon, lat]) => {
    const x = Math.floor((lon + 180) / 360 * n), y = Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * n);
    const k = x + '/' + y;
    if (!seen.has(k)) { seen.add(k); out.push([x, y]); }
  };
  for (let i = 0; i < shape.length; i++) {
    if (cum && (cum[i] < from - 500 || cum[i] > upto)) continue;
    add(shape[i]);
    const b = shape[i + 1];
    if (b) {
      const k = Math.floor(dist(shape[i], b) / 3000);
      for (let t = 1; t <= k; t++) add([shape[i][0] + (b[0] - shape[i][0]) * t / (k + 1), shape[i][1] + (b[1] - shape[i][1]) * t / (k + 1)]);
    }
  }
  return out.slice(0, FLOW_MAX);
}
// Alle trage stukken in die tegels; lukte er een niet, dan staat .failed aan
async function flowAlong(shape, from, upto, cum) {
  let failed = false;
  const lists = await Promise.all(flowTiles(shape, from, upto, cum).map(([x, y]) => flowTile(x, y).catch(() => { failed = true; return []; })));
  const out = lists.flat();
  out.failed = failed;
  return out;
}
// Normale snelheid (m/s) op elke plek van de route, uit de tijden van de route zelf
function routeSpeed(r, at) {
  const m = r.maneuvers.find(q => r.cum[q.end_shape_index] >= at) || r.maneuvers[r.maneuvers.length - 1];
  return m && m.time ? Math.max(3, (m.length * 1000) / m.time) : 14;
}
// De weg op die plek: het wegnummer (A4), of de straatnaam
function routeNames(r, at) {
  const m = r.maneuvers.find(q => r.cum[q.end_shape_index] >= at);
  return (m && (m.street_names || m.begin_street_names)) || [];
}
const routeRoad = (r, at) => routeNames(r, at).find(x => /^[ANE]\d+$/.test(x)) || '';
const routeStreet = (r, at) => { const l = routeNames(r, at); return l.find(x => !/^[A-Z]{1,2} ?\d+$/.test(x)) || l[0] || ''; };
// Files op de route uit de trage stukken: per 100 m van de route de traagste snelheid in jouw rijrichting,
// aaneengesloten stukken (op grote wegen met gaten tot 300 m) worden één file. Vertraging: de normale tijd van dat
// stuk keer hoeveel trager het nu gaat (op de helft van de snelheid kost het twee keer zo lang).
// In de stad (Rik, 2 jan: ook daar, en ook korte stukken) rijdt het verkeer door stoplichten altijd al op zo'n 60% van de
// vrije snelheid, en dat zit in de reistijd van de route: alleen wat trager is dan dat telt als vertraging.
const FLOW_BIN = 100, CITY_FLOW = 0.6, JAM_MIN = 15;
function flowJams(r, lines, from = 0) {
  const bins = new Map();
  for (const l of lines) {
    for (const s of resample(l.pts, 50)) {
      // Vlak op de route (een ventweg ernaast telt niet)
      const h = onRoute(r, s.p, s.dir);
      if (!h || h.d > 20 || h.at < from) continue;
      const k = Math.floor(h.at / FLOW_BIN), b = bins.get(k);
      if (!b || l.lvl < b.lvl) bins.set(k, { lvl: l.lvl, closed: l.closed });
    }
  }
  const keys = [...bins.keys()].sort((a, b) => a - b);
  const jams = [];
  let cur = null;
  for (const k of keys) {
    const b = bins.get(k), a = k * FLOW_BIN, v = routeSpeed(r, a + FLOW_BIN / 2);
    // Stad: waar je normaal nog geen 50 rijdt, ook als de straat een nummer heeft (A4200 in Londen)
    const city = v < 13.9;
    if (city && !b.closed && b.lvl >= 0.5) continue;
    const delay = b.closed ? 0 : FLOW_BIN / v * ((city ? CITY_FLOW : 1) / Math.max(0.1, b.lvl) - 1);
    if (cur && cur.city === city && a - cur.b <= (city ? FLOW_BIN : 300)) {
      cur.b = a + FLOW_BIN; cur.delay += delay; cur.min = Math.min(cur.min, b.lvl); cur.closed = cur.closed || b.closed;
    } else {
      cur = { a, b: a + FLOW_BIN, delay, min: b.lvl, closed: b.closed, city };
      jams.push(cur);
    }
  }
  // Echt langzaam (onder de helft van de vrije snelheid) en minstens JAM_MIN seconden vertraging
  return jams.filter(j => j.closed || (j.min < 0.5 && j.delay >= JAM_MIN)).map(j => {
    const mid = (j.a + j.b) / 2, road = routeRoad(r, mid);
    return { id: 'flow:' + (j.city ? 'stad' : road || '') + ':' + Math.round(j.a / (j.city ? 500 : 2000)), city: j.city, a: j.a, b: j.b, delay: Math.round(j.delay),
      mag: j.closed ? 4 : j.min < 0.15 ? 3 : j.min < 0.35 ? 2 : 1, cat: j.closed ? 8 : 6,
      desc: j.closed ? 'Weg afgesloten' : j.min < 0.15 ? 'Stilstaand verkeer' : 'Langzaam verkeer',
      from: road ? '' : routeStreet(r, mid), to: '', len: j.b - j.a, roads: road ? [road] : [], flow: true };
  });
}

// ---------- Losse meldingen (alleen bij een tik op een melding op de kaart) ----------
const INC_FIELDS = '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code,iconCategory},startTime,endTime,from,to,length,delay,roadNumbers}}}';

// Welke meldingen liggen op deze route, in dezelfde rijrichting? Punten van de melding om de
// 150 m; elk punt moet binnen 25 m van de route liggen en dezelfde kant op gaan.
function routeGrid(r) {
  if (r._grid) return r._grid;
  const g = new Map(), C = 0.01;
  for (let i = 0; i < r.shape.length - 1; i++) {
    const [a, b] = [r.shape[i], r.shape[i + 1]];
    for (let x = Math.floor(Math.min(a[0], b[0]) / C); x <= Math.floor(Math.max(a[0], b[0]) / C); x++)
      for (let y = Math.floor(Math.min(a[1], b[1]) / C); y <= Math.floor(Math.max(a[1], b[1]) / C); y++) {
        const k = x + ',' + y;
        if (!g.has(k)) g.set(k, []);
        g.get(k).push(i);
      }
  }
  Object.defineProperty(r, '_grid', { value: g, enumerable: false, configurable: true });
  return g;
}
function onRoute(r, p, dir) {
  const g = routeGrid(r), C = 0.01, x = Math.floor(p[0] / C), y = Math.floor(p[1] / C);
  let best = null;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    for (const i of g.get((x + dx) + ',' + (y + dy)) || []) {
      const q = projectOnSegment(p, r.shape[i], r.shape[i + 1]);
      if (q.d > 25 || (best && q.d >= best.d)) continue;
      let diff = Math.abs(bearing(r.shape[i], r.shape[i + 1]) - dir) % 360;
      if (diff > 180) diff = 360 - diff;
      if (diff < 50) best = { d: q.d, at: r.cum[i] + dist(r.shape[i], q.pt) };
    }
  }
  return best;
}
function resample(line, step = 150) {
  const out = [];
  for (let i = 0; i < line.length - 1; i++) {
    const a = line[i], b = line[i + 1], len = dist(a, b), dir = bearing(a, b);
    const k = Math.max(1, Math.ceil(len / step));
    for (let j = 0; j < k; j++) out.push({ p: [a[0] + (b[0] - a[0]) * j / k, a[1] + (b[1] - a[1]) * j / k], dir });
  }
  if (line.length > 1) out.push({ p: line[line.length - 1], dir: bearing(line[line.length - 2], line[line.length - 1]) });
  return out;
}
// Vertraging tussen twee plekken op de route (een file waar je al in staat telt naar rato)
function jamSec(jams, from, upto) {
  let s = 0;
  for (const j of jams || []) {
    if (j.b <= from || j.a >= upto) continue;
    const f = (Math.min(j.b, upto) - Math.max(j.a, from)) / ((j.b - j.a) || 1);
    s += j.delay * f;
  }
  return s;
}
const navJams = new WeakMap();
const jamsOf = n => navJams.get(n) || null;
const jamText = j => (j.roads.length ? ' op de ' + j.roads[0] : '');
const minText = s => Math.max(1, Math.round(s / 60)) + ' min';

// Overzicht: files op alle getoonde routes, de vertraging in de reistijd en de labels
let previewJamSeq = 0;
async function previewJams() {
  const d = previewData, seq = ++previewJamSeq;
  if (!plan.jams || !trafficReady() || !d || !d.routes || travelMode !== 'auto' || !jamWorth(d)) return;
  // Eén keer de tegels van alle routes samen (de alternatieven liggen grotendeels in dezelfde tegels)
  const lists = await Promise.all(d.routes.map(r => flowAlong(r.shape, 0, Infinity, r.cum)));
  d.jamFail = lists.some(l => l.failed);
  const all = d.routes.map((r, i) => flowJams(r, lists[i]));
  // Altijd bij de routes bewaren: ook als je intussen al bent gaan rijden, telt de file mee
  // (maar niet over nieuwere files heen die de navigatie onderweg zelf al heeft opgehaald)
  d.routes.forEach((r, i) => { if (!(r === state.nav && navJams.has(r))) navJams.set(r, all[i]); });
  if (state.nav && d.routes.includes(state.nav)) drawNavJams();
  // Het overzicht alleen bijwerken als het nog openstaat met deze routes
  if (seq !== previewJamSeq || d !== previewData || !previewNav) return;
  repickPreview();
  drawPreview();
  previewSummary(d.note, previewNav.time, previewNav.total);
}
function jamFeatures(n, from = 0) {
  const out = [];
  for (const j of jamsOf(n) || []) {
    if (j.b <= from) continue;
    // Een recht stuk straat heeft vaak geen punten tussen begin en eind: die zelf toevoegen
    const a = Math.max(j.a, from), b = Math.min(j.b, n.cum.at(-1)), at = m => { const p = alongPoint(n, m); return [p.lon, p.lat]; }, pts = [at(a)];
    for (let i = 0; i < n.shape.length; i++) if (n.cum[i] > a && n.cum[i] < b) pts.push(n.shape[i]);
    pts.push(at(b));
    if (pts.length < 2) continue;
    out.push({ ...lineFeature(pts), properties: { c: magColor(j.mag) } });
  }
  return { type: 'FeatureCollection', features: out };
}
function addJamLayer(m, w) {
  if (!trafficReady()) return;
  m.addSource('rjam', { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'rjam', type: 'line', source: 'rjam', layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: { 'line-color': ['get', 'c'], 'line-width': w } });
}
// File-informatie kost TomTom-tegoed: alleen als je hem aanzet (bij elke autorit, ook korte)
const jamWorth = d => !!(d && d.routes && d.routes.length);
function toggleJams() {
  plan.jams = !plan.jams;
  const d = previewData;
  if (d && d.routes) for (const r of d.routes) r.jams = plan.jams;
  // Onderweg aangepast: geldt meteen voor de lopende rit
  if (state.nav && plan.live) state.nav.jams = plan.jams;
  if (plan.jams) previewJams();
  else if (d && d.routes) {
    previewJamSeq++;
    d.jamFail = false;
    for (const r of d.routes) navJams.delete(r);
    drawNavJams();
    repickPreview();
    drawPreview();
  }
  if (previewNav) previewSummary(d.note, previewNav.time, previewNav.total);
}
$('pjamsw').addEventListener('click', toggleJams);
// Eén regel: uit 'Verkeersinformatie', aan de files op de route (of dat het nu niet lukt)
function previewJamLine() {
  const row = $('pjamrow'), el = $('pjam'), n = previewNav;
  row.hidden = !n || travelMode !== 'auto' || !jamWorth(previewData);
  $('pjamsw').setAttribute('aria-checked', String(plan.jams));
  if (row.hidden) return 0;
  const jams = plan.jams && jamsOf(n);
  const s = jams ? jamSec(jams, 0, Infinity) : 0;
  let cls = '', icon = '<i class="ti ti-traffic-lights" aria-hidden="true"></i>', text = 'Verkeersinformatie';
  if (s > 0) {
    const worst = jams.reduce((a, j) => (j.delay > a.delay ? j : a));
    cls = 'jam';
    icon = '<span class="fsq sm"><i class="ti ti-car" aria-hidden="true"></i></span>';
    text = `incl. ${minText(s)} file` + jamText(worst);
  } else if (plan.jams && previewData.jamFail) {
    cls = 'off';
    icon = '<i class="ti ti-cloud-off" aria-hidden="true"></i>';
    text = 'Informatie nu niet beschikbaar';
  } else if (plan.jams) text = jams ? 'Geen files op de route' : 'Files ophalen…';
  el.className = 'pjam ' + cls;
  el.innerHTML = icon + '<span></span>';
  el.lastChild.textContent = text;
  return s;
}

// Detailblad van één file
function openJamSheet(j) {
  const where = [j.from, j.to].filter(Boolean).join(' – ');
  const name = INC_NAME[j.cat] || 'Melding';
  const body = parkSheetShell(j.roads.length ? `${name} ${j.roads[0]}` : name, where || j.desc,
    `<span class="fsq big" style="background:${incColor(j.cat)}"><i class="ti ti-${incIcon(j.cat)}" aria-hidden="true"></i></span>`);
  // Tijd met de dag erbij als het niet vandaag is: 'gisteren 22:26', 'morgen 05:00', 'za 28 nov 07:00'
  const clock = t => {
    if (!t) return '';
    const d = new Date(t), day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(d) - day(new Date())) / 86400000);
    const pre = diff === 0 ? '' : diff === -1 ? 'gisteren ' : diff === 1 ? 'morgen '
      : d.toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' }) + ' ';
    return pre + fmtClock(d);
  };
  // Geschat uit de verkeerslaag: de omschrijving staat al bovenaan
  const rows = [['Wat', j.flow && !j.from ? '' : j.desc], ['Sinds', clock(j.start)], ['Verwacht weg', j.end && new Date(j.end) > new Date() ? 'ca. ' + clock(j.end) : '']]
    .filter(r => r[1]);
  body.innerHTML = `<div class="jbig"><div class="v"></div><div class="s"></div></div><ul class="vlist jrows"></ul><div class="psrc"></div>`;
  // Met vertraging: groot de minuten; zonder (afsluiting, werk): groot hoe lang het stuk is
  body.querySelector('.v').textContent = j.delay ? '+' + minText(j.delay) : j.len ? fmtDist(j.len) : '';
  body.querySelector('.s').textContent = j.delay ? fmtDist(j.len) : '';
  body.querySelector('.jbig').hidden = !j.delay && !j.len;
  for (const [k, v] of rows) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="k"></span><span class="v2"></span>';
    li.firstChild.textContent = k;
    li.lastChild.textContent = v;
    body.querySelector('.jrows').appendChild(li);
  }
  body.querySelector('.psrc').textContent = (j.flow ? 'Geschat uit de verkeerslaag van TomTom · ' : 'Bron: TomTom · ') + fmtClock(new Date());
}
function openJamList() {
  const jams = (jamsOf(previewNav) || []).filter(j => j.delay > 0);
  if (jams.length === 1) { openJamSheet(jams[0]); return; }
  const body = parkSheetShell('Files op je route', `${jams.length} files`, '<span class="fsq big"><i class="ti ti-car" aria-hidden="true"></i></span>');
  const ul = document.createElement('ul');
  ul.className = 'vlist jlist';
  for (const j of jams) {
    const li = document.createElement('li');
    li.innerHTML = '<button type="button"><span class="k"></span><span class="v2"></span></button>';
    li.querySelector('.k').textContent = (j.roads[0] ? j.roads[0] + ' · ' : '') + ([j.from, j.to].filter(Boolean).join(' – ') || j.desc);
    li.querySelector('.v2').textContent = '+' + minText(j.delay);
    li.querySelector('button').addEventListener('click', () => openJamSheet(j));
    ul.appendChild(li);
  }
  body.appendChild(ul);
}

// Tik op een rondje op de kaart: de details van die melding
async function incidentTap(f) {
  const pr = f.properties || {};
  let j = { id: pr.id, delay: pr.delay || 0, mag: pr.magnitude || 0, cat: pr.icon_category ?? pr.icon_category_0, desc: pr.description || pr.description_0 || '', from: '', to: '',
    len: 0, roads: [], end: pr.end_date };
  openJamSheet(j);
  if (!pr.id) return;
  try {
    const r = await fetch(`${TT}/services/5/incidentDetails?ids=${encodeURIComponent(pr.id)}&fields=${encodeURIComponent(INC_FIELDS)}&language=${LOCALE}`);
    const g = r.ok && (await r.json()).incidents[0];
    if (!g || !document.querySelector('.psheet')) return;
    const q = g.properties, ev = (q.events || [])[0] || {};
    j = { ...j, from: q.from || '', to: q.to || '', len: q.length || 0, roads: q.roadNumbers || [], start: q.startTime, end: q.endTime, desc: ev.description || j.desc };
    openJamSheet(j);
  } catch (e) { /* dan blijft het korte blad staan */ }
}

// ---------- Onderweg ----------
const tr = { nav: null, at: 0, busy: false, told: new Map(), tail: new Set(), lastToast: 0, beep: null };
async function refreshNavJams(n) {
  if (tr.busy || !trafficReady() || n.mode !== 'auto' || !n.jams) return;
  tr.busy = true;
  tr.at = Date.now();
  try {
    const inc = await flowAlong(n.shape, n.along, n.along + 80000, n.cum);
    if (state.nav !== n) return;
    // Eén keer per rit zeggen dat files nu niet gemeld kunnen worden
    if (inc.failed && tr.failNav !== n) {
      tr.failNav = n;
      jamToast({ title: 'Filegegevens niet beschikbaar', sub: 'Files onderweg worden nu niet gemeld', icon: 'cloud-off', ttl: 6000 });
    }
    if (inc.failed && !inc.length) return;
    const old = jamsOf(n) || [];
    const jams = flowJams(n, inc, n.along - 2000);
    navJams.set(n, jams);
    // Opgelost terwijl hij nog voor je lag
    for (const [id, delay] of tr.told) {
      const was = old.find(j => j.id === id);
      if (was && was.a > n.along && !jams.some(j => j.id === id) && delay >= JAM_CHANGE) {
        tr.told.delete(id);
        jamToast({ title: 'File opgelost', sub: `${minText(delay)} eerder` + jamText(was), cls: 'good' });
      }
    }
    drawNavJams();
  } catch (e) { /* volgende keer opnieuw */ } finally { tr.busy = false; }
}
// In de planner de files op de gekozen route, anders die op de lopende route
function drawNavJams() {
  const src = map.getSource('rjam');
  if (!src) return;
  if (planning()) src.setData(previewNav ? jamFeatures(previewNav) : EMPTY_FC);
  else src.setData(state.nav ? jamFeatures(state.nav, state.nav.along) : EMPTY_FC);
}
function jamToast({ title, sub, cls = '', icon = 'car', ttl = 8000 }) {
  const el = $('jtoast');
  clearTimeout(tr.toastTimer);
  el.className = 'ptoast jtoast ' + cls;
  el.innerHTML = `<span class="fsq big"><i class="ti ti-${icon}" aria-hidden="true"></i></span><div class="pt"><div class="tt"></div><div class="ts"></div></div>`
    + '<button type="button" class="px" aria-label="Melding sluiten"><i class="ti ti-x" aria-hidden="true"></i></button>';
  el.querySelector('.tt').textContent = title;
  el.querySelector('.ts').textContent = sub;
  el.querySelector('.px').addEventListener('click', hideJamToast);
  el.hidden = false;
  tr.lastToast = Date.now();
  tr.toastTimer = setTimeout(hideJamToast, ttl);
}
function hideJamToast() { clearTimeout(tr.toastTimer); $('jtoast').hidden = true; }
// Kort, duidelijk geluid (twee tonen) voor de waarschuwing vlak voor de file
function beep() {
  try {
    const ac = (voice.on && voice.ac) || tr.beep;
    if (!ac) return;
    if (ac.state !== 'running') ac.resume().catch(() => {});
    voiceDuck(true);
    setTimeout(() => { if (!voice.playing.length) voiceDuck(false); }, 600);
    [0, 0.18].forEach((t, i) => {
      const o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = i ? 660 : 880;
      g.gain.setValueAtTime(0.0001, ac.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.35, ac.currentTime + t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + t + 0.16);
      o.connect(g).connect(ac.destination);
      o.start(ac.currentTime + t);
      o.stop(ac.currentTime + t + 0.17);
    });
  } catch (e) { /* geen geluid */ }
}
// Het geluid mag pas na een tik van jezelf (iOS). Alleen klaarzetten als de piep er echt kan komen: spraak uit, met de
// auto op weg en verkeersinformatie aan. Dus nooit al bij het openen van de app
function beepReady() {
  if (tr.beep || voice.on || !trafficOn || !trafficMode()) return;
  try {
    tr.beep = new (window.AudioContext || window.webkitAudioContext)();
    if (tr.beep.state !== 'running') tr.beep.resume().catch(() => {});
  } catch (e) { /* geen geluid */ }
}
document.addEventListener('touchend', () => { if (state.nav) beepReady(); }, true);

function trafficTick(n) {
  if (!trafficReady() || n.mode !== 'auto') { $('injam').hidden = true; return; }
  if (tr.nav !== n) {
    // Nieuwe route (of opnieuw berekend): meldingen die al gedaan zijn blijven gedaan
    tr.nav = n;
    if (!jamsOf(n)) tr.at = 0;
  }
  if (!tr.busy && Date.now() - tr.at > TRAFFIC_EVERY) refreshNavJams(n);
  const jams = jamsOf(n) || [];
  const here = n.along;
  // In de file: hoe ver nog en ongeveer hoe lang
  const inside = jams.find(j => j.a <= here && here < j.b && j.delay >= 60);
  $('injam').hidden = !inside;
  // Uit de file gereden
  if (tr.inside && !tr.inside.city && !inside && tr.inside.b <= here + 50 && voice.on) voicePlay(['file-einde'], true);
  tr.inside = inside || null;
  // In de file: de waarschuwing heeft zijn werk gedaan
  if (inside && !$('jtoast').hidden && $('jtoast').classList.contains('warn')) hideJamToast();
  if (inside) {
    const left = inside.b - here, f = left / ((inside.b - inside.a) || 1);
    $('injamtxt').textContent = `In de file · nog ${fmtDist(left)} · ±${minText(inside.delay * f + left / 25)}`;
  }
  const ahead = jams.filter(j => j.a > here);
  // Vlak voor de staart, en je rijdt nog hard: waarschuwen (met geluid)
  const kmh = state.fix && state.fix.speed != null ? state.fix.speed * 3.6 : 0;
  const near = ahead.find(j => j.a - here <= TAIL_M && (j.delay >= 60 || j.cat === 8));
  if (near && !tr.tail.has(near.id) && kmh > TAIL_KMH) {
    tr.tail.add(near.id);
    tr.told.set(near.id, near.delay);
    const m = Math.max(100, Math.round((near.a - here) / 100) * 100);
    jamToast({ title: 'Langzaam verkeer', sub: 'over ' + fmtDist(m), cls: 'warn', icon: 'alert-triangle', ttl: 10000 });
    // Met spraak de zin in plaats van de piep
    if (voice.on && voice.bufs && !imperial()) voicePlay([voiceDist(near.a - here), near.mag >= 4 ? 'afsluiting' : near.mag >= 3 ? 'stilstand' : 'file'].filter(Boolean), true);
    else beep();
    drawNavJams();
    return;
  }
  if (Date.now() - tr.lastToast < 30000) return;
  // Eén melding per file van 3 min of meer; opnieuw als de vertraging 5 min of meer verandert
  for (const j of ahead) {
    if (j.delay < JAM_SHOW) continue;
    const was = tr.told.get(j.id);
    if (was === undefined) {
      tr.told.set(j.id, j.delay);
      jamToast({ title: `File over ${fmtDist(Math.round((j.a - here) / 100) * 100)}`,
        sub: [fmtDist(j.len), '+' + minText(j.delay), j.desc].filter(Boolean).join(' · ') });
      if (voice.on && !j.city) voicePlay([j.mag >= 4 ? 'afsluiting' : 'file-verderop'], true);
      break;
    }
    if (Math.abs(j.delay - was) >= JAM_CHANGE) {
      tr.told.set(j.id, j.delay);
      jamToast({ title: j.delay > was ? `File langer: nu +${minText(j.delay)}` : `File korter: nu +${minText(j.delay)}`,
        sub: `Over ${fmtDist(Math.round((j.a - here) / 100) * 100)}` + jamText(j) });
      break;
    }
  }
  if (Date.now() - (tr.drawn || 0) > 15000) { tr.drawn = Date.now(); drawNavJams(); }
}

// ---------- Route (Valhalla) ----------
// Door alle punten, in volgorde. Je eigen positie als vertrek rijdt in je rijrichting weg.
// De routedienst kent geen Brits Engels
const VALHALLA_LANG = LANG === 'en' ? 'en-US' : LOCALE;
async function fetchRoutes(pts, alternates = 0, mode = travelMode, opts = null, avoid = null) {
  // Fiets: OSRM (zie osrmRoutes); om een trage pont heen kan alleen Valhalla
  if (mode === 'bicycle' && !avoid) return osrmRoutes(pts, alternates);
  const locations = pts.map((p, i) => {
    // Doorrijpunt (zie betterStarts): geen stop, en in de rijrichting van de route
    if (p.through) return { lat: p.lat, lon: p.lon, type: 'through', heading: p.heading, heading_tolerance: p.tolerance || 45,
      ...(p.roads && { search_filter: { min_road_class: p.roads } }) };
    // Punt uit een eigen route: erlangs, zonder te stoppen (keren mag)
    if (p.via) return { lat: p.lat, lon: p.lon, type: 'via' };
    const l = { lat: p.lat, lon: p.lon, type: 'break' };
    if (i === 0 && p.here && state.heading != null && state.speedKmh > 5) { l.heading = Math.round(state.heading); l.heading_tolerance = 60; }
    return l;
  });
  // Fiets aan de hand: de looproute, maar navigeren als fiets (zie WALK_BIKE)
  const walkBike = !!(opts && opts.walkBike), costing = walkBike ? 'pedestrian' : mode;
  const body = {
    locations,
    costing,
    language: VALHALLA_LANG,
    directions_options: { units: 'kilometers', language: VALHALLA_LANG },
    // Auto: ook de rijstroken bij elke afslag (zie setLanes)
    ...(costing === 'auto' && { turn_lanes: true }),
  };
  // Fietsen en lopen: de pont zonder extra straf. De routedienst telt er standaard 5 minuten bij op, bovenop
  // de overtocht zelf (al 6 minuten voor de 300 m van de Buiksloterwegpont, wachten meegerekend); dan ging
  // de fiets van het Oosterpark naar Noord om via de oostkant (6,4 km) in plaats van met de pont achter
  // Centraal (5,1 km, 2 minuten sneller)
  // Paaltjes (ook de beweegbare voor auto's) gelden bij de routedienst als hek: 30 seconden per stuk, plus
  // 5 minuten straf als niet in de kaart staat wie erdoor mag. Een fiets of voetganger rijdt er gewoon langs.
  // Daardoor ging de fiets om de Staalstraat heen (vier paaltjes, 20 minuten straf).
  const base = costing === 'bicycle' || costing === 'pedestrian' ? { ferry_cost: 0, ...OPEN_GATES } : null;
  const own = walkBike ? { ...WALK_BIKE_COST, ...opts.cost } : opts;
  if (base || own) body.costing_options = { [costing]: { ...base, ...own } };
  // Alternatieven kent de routedienst alleen zonder tussenstops
  if (alternates && pts.length === 2) body.alternates = alternates;
  // Met de auto om afsluitingen heen. Ligt je start of bestemming er zelf in, dan zonder.
  const ex = mode === 'auto' ? closureExcludes(pts) : [];
  if (ex.length) body.exclude_locations = ex;
  // Om een trage pont heen (zie otherFerry)
  if (avoid) body.exclude_polygons = avoid;
  // Druk bij de routedienst (te veel vragen tegelijk): na een seconde nog één keer
  // Niet eindeloos wachten: een vraag die blijft hangen hield herberekenen onderweg voorgoed tegen (zie reroute)
  const once = b => fetch(`${VALHALLA}/route`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b),
    signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined })
    .then(r => (r.status === 429 || r.status >= 500 ? Promise.reject(new Error('routedienst bezet')) : r.json()));
  const post = b => once(b).catch(() => new Promise(ok => setTimeout(ok, 1000 + Math.random() * 1000)).then(() => once(b)));
  let data = await post(body);
  if (!data.trip && ex.length) { delete body.exclude_locations; data = await post(body); }
  // Lopen rekent de routedienst niet verder dan 100 km: dan met OSRM (alleen de gewone route, geen varianten)
  if (!data.trip && data.error_code === 154 && mode === 'pedestrian' && !opts && !avoid && plainStops(pts)) return farWalk(pts);
  if (!data.trip) throw new Error(data.error || 'Geen route gevonden');
  let trips = [data.trip, ...(data.alternates || []).map(a => a.trip)];
  if (mode === 'auto') trips.forEach(slowFloor);
  await Promise.all(trips.map(t => ferryTime(t, costing)));
  if (mode === 'bicycle' && opts && opts.bicycle_type === 'Mountain') trips.forEach(t => scaleTrip(t, BIKE_PATHS_SPEED));
  // Met tussenstops: alternatieven voor de langste etappe, de rest van de route blijft gelijk
  if (alternates && pts.length > 2) trips = [data.trip, ...await legAlternates(data.trip, pts, alternates, mode, opts)];
  return trips.map(t => {
    const n = Object.assign(navFromTrip(t, mode, pts.slice(1).filter(p => !p.through && !p.via)), opts && { opts }, walkBike && { walk: t.walk, bikeOk: t.bikeOk });
    if (walkBike) { n.walkParts = walkParts(n, t.walkIdx); }
    return n;
  });
}

// De pont: de routedienst rekent alleen de overtocht, niet het wachten en niet of hij vaart. Het Oostveer
// (F1, Azartplein–Zamenhofstraat) vaart om de 20 minuten en tot 22:20, de Buiksloterwegpont achter Centraal
// dag en nacht om de 6 minuten: daarmee was Oosterpark–Asterweg via het Oostveer 3 minuten sneller, maar
// met gemiddeld 10 minuten wachten 7 minuten langzamer. Per pont uit OpenStreetMap (duration, interval,
// opening_hours), een week bewaard: de overtocht plus de helft van de tijd tussen twee ponten (onbekend: 10
// minuten). Vaart hij niet als je er bent: wachten tot hij weer vaart (zo valt die route vanzelf af).
const FERRY_INTERVAL = 10, FERRY_KEEP = 7 * 864e5;
const ferryTags = JSON.parse(localStorage.getItem('ferryTags') || '{}');
async function ferryInfo(ids) {
  const want = ids.filter(id => !(ferryTags[id] && Date.now() - ferryTags[id].at < FERRY_KEEP));
  if (want.length) {
    try {
      const r = await fetch(`https://api.openstreetmap.org/api/0.6/ways.json?ways=${want.join(',')}`, { signal: AbortSignal.timeout && AbortSignal.timeout(8000) }).then(x => x.json());
      for (const w of r.elements || []) ferryTags[w.id] = { at: Date.now(), t: w.tags || {} };
      localStorage.setItem('ferryTags', JSON.stringify(ferryTags));
    } catch (e) { /* zonder: de tijd van de routedienst */ }
  }
  return ids.map(id => (ferryTags[id] || {}).t);
}
// Minuten: '6', '00:05', '1:10'
const minutesOf = v => (!v ? null : v.includes(':') ? v.split(':').reduce((t, x) => t * 60 + +x, 0) : +v);
// Hoe lang wachten tot de pont vaart, in minuten, op tijdstip d (opening_hours: '24/7', 'Mo-Fr 07:00-24:00; Sa,Su,PH 09:30-24:00')
const DAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
function ferryClosedWait(oh, d) {
  if (!oh || oh.trim() === '24/7') return 0;
  const rules = [];
  for (const part of oh.split(';')) {
    const m = part.trim().match(/^([A-Za-z,\- ]+)\s+(\d\d?:\d\d)-(\d\d?:\d\d)$/);
    if (!m) return 0;
    const days = new Set();
    for (const g of m[1].split(',').map(x => x.trim())) {
      if (g === 'PH') continue;
      const [x, y = x] = g.split('-'), a = DAYS.indexOf(x), b = DAYS.indexOf(y);
      if (a < 0 || b < 0) return 0;
      for (let i = a, k = 0; k < 7; i = (i + 1) % 7, k++) { days.add(i); if (i === b) break; }
    }
    rules.push({ days, from: minutesOf(m[2]), to: minutesOf(m[3]) });
  }
  // De komende 2 dagen per minuut van de dag nalopen is te veel: per dag het eerste open moment
  const now = d.getHours() * 60 + d.getMinutes();
  for (let k = 0; k < 3; k++) {
    const day = (d.getDay() + k) % 7;
    for (const r of rules.filter(x => x.days.has(day)).sort((x, y) => x.from - y.from)) {
      if (k === 0 && now >= r.from && now < r.to) return 0;
      if (k > 0 || r.from > now) return k * 1440 + r.from - now;
    }
  }
  return 0;
}
async function ferryTime(trip, costing) {
  if (!trip.legs.some(l => l.maneuvers.some(m => m.type === 28))) return;
  let before = 0;
  for (const leg of trip.legs) {
    const ferries = leg.maneuvers.filter(m => m.type === 28);
    if (!ferries.length) { before += leg.summary.time; continue; }
    let ids = [];
    try {
      const r = await fetch(`${VALHALLA}/trace_attributes`, { method: 'POST', signal: AbortSignal.timeout && AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ encoded_polyline: leg.shape, shape_match: 'walk_or_snap', costing, costing_options: { [costing]: { ferry_cost: 0 } },
          filters: { attributes: ['edge.use', 'edge.way_id'], action: 'include' } }) }).then(x => x.json());
      for (const e of r.edges || []) if (e.use === 'ferry' && ids.at(-1) !== e.way_id) ids.push(e.way_id);
    } catch (e) { /* geen gegevens: de tijd van de routedienst */ }
    const tags = ids.length === ferries.length ? await ferryInfo(ids) : [];
    let extra = 0, at = before;
    for (const m of leg.maneuvers) {
      const i = ferries.indexOf(m);
      if (i >= 0 && tags[i]) {
        const t = tags[i], cross = minutesOf(t.duration), every = minutesOf(t.interval) || FERRY_INTERVAL;
        const closed = ferryClosedWait(t.opening_hours, new Date(Date.now() + at * 1000));
        const sec = ((cross || m.time / 60) + every / 2 + closed) * 60;
        extra += sec - m.time;
        m.time = sec;
        m.ferry = { name: t.name, every, closed };
      }
      at += m.time;
    }
    leg.summary.time += extra;
    trip.summary.time += extra;
    before += leg.summary.time;
  }
}

// Onverharde wegen en bergpaadjes rekent de routedienst met de auto soms op 5 km/u (2,9 km in 26 minuten,
// langzamer dan de fiets). Per stuk van minstens 150 m daarom niet langzamer dan 15 km/u.
const SLOW_FLOOR = 15;
function scaleTrip(trip, k) {
  for (const leg of trip.legs) {
    for (const m of leg.maneuvers) m.time *= k;
    leg.summary.time *= k;
  }
  trip.summary.time *= k;
}
function slowFloor(trip) {
  let all = 0;
  for (const leg of trip.legs) {
    let cut = 0;
    for (const m of leg.maneuvers) {
      if (!(m.length >= 0.15) || !m.time) continue;
      const min = m.length / SLOW_FLOOR * 3600;
      if (m.time > min) { cut += m.time - min; m.time = min; }
    }
    leg.summary.time -= cut;
    all += cut;
  }
  trip.summary.time -= all;
}

// Welke routes je te zien krijgt, de gekozen route eerst.
// Auto: de snelste en de zuinigste (van de routes die hooguit 20% langzamer zijn). Allebei als de
// snelste meer dan 2 minuten sneller is en ze voor minstens 30% over andere wegen gaan; anders alleen de
// voorkeur. Voorkeur (blauw): zie preferred (hooguit 10% langzamer en minstens half zoveel procent
// zuiniger als langzamer; de route met de meeste winst, met files mee zodra die bekend zijn).
// Daarbij zo mogelijk een andere weg: de snelste van de rest die voor minstens 35% over andere
// wegen gaat dan alle getoonde, hooguit 20% langzamer is dan de snelste en geen omweg maakt (waar
// hij afwijkt hooguit 25% langer dan het stuk dat hij vervangt; Vall del Bac–Barcelona langs
// Manresa: 32%); niet langzamer dan de voorkeur (hooguit een minuut) is geen omweg, hoe veel km ook
// (Amsterdam–Doldersum: over de N-wegen voorgekozen, de A28 via Zwolle even snel). Of echt de andere kant op: voor minstens 80% over andere wegen en aan de andere
// kant van de rechte lijn; die mag 35% langzamer zijn (Vall del Bac–Olot over Sant Pau).
// Fietsen en lopen: de snelste en de kortste, en ook zo'n andere weg.
const PICK_SLOWER = 0.10, PICK_RATIO = 0.5, ECO_SLOWER = 0.20, ECO_GAP = 120, SAME_WAY = 0.7;
// Met de auto: is hij ook minder zuinig dan de voorkeur, dan hooguit 10% langzamer (Amsterdam–Maastricht
// over Utrecht en Nijmegen: 16% langzamer en 17% minder zuinig, daar heb je niks aan).
const OTHER_SLOWER = 0.20, OTHER_DIFF = 0.35, DETOUR_MAX = 1.25, SIDE_SLOWER = 0.35, SIDE_DIFF = 0.8, WORSE_SLOWER = 0.10;
function otherWay(routes, list, slower) {
  const ok = routes.filter(r => !list.includes(r) && slower(r) <= SIDE_SLOWER && list.every(o => overlap(r, o) <= 1 - OTHER_DIFF)
    && (travelMode !== 'auto' || slower(r) <= WORSE_SLOWER || fuel(r) <= fuel(list[0]))
    && ((slower(r) <= OTHER_SLOWER && (r.time <= list[0].time + 60 || list.every(o => detour(r, o) <= DETOUR_MAX)))
      || (list.every(o => overlap(r, o) <= 1 - SIDE_DIFF) && otherSide(r, list))));
  if (!ok.length) return undefined;
  // Met de auto net als de voorkeur: niet alleen de snelste, ook tijd tegen zuinigheid (Linnaeusstraat–Broek
  // in Waterland: over de Schellingwouderbrug 27 s langzamer, 1,6 km korter en 6% zuiniger dan door de A10-tunnel)
  return travelMode === 'auto' ? preferred(ok, r => r.time) : ok.reduce((a, b) => (b.time < a.time ? b : a), ok[0]);
}
function shownRoutes(routes) {
  const most = (list, key) => list.reduce((a, b) => (key(b) < key(a) ? b : a), list[0]);
  const fast = most(routes, r => r.time);
  routes.forEach(r => { delete r.otherWay; });
  if (travelMode !== 'auto') {
    const short = most(routes, r => r.total);
    // Lopen: de kortste voorop, tenzij hij meer dan 10% langzamer is (de routedienst rekent soms met
    // een omweg door het park even snel). Fietsen: minstens 100 m korter en hooguit 15% langzamer, dan de
    // kortste voorop (fiets aan de hand vanaf het Oosterpark: 1 km in plaats van 1,8 km om).
    // Fiets langs de looproute (zie osrmRoutes): voorop
    const cut = travelMode === 'bicycle' && most(routes.filter(r => r.bikeOk), r => r.time);
    const first = cut ? cut
      : short !== fast && short.total <= fast.total - 100 ? (short.time <= fast.time * 1.15 ? short : fast)
      : travelMode === 'pedestrian' && short.time <= fast.time * 1.1 ? short : fast;
    const second = first === fast ? (cut || short) : fast;
    const list = second !== first && (cut && [first, second].includes(cut) || second.total <= first.total - 100) || (first === short && second.time < first.time - 60) ? [first, second] : [first];
    const other = otherWay(routes, list, r => r.time / fast.time - 1);
    if (other) { other.otherWay = true; list.push(other); }
    return list;
  }
  const f = new Map(routes.map(r => [r, fuel(r)]));
  const saving = r => 1 - f.get(r) / f.get(fast), slower = r => r.time / fast.time - 1;
  // De zuinigste van de routes die hooguit 20% langzamer zijn
  const eco = most(routes.filter(r => slower(r) <= ECO_SLOWER), r => f.get(r));
  const pick = preferred(routes, r => r.time, f);
  // Bijna dezelfde route (70% dezelfde wegen) of nauwelijks zuiniger: alleen de voorkeur
  const both = eco !== fast && eco.time - fast.time > ECO_GAP
    && saving(eco) >= 0.005 && overlap(eco, fast) < SAME_WAY;
  const list = both ? [pick, pick === eco ? fast : eco] : [pick];
  const other = otherWay(routes, list, slower);
  if (other) { other.otherWay = true; list.push(other); }
  return list;
}

// De voorkeur: van de routes die hooguit 10% langzamer zijn dan de snelste en minstens half zoveel procent
// zuiniger als langzamer, de route met de meeste winst (procent zuiniger min procent langzamer). Dus niet
// alleen de allerzuinigste: New York–Cortlandt, 1 minuut langzamer en 4% zuiniger wint van de snelste.
// timeOf: met files mee als die bekend zijn.
function preferred(routes, timeOf, f = new Map(routes.map(r => [r, fuel(r)]))) {
  const fast = routes.reduce((a, b) => (timeOf(b) < timeOf(a) ? b : a), routes[0]);
  const slower = r => timeOf(r) / timeOf(fast) - 1, saving = r => 1 - f.get(r) / f.get(fast);
  const ok = routes.filter(r => slower(r) <= PICK_SLOWER && saving(r) >= PICK_RATIO * slower(r));
  return ok.reduce((a, b) => (saving(b) - slower(b) > saving(a) - slower(a) + 1e-9 ? b : a), fast);
}
const withJams = r => r.time + (jamsOf(r) ? jamSec(jamsOf(r), 0, Infinity) : 0);
// Files bekend (of weer uit): opnieuw de voorkeur kiezen, tenzij je zelf al een route hebt gekozen
function repickPreview() {
  const d = previewData;
  if (!d || !d.routes || d.routes.length < 2 || d.userSel || travelMode !== 'auto') return;
  const i = d.routes.indexOf(preferred(d.routes, withJams));
  if (i < 0 || i === d.sel) return;
  d.sel = i;
  d.coords = d.routes[i].shape;
  previewNav = d.routes[i];
  previewWx();
  syncStopBtn();
}

async function legAlternates(trip, pts, alternates, mode, opts) {
  const k = trip.legs.reduce((best, l, i) => (l.summary.length > trip.legs[best].summary.length ? i : best), 0);
  const [a, b] = [pts[k], pts[k + 1]];
  try {
    const alts = await fetchRoutes([k ? { lat: a.lat, lon: a.lon } : a, { lat: b.lat, lon: b.lon }], alternates, mode, opts);
    return alts.slice(1).map(n => n.trip).map(t => ({ legs: trip.legs.map((l, i) => (i === k ? t.legs[0] : l)),
      summary: { time: trip.summary.time - trip.legs[k].summary.time + t.summary.time } }));
  } catch (e) { return []; }
}

// Met de auto ook routes die de afstand meewegen: vaak even snel maar zonder omweg over de
// snelweg. Licht (0,2): Amsterdam–Doldersum over de N-wegen, 30 km korter. Sterker (0,6): vanuit
// Amsterdam-Oost over de Wibautstraat naar de A10 in plaats van via Zeeburgereiland.
// Welke routes je te zien krijgt en welke voorgekozen is: zie shownRoutes.
const SHORT = [{ use_distance: 0.2 }, { use_distance: 0.6 }];
// Fiets: de gewone fiets (Hybrid) fietst niet graag over voetpaden waar fietsen mag, ook niet door een park.
// Het Oosterpark (Wagenaarstraat–Eerste Oosterparkstraat): 1,76 km langs de straat, door het park 1,47 km.
// Als 'Mountain' kiest de routedienst die paden wel; elders gaf hij dezelfde routes (Vondelpark, Utrecht–Zeist,
// Hilversum–Baarn). Die rekent wel met 16 in plaats van 18 km/u: de tijd rekenen we terug (zie fetchRoutes).
const OPEN_GATES = { gate_cost: 3, gate_penalty: 10 };
const BIKE_PATHS = { bicycle_type: 'Mountain', ...OPEN_GATES }, BIKE_PATHS_SPEED = 16 / 18;
// Fiets: de fietsroute van OSRM (routing.openstreetmap.de, dezelfde beheerder als de Valhalla-server). Valhalla
// leest de fietsgegevens van OpenStreetMap slecht: gemiddeld 30% langer dan lopen, ook als kortste route (een
// ontbrekend stukje fietspad: 240 m werd 1,45 km). OSRM met dezelfde kaart: 9% langer dan lopen, de goede kant
// van de weg, rotondes en eenrichtingsfietspaden zoals ze zijn. Eén vraag per route, ook met tussenstops; waar
// je met de fiets aan de hand loopt (een voetgangersstraat, een trapje) zegt OSRM zelf ("pushing bike").
const WALK_BIKE = { walkBike: true }, WALK_BIKE_COST = { step_penalty: 30, elevator_penalty: 900 }, WALK_SHORTEST = { shortest: true };
const OSRM_BIKE = 'https://routing.openstreetmap.de/routed-bike';
const OSRM_TURN = { uturn: 12, 'sharp right': 11, right: 10, 'slight right': 9, straight: 8, 'slight left': 16, left: 15, 'sharp left': 14 };
// Hoeveel de weg draait op punt i van de lijn, over 30 m ervoor en erna (OSRM zegt "rechtdoor" bij elke naamwissel,
// ook in een ruime bocht: daar moet "houd rechts aan" kunnen blijven)
function osrmBend(shape, i) {
  const walk = step => { let j = i, d = 0; while (j + step >= 0 && j + step < shape.length && d < 30) { d += dist(shape[j], shape[j + step]); j += step; } return shape[j]; };
  const a = walk(-1), b = walk(1);
  if (a === shape[i] || b === shape[i]) return 0;
  let d = bearing(shape[i], b) - bearing(a, shape[i]);
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return Math.abs(d);
}
// Eén route van OSRM in de vorm van de routedienst (etappes, afslagen met plek op de lijn): de rest van de app
// (afslagen opruimen, stem, kaart) werkt er zo hetzelfde mee
function osrmTrip(route) {
  const legs = route.legs.map(leg => {
    const shape = [], maneuvers = [], walk = [];
    let onFerry = false;
    leg.steps.forEach((s, k) => {
      const g = s.geometry.coordinates, at = shape.length ? shape.length - 1 : 0;
      shape.push(...(shape.length ? g.slice(1) : g));
      const end = shape.length - 1, t = s.maneuver.type, mod = s.maneuver.modifier;
      const ferry = s.mode === 'ferry' || (s.intersections || []).some(x => (x.classes || []).includes('ferry'));
      let type;
      if (t === 'depart') type = 1;
      else if (t === 'arrive') type = mod === 'left' ? 6 : mod === 'right' ? 5 : 4;
      else if (ferry && !onFerry) type = 28;
      else if (!ferry && onFerry) type = 29;
      else if (t === 'roundabout' || t === 'rotary') type = 26;
      else if (t === 'exit roundabout' || t === 'exit rotary') type = 27;
      else if (t === 'fork') type = mod && mod.includes('right') ? 23 : mod && mod.includes('left') ? 24 : 22;
      // De weg loopt door (een andere naam, rechtdoor op een kruising): geen eigen afslag, bij de vorige stap.
      // Een bocht in de weg ("continue" schuin): ga verder
      else if (['new name', 'notification', 'use lane', 'continue'].includes(t) && (!mod || mod === 'straight') && maneuvers.length && osrmBend(shape, at) < WIDE_MIN) {
        const last = maneuvers.at(-1);
        last.end_shape_index = end; last.length += s.distance / 1000; last.time += s.duration;
        if (s.mode === 'pushing bike' && !ferry && s.distance > 0) walk.push([at, end]);
        return;
      }
      else if (t === 'continue' && mod && mod.startsWith('slight')) type = 8;
      else type = OSRM_TURN[mod] || 8;
      onFerry = ferry;
      maneuvers.push({ type, begin_shape_index: at, end_shape_index: end, length: s.distance / 1000, time: s.duration, instruction: '',
        ...(s.name && { street_names: [s.name] }), ...(type === 26 && s.maneuver.exit && { roundabout_exit_count: s.maneuver.exit }) });
      // Een rotonde zonder eigen stap voor het verlaten: die zelf, waar de volgende stap begint
      const next = leg.steps[k + 1];
      if (type === 26 && next && !['exit roundabout', 'exit rotary'].includes(next.maneuver.type))
        maneuvers.push({ type: 27, begin_shape_index: end, end_shape_index: end, length: 0, time: 0, instruction: '', ...(next.name && { street_names: [next.name] }) });
      if (s.mode === 'pushing bike' && !ferry && s.distance > 0) walk.push([at, end]);
    });
    return { shape: encodePolyline6(shape), maneuvers, summary: { time: leg.duration, length: leg.distance / 1000 }, walk };
  });
  return { legs, summary: { time: route.duration, length: route.distance / 1000 } };
}
// Een voetpad of plein waar fietsen mag (door het park, een voetgangersbrug) rekent OSRM op wandeltempo, 4 à 5
// km/u: dan fietst hij liever om (de Olifantsbrug, het Oosterpark). Wij rekenen daar 12 km/u. Bijna alle
// fietsplanners doen het zo voorzichtig, ook BRouter. Alleen stukken van 20 m of meer (kortere: een oversteek, een
// afslag, waar het wachten in zit).
const SHARED_KMH = 12, SHARED_MIN = 20;
// Hoeveel meter van een etappe over zulke paden gaat: leg.shared (zie ALONG_GREEN)
function sharedSpeed(route) {
  route.legs.forEach(leg => {
    leg.shared = 0;
    leg.steps.forEach(s => {
      if (s.mode !== 'cycling' || s.distance < SHARED_MIN || s.distance / s.duration * 3.6 >= SHARED_KMH) return;
      const d = s.duration - s.distance / (SHARED_KMH / 3.6);
      s.duration -= d; leg.duration -= d; route.duration -= d; leg.shared += s.distance;
    });
  });
  return route;
}
// Is de looproute van een etappe niet langer, dan nog één fietsroute langs de looproute: alleen waar die
// echt van de fietsroute afwijkt (zie hieronder) (over de brug, door het park) een punt van de looproute, in de looprichting,
// en bij een lang stuk elke 250 m. Verder kiest OSRM zelf: het fietspad aan jouw kant van de weg, niet de stoep
// tegen de richting in. Per etappe gekozen (zie osrmRoutes): door het park, over de brug, ook als dat iets langer
// is. Elke meter over een pad waar fietsen mag (park, voetgangersbrug, plein) telt als een kwart meter korter;
// hooguit 20% langzamer (met 12 km/u over die paden, zie sharedSpeed); hooguit 60 m meer lopen met de fiets aan
// de hand (een trapje bij een brug: "even lopen, dat is het echt waard"), plus een derde van wat je korter rijdt
// (Amstelstation naar het Oosterpark: 360 m korter door het park, met 70 m extra lopen bij het station en de
// overkant van de Linnaeusstraat; "even met de fiets aan de hand de straat oversteken" mag, 13 dec).
const ALONG_STEP = 250, ALONG_OFF = 25, ALONG_FAR = 50, ALONG_MORE = 1.2, ALONG_SLOWER = 1.2, ALONG_GREEN = 0.25, ALONG_PUSH = 60, ALONG_TRIES = 5;
// Afstand in meters van punt p tot de lijn (lon/lat), plat gerekend
function offLine(p, line) {
  const k = Math.cos(rad(p[1])) * 111320, m = 110540;
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][0] - p[0]) * k, ay = (line[i - 1][1] - p[1]) * m, bx = (line[i][0] - p[0]) * k, by = (line[i][1] - p[1]) * m;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}
// Ligt p hooguit d meter naast de lijn, en gaat de lijn daar dezelfde kant op als b (hooguit 20 graden verschil)
function besideLine(p, b, line, d) {
  const k = Math.cos(rad(p[1])) * 111320, m = 110540;
  let best = Infinity, bi = 1;
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1][0] - p[0]) * k, ay = (line[i - 1][1] - p[1]) * m, bx = (line[i][0] - p[0]) * k, by = (line[i][1] - p[1]) * m;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0, e = Math.hypot(ax + t * dx, ay + t * dy);
    if (e < best) { best = e; bi = i; }
  }
  return best <= d && Math.abs(norm180(bearing(line[bi - 1], line[bi]) - b)) <= 20;
}
// line: de fietsroute als [lon, lat]-punten; use(k): alleen deze etappes
function alongWalk(walk, pts, line, step = ALONG_STEP, use = () => true) {
  const out = [], bear = [];
  const add = at => {
    const [lon, lat] = shapeAt(walk.shape, walk.cum, at);
    out.push({ lat, lon });
    bear.push(`${Math.round((bearing(shapeAt(walk.shape, walk.cum, at - 10), shapeAt(walk.shape, walk.cum, at + 10)) + 360) % 360)},45`);
  };
  walk.legs.forEach((l, k) => {
    out.push(pts[k]); bear.push('');
    if (!use(k)) return;
    // Stukken die meer dan 25 m van de fietsroute liggen, per 20 m bekeken; alleen een stuk dat ergens 50 m of
    // meer afwijkt telt (de stoep aan de overkant van een brede straat niet). Een punt waar het het verst afwijkt,
    // bij een lang stuk elke 250 m.
    const runs = [];
    for (let at = l.begin + 20; at < l.end - 20; at += 20) {
      const off = offLine(shapeAt(walk.shape, walk.cum, at), line);
      if (off <= ALONG_OFF) continue;
      const last = runs.at(-1);
      if (last && at - last.z <= 40) { last.z = at; if (off > last.off) { last.off = off; last.at = at; } }
      else runs.push({ a: at, z: at, off, at });
    }
    for (const r of runs.filter(x => x.off >= ALONG_FAR)) {
      const n = Math.max(1, Math.round((r.z - r.a) / step));
      if (n === 1) add(r.at);
      else for (let i = 0; i < n; i++) add(r.a + (r.z - r.a) * (i + 0.5) / n);
    }
  });
  out.push(pts.at(-1)); bear.push('');
  return { out, bear };
}
// OSRM langs de punten van de looproute (seg; stops: welke echte stops zijn). Moet hij daarvoor keren of een pad
// op en weer af (een punt aan de verkeerde kant van een plein, een stoep), dan zonder dat punt en nog eens. Kan hij
// er helemaal niet langs ("Impossible route"), dan nog eens zonder rijrichting bij de punten. Elke vraag kost één
// uit budget (zie osrmRoutes), en tussen twee vragen een seconde.
// limits: per etappe hoeveel meter met de fiets aan de hand nog mag (anders valt die etappe toch af, zie better in
// osrmRoutes)
const pushOf = l => l.steps.reduce((u, s) => u + (s.mode === 'pushing bike' ? s.distance : 0), 0);
async function alongAsk(seg, bear, stops, line, budget, limits = []) {
  let keep = seg.map((_, i) => i), r = null, bs = bear;
  const at = seg.map(p => atLine(ll(p), line).at), isStop = i => stops.includes(i);
  while (budget.left > 0) {
    if (budget.used++) await new Promise(ok => setTimeout(ok, 1000));
    budget.left--;
    const ends = keep.map((i, k) => (isStop(i) ? k : -1)).filter(k => k >= 0);
    try { [r] = await osrmAsk(keep.map(i => seg[i]), ends, 0, keep.map(i => bs[i])); }
    catch (e) {
      r = null;
      if (bs.every((b, i) => !b || i === 0)) break;
      bs = bs.map((b, i) => (i === 0 ? b : ''));
      continue;
    }
    const ds = detours(r, line);
    // Keren: het eerstvolgende punt na die plek is meestal de oorzaak
    const turns = r.legs.flatMap(l => l.steps.filter(s => s.maneuver.modifier === 'uturn' && s.maneuver.type !== 'depart'))
      .map(s => atLine(s.maneuver.location, line).at);
    const next1 = u => keep.filter(i => !isStop(i) && at[i] >= u - 20).sort((x, y) => at[x] - at[y])[0];
    const drop = new Set(turns.map(next1));
    // Te veel met de fiets aan de hand: de looproute gaat vaak over de stoep naast de straat, en een punt daar trekt
    // de fiets de stoep op (Ceintuurbaan, Ruyschstraat: 300 m lopen, en dan viel de route door het Oosterpark af).
    // Dan de punten bij die stukken weghalen; de fiets neemt daar de straat ernaast. Een stuk lopen dat binnen de
    // grens blijft (een voetgangersbrug) blijft staan
    // Per etappe: een brug in de ene etappe telt niet mee met de stoep in de andere
    const stopK = keep.filter(isStop);
    r.legs.forEach((l, k) => {
      if (!(pushOf(l) > (limits[k] == null ? Infinity : limits[k])) || stopK[k + 1] == null) return;
      const walks = l.steps.filter(s => s.mode === 'pushing bike' && s.distance >= 5).map(s => {
        const c = s.geometry.coordinates, a = atLine(c[0], line).at, z = atLine(c[c.length - 1], line).at;
        return [Math.min(a, z), Math.max(a, z)];
      });
      keep.forEach(i => {
        if (!isStop(i) && i > stopK[k] && i < stopK[k + 1] && walks.some(([a, z]) => at[i] >= a - 60 && at[i] <= z + 60)) drop.add(i);
      });
    });
    const next = keep.filter(i => isStop(i) || (!drop.has(i) && !ds.some(([a, z]) => at[i] >= a - 60 && at[i] <= z + 60)));
    if (next.length === keep.length) break;
    keep = next;
  }
  return r;
}
async function osrmAsk(pts, stops, alternates, bearings, straight = false, base = OSRM_BIKE) {
  const coords = pts.map(p => `${(+p.lon).toFixed(6)},${(+p.lat).toFixed(6)}`).join(';');
  const q = ['overview=false', 'steps=true', 'geometries=geojson', `continue_straight=${straight}`,
    `alternatives=${alternates && pts.length === 2 ? alternates : 'false'}`,
    ...(stops.length < pts.length ? [`waypoints=${stops.join(';')}`] : []),
    ...(bearings && bearings.some(Boolean) ? [`bearings=${bearings.join(';')}`, `radiuses=${bearings.map(x => (x ? 30 : 'unlimited')).join(';')}`] : [])];
  const once = () => fetch(`${base}/route/v1/driving/${coords}?${q.join('&')}`, { signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined })
    .then(r => (r.status === 429 || r.status >= 500 ? Promise.reject(new Error('routedienst bezet')) : r.json()));
  const data = await once().catch(() => new Promise(ok => setTimeout(ok, 1000 + Math.random() * 1000)).then(once));
  if (!data.routes || !data.routes.length) throw new Error(data.message || 'Geen route gevonden');
  // Ligt een punt ver van elke weg (New York: de kaart van deze dienst is alleen Europa), dan is de route onzin
  if ((data.waypoints || []).some(w => w.distance > 10000)) throw new Error('Geen route gevonden');
  // snaps: hoe ver elk punt van de weg lag waar OSRM het neerlegde (zie walkCuts)
  return data.routes.map(r => Object.assign(sharedSpeed(r), { snaps: (data.waypoints || []).map(w => w.distance) }));
}
// Een heel lange wandeling (zie fetchRoutes)
const plainStops = pts => !pts.some(p => p.through || p.via);
async function farWalk(pts) {
  const [r] = await osrmAsk(pts, pts.map((p, i) => i), 0, null, false, 'https://routing.openstreetmap.de/routed-foot');
  const t = osrmTrip(r);
  await ferryTime(t, 'pedestrian');
  return [navFromTrip(t, 'pedestrian', pts.slice(1))];
}
// Keert de route in de eerste 600 m: een U-bocht, of hij komt terug bij een punt waar hij al langs kwam (een rondje
// door een parkeergarage was 330 m)
function turnsBack(route, upto = 600) {
  const pts = [];
  let along = 0;
  for (const s of route.legs[0].steps) {
    if (along > upto) break;
    if (s.maneuver.modifier === 'uturn' && s.maneuver.type !== 'depart' && s.maneuver.type !== 'arrive') return true;
    const c = s.geometry.coordinates;
    for (let i = 0; i < c.length; i++) {
      if (pts.length) along += dist(pts[pts.length - 1][0], c[i]);
      pts.push([c[i], along]);
    }
    along = pts.length ? pts[pts.length - 1][1] : 0;
  }
  // Een rondje: een punt minstens 60 m verderop ligt binnen 25 m van een eerder punt
  return pts.some(([p, a]) => a <= upto && pts.some(([q, b]) => a - b >= 60 && dist(p, q) < 25));
}
// Keert de route bij de stop tussen deze twee etappes om, terug over hetzelfde pad?
const ON_MORE = 100, ON_SLOWER = 1.2;
function backAt(a, b) {
  const p = a.steps.flatMap(s => s.geometry.coordinates), q = b.steps.flatMap(s => s.geometry.coordinates);
  const line = c => { const cum = [0]; for (let i = 1; i < c.length; i++) cum.push(cum[i - 1] + dist(c[i - 1], c[i])); return { shape: c, cum }; };
  const A = line(p), B = line(q), L = A.cum.at(-1);
  return L > 25 && B.cum.at(-1) > 25 && dist(shapeAt(A.shape, A.cum, L - 20), shapeAt(B.shape, B.cum, 20)) < 8;
}
async function osrmRoutes(pts, alternates = 0) {
  // Doorrijpunten (een punt uit een eigen route) zijn geen stop: alleen de echte stops worden etappes
  const stops = pts.map((p, i) => (i === 0 || i === pts.length - 1 || !(p.through || p.via) ? i : -1)).filter(i => i >= 0);
  // Onderweg herberekenen: in je rijrichting vertrekken
  const head = pts[0].here && state.heading != null && state.speedKmh > 5 ? `${Math.round(state.heading)},60` : '';
  const plain = stops.length === pts.length;
  let [routes, walk] = await Promise.all([osrmAsk(pts, stops, alternates, head && [head, ...pts.slice(1).map(() => '')]),
    // (verder dan 100 km niet: zo'n lange looproute vergelijken maakt de app traag)
    plain && crowDist(pts) < 100000 ? fetchRoutes(pts, 0, 'pedestrian').then(r => r[0]).catch(() => null) : null]);
  // In je rijrichting vertrekken kan een onzinroute geven: 26 m door en dan keren, of een rondje door een
  // parkeergarage om te kunnen keren (Oostpoort, 18 dec: "linksaf, daarna linksaf" terwijl je rechtsaf moest). Keert
  // de route in het begin (zie turnsBack), dan zonder rijrichting vragen, en die nemen als hij korter is
  if (head && turnsBack(routes[0])) {
    await new Promise(ok => setTimeout(ok, 1000));
    const free = await osrmAsk(pts, stops, alternates, null).catch(() => null);
    if (free && free[0].distance < routes[0].distance - 20) routes = free;
  }
  // Bij een tussenstop omkeren over hetzelfde pad: ook vragen hoe het is als je gewoon doorrijdt, en die nemen als dat hooguit
  // iets verder is (23 dec: "de weg ging gewoon verder")
  if (routes[0].legs.some((l, k) => k && backAt(routes[0].legs[k - 1], l))) {
    await new Promise(ok => setTimeout(ok, 1000));
    const on = await osrmAsk(pts, stops, 0, head && [head, ...pts.slice(1).map(() => '')], true).catch(() => null);
    if (on && on[0].distance <= routes[0].distance + ON_MORE && on[0].duration <= routes[0].duration * ON_SLOWER) routes = on;
  }
  const walkLen = k => walk.legs[k].end - walk.legs[k].begin;
  if (walk && walk.legs.length === routes[0].legs.length && routes[0].legs.some((l, k) => walkLen(k) <= l.distance)) {
    const { out, bear } = alongWalk(walk, pts, routes[0].legs.flatMap(l => l.steps.flatMap(s => s.geometry.coordinates)),
      ALONG_STEP, k => walkLen(k) <= routes[0].legs[k].distance);
    if (head) bear[0] = head;
    const ends = [0];
    for (let i = 1; i < out.length; i++) if (pts.includes(out[i])) ends.push(i);
    let along = [];
    if (out.length > pts.length) {
      // Hooguit 5 vragen aan OSRM, één per seconde (de eerste meteen: de vorige vraag ging naar een andere dienst)
      const budget = { left: ALONG_TRIES, used: 0 }, line = { shape: walk.shape, cum: walk.cum };
      const r = await alongAsk(out, bear, ends, line, budget, routes[0].legs.map(l => pushOf(l) + ALONG_PUSH));
      if (r && r.legs.length === routes[0].legs.length) along = r.legs;
      else {
        // Eén punt waar OSRM niet kan komen ("Impossible route": een stoep, een pad tegen de richting in) liet de
        // hele vraag mislukken, en met tussenstops (meer punten) gebeurde dat steeds: dan nooit meer door het park.
        // Dan per etappe, zodat een slechte etappe de andere niet meeneemt.
        for (let k = 0; k < ends.length - 1 && budget.left > 0; k++) {
          if (ends[k + 1] - ends[k] < 2) continue;
          const seg = out.slice(ends[k], ends[k + 1] + 1), x = await alongAsk(seg, bear.slice(ends[k], ends[k + 1] + 1), [0, seg.length - 1], line, budget,
            [pushOf(routes[0].legs[k]) + ALONG_PUSH]);
          along[k] = x && x.legs[0];
        }
      }
    }
    // Per etappe kiezen (met tussenstops: door het park naar de eerste stop, ook als een latere etappe langs de
    // looproute slechter is). Niet als je moet keren, of veel meer met de fiets aan de hand moet (een voetpad
    // zonder fietsen, de stoep tegen de richting in); paden waar fietsen mag tellen korter (zie ALONG_GREEN).
    const push = pushOf;
    const eff = l => l.distance - ALONG_GREEN * (l.shared || 0);
    const better = (x, y, k) => !!x && !x.steps.some(s => s.maneuver.modifier === 'uturn' && s.maneuver.type !== 'depart')
      && push(x) <= push(y) + ALONG_PUSH + Math.max(0, y.distance - x.distance) / 3 && x.distance <= walkLen(k) * ALONG_MORE
      && eff(x) < eff(y) - 5 && x.duration <= y.duration * ALONG_SLOWER;
    const legs = routes[0].legs.map((y, k) => (better(along[k], y, k) ? along[k] : y));
    if (legs.some((l, k) => l !== routes[0].legs[k]))
      routes.unshift({ legs, distance: legs.reduce((t, l) => t + l.distance, 0), duration: legs.reduce((t, l) => t + l.duration, 0), along: true });
  }
  // Onderweg een stukje lopen, als dat een omweg scheelt (zie walkCuts)
  const cut = walk && walk.legs.length === routes[0].legs.length && await walkCuts(routes[0], walk);
  if (cut) routes.unshift(cut);
  // Het laatste stukje lopen, als dat veel omfietsen scheelt (zie walkTail)
  const tail = walk && walk.legs.length === routes[0].legs.length
    && await walkTail(routes[0], walk, pts[stops.at(-2)], stops.length === 2 ? head : '');
  if (tail) routes.unshift(tail);
  const navs = await osrmNavs(routes, stops.slice(1).map(i => pts[i]));
  // Langs de looproute (door het park, over de brug) of het laatste stukje lopen: voorop, zie shownRoutes
  navs.forEach((n, i) => { n.raw = routes[i].legs; if (routes[i].along || routes[i].tail || routes[i].cut) n.bikeOk = true; });
  return navs;
}
// Het laatste stukje lopen (19 dec, vlak bij de bestemming: "korte stukjes moet je gewoon meepakken bij de
// fietsroute, want het is gewoon winst, dan ga je niet helemaal omfietsen"; 13 dec: "even met de fiets aan de hand
// de straat oversteken" mag). Een voetgangersstraat, waar OSRM ook met de fiets aan de hand niet doorheen gaat:
// dan fietst hij het blok rond. Alleen de laatste etappe (naar de bestemming), hooguit 200 m lopen, het moet 150 m
// of meer schelen en hooguit 20% langzamer zijn.
// - De looproute gaat ergens van de fietsroute af (en ligt er een eind naast, 25 m of meer: niet de stoep aan de
//   overkant): tot daar fietsen, de rest lopen.
// - Komt de looproute aan het eind niet meer bij de fietsroute: een fietsroute naar een punt op de looproute, 60 m
//   voor de bestemming, en kan OSRM daar niet komen 150 m ervoor (hooguit 2 vragen, één per seconde).
const TAIL_WALK = 200, TAIL_GAIN = 150, TAIL_ON = 12, TAIL_OFF = 25, TAIL_TRY = [60, 150], FOOT_KMH = 4.5;
async function walkTail(route, walk, from0, head) {
  const k = route.legs.length - 1, leg = route.legs[k], wl = walk.legs[k];
  if (!leg || !wl || leg.distance - (wl.end - wl.begin) < TAIL_GAIN) return null;
  const lineOf = steps => steps.flatMap((x, i) => (i ? x.geometry.coordinates.slice(1) : x.geometry.coordinates));
  const cumOf = l => l.reduce((c, q, i) => (c.push(i ? c[i - 1] + dist(l[i - 1], q) : 0), c), []);
  const line = lineOf(leg.steps), lc = cumOf(line), W = x => shapeAt(walk.shape, walk.cum, x);
  // Van de bestemming terug over de looproute: eerst samen met de fietsroute (het laatste stukje), dan een eigen
  // stuk, dan weer op de fietsroute: daar begint het lopen
  let far = 0, from = null, steps = null, shared = 0;
  for (let at = wl.end - 5; ; at -= 5) {
    const x = Math.max(at, wl.begin), d = offLine(W(x), line);
    if (d > TAIL_ON) far = Math.max(far, d);
    else if (far >= TAIL_OFF) { from = x; break; }
    if (x <= wl.begin) break;
  }
  if (from != null && wl.end - from <= TAIL_WALK && wl.end - from >= 20) {
    // Fietsen tot daar: de stappen van OSRM, de laatste afgeknipt
    const pos = atLine(W(from), { shape: line, cum: lc }).at;
    if (lc.at(-1) - pos - (wl.end - from) < TAIL_GAIN) return null;
    steps = [];
    let gone = 0;
    for (const x of leg.steps) {
      if (x.maneuver.type === 'arrive') break;
      const g = x.geometry.coordinates, gc = cumOf(g), len = gc.at(-1);
      if (gone + len <= pos) { steps.push(x); gone += len; continue; }
      const want = pos - gone, f = len ? want / len : 0;
      const part = [...g.filter((q, i) => gc[i] < want), shapeAt(g, gc, want)];
      if (want > 1) steps.push({ ...x, geometry: { type: 'LineString', coordinates: part }, distance: x.distance * f, duration: x.duration * f, weight: (x.weight || 0) * f });
      break;
    }
  } else {
    // Zonder vertrekpunt (de mooie route): niet de hele etappe opnieuw laten rekenen, dan is hij niet meer mooi
    if (!from0 || offLine(W(wl.end - TAIL_TRY[0]), line) <= TAIL_ON) return null;
    from = null;
    for (const d of TAIL_TRY) {
      if (wl.end - d < wl.begin + 20) break;
      await new Promise(ok => setTimeout(ok, 1000));
      const P = W(wl.end - d), r = await osrmAsk([from0, { lat: P[1], lon: P[0] }], [0, 1], 0, head ? [head, ''] : null).catch(() => null);
      const l = r && r[0].legs[0];
      // OSRM kan er niet komen (het punt ligt elders op de weg) of fietst toch om
      if (!l || dist(l.steps.at(-1).maneuver.location, P) > TAIL_ON || l.distance + d > leg.distance - TAIL_GAIN) continue;
      steps = l.steps.filter(x => x.maneuver.type !== 'arrive');
      shared = l.shared || 0;
      from = wl.end - d;
      break;
    }
    if (from == null) return null;
  }
  // Dan lopen, over de looproute
  const bike = lineOf(steps), bc = cumOf(bike), foot = wl.end - from, walkT = foot / (FOOT_KMH / 3.6);
  const start = bike.length ? bike.at(-1) : W(from), end = W(wl.end);
  const before = bike.length > 1 ? bearing(shapeAt(bike, bc, Math.max(0, bc.at(-1) - 15)), start) : null;
  const after = bearing(W(from), W(Math.min(wl.end, from + 15)));
  const turn = before == null ? 0 : norm180(after - before), a = Math.abs(turn);
  const modifier = a < 20 ? 'straight' : (a < 45 ? 'slight ' : a > 135 ? 'sharp ' : '') + (turn > 0 ? 'right' : 'left');
  const name = ((walk.maneuvers.find(m => walk.cum[m.begin_shape_index] >= from - 5 && m.street_names) || {}).street_names || [''])[0];
  steps = [...steps, { maneuver: { type: steps.length ? 'turn' : 'depart', modifier, location: start, bearing_before: Math.round(before || 0), bearing_after: Math.round(after) },
    geometry: { type: 'LineString', coordinates: [start, ...walk.shape.filter((q, i) => walk.cum[i] > from + 1 && walk.cum[i] < wl.end - 1), end] },
    mode: 'pushing bike', name, distance: foot, duration: walkT, weight: walkT, intersections: [] },
    { maneuver: { type: 'arrive', location: end, bearing_before: Math.round(after), bearing_after: 0 }, geometry: { type: 'LineString', coordinates: [end, end] },
      mode: 'pushing bike', name, distance: 0, duration: 0, weight: 0, intersections: [] }];
  const distance = steps.reduce((t, x) => t + x.distance, 0), duration = steps.reduce((t, x) => t + x.duration, 0);
  if (duration > leg.duration * ALONG_SLOWER) return null;
  const legs = [...route.legs.slice(0, k), { ...leg, steps, distance, duration, shared }];
  return { legs, distance: legs.reduce((t, l) => t + l.distance, 0), duration: legs.reduce((t, l) => t + l.duration, 0), tail: true };
}
// Doorsteken onderweg (19 dec: "als fiets kan je ook vaak prima over voetpad, even doorsteken, met de fiets aan de
// hand ... dus je zou nooit zo om gaan. Dus af en toe lopen, niet alleen aan het eind"; de Stadhouderskade twee keer
// over om terug te komen in de straat ernaast: "slaat nergens op, ik ben omgekeerd"). Waar de looproute van de
// fietsroute af gaat en er verderop weer op komt, en de fietsroute daartussen 100 m of meer langer is (een rondje
// om het blok, een U over de drukke weg): dat stuk langs de looproute. Eén vraag aan OSRM met een punt elke 40 m
// over dat stuk: waar de fiets de looproute kan volgen fietsen, waar niet (een markt of voetgangersgebied waar
// fietsen niet mag, ook niet aan de hand volgens OSRM) lopen, gestippeld. Hooguit 200 m lopen, hooguit 20% langzamer
// (lopen 4,5 km/u), per route hooguit 2 doorsteken (2 vragen, één per seconde). Een stukje fietsen korter dan 60 m
// tussen twee loopstukken: ook lopen (niet steeds op en af).
const CUT_GAIN = 100, CUT_WALK = 200, CUT_LONG = 600, CUT_STEP = 40, CUT_SNAP = 10, CUT_MAX = 2, CUT_HOP = 60, CUT_SIDE = 35, CUT_SIDE_MAX = 30;
const stepsLine = steps => steps.flatMap((x, i) => (i ? x.geometry.coordinates.slice(1) : x.geometry.coordinates));
const lineCum = l => l.reduce((c, q, i) => (c.push(i ? c[i - 1] + dist(l[i - 1], q) : 0), c), []);
// De stappen van OSRM tussen a en z meter langs hun lijn; een stap die half erin valt afgeknipt (afstand en tijd
// naar rato). De eerste stap krijgt join: de overgang wordt later een afslag of niet (zie joinTurn)
function cutSteps(steps, a, z) {
  const out = [];
  let gone = 0;
  for (const x of steps) {
    if (x.maneuver.type === 'arrive' || gone >= z) break;
    const g = x.geometry.coordinates, gc = lineCum(g), len = gc.at(-1), u = Math.max(a, gone) - gone, v = Math.min(z, gone + len) - gone;
    if (v - u > 1) {
      const f = len ? (v - u) / len : 0;
      // Alleen de kruisingen op het stuk dat blijft
      const near = c => gc[g.reduce((b, q, i) => (dist(q, c) < dist(g[b], c) ? i : b), 0)];
      out.push(u < 0.5 && v > len - 0.5 ? x : { ...x, geometry: { type: 'LineString', coordinates: [shapeAt(g, gc, u), ...g.filter((q, i) => gc[i] > u && gc[i] < v), shapeAt(g, gc, v)] },
        distance: x.distance * f, duration: x.duration * f, weight: (x.weight || 0) * f,
        intersections: (x.intersections || []).filter(it => near(it.location) >= u - 1 && near(it.location) <= v + 1) });
    }
    gone += len;
  }
  if (out.length) out[0] = { ...out[0], join: true };
  return out;
}
// De overgang tussen twee stukken (fietsen, lopen): een afslag als de richting 20 graden of meer verandert, anders
// loopt de weg door. Aan het begin: vertrekken
function joinTurn(prev, s) {
  const g = s.geometry.coordinates, gc = lineCum(g), pl = stepsLine(prev), pc = lineCum(pl);
  const after = g.length > 1 ? bearing(g[0], shapeAt(g, gc, Math.min(gc.at(-1), 15))) : 0;
  if (pl.length < 2) return { ...s, maneuver: { ...s.maneuver, type: 'depart', modifier: undefined, location: g[0], bearing_before: 0, bearing_after: Math.round(after) } };
  const before = bearing(shapeAt(pl, pc, Math.max(0, pc.at(-1) - 15)), pl.at(-1)), turn = norm180(after - before), a = Math.abs(turn);
  const modifier = a < 20 ? 'straight' : (a < 45 ? 'slight ' : a > 135 ? 'sharp ' : '') + (turn > 0 ? 'right' : 'left');
  return { ...s, maneuver: { ...s.maneuver, type: a < 20 ? 'new name' : 'turn', modifier, location: g[0], bearing_before: Math.round(before), bearing_after: Math.round(after) },
    intersections: a < 20 ? s.intersections : [] };
}
// De stukken waar de looproute (W(x): het punt x meter ver, tussen begin en end) van de fietslijn af gaat (25 m of
// meer ernaast) en verderop weer op de lijn komt, terwijl de fietslijn daartussen 100 m of meer langer is. Elke 5 m;
// bij een lange tocht verder uit elkaar (hooguit 1500 keer kijken)
function cutRuns(line, W, begin, end) {
  const lc = lineCum(line), out = [], step = Math.max(5, (end - begin) / 1500);
  let on = begin, far = 0;
  for (let x = begin; ; x = Math.min(x + step, end)) {
    const d = offLine(W(x), line);
    if (d <= TAIL_ON) {
      if (far >= TAIL_OFF && x < end - 1 && x - on <= CUT_LONG) {
        const p1 = atLine(W(on), { shape: line, cum: lc }).at, p2 = atLine(W(x), { shape: line, cum: lc }).at;
        if (p2 - p1 - (x - on) >= CUT_GAIN) out.push({ a: on, z: x, p1, p2, gain: p2 - p1 - (x - on) });
      }
      on = x; far = 0;
    } else far = Math.max(far, d);
    if (x >= end) break;
  }
  return out;
}
async function walkCuts(route, walk) {
  const W = x => shapeAt(walk.shape, walk.cum, x);
  const nameAt = x => (([...walk.maneuvers].reverse().find(m => walk.cum[m.begin_shape_index] <= x + 5 && m.street_names) || {}).street_names || [''])[0];
  // Per etappe de stukken waar de looproute een omweg van de fietsroute afsnijdt
  const found = route.legs.flatMap((leg, k) => cutRuns(stepsLine(leg.steps), W, walk.legs[k].begin, walk.legs[k].end).map(c => ({ k, ...c })));
  const pick = found.sort((x, y) => y.gain - x.gain).slice(0, CUT_MAX);
  if (!pick.length) return null;
  for (const c of pick) {
    // Een punt elke 40 m over de looproute, en per stukje: kan de fiets hier de looproute volgen?
    const n = Math.max(1, Math.ceil((c.z - c.a) / CUT_STEP)), ys = Array.from({ length: n + 1 }, (_, i) => c.a + (c.z - c.a) * i / n);
    await new Promise(ok => setTimeout(ok, 1000));
    const r = await osrmAsk(ys.map(y => { const [lon, lat] = W(y); return { lat, lon }; }), ys.map((_, i) => i), 0, null).catch(() => null);
    const ride = ys.slice(1).map((y, i) => {
      const l = r && r[0].legs[i];
      return !!l && r[0].snaps[i] <= CUT_SNAP && r[0].snaps[i + 1] <= CUT_SNAP && l.distance <= (y - ys[i]) * 1.3 + 15
        && !l.steps.some(s => s.maneuver.modifier === 'uturn' && s.maneuver.type !== 'depart');
    });
    // Een kort stukje fietsen tussen twee loopstukken: ook lopen
    for (let i = 0; i < ride.length; i++) {
      if (!ride[i]) continue;
      let j = i;
      while (j + 1 < ride.length && ride[j + 1]) j++;
      if (i > 0 && j < ride.length - 1 && ys[j + 1] - ys[i] < CUT_HOP) for (let q = i; q <= j; q++) ride[q] = false;
      i = j;
    }
    c.steps = [];
    for (let i = 0; i < ride.length; i++) {
      if (ride[i]) { c.steps.push(...r[0].legs[i].steps.filter(s => s.maneuver.type !== 'arrive').map((s, q) => (q ? s : { ...s, join: true }))); continue; }
      let j = i;
      while (j + 1 < ride.length && !ride[j + 1]) j++;
      const a = ys[i], z = ys[j + 1], t = (z - a) / (FOOT_KMH / 3.6);
      c.steps.push({ maneuver: { type: 'turn', modifier: 'straight', location: W(a) }, join: true, mode: 'pushing bike', name: nameAt((a + z) / 2),
        geometry: { type: 'LineString', coordinates: [W(a), ...walk.shape.filter((q, i2) => walk.cum[i2] > a + 1 && walk.cum[i2] < z - 1), W(z)] },
        distance: z - a, duration: t, weight: t, intersections: [] });
      i = j;
    }
    // Alles wat je hier met de fiets aan de hand doet, ook waar OSRM dat zelf doet (de stoep langs een fietspad aan
    // de overkant). Niet gestippeld lopen waar de fietsroute er vlak naast fietst (15 dec: de overkant van een brede
    // straat): elke 10 m van een loopstuk binnen 35 m van een stuk waar de fietsroute dezelfde kant op fietst
    // (hooguit 20 graden verschil) telt mee, behalve de eerste en laatste 25 m (daar komt hij er vanzelf bij); meer
    // dan 30 m zo: geen doorsteek. Gaat de fietsroute er schuin vandaan (een lus om het water bij een station): dat
    // is geen fietspad ernaast
    const rides = route.legs[c.k].steps.filter(s => s.mode !== 'pushing bike').map(s => s.geometry.coordinates).filter(g => g.length > 1);
    let side = 0, run = [];
    const flush = () => {
      const g = stepsLine(run), gc = lineCum(g);
      for (let x = 25; x <= gc.at(-1) - 25; x += 10) {
        const p = shapeAt(g, gc, x), b = bearing(shapeAt(g, gc, x - 5), shapeAt(g, gc, x + 5));
        if (rides.some(q => besideLine(p, b, q, CUT_SIDE))) side += 10;
      }
      run = [];
    };
    for (const s of c.steps) { if (s.mode === 'pushing bike') run.push(s); else if (run.length) flush(); }
    if (run.length) flush();
    c.foot = c.steps.reduce((t, s) => t + (s.mode === 'pushing bike' ? s.distance : 0), 0);
    if (side > CUT_SIDE_MAX) c.steps = [];
  }
  // De etappes opnieuw: fietsroute tot de doorsteek, de doorsteek, fietsroute vanaf waar hij weer op de route komt
  let changed = false;
  const legs = route.legs.map((leg, k) => {
    const mine = pick.filter(c => c.k === k && c.steps.length).sort((x, y) => x.p1 - y.p1);
    let steps = [], at = 0;
    for (const c of mine) {
      if (c.p1 < at) continue;
      steps.push(...cutSteps(leg.steps, at, c.p1), ...c.steps);
      at = c.p2;
      c.used = true;
    }
    if (!mine.some(c => c.used)) return leg;
    steps.push(...cutSteps(leg.steps, at, Infinity), leg.steps.at(-1));
    // Aansluiten: de lijn loopt door, en bij elke overgang een afslag als de richting verandert
    steps = steps.reduce((out, s, i) => {
      const prev = out.at(-1);
      if (prev && prev.mode === 'pushing bike' && prev.join != null) {
        const g = prev.geometry.coordinates, q = s.geometry.coordinates[0];
        if (dist(g.at(-1), q) > 1) prev.geometry = { type: 'LineString', coordinates: [...g, q] };
      }
      out.push(s.join ? joinTurn(out, s) : s);
      return out;
    }, []).map(({ join, ...s }) => s);
    const distance = steps.reduce((t, x) => t + x.distance, 0), duration = steps.reduce((t, x) => t + x.duration, 0);
    const foot = mine.filter(c => c.used).reduce((t, c) => t + c.foot, 0);
    if (foot > CUT_WALK || distance > leg.distance - CUT_GAIN || duration > leg.duration * ALONG_SLOWER) return leg;
    changed = true;
    return { ...leg, steps, distance, duration };
  });
  if (!changed) return null;
  return { legs, distance: legs.reduce((t, l) => t + l.distance, 0), duration: legs.reduce((t, l) => t + l.duration, 0), cut: true };
}
// ---------- Het begin: naar de overkant ----------
// Begint de route op de stoep of het fietspad aan de ene kant van de straat en gaat hij verderop over naar de andere kant,
// dan leek dat een knik in de weg (Rik, 25 dec: "beter eerst vanuit huis meteen oversteken, vervolgens linksaf en dan eerste
// rechts"). Dit zoekt dat stukje: { a, b } (punten van de lijn), naar (-1 links, 1 rechts) en opzij (meters). Alleen als er
// volgens de kaart over de hele lengte een gewone straat tussen ligt, en geen water, spoor, gebouw of heel grote weg
const OVER_VER = 150, OVER_MIN = 10, OVER_LAGEN = new Set(['transportation', 'water', 'waterway', 'building']);
const overTiles = new Map();
function overTile(x, y) {
  const key = x + '/' + y;
  if (!overTiles.has(key)) overTiles.set(key, (async () => {
    const res = await mapFetch(tileUrl(await poiTileTpl(), POI_Z, x, y));
    if (!res.ok) throw new Error('kaarttegel ' + res.status);
    return decodePois(await res.arrayBuffer(), x, y, POI_Z, OVER_LAGEN).straat;
  })().catch(e => { overTiles.delete(key); throw e; }));
  if (overTiles.size > 8) overTiles.delete(overTiles.keys().next().value);
  return overTiles.get(key);
}
const kruist = (p, q, a, b) => {
  const z = (o, u, w) => (u[0] - o[0]) * (w[1] - o[1]) - (u[1] - o[1]) * (w[0] - o[0]);
  return z(p, q, a) > 0 !== z(p, q, b) > 0 && z(a, b, p) > 0 !== z(a, b, q) > 0;
};
// Een punt, zoveel meter naar rechts (min: links) van de richting h
const naast = (p, h, m) => [p[0] + m * Math.cos(rad(h)) / (111320 * Math.cos(rad(p[1]))), p[1] - m * Math.sin(rad(h)) / 110540];
async function beginOver(shape) {
  const cum = [0];
  for (let i = 1; i < shape.length && cum[i - 1] < OVER_VER + 100; i++) cum.push(cum[i - 1] + dist(shape[i - 1], shape[i]));
  const n = { shape: shape.slice(0, cum.length), cum, total: cum.at(-1), nodes: [] };
  if (n.total < 60) return null;
  const x = Stem.hoeken(n).find(h => h.breed >= OVER_MIN || Math.abs(h.t) >= SILLY_MAX);
  if (!x || !x.breed || x.van > OVER_VER || x.van < 10) return null;
  const a = cum.findIndex(c => c >= x.van - 0.1), b = cum.findIndex(c => c >= x.tot - 0.1), h = bearing(shape[0], shape[a]), m = x.naar * x.breed;
  const tests = [];
  for (let at = 0; at < x.van + 9; at += 10) { const p = shapeAt(n.shape, cum, Math.min(at, x.van)); tests.push([p, naast(p, h, m)]); }
  const keys = new Set(tests.flat().map(p => tileAt(...p, POI_Z).join('/')));
  const lagen = (await Promise.all([...keys].map(k => overTile(...k.split('/').map(Number))))).flat();
  // Alleen wat in de buurt ligt
  const vak = tests.flat(), W = Math.min(...vak.map(p => p[0])), O = Math.max(...vak.map(p => p[0])), Z = Math.min(...vak.map(p => p[1])), N = Math.max(...vak.map(p => p[1]));
  const straat = [], dicht = [];
  for (const { laag, soort, lijnen } of lagen) {
    const weg = laag === 'transportation', gewoon = weg && /^(secondary|tertiary|minor)/.test(soort);
    if (weg && !gewoon && !/^(motorway|trunk|primary|rail)/.test(soort)) continue;
    for (const l of lijnen) for (let i = laag === 'water' || laag === 'building' ? 0 : 1; i < l.length; i++) {
      const p = l[(i || l.length) - 1], q = l[i];
      if (Math.max(p[0], q[0]) < W || Math.min(p[0], q[0]) > O || Math.max(p[1], q[1]) < Z || Math.min(p[1], q[1]) > N) continue;
      (gewoon ? straat : dicht).push([p, q]);
    }
  }
  const raakt = (t, l) => l.some(s => kruist(...t, ...s));
  if (!tests.every(t => raakt(t, straat) && !raakt(t, dicht))) return null;
  return { a, b, h, naar: x.naar, opzij: x.breed, van: x.van, tot: x.tot };
}
// Waar je links rijdt
const LINKS_CC = new Set(['GB', 'IE', 'MT', 'CY', 'AU', 'NZ', 'JP', 'IN', 'ZA', 'TH', 'SG', 'MY', 'ID', 'HK', 'KE', 'LK']);
// Rijd je dat eerste stuk aan de verkeerde kant van de straat, dan meteen bij het begin oversteken en aan de goede kant verder.
// Aan de goede kant: de route blijft zoals hij is (je steekt verderop over). Niet als je al rijdt. leg.over: de punten zoals
// de routedienst ze gaf (voor de kruispunten, zie walkCrossings)
async function meteenOver(trip) {
  if (state.speedKmh > 5) return;
  const leg = trip.legs[0], pts = decodePolyline6(leg.shape), o = await beginOver(pts).catch(() => null);
  if (!o || o.naar !== (LINKS_CC.has(roadCC) ? -1 : 1) || leg.maneuvers.some(m => m.type >= 26 && m.type <= 29 && m.begin_shape_index <= o.b)) return;
  const zij = pts.slice(0, o.a + 1).map(p => naast(p, o.h, o.naar * o.opzij)), tussen = o.b - o.a - 1, van = zij.at(-1), tot = pts[o.b];
  // Een punt erbij (de overkant bij het begin), verder evenveel punten als eerst
  const rest = Array.from({ length: tussen }, (_, i) => [0, 1].map(k => van[k] + (tot[k] - van[k]) * (i + 1) / (tussen + 1)));
  leg.shape = encodePolyline6([pts[0], ...zij, ...rest, ...pts.slice(o.b)]);
  leg.over = pts.slice(0, o.b + 1);
  leg.overVan = o.a;
  const [start, ...mans] = leg.maneuvers, weg = m => m.begin_shape_index <= o.b && m.type < 4 || m.begin_shape_index <= o.b && m.type > 6;
  const eruit = mans.filter(weg), erna = mans.filter(m => !weg(m)).map(m => ({ ...m, begin_shape_index: m.begin_shape_index + 1, end_shape_index: m.end_shape_index + 1 }));
  const som = k => eruit.reduce((t, m) => t + m[k], start[k]), eind = erna.length ? erna[0].begin_shape_index : start.end_shape_index + 1;
  const f = Math.min(1, o.opzij / 1000 / (som('length') || 1));
  leg.maneuvers = [{ ...start, end_shape_index: 1, length: som('length') * f, time: som('time') * f },
    { ...start, type: o.naar > 0 ? 15 : 10, begin_shape_index: 1, end_shape_index: eind, length: som('length') * (1 - f), time: som('time') * (1 - f) }, ...erna];
  leg.walk = leg.walk.filter(([, z]) => z > o.b).map(([a, z]) => [a && a + 1, z + 1]);
}
// De routes van OSRM als navigatie
async function osrmNavs(routes, legStops) {
  const trips = routes.map(osrmTrip);
  await Promise.all(trips.map(t => ferryTime(t, 'bicycle')));
  await Promise.all(trips.map(meteenOver));
  return trips.map(t => {
    const n = navFromTrip(t, 'bicycle', legStops);
    // De stukken met de fiets aan de hand: gestippeld op de kaart, en daar geen afslag bij elk voetpaadje
    let off = 0;
    const idx = [];
    t.legs.forEach(l => { for (const [a, z] of l.walk) idx.push([a + off, z + off]); off += decodePolyline6(l.shape).length - 1; });
    n.walkParts = walkParts(n, idx);
    n.walk = n.walkParts.reduce((x, [a, z]) => x + z - a, 0);
    n.opts = { osrm: true };
    return n;
  });
}
// De mooie route (fiets en lopen): groen, langs het water, rustig, weinig verkeerslichten. BRouter (brouter.de)
// rekent hem uit met ons eigen profiel (mooi.brf voor de fiets, mooi-lopen.brf te voet: dat sturen we één keer
// naar BRouter en krijgen er een naam voor terug). Rijden doen we met OSRM, net als langs de looproute:
// tussenpunten waar de lijn van BRouter van de snelste route afwijkt. Lopen: de lijn zelf, door de routedienst op
// de kaart gelegd (zie walkTrace). Zo komen de afslagen en de stem op dezelfde manier als altijd. Alleen tussen
// gewone stops, fiets tot 60 km in rechte lijn, lopen tot 20 km; hooguit 20% langer dan de snelste, bij een tocht
// van meer dan 25 km 30%. Gaat een route al dezelfde weg: zie twinOf.
// Lukt BRouter niet (druk, geen verbinding), dan is er gewoon geen mooie route.
const BROUTER = 'https://brouter.de/brouter', MOOI_FAR = 60000, MOOI_FAR_WALK = 20000, MOOI_TOUR = 25000, MOOI_SAME = 0.7;
const MOOI_BRF = { bicycle: 'mooi.brf', pedestrian: 'mooi-lopen.brf' }, mooiProfile = {};
function mooiId(fresh, mode) {
  if (!mooiProfile[mode] || fresh) {
    const p = mooiProfile[mode] = fetch(MOOI_BRF[mode] + '?v=' + VERSION).then(r => r.text())
      .then(t => fetch(`${BROUTER}/profile`, { method: 'POST', body: t })).then(r => r.json())
      .then(j => j.profileid || Promise.reject(new Error(j.error || 'profiel')));
    p.catch(() => { if (mooiProfile[mode] === p) mooiProfile[mode] = null; });
  }
  return mooiProfile[mode];
}
const crowDist = pts => pts.slice(1).reduce((t, p, i) => t + dist(ll(pts[i]), ll(p)), 0);
const mooiMore = pts => (crowDist(pts) > MOOI_TOUR ? 1.3 : 1.2);
const mooiFit = (pts, mode = travelMode) => !!MOOI_BRF[mode] && !pts.some(p => p.through || p.via);
// 60 en 20 km: staat ook in de melding in mooiBusy
const mooiOk = (pts, mode = travelMode) => mooiFit(pts, mode) && crowDist(pts) <= (mode === 'pedestrian' ? MOOI_FAR_WALK : MOOI_FAR);
// De lijn van BRouter. Lukt het niet (de server is soms bezet, of kent het profiel niet meer): na 2 seconden
// nog een keer, en na 4 seconden de laatste keer, met het profiel opnieuw gestuurd
function mooiLine(pts, mode = travelMode) {
  const ask = async fresh => {
    const id = await mooiId(fresh, mode);
    const lonlats = pts.map(p => `${(+p.lon).toFixed(6)},${(+p.lat).toFixed(6)}`).join('|');
    const r = await fetch(`${BROUTER}?lonlats=${lonlats}&profile=${id}&alternativeidx=0&format=geojson`,
      { signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
    const j = await r.json();
    return j.features[0].geometry.coordinates.map(c => [c[0], c[1]]);
  };
  const wait = ms => new Promise(ok => setTimeout(ok, ms));
  return ask(false).catch(() => wait(2000).then(() => ask(false))).catch(() => wait(4000).then(() => ask(true)));
}
// Gaat een route al grotendeels (70%, beide kanten op gemeten) dezelfde weg, dan krijgt die het vogeltje
// (New York: de snelste fietsroute gaat al door Central Park)
// Maar niet als een van de twee ergens 150 m of meer een eigen weg gaat (meer dan 30 m ernaast): een pad door het
// park en de straat ernaast zijn niet dezelfde weg (de grove maat hierboven ziet dat verschil niet)
const twinOf = (o, all) => all.filter(r => overlap(r, o) > MOOI_SAME && overlap(o, r) > MOOI_SAME && !strays(o, r) && !strays(r, o))
  .sort((a, b) => overlap(b, o) - overlap(a, o))[0];
const STRAY_OFF = 30, STRAY_RUN = 150;
// Gaat route o ergens STRAY_RUN meter of meer verder dan STRAY_OFF meter van route r? Om de 10 m langs o gemeten;
// r in vakjes van zo'n 30 m, dan hoeft elk punt alleen de stukjes van r vlakbij te bekijken
function strays(o, r) {
  const sh = r.shape, lat0 = sh[0][1], k = Math.cos(rad(lat0)) * 111320, m = 110540, S = STRAY_OFF;
  const xy = ([lon, lat]) => [lon * k, lat * m], grid = new Map();
  for (let i = 1; i < sh.length; i++) {
    const [ax, ay] = xy(sh[i - 1]), [bx, by] = xy(sh[i]);
    for (let gx = Math.floor(Math.min(ax, bx) / S); gx <= Math.floor(Math.max(ax, bx) / S); gx++)
      for (let gy = Math.floor(Math.min(ay, by) / S); gy <= Math.floor(Math.max(ay, by) / S); gy++) {
        const key = gx + ',' + gy;
        if (!grid.has(key)) grid.set(key, []);
        grid.get(key).push(i);
      }
  }
  const near = p => {
    const [px, py] = xy(p), gx = Math.floor(px / S), gy = Math.floor(py / S);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const i of grid.get((gx + dx) + ',' + (gy + dy)) || []) {
      const [ax, ay] = xy(sh[i - 1]), [bx, by] = xy(sh[i]), ux = bx - ax, uy = by - ay, l2 = ux * ux + uy * uy;
      const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * ux + (py - ay) * uy) / l2)) : 0;
      if (Math.hypot(px - ax - t * ux, py - ay - t * uy) <= S) return true;
    }
    return false;
  };
  let run = 0;
  for (let i = 1; i < o.shape.length; i++) {
    const a = o.shape[i - 1], b = o.shape[i], d = dist(a, b), n = Math.max(1, Math.ceil(d / 10));
    for (let j = 1; j <= n; j++) {
      if (near([a[0] + (b[0] - a[0]) * j / n, a[1] + (b[1] - a[1]) * j / n])) run = 0;
      else if ((run += d / n) >= STRAY_RUN) return true;
    }
  }
  return false;
}
// Waar ligt p langs de lijn, en hoe ver ernaast
function atLine(p, { shape, cum }) {
  const k = Math.cos(rad(p[1])) * 111320, m = 110540;
  let off = Infinity, at = 0;
  for (let i = 1; i < shape.length; i++) {
    const ax = (shape[i - 1][0] - p[0]) * k, ay = (shape[i - 1][1] - p[1]) * m;
    const dx = (shape[i][0] - shape[i - 1][0]) * k, dy = (shape[i][1] - shape[i - 1][1]) * m, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0, d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < off) { off = d; at = cum[i - 1] + t * (cum[i] - cum[i - 1]); }
  }
  return { off, at };
}
// Waar de route van OSRM omrijdt ten opzichte van de lijn: een stuk ernaast (40 m) dat meer dan 100 m langer is
// dan de lijn zelf, een plek waar je moet keren, of een stuk (100 m) terug over de lijn: een pad op en weer af, bij
// een tussenpunt zegt OSRM dat niet. Als [van, tot] langs de lijn; back: zoveel meter terug.
function detours(r, line) {
  const out = [];
  for (const l of r.legs) {
    const g = l.steps.flatMap(s => s.geometry.coordinates);
    let gone = 0, last = null, run = null, back = null;
    for (let i = 1; i < g.length; i++) {
      const d = dist(g[i - 1], g[i]), n = Math.max(1, Math.ceil(d / 25));
      for (let j = 1; j <= n; j++) {
        const f = j / n, w = gone + d * f;
        const x = atLine([g[i - 1][0] + f * (g[i][0] - g[i - 1][0]), g[i - 1][1] + f * (g[i][1] - g[i - 1][1])], line);
        if (x.off > 40) { run = run || last || { at: x.at, w }; continue; }
        if (run && w - run.w - Math.abs(x.at - run.at) > 100) out.push([Math.min(run.at, x.at), Math.max(run.at, x.at)]);
        run = null;
        // Terug: kleine stapjes achteruit; een sprong is een plek waar de lijn vlak langs zichzelf loopt
        const step = last ? last.at - x.at : 0;
        if (step > 5 && step < 60) back = back ? [x.at, back[1]] : [x.at, last.at];
        else if (step < -5 && back) { if (back[1] - back[0] > 100) out.push(Object.assign(back, { back: back[1] - back[0] })); back = null; }
        last = { at: x.at, w };
      }
      gone += d;
    }
    if (back && back[1] - back[0] > 100) out.push(Object.assign(back, { back: back[1] - back[0] }));
    for (const s of l.steps) if (s.maneuver.modifier === 'uturn' && s.maneuver.type !== 'depart') {
      const { at } = atLine(s.maneuver.location, line);
      out.push([at, at]);
    }
  }
  return out;
}
// OSRM langs de tussenpunten, maar niet ten koste van alles: de twee kennen niet precies dezelfde paden. Een punt
// waar OSRM niet kan komen of waarvoor hij moet omrijden of keren gaat eruit, en dan nog eens (hooguit 6 keer).
// Eén zo'n punt maakte van 31 km 37 km, en dan verviel de hele mooie route.
async function osrmFit(out, bear, pts, line) {
  const at = out.map(p => atLine(ll(p), line).at);
  let keep = out.map((_, i) => i), best = null, gap = 1;
  for (let t = 0; t < 6; t++) {
    const now = keep.map(i => out[i]), isStop = i => pts.includes(out[i]);
    const ends = now.map((p, k) => (pts.includes(p) ? k : -1)).filter(k => k >= 0);
    let bad;
    try {
      const [r] = await osrmAsk(now, ends, 0, keep.map(i => bear[i]));
      const ds = detours(r, line);
      r.back = Math.max(0, ...ds.map(d => d.back || 0));
      if (!best || r.distance < best.distance) best = r;
      bad = i => ds.some(([a, z]) => at[i] >= a - 60 && at[i] <= z + 60);
    } catch (e) {
      // "Could not find a matching segment for coordinate 43": dat punt, en bij een volgende keer steeds meer erna
      const c = /matching segment for coordinate (\d+)/.exec(e.message);
      if (!c) { if (best) break; throw e; }
      const set = new Set(keep.slice(+c[1], +c[1] + gap));
      gap *= 2;
      bad = i => set.has(i);
    }
    const next = keep.filter(i => isStop(i) || !bad(i));
    if (next.length === keep.length) break;
    keep = next;
  }
  return best;
}
async function mooiRoute(pts, line, all, mode = travelMode) {
  const shape = await line;
  const fast = all.reduce((a, b) => (b.time < a.time ? b : a), all[0]);
  if (!shape || shape.length < 2 || !fast) return [];
  const cum = [0];
  for (let i = 1; i < shape.length; i++) cum.push(cum[i - 1] + dist(shape[i - 1], shape[i]));
  // Fiets: niet als die route ergens 100 m of meer omrijdt waar de lijn van BRouter doorsteekt (zie cutRuns; het
  // plein voor een station, waar de snelle route een lus om het water rijdt): dan een eigen mooie route
  const same = twinOf({ shape, cum, total: cum.at(-1) }, all);
  if (same && (mode === 'pedestrian' || !cutRuns(same.shape, x => shapeAt(shape, cum, x), 0, cum.at(-1)).length)) { same.mooi = true; return []; }
  if (mode === 'pedestrian') {
    const n = await walkTrace(shape, pts);
    if (!n || n.total > fast.total * mooiMore(pts)) return [];
    const twin = twinOf(n, all);
    if (twin) { twin.mooi = true; return []; }
    n.mooi = true;
    return [n];
  }
  // Hooguit zo'n 100 tussenpunten (bij een lange tocht dus verder uit elkaar), dan blijft de vraag aan OSRM klein.
  // Etappes: tot het punt van de lijn het dichtst bij elke tussenstop
  const legs = [];
  let from = 0, j = 0;
  for (let k = 1; k < pts.length; k++) {
    if (k < pts.length - 1) {
      let bd = Infinity, bi = j;
      for (let i = j; i < shape.length; i++) { const d = dist(shape[i], ll(pts[k])); if (d < bd) { bd = d; bi = i; } }
      j = bi;
    }
    const end = k < pts.length - 1 ? cum[j] : cum.at(-1);
    legs.push({ begin: from, end });
    from = end;
  }
  const { out, bear } = alongWalk({ shape, cum, legs }, pts, fast.shape, Math.max(ALONG_STEP, cum.at(-1) / 100));
  if (out.length === pts.length) { fast.mooi = true; return []; }
  let r = await osrmFit(out, bear, pts, { shape, cum });
  // Doorsteken, net als bij de snelle route (zie walkCuts, walkTail): waar OSRM de lijn van BRouter niet kan volgen
  // (een markt, een voetgangersgebied, het plein voor een station: BRouter loopt daar met de fiets aan de hand) en
  // daardoor omrijdt, dat stuk van de lijn fietsen waar het kan en lopen waar het moet. Ook het laatste stukje
  const brl = { shape, cum, legs, maneuvers: [] }, back = x => Math.max(0, ...detours(x, { shape, cum }).map(d => d.back || 0));
  const cut = r && await walkCuts(r, brl);
  if (cut) r = Object.assign(cut, { back: back(cut) });
  const tail = r && await walkTail(r, brl, null, '');
  if (tail) r = Object.assign(tail, { back: back(tail) });
  // Bij een tussenstop omkeren terwijl de snelle route daar doorrijdt: die etappe van de snelle route
  if (r && fast.raw && fast.raw.length === r.legs.length && r.legs.some((l, k) => k && backAt(r.legs[k - 1], l) && !backAt(r.legs[k - 1], fast.raw[k]))) {
    const l = r.legs.map((l, k) => (k && backAt(r.legs[k - 1], l) && !backAt(r.legs[k - 1], fast.raw[k]) ? fast.raw[k] : l));
    r = { ...r, legs: l, distance: l.reduce((t, x) => t + x.distance, 0), duration: l.reduce((t, x) => t + x.duration, 0) };
  }
  // Blijft er een pad op en weer af over (meer dan 250 m): liever geen mooie route
  if (!r || r.back > 250 || r.distance > fast.total * mooiMore(pts)
    || r.legs.some(l => l.steps.some(s => s.maneuver.modifier === 'uturn' && s.maneuver.type !== 'depart'))) return [];
  const [n] = await osrmNavs([r], pts.slice(1));
  // Dezelfde weg, maar met een doorsteek 100 m of meer korter: dat is niet dezelfde route
  const twin = twinOf(n, all);
  if (twin && !((r.cut || r.tail) && n.total < twin.total - CUT_GAIN)) { twin.mooi = true; return []; }
  n.mooi = true;
  return [n];
}
// De mooie wandelroute: de lijn van BRouter, door de routedienst op de kaart gelegd (trace_route). Dan krijgt hij
// afslagen zoals elke looproute. Bij elke tussenstop een nieuwe etappe, op het punt van de lijn het dichtst bij de
// stop. Komen er niet zoveel etappes uit als er stops zijn: geen mooie route.
// marks: waar de stops op de lijn liggen, als we dat al weten (een GPX, zie gpxRoute)
async function walkTrace(shape, pts, marks = null, mode = 'pedestrian') {
  const cut = new Set(marks || [0, shape.length - 1]);
  let j = 0;
  if (!marks) for (const p of pts.slice(1, -1)) {
    let bd = Infinity, bi = j;
    for (let i = j; i < shape.length; i++) { const d = dist(shape[i], ll(p)); if (d < bd) { bd = d; bi = i; } }
    cut.add(j = bi);
  }
  const body = {
    shape: shape.map(([lon, lat], i) => ({ lon, lat, ...(cut.has(i) && { type: 'break' }) })),
    // De fiets ook als lopen: dan mag elk pad, en de lijn ligt al vast
    costing: mode === 'auto' ? 'auto' : 'pedestrian', shape_match: 'map_snap',
    ...(mode === 'auto' ? { turn_lanes: true } : { costing_options: { pedestrian: { ferry_cost: 0, ...OPEN_GATES } } }),
    language: VALHALLA_LANG, directions_options: { units: 'kilometers', language: VALHALLA_LANG },
  };
  const r = await fetch(`${VALHALLA}/trace_route`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined }).then(x => x.json());
  if (!r.trip || r.trip.legs.length !== pts.length - 1) return null;
  return navFromTrip(r.trip, mode, pts.slice(1));
}

// De loopstukken als afstanden langs de route; korter dan 10 m (een stoeprand, een stukje plein) telt niet
function walkParts(n, idx) {
  const out = [];
  for (const [a, z] of idx || []) {
    const from = n.cum[a], to = n.cum[z];
    const last = out.at(-1);
    if (last && from - last[1] < 25) last[1] = to; else out.push([from, to]);
  }
  // Het laatste stukje naar de bestemming (de stoep, een pleintje) is geen afstappen meer
  return out.filter(([a, z]) => z - a >= 10 && a < n.total - 60);
}
// Een pont met lang wachten (het Oostveer: om de 20 minuten): de routedienst kent het wachten niet en geeft
// dan geen route met een andere pont als alternatief (Oosterpark–Asterweg: nooit de Buiksloterwegpont achter
// Centraal). Kost de snelste route bij een pont minstens 5 minuten wachten, dan een vraag zonder die pont
// (een vakje van 100 m om het midden van de overtocht). Neemt die route weer een trage pont (de Distelwegpont
// op zondag dicht), dan ook zonder die; hooguit 3 vragen.
const FERRY_SLOW = 5 * 60, FERRY_BOX = 50, FERRY_TRIES = 3;
const slowFerries = r => r.maneuvers.filter(m => m.ferry && (m.ferry.every / 2 + m.ferry.closed) * 60 >= FERRY_SLOW).map(m => {
  const [lon, lat] = r.shape[Math.round((m.begin_shape_index + m.end_shape_index) / 2)];
  const dy = FERRY_BOX / 111320, dx = dy / Math.cos(rad(lat));
  return [[lon - dx, lat - dy], [lon + dx, lat - dy], [lon + dx, lat + dy], [lon - dx, lat + dy], [lon - dx, lat - dy]];
});
async function otherFerry(pts, routes) {
  if (travelMode === 'auto' || pts.length !== 2 || !routes.length) return [];
  const fast = routes.reduce((a, b) => (b.time < a.time ? b : a), routes[0]);
  const avoid = slowFerries(fast), out = [];
  for (let k = 0; k < FERRY_TRIES && avoid.length; k++) {
    const [r] = await fetchRoutes(pts, 0, travelMode, null, avoid).catch(() => []);
    if (!r) break;
    const slow = slowFerries(r);
    if (!slow.length) { out.push(r); break; }
    avoid.push(...slow);
  }
  return out;
}

async function fetchWithShort(pts) {
  // De sterk verkorte variant ook met alternatieven: die beginnen dan ook goed (bijv. via de
  // Wibautstraat), in plaats van allemaal met dezelfde omweg als de gewone route
  const [routes, ...short] = await Promise.all([fetchRoutes(pts, 2),
    ...(travelMode === 'auto' ? SHORT.map(o => fetchRoutes(pts, o.use_distance >= 0.5 ? 2 : 0, 'auto', o).catch(() => [])) : []),
    ...(travelMode === 'pedestrian' ? [fetchRoutes(pts, 0, 'pedestrian', WALK_SHORTEST).catch(() => [])] : [])]);
  const flat = short.flat();
  flat.push(...await otherFerry(pts, [...routes, ...flat]));
  let all = distinctRoutes([...routes, ...flat]);
  // Alleen de routes die je te zien krijgt (hooguit drie) een beter begin geven, met de beginnen
  // van alle routes: dat scheelt de helft van de vragen aan de routedienst. Daarna opnieuw
  // kiezen, want een verbeterde route kan een andere verdringen.
  // Tegelijk: de andere kant op proberen en je eigen routes tussen dezelfde plekken
  const shown = shownRoutes(all);
  const [better, extra] = await Promise.all([travelMode === 'auto' && all.length > 1 ? betterStarts(shown, pts, all) : shown,
    extraRoutes(pts, shown)]);
  all = distinctRoutes([...better, ...all.filter(r => !shown.includes(r)), ...extra]);
  return all;
}

// De andere kant op: tonen we één route, of twee aan dezelfde kant van de rechte lijn, dan nog één
// vraag via een punt aan de andere kant. Dat ligt een derde van de afstand naast het midden, op de
// dichtstbijzijnde doorgaande weg in de rijrichting (bij een lange rit minstens een hoofdweg); de
// routedienst zoekt zelf die weg. Alternatieven van de routedienst blijven vaak aan één kant
// (Vall del Bac–Barcelona: via Vic, nooit via Girona).
// Daarnaast je eigen routes tussen ongeveer dezelfde plekken, met hun tussenstops.
async function extraRoutes(pts, shown) {
  if (pts.length !== 2) return [];
  const tries = [];
  const a = ll(pts[0]), b = ll(pts[1]), D = dist(a, b);
  const lean = r => samples(r).reduce((t, x) => t + sideOf(x.p, a, b), 0) / samples(r).length;
  const sides = shown.map(lean), near = Math.max(200, D * 0.03);
  const both = sides.some(v => v > near) && sides.some(v => v < -near);
  if (travelMode !== 'bicycle' && D >= 3000 && shown.length <= 2 && !both) {
    const side = sides.reduce((t, v) => t + v, 0) > 0 ? -1 : 1;
    const k = Math.cos(rad(a[1])), [mx, my] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const ux = (b[0] - a[0]) * k, uy = b[1] - a[1], len = Math.hypot(ux, uy);
    // Linksaf staat haaks op de lijn: (-uy, ux)
    const off = side * D / 3 / 110540 / len;
    const P = { lat: my + ux * off, lon: mx - uy * off / k, through: true, heading: Math.round(bearing(a, b)), tolerance: 90,
      roads: travelMode === 'auto' ? (D >= 40000 ? 'primary' : D >= 10000 ? 'secondary' : 'tertiary') : travelMode === 'bicycle' ? 'residential' : null };
    tries.push(fetchRoutes([pts[0], P, pts[1]], 0).then(([r]) => (loops(r) ? [] : [withVia(r, [P])])));
  }
  const own = ownRoute(a, b, pts[0].here);
  if (own) tries.push(fetchRoutes([pts[0], ...own, pts[1]], 0).then(([r]) => (loops(r) ? [] : [withVia(r, own)])));
  return (await Promise.all(tries.map(t => t.catch(() => [])))).flat();
}
// Een eigen route (bewaard of eerder gereden) van ongeveer hier naar dezelfde bestemming, met
// tussenstops: de tussenstops als punten waar de route langs moet
function ownRoute(a, b, fromHere) {
  const hit = loadSaved().find(r => r.mode === travelMode && r.stops.length > 2 && r.stops.every(Boolean)
    && !r.stops[r.stops.length - 1].here && dist(b, ll(r.stops[r.stops.length - 1])) < 300
    && (r.stops[0].here ? fromHere : r.stops[0].lat != null && dist(a, ll(r.stops[0])) < 1000)
    && r.stops.slice(1, -1).every(x => x.lat != null));
  return hit ? hit.stops.slice(1, -1).map(x => ({ lat: x.lat, lon: x.lon, via: true })) : null;
}
// De gekozen route vastpinnen: per stuk dat niet over een van de andere routes gaat (minstens 600 m)
// het midden als doorrijpunt, hooguit drie
function pinChoice(nav, others) {
  const runs = [];
  let run = null;
  for (const s of samples(nav)) {
    if (others.some(o => passes(o, s.p))) { run = null; continue; }
    if (!run) runs.push(run = []);
    run.push(s);
  }
  const pts = runs.filter(r => r.length >= 3).sort((x, y) => y.length - x.length).slice(0, 3)
    .map(r => r[r.length >> 1]).sort((x, y) => x.a - y.a).map(s => ({ lat: s.p[1], lon: s.p[0], through: true }));
  if (pts.length) withVia(nav, pts);
}
// Waar de route langs moet, ook als je ervan afwijkt en er een nieuwe route komt (zie reroute)
function withVia(r, list) {
  r.via = list.map(p => {
    const at = alongOf(r, ll(p)), q = alongPoint(r, at), q2 = alongPoint(r, at + 50);
    return p.via ? { lat: p.lat, lon: p.lon, via: true, at }
      : { lat: q.lat, lon: q.lon, through: true, heading: Math.round((bearing(ll(q), ll(q2)) + 360) % 360), at };
  });
  return r;
}

// De routes van de dienst beginnen niet altijd via de snelste weg naar de snelweg: vanuit
// Amsterdam-Oost gaat de gewone route via het Zeeburgereiland, terwijl de Wibautstraat naar de
// A10 sneller is. Daarom verzamelen we de verschillende manieren waarop de routes de snelweg
// opgaan (tot vlak voor hun eerste snelweg), en proberen we die bij elke route; daarna volgt
// hij zijn eigen weg (vastgepind). Een halve minuut sneller, of zuiniger en hooguit een minuut
// langzamer: dan die versie. Zo beginnen routes die toch dezelfde kant op gaan ook hetzelfde
// (anders Amsterdam-Oost–Parijs: de ene over de Wibautstraat, de andere over Zeeburgereiland).
async function betterStarts(routes, pts, sources = routes) {
  const from = ll(pts[0]);
  const pin = (r, a) => {
    const q = alongPoint(r, a), q2 = alongPoint(r, a + 50);
    return { lat: q.lat, lon: q.lon, through: true, heading: Math.round((bearing(ll(q), ll(q2)) + 360) % 360) };
  };
  const starts = [];
  for (const r of [...sources].sort((a, b) => a.time - b.time)) {
    const mi = r.maneuvers.findIndex(m => (m.street_names || []).some(n => /^A\d+$/.test(n)));
    if (mi < 0) continue;
    const a = r.cum[r.maneuvers[mi].begin_shape_index];
    if (a < 1500 || a > 15000) continue;
    const S = pin(r, a - 300);
    if (!starts.some(o => dist(ll(o), ll(S)) < 300)) starts.push(S);
    if (starts.length === 3) break;
  }
  if (starts.length < 2) return routes;
  return Promise.all(routes.map(async r => {
    const tries = starts.filter(S => !passes(r, ll(S)));
    const versions = await Promise.all(tries.map(async S => {
      // Vastpinnen vanaf waar hij ver genoeg van het begin is, alleen in de eerste etappe
      const reach = dist(from, ll(S)) + 8000;
      let i = 0;
      while (i < r.shape.length - 1 && dist(from, r.shape[i]) < reach) i++;
      // Om de 20 km, maar de routedienst neemt hooguit 10 punten per vraag: bij een lange rit verder uit elkaar
      const pins = [], room = VALHALLA_MAX - pts.length - 1, span = r.legs[0].end - 8000 - r.cum[i];
      for (let a = r.cum[i]; a < r.legs[0].end - 8000 && pins.length < room; a += Math.max(20000, span / room)) pins.push(pin(r, a));
      if (!pins.length) return null;
      try { return (await fetchRoutes([pts[0], S, ...pins, ...pts.slice(1)], 0, 'auto'))[0]; } catch (e) { return null; }
    }));
    const f0 = fuel(r);
    const good = versions.filter(v => v && (v.time < r.time - 30 || (v.time <= r.time + 60 && fuel(v) < f0 - 0.05)));
    return good.length ? good.reduce((a, b) => (fuel(b) < fuel(a) ? b : a)) : r;
  }));
}

// Een route valt af als een andere route grotendeels (60%) over dezelfde wegen gaat en
// minstens even snel en niet langer is: dat is dezelfde route met een slechter stuk erin.
// Grotendeels: 60%, en wat anders is hooguit 15 km (via Brussel of via Gent naar Parijs is 200 km
// anders, ook al is het 60% dezelfde weg). Niet langer: hooguit een kilometer. Met 2% (10 km op Amsterdam–Parijs) verdrong de route via
// Zeeburgereiland, een minuut sneller maar 7 km om, die over de Wibautstraat.
function distinctRoutes(all) {
  const byTime = [...all].sort((a, b) => a.time - b.time);
  const kept = [];
  for (const r of byTime) {
    // Fiets aan de hand is er juist om de omweg: die valt alleen af tegen een route die niet langer is
    const more = 'walk' in r ? 0 : 1000;
    if (!kept.some(o => o.time <= r.time + 60 && o.total <= r.total + more && sameish(r, o))) kept.push(r);
  }
  return kept;
}
function sameish(r, o) {
  const ov = overlap(r, o);
  return ov >= 0.6 && (1 - ov) * r.total <= 15000;
}
// Welk deel van route r (om de 200 m gemeten) binnen zo'n 40 m van route o ligt
const CELL = 0.0004;
const cellKey = (x, y) => Math.round(x / (CELL * 1.6)) + ',' + Math.round(y / CELL);
function routeCells(o) {
  if (o._cells) return o._cells;
  const cells = new Set();
  for (let i = 1; i < o.shape.length; i++) {
    const [a, b] = [o.shape[i - 1], o.shape[i]], steps = Math.max(1, Math.ceil(dist(a, b) / 30));
    for (let j = 0; j <= steps; j++) cells.add(cellKey(a[0] + (b[0] - a[0]) * j / steps, a[1] + (b[1] - a[1]) * j / steps));
  }
  Object.defineProperty(o, '_cells', { value: cells, enumerable: false });
  return cells;
}
// Komt route o binnen zo'n 40 m langs punt [x, y]?
function passes(o, [x, y]) {
  const cells = routeCells(o), cx = Math.round(x / (CELL * 1.6)), cy = Math.round(y / CELL);
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (cells.has((cx + dx) + ',' + (cy + dy))) return true;
  return false;
}
// Punten van route r om de 200 m, met hoe ver langs de route ze liggen
function samples(r) {
  if (r._samples) return r._samples;
  const out = [];
  let i = 1;
  for (let a = 0; a <= r.total; a += 200) {
    while (i < r.shape.length - 1 && r.cum[i] < a) i++;
    const [p, q] = [r.shape[i - 1], r.shape[i]], seg = r.cum[i] - r.cum[i - 1], g = seg ? Math.min(1, (a - r.cum[i - 1]) / seg) : 0;
    out.push({ a, p: [p[0] + g * (q[0] - p[0]), p[1] + g * (q[1] - p[1])] });
  }
  Object.defineProperty(r, '_samples', { value: out, enumerable: false });
  return out;
}
function overlap(r, o) {
  const ss = samples(r);
  return ss.length ? ss.filter(s => passes(o, s.p)).length / ss.length : 0;
}
// Hoe ver langs route o het punt ligt dat het dichtst bij p is
function alongOf(o, p) {
  let best = 0, bd = Infinity;
  o.shape.forEach((q, i) => { const d = dist(p, q); if (d < bd) { bd = d; best = i; } });
  return o.cum[best];
}
// Aan welke kant van de rechte lijn a→b ligt p: positief links, negatief rechts (in meters)
function sideOf(p, a, b) {
  const k = Math.cos(rad(a[1]));
  const bx = (b[0] - a[0]) * k, by = b[1] - a[1], px = (p[0] - a[0]) * k, py = p[1] - a[1];
  return (bx * py - by * px) / (Math.hypot(bx, by) || 1e-9) * 110540;
}
// Het eigen deel van r (niet langs een van de routes in others): hoe lang, en welk deel daarvan
// links of rechts van de rechte lijn ligt. Vlak bij de lijn telt als geen van beide.
function ownPart(r, others) {
  const a = r.shape[0], b = r.shape[r.shape.length - 1], near = Math.max(200, dist(a, b) * 0.03);
  let n = 0, left = 0, right = 0;
  for (const s of samples(r)) {
    if (others.some(o => passes(o, s.p))) continue;
    n++;
    const d = sideOf(s.p, a, b);
    if (d > near) left++;
    else if (d < -near) right++;
  }
  return { len: n * 200, left: n ? left / n : 0, right: n ? right / n : 0 };
}
// Echt de andere kant op: het eigen deel van r ligt voor minstens driekwart aan één kant van de
// rechte lijn, en van elke getoonde route ligt het eigen deel hooguit voor een kwart aan die kant
function otherSide(r, list) {
  const own = ownPart(r, list);
  if (own.len < 1000) return false;
  const side = own.left >= 0.75 ? 'left' : own.right >= 0.75 ? 'right' : null;
  return !!side && list.every(o => ownPart(o, [r])[side] <= 0.25);
}
// Omweg: waar r van route o afwijkt en er later weer op uitkomt, hoeveel keer zo lang dat stuk is
// als het stuk van o dat het vervangt (het grootste van alle afwijkende stukken van minstens 2 km).
// Een ander begin of eind (helemaal in de eerste of laatste 15 km) telt niet: het begin zet betterStarts
// recht, en in de stad rijdt elke route anders binnen. Anders viel Amsterdam-Oost–Parijs via Brussel af:
// die begon over Zeeburgereiland (de snelste over de Wibautstraat) en reed Parijs anders binnen.
function detour(r, o) {
  const ss = samples(r);
  let worst = 1, i = 0;
  while (i < ss.length) {
    if (passes(o, ss[i].p)) { i++; continue; }
    let j = i;
    while (j < ss.length && !passes(o, ss[j].p)) j++;
    const from = ss[Math.max(0, i - 1)], to = ss[Math.min(ss.length - 1, j)];
    if (to.a - from.a >= 2000 && to.a > 15000 && from.a < ss.at(-1).a - 15000) worst = Math.max(worst, (to.a - from.a) / Math.max(200, Math.abs(alongOf(o, to.p) - alongOf(o, from.p))));
    i = j;
  }
  return worst;
}
// Komt route r ergens terug waar hij al eerder (minstens een kilometer terug) was: een lus of keren
// Per etappe: met tussenstops kom je wel vaker langs dezelfde plek (een rondrit die eindigt waar hij begon, terug
// langs dezelfde straten na een stop); dat is geen lus. Anders viel een fietsrit met stops terug op de gewone
// fietsroute.
function loops(r) {
  const ss = samples(r), seen = new Map(), ends = (r.legs || []).map(l => l.end).filter(Boolean);
  let leg = 0;
  for (let i = 0; i < ss.length; i++) {
    if (ends.length > 1 && leg < ends.length - 1 && ss[i].a > ends[leg]) { while (leg < ends.length - 1 && ss[i].a > ends[leg]) leg++; seen.clear(); }
    const [x, y] = ss[i].p, cx = Math.round(x / (CELL * 1.6)), cy = Math.round(y / CELL);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if ((seen.get((cx + dx) + ',' + (cy + dy)) ?? Infinity) < i - 5) return true;
    const key = cx + ',' + cy;
    if (!seen.has(key)) seen.set(key, i);
  }
  return false;
}

// Een omweggetje bij een tussenstop: de speld ligt net een zijstraat in, of aan de overkant van de straat. De route
// gaat er dan even heen en over dezelfde weg terug, of rijdt erlangs, keert, rijdt terug en keert nog een keer. Dan
// hoorde je "rechtsaf" (dat stukje in) terwijl de route daarna linksaf gaat, of twee keer "keer om". Zo'n lus (tot
// 400 m, waar de route na de stop terugkomt op een plek waar hij voor de stop al was, hooguit 60 m van de stop)
// laten we weg: de stop komt op het punt van de overgebleven route dat het dichtst bij de speld ligt, aan de kant
// van de speld, en daar direct na de stop de afslag die je echt maakt ("Tussenstop rechts, daarna linksaf").
// Past de etappes zelf aan (ook de stukken lopen).
// Ook terug over de andere kant van de straat (een fietspad aan elke kant, tot 25 m uit elkaar, de andere kant op):
// dat is hetzelfde rondje. De afslag noemen we vanaf de aankomst bij de stop, niet vanaf een vertrek bij de stop.
const LOOP_REACH = 150, LOOP_NEAR = 60, LOOP_SAME = 4, LOOP_SIDE = 25, LOOP_MIN = 10;
function trimSpurs(trip, legStops = []) {
  const along = pts => { const c = [0]; for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + dist(pts[i - 1], pts[i])); return c; };
  const norm = d => { while (d > 180) d -= 360; while (d < -180) d += 360; return d; };
  for (let k = 0; k + 1 < trip.legs.length; k++) {
    const A = decodePolyline6(trip.legs[k].shape), B = decodePolyline6(trip.legs[k + 1].shape);
    if (A.length < 2 || B.length < 2 || dist(A.at(-1), B[0]) > 5) continue;
    const ca = along(A), cb = along(B), la = ca.at(-1), lb = cb.at(-1);
    const back = x => shapeAt(A, ca, la - x), fwd = x => shapeAt(B, cb, x);
    // Het laatste punt na de stop dat ook voor de stop al op de route lag
    let cut = null;
    for (let t = Math.min(LOOP_REACH, lb - 10); t >= LOOP_MIN && !cut; t -= 2) {
      const q = fwd(t);
      let best = null;
      const hq = bearing(q, fwd(t + 3));
      for (let x = LOOP_MIN; x <= Math.min(LOOP_REACH, la - 10); x += 2) {
        const dd = dist(back(x), q);
        if (dd >= LOOP_SIDE || (best && dd >= best.dd)) continue;
        if (dd < LOOP_SAME || Math.abs(norm(hq - bearing(back(x + 3), back(x)))) > 135) best = { x, dd };
      }
      if (best) cut = { s: best.x, t };
    }
    if (!cut || dist(back(cut.s), A.at(-1)) > LOOP_NEAR) continue;
    // De route zonder de lus, en daarop het punt het dichtst bij de stop (de speld, anders het eind van de etappe)
    const keepA = ca.filter(c => c < la - cut.s).length, firstB = cb.findIndex(c => c > cut.t);
    if (keepA < 1 || firstB < 1) continue;
    const merged = [...A.slice(0, keepA), back(cut.s), ...B.slice(firstB)], cm = along(merged), at0 = cm[keepA];
    const pin = legStops[k] && legStops[k].lon != null ? [legStops[k].lon, legStops[k].lat] : A.at(-1);
    let q = keepA, P = merged[keepA], bd = Infinity;
    for (let i = 0; i + 1 < merged.length; i++) {
      if (Math.abs(cm[i] - at0) > 80 && Math.abs(cm[i + 1] - at0) > 80) continue;
      const r = projectOnSegment(pin, merged[i], merged[i + 1]);
      if (r.d < bd) { bd = r.d; q = i; P = r.pt; }
    }
    const nA = [...merged.slice(0, q + 1), P], nB = [P, ...merged.slice(q + 1)], endA = nA.length - 1, cP = cm[q] + dist(merged[q], P);
    // Aan welke kant de speld ligt
    const side = sideOf(pin, shapeAt(merged, cm, cP - 10), shapeAt(merged, cm, cP + 10));
    const legA = trip.legs[k], legB = trip.legs[k + 1];
    const bIdx = j => keepA + 1 + (j - firstB) - q;
    legA.maneuvers = legA.maneuvers.filter(m => (m.begin_shape_index <= q && m.begin_shape_index < keepA) || (m.type >= 4 && m.type <= 6)).map(m => {
      if (m.type >= 4 && m.type <= 6) return { ...m, type: Math.abs(side) < 0.5 ? 4 : side > 0 ? 6 : 5, begin_shape_index: endA, end_shape_index: endA };
      return { ...m, end_shape_index: Math.min(m.end_shape_index, endA) };
    });
    legB.maneuvers = legB.maneuvers.filter(m => m.begin_shape_index === 0 || (m.begin_shape_index >= firstB && bIdx(m.begin_shape_index) > 0))
      .map(m => (m.begin_shape_index === 0 ? { ...m, end_shape_index: Math.max(0, Math.min(nB.length - 1, bIdx(m.end_shape_index))) }
        : { ...m, begin_shape_index: bIdx(m.begin_shape_index), end_shape_index: Math.max(bIdx(m.begin_shape_index), bIdx(m.end_shape_index)) }));
    // De afslag die je bij de stop echt maakt, gezien vanaf de aankomst: de richting erheen tegen die na de stop
    // (van 5 tot 40 m: een schuine oversteek telt dan niet als de richting), na de laatste afslag binnen 50 m na de stop (een grote kruising over). Die afslag zelf is dan deze (anders zeg je
    // "daarna linksaf" en vlak erna nog "rechtsaf", vanuit een vertrek bij de stop gezien)
    const cB = along(nB), soon = legB.maneuvers.filter(m => m.begin_shape_index > 0 && cB[m.begin_shape_index] < 50
      && !(m.type >= 4 && m.type <= 6) && m.type !== 26 && m.type !== 27 && m.type !== 28 && m.type !== 29);
    const from = cP + (soon.length ? cB[soon.at(-1).begin_shape_index] + 5 : 0);
    const inb = bearing(shapeAt(merged, cm, cP - 20), P), out = (x, y) => norm(bearing(shapeAt(merged, cm, from + x), shapeAt(merged, cm, from + y)) - inb);
    // Over 5 tot 40 m, en ook 20 tot 60 m (eerst schuin een groot kruispunt over): de grootste van de twee, als
    // die dezelfde kant op wijzen
    const n1 = out(5, 40), n2 = out(20, 60), net = Math.sign(n1) === Math.sign(n2) && Math.abs(n2) > Math.abs(n1) ? n2 : n1;
    const big = Math.abs(net), right = net > 0;
    if (big >= SILLY_MAX) soon.forEach(m => { m.quiet = true; });
    if (big >= SILLY_MAX) {
      const dep = legB.maneuvers[0] || {};
      legB.maneuvers.splice(1, 0, { type: big < KEEP_MAX ? (right ? 23 : 24) : big > 150 ? (right ? 11 : 14) : (right ? 10 : 15),
        begin_shape_index: 0, end_shape_index: 0, length: 0, time: 0, instruction: '', afterStop: true, ...(dep.street_names && { street_names: dep.street_names }) });
    }
    if (legA.walk) legA.walk = legA.walk.filter(([a]) => a < Math.min(q + 1, keepA)).map(([a, z]) => [a, Math.min(z, endA)]);
    if (legB.walk) legB.walk = legB.walk.map(([a, z]) => [Math.max(0, bIdx(a)), Math.min(nB.length - 1, bIdx(z))]).filter(([a, z]) => z > a);
    legA.shape = encodePolyline6(nA);
    legB.shape = encodePolyline6(nB);
  }
}

// Alle etappes achter elkaar; per etappe het eindpunt op de route en de reistijd
function navFromTrip(trip, mode, legStops) {
  if (mode !== 'auto') trimSpurs(trip, legStops);
  const shape = [], maneuvers = [], legs = [];
  trip.legs.forEach((leg, k) => {
    const pts = decodePolyline6(leg.shape);
    const off = shape.length ? shape.length - 1 : 0;
    shape.push(...(shape.length ? pts.slice(1) : pts));
    for (const m of leg.maneuvers) maneuvers.push({ ...m, was: m.type, begin_shape_index: m.begin_shape_index + off, end_shape_index: m.end_shape_index + off, leg: k });
    legs.push({ endIdx: shape.length - 1, time: leg.summary.time });
  });
  const cum = [0];
  for (let i = 1; i < shape.length; i++) cum.push(cum[i - 1] + dist(shape[i - 1], shape[i]));
  // Een bestemming of tussenstop ligt nooit midden op de weg, maar links of rechts ervan: zegt de routedienst
  // geen kant (de speld ligt vlak bij of op de weg), dan de kant waar de speld van de laatste 15 m ligt. Loopt de
  // route tot op de speld (het stukje naar de deur), dan de kant van de weg daarvoor (40 tot 15 m ervoor)
  for (const m of maneuvers) {
    const pin = m.type === 4 && legStops && legStops[m.leg];
    if (!pin || pin.lon == null) continue;
    const at = cum[m.begin_shape_index], P = [+pin.lon, +pin.lat], on = (x, y) => sideOf(P, shapeAt(shape, cum, at - x), shapeAt(shape, cum, at - y));
    if (at < 20) continue;
    const near = on(15, 0), side = Math.abs(near) >= 0.5 ? near : at > 45 ? on(40, 15) : 0;
    if (Math.abs(side) >= 0.5) m.type = side > 0 ? 6 : 5;
  }
  let begin = 0;
  for (const l of legs) { l.begin = begin; l.end = cum[l.endIdx]; begin = l.end; }
  const nav = { shape, cum, maneuvers, legs, legStops, total: cum[cum.length - 1], time: trip.summary.time, mode,
    idx: 0, along: 0, off: 0, arrivedAt: 0, legIdx: 0 };
  // Meteen bij het begin naar de overkant (zie meteenOver): halverwege de straat
  if (trip.legs[0].over) nav.over = cum[1] / 2;
  // De ruwe route van de dienst, niet opgeslagen (zie legAlternates)
  Object.defineProperty(nav, 'trip', { value: trip, enumerable: false });
  return nav;
}

function shapeAt(shape, cum, at) {
  at = Math.max(0, Math.min(cum[cum.length - 1], at));
  // Binair zoeken: dit wordt per route duizenden keren gevraagd (bochten meten), lineair werd dat traag
  let lo = 1, hi = cum.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < at) lo = mid + 1; else hi = mid; }
  const i = Math.max(1, Math.min(lo, cum.length - 1));
  const a = shape[i - 1], b = shape[i], f = cum[i] > cum[i - 1] ? (at - cum[i - 1]) / (cum[i] - cum[i - 1]) : 0;
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

// Hoeken (graden): tot SILLY_MAX is het geen afslag, tot KEEP_MAX aanhouden. WIDE_MIN: vanaf hier is "ga verder" een bocht
const SILLY_MAX = 25, KEEP_MAX = 55, WIDE_MIN = 30;
const TURN_RIGHT = new Set([9, 10, 23]), TURN_LEFT = new Set([15, 16, 24]);

// Van de route afgeraakt: opnieuw vanaf je positie, langs de stops die nog komen
async function reroute() {
  const n = state.nav;
  // Langs een wandelpad: geen andere weg zoeken, het pad blijft de route
  if (!n || n.trail || state.routing || !state.fix) return;
  let later = null;
  state.routing = true;
  state.lastRouteAt = Date.now();
  // Steeds weer van de route af (drie keer binnen anderhalve minuut): je volgt hem niet, bijvoorbeeld in de trein.
  // Dan zwijgt de stem en zoeken we maar eens per minuut stil een nieuwe route, tot je er een een minuut volgt
  const now = Date.now();
  state.reroutes = [...(state.reroutes || []).filter(x => now - x < 90e3), now];
  if (!state.lost && state.reroutes.length >= 3) {
    state.lost = { at: now };
    toast('Je volgt de route niet (zit je in de trein?). De stem wacht tot je weer op de route bent.', 6000);
  }
  if (!state.lost) {
    toast('Nieuwe route…', 2000);
    // Als melding: de eerste aanwijzing van de nieuwe route komt erachteraan, in plaats van hem af te breken
    if (voice.on) voicePlay(['herberekenen'], true);
  }
  try {
    // Langs de punten van de gekozen andere weg die nog voor je liggen
    const ahead = n.legIdx === 0 ? (n.via || []).filter(v => v.at > (n.along || 0) + 300) : [];
    const pts = [hereNow(), ...ahead, ...n.legStops.slice(n.legIdx)];
    // Met de auto dezelfde keuze als in het overzicht: ook de varianten die de afstand meewegen, en dan de
    // voorkeur (snel én zuinig). Alleen de gewone route van de routedienst ging vanuit Landsmeer naar de
    // Linnaeusstraat weer over Zeeburgereiland (15,7 km) in plaats van door de IJtunnel (12,3 km, even snel).
    let nav;
    if (n.mode === 'auto') {
      const tries = [null, ...SHORT].map(o => fetchRoutes(pts, 0, 'auto', o).catch(() => []));
      const list = distinctRoutes((await Promise.all(tries)).flat());
      if (!list.length) throw new Error('geen route');
      nav = preferred(list, r => r.time);
    } else if (n.mooi) {
      // De mooie route gekozen: meteen verder langs de vastgezette punten (zoals bij elke gekozen route), en
      // tegelijk een nieuwe mooie route vanaf hier vragen (zie mooiRoute). Die neemt het over als hij binnen
      // 15 seconden komt en je nog op deze route rijdt (zie swapMooi); de volgende keer weer mooi
      const plain = [hereNow(), ...n.legStops.slice(n.legIdx)];
      const line = mooiOk(plain, n.mode) ? mooiLine(plain, n.mode).catch(() => null) : null;
      const all = await fetchRoutes(pts, 0, n.mode, n.mode === 'bicycle' ? null : n.opts);
      [nav] = all;
      if (line) later = mooiRoute(plain, line, all, n.mode).catch(() => []);
    } else [nav] = await fetchRoutes(pts, 0, n.mode, n.mode === 'bicycle' ? null : n.opts);
    if (state.nav !== n) return;
    if (ahead.length) withVia(nav, ahead);
    if (n.mooi) nav.mooi = true;
    nav.jams = n.jams;
    nav.ride = n.ride;
    nav.past = [...(n.past || []), ...n.shape.slice(0, n.idx + 1)];
    // De stem meteen weer aan het woord, zonder eerst 8 m te rijden (zie voiceGo)
    nav.goNow = true;
    state.nav = nav;
    shownLeg = -1;
    if (DEMO) demo.along = 0;
    setRouteLine(nav.shape);
    updateNav([state.fix.lon, state.fix.lat]);
    if (later) swapMooi(nav, later);
  } catch (e) {
    // Mislukt (geen internet, routedienst bezet): na 8 seconden opnieuw bij de volgende afwijkende positie
  } finally {
    state.routing = false;
  }
}
// De nieuwe mooie route na herberekenen (zie reroute): alleen als je nog op de tussenroute rijdt en hij
// binnen 15 seconden komt. Geen tweede "herberekenen" in de stem.
async function swapMooi(nav, later) {
  const t0 = Date.now();
  const [m] = await later;
  if (!m || state.nav !== nav || state.routing || Date.now() - t0 > 15000 || !state.fix) return;
  m.mooi = true;
  m.jams = nav.jams;
  m.ride = nav.ride;
  m.past = [...(nav.past || []), ...nav.shape.slice(0, nav.idx + 1)];
  m.voiceGo = true;
  m.stil = true;
  state.nav = m;
  shownLeg = -1;
  if (DEMO) demo.along = 0;
  setRouteLine(m.shape);
  updateNav([state.fix.lon, state.fix.lat]);
}

// stay: de kaart blijft waar hij is (en wordt plat), in plaats van terug naar je positie
function stopRoute(stay = false) {
  state.nav = null;
  voiceStop();
  voice.muted = false;
  $('voicemute').hidden = true;
  $('voicebad').hidden = true;
  syncWake();
  $('injam').hidden = true;
  hideJamToast();
  drawNavJams();
  state.navStart = null;
  drawRouteEnds();
  state.dest = null;
  clearConcept(stay);
  drawNavZone();
  setRouteLine([]);
  setMode('idle');
  renderBar();
}

// ---------- Conceptroute: vanaf een ander vertrekpunt, alleen bekijken ----------
// Het punt dichtbij van een pad (Start) is geen gewone tussenstop: met het eigen icoon
let conceptNear = null;
function drawConcept() {
  drawNavZone();
  if (conceptNear) { conceptNear.remove(); conceptNear = null; }
  const src = map.getSource('concept');
  if (!src) return;
  const c = state.concept;
  if (!c) { src.setData(EMPTY_FC); return; }
  const shape = c.nav.shape;
  const ends = stopPoints([shape[0], ...c.nav.legs.map(l => shape[l.endIdx])]);
  const k = c.stops.findIndex(st => st && st.near);
  const feats = ends.features.filter((f, i) => k <= 0 || i !== k);
  src.setData({ type: 'FeatureCollection', features: [lineFeature(shape), ...feats] });
  if (k > 0) {
    const el = document.createElement('div');
    el.className = 'cnear';
    el.innerHTML = '<i class="ti ti-map-pin-down" aria-hidden="true"></i>';
    conceptNear = new maplibregl.Marker({ element: el }).setLngLat(shape[c.nav.legs[k - 1].endIdx]).addTo(map);
  }
}

function clearConcept(stay = false) {
  if (!state.concept) return;
  state.concept = null;
  drawConcept();
  if (!stay) { follow(); return; }
  map.easeTo({ pitch: 0, bearing: 0, duration: 500 });
}

// De kaart gaat naar het vertrekpunt
function showConcept(c) {
  state.nav = null;
  drawRouteEnds();
  setRouteLine([]);
  state.concept = c;
  state.dest = c.stops[c.stops.length - 1];
  drawConcept();
  stopFollowing();
  if (!(c.view > 0)) conceptView();
  $('eta').textContent = fmtClock(new Date(Date.now() + c.nav.time * 1000));
  $('remain-time').textContent = fmtDuration(c.nav.time);
  $('remain-dist').textContent = fmtDist(c.nav.total);
  setMode('concept');
  // Een pad (Start): meteen bij het kaartje van het punt dichtbij
  if (c.view > 0) {
    legView = c.view;
    const p = tourPoint(c.nav, c.view);
    map.easeTo({ center: p, zoom: STOP_ZOOM, bearing: stopBearing(c.nav, c.view), pitch: camPitch(), offset: [0, 0],
      padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: farJump(p) ? 0 : 800 });
  }
  // Een kaartje voor het vertrek en een per stop, net als tijdens het navigeren (ook zonder tussenstops)
  shownLeg = -1;
  renderLegs(c.nav, c.nav.legs[0].time, c.nav.time, c.nav.total);
  renderBar();
}

// Postcode weglaten, ook buitenlandse: een los adresdeel met cijfers en zonder
// kleine letters ("3022 CA", "75001", "SW1A 1AA", "D02 X285").
// "Heemraadssingel, 3022 CA, Rotterdam" -> "Heemraadssingel, Rotterdam"
function withoutPostcode(name) {
  return name.split(',').map(p => p.trim())
    .filter((p, i) => !(i > 0 && p.length <= 10 && /\d/.test(p) && !/[a-z]/.test(p)))
    .join(', ');
}

function setMode(mode) {
  const nav = mode === 'nav' || mode === 'concept';
  $('instr').hidden = mode !== 'nav';
  $('bottom-nav').hidden = !nav;
  // Live navigatie: de knop onderbreekt de route (pauze-icoon); bij een conceptroute wijzig je hem (potlood)
  document.body.classList.toggle('livenav', mode === 'nav');
  syncLand();
  $('edit').setAttribute('aria-label', mode === 'nav' ? 'Navigatie stoppen' : 'Bestemming wijzigen');
  $('bottom-next').hidden = true;
  $('bottom-prev').hidden = true;
  legView = null;
  $('destlbl').textContent = nav && state.dest ? withoutPostcode(state.dest.name) : '';
  $('destlbl').classList.remove('legs');
  $('bottom-idle').hidden = nav;
  if (nav) peek(false);
  syncCar();
  syncCompass();
  renderBar();
}

// ---------- Etappe-kaartjes ----------
// Rechts piept het volgende kaartje, links (als je terug kunt) het vorige. Bij de tussenstop
// schuift het volgende erin en gaat het oude naar links. Lichtgrijs: de tijd van de etappe.
let shownLeg = -1, legSlide = null;
function legTitle(n, k) {
  const s = (n.legStops && n.legStops[k]) || state.dest || { name: '' };
  return (k < n.legs.length - 1 ? 'Tussenstop · ' : 'Bestemming · ') + withoutPostcode(s.name);
}
function fillCard(card, n, k, legSec, totalSec, totalM, title, extra = 0) {
  // Naam afkappen, de tijd tot de stop blijft altijd zichtbaar
  const lbl = card.querySelector('.destlbl');
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = title || legTitle(n, k);
  lbl.replaceChildren(t);
  lbl.classList.toggle('legs', n.legs.length > 1);
  // Niet bij de laatste etappe: daar staat de tijd al groot in het kaartje (Rik, 28 dec)
  if (k < n.legs.length - 1 && !title) {
    const sp = document.createElement('span');
    sp.className = 'leg';
    sp.textContent = ' · ' + fmtDuration(legSec);
    lbl.appendChild(sp);
  }
  // Vertraging door files: in de aankomsttijd, met in rood hoeveel minuten dat scheelt
  const eta = card.querySelector('.eta');
  eta.textContent = fmtClock(new Date(Date.now() + (totalSec + extra) * 1000));
  if (extra >= 60) {
    const late = document.createElement('span');
    late.className = 'late';
    late.textContent = '+' + Math.round(extra / 60);
    eta.appendChild(late);
  }
  card.querySelector('.min').textContent = fmtDuration(totalSec + extra);
  card.querySelector('.mid .lbl').textContent = fmtDist(totalM);
}

// De kaartjes: eerst het live kaartje (tijdens navigeren volgt de kaart jou, bij een
// gestippelde route staat hij op het vertrekpunt), daarna één kaartje per stop die nog komt.
// Swipen gaat stop voor stop en de kaart gaat mee naar die stop.
const legNav = () => state.nav || (state.concept && state.concept.nav);
const viewCount = n => n.legs.length - n.legIdx;  // aantal stop-kaartjes na het live kaartje

// Kaartje v: 0 = live (tijd naar de eerstvolgende stop, totale reistijd),
// v >= 1 = stop: lichtgrijs de etappe zelf, groot de aankomst bij die stop
function fillView(card, n, v) {
  const c = n.cur, J = jamsOf(n), here = n.along || 0;
  // Gestippelde route: het eerste kaartje is het vertrekpunt, waar de kaart dan staat
  if (!v && state.concept && !state.nav) {
    fillCard(card, n, 0, 0, c.totalSec, c.totalM, 'Vertrek · ' + withoutPostcode(shortName(state.concept.stops[0])), jamSec(J, 0, Infinity));
    return;
  }
  if (!v) { fillCard(card, n, n.legIdx, c.legSec, c.totalSec, c.totalM, undefined, jamSec(J, here, Infinity)); return; }
  const j = n.legIdx + v - 1;
  const until = c.legSec + n.legs.slice(n.legIdx + 1, j + 1).reduce((t, l) => t + l.time, 0);
  fillCard(card, n, j, j === n.legIdx ? c.legSec : n.legs[j].time, until, Math.max(0, n.legs[j].end - here), undefined, jamSec(J, here, n.legs[j].end));
}

function renderCards() {
  const n = legNav();
  if (!n || !n.legs.length || !n.cur) return;
  const v = legView || 0, next = $('bottom-next'), prev = $('bottom-prev');
  fillView($('bottom-nav'), n, v);
  next.hidden = v >= viewCount(n);
  if (!next.hidden) fillView(next, n, v + 1);
  // Links piept het vorige kaartje; op het live kaartje niet (die stop is al geweest)
  prev.hidden = v === 0;
  if (!prev.hidden) fillView(prev, n, v - 1);
}

function renderLegs(n, legSec, totalSec, totalM) {
  n.cur = { legSec, totalSec, totalM };
  const k = n.legIdx, next = $('bottom-next');
  // Stop bereikt terwijl je andere kaartjes bekeek: die schuiven één op
  if (legView !== null && n.seenIdx !== undefined && k > n.seenIdx) legView = legView - (k - n.seenIdx) > 0 ? legView - (k - n.seenIdx) : null;
  n.seenIdx = k;
  if (legView === null && shownLeg >= 0 && k > shownLeg && !legSlide && !next.hidden) {
    // Het volgende kaartje staat al klaar: inschuiven, daarna wordt het weer het hoofdkaartje
    legSlide = setTimeout(() => {
      endSlide();
      shownLeg = -1;
      if (state.fix && state.nav) updateNav([state.fix.lon, state.fix.lat]);
    }, 480);
    document.body.classList.add('legslide');
    return;
  }
  if (legSlide) return;
  shownLeg = k;
  renderCards();
}

const legCards = () => ['bottom-prev', 'bottom-nav', 'bottom-next'].map($);

// Na het schuiven: kaartjes zonder animatie terug op hun plek, met de nieuwe inhoud
function endSlide() {
  const cards = legCards();
  cards.forEach(c => c.classList.add('noanim'));
  document.body.classList.remove('legslide', 'legback');
  renderCards();
  void cards[1].offsetWidth;
  cards.forEach(c => c.classList.remove('noanim'));
  legSlide = null;
}

// Waar de kaart staat bij een gestippelde route: op het vertrekpunt, laag in beeld, met de eerste stop
// recht boven (de richting van het lijnstuk naar die stop)
const lowOffset = () => [0, Math.round(map.getContainer().clientHeight * 0.2)];
function conceptView() {
  const n = state.concept.nav, a = n.shape[0];
  map.easeTo({ center: a, bearing: stopBearing(n, 0), zoom: STOP_ZOOM, pitch: camPitch(), offset: lowOffset(),
    padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: farJump(a) ? 0 : 800 });
}

// Swipen: naar het volgende (dir 1) of vorige (-1) kaartje; de kaart gaat mee naar die stop.
// Terug op het live kaartje volgt de kaart jou weer (of staat hij op het vertrekpunt).
function slideLeg(dir) {
  const n = legNav();
  legCards().forEach(c => { c.style.transform = ''; });
  if (!n || legSlide) return;
  const v = (legView || 0) + dir;
  if (v < 0 || v > viewCount(n)) return;
  legView = v || null;
  legTourId++;
  document.body.classList.add(dir > 0 ? 'legslide' : 'legback');
  legSlide = setTimeout(endSlide, 480);
  stopFollowing();
  // Vooruit naar v: uitzoomen met de vorige stop onderin en v bovenin. Terug naar v (achteruit lopen):
  // uitzoomen met v onderin en de stop waar je stond bovenin. Dan inzoomen op v.
  const lo = dir > 0 ? v - 1 : v;
  legTour(n, v, lo, lo + 1);
}

const STOP_ZOOM = 14.5;
let legTourId = 0;
map.on('dragstart', () => { legTourId++; });
// Reliëf uit zolang er een vlucht loopt; pas weer aan als de laatste klaar is
let toursFlying = 0, terrainPaused = false;
function pauseTerrain() {
  toursFlying++;
  if (map.getTerrain()) {
    map.setTerrain(null);
    if (map.getLayer('hillshade')) map.setLayoutProperty('hillshade', 'visibility', 'none');
    terrainPaused = true;
  }
  return () => {
    if (--toursFlying > 0 || !terrainPaused) return;
    terrainPaused = false;
    if (mapKind !== 'terrain' || !map.getSource('dem') || map.getTerrain()) return;
    map.setTerrain({ source: 'dem', exaggeration: 1.2 });
    if (map.getLayer('hillshade')) map.setLayoutProperty('hillshade', 'visibility', 'visible');
  };
}
// Wacht tot de kaart klaar is met bewegen en laden (maximaal ms)
const mapSettled = ms => new Promise(res => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); map.off('idle', done); res(); }
  map.once('moveend', () => map.once('idle', done));
});
// Camera die de punten zo groot mogelijk in beeld zet bij deze kompasrichting
// (cameraForBounds past een recht kader om de punten, dat bij een gedraaide kaart te ruim is)
function fitRotated(pts, bearing, pad, maxZoom) {
  const W = map.getContainer().clientWidth, H = map.getContainer().clientHeight;
  const a = rad(bearing), cs = Math.cos(a), sn = Math.sin(a);
  const m = pts.map(q => maplibregl.MercatorCoordinate.fromLngLat(q));
  // Naar schermrichting gedraaid (x rechts, y omlaag)
  const r = m.map(q => [q.x * cs + q.y * sn, -q.x * sn + q.y * cs]);
  const xs = r.map(q => q[0]), ys = r.map(q => q[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const w = W - pad.left - pad.right, hh = H - pad.top - pad.bottom;
  if (w <= 0 || hh <= 0) return null;
  const scale = Math.min(w / Math.max(x1 - x0, 1e-9), hh / Math.max(y1 - y0, 1e-9));
  const zoom = Math.min(maxZoom, Math.log2(scale / 512));
  const world = 512 * 2 ** zoom;
  // Midden van het kader komt midden in de vrije ruimte; het kaartmidden ligt daar iets naast
  const sx = (x0 + x1) / 2 - ((pad.left - pad.right) / 2) / world;
  const sy = (y0 + y1) / 2 - ((pad.top - pad.bottom) / 2) / world;
  const c = new maplibregl.MercatorCoordinate(sx * cs - sy * sn, sx * sn + sy * cs).toLngLat();
  return { center: c, zoom };
}

// Uitzoomen (en draaien) naar cam terwijl punt `anchor` in beeld blijft: het schuift in een rechte lijn
// over het scherm naar zijn eindplek, in plaats van eerst weg te schieten (zoals bij easeTo met een ver midden).
function zoomOutKeeping(anchor, cam, ms, id) {
  return new Promise(res => {
    const MC = maplibregl.MercatorCoordinate;
    const el = map.getContainer(), W = el.clientWidth, H = el.clientHeight;
    const A = MC.fromLngLat(anchor), C0 = MC.fromLngLat(map.getCenter()), C1 = MC.fromLngLat(cam.center);
    const z0 = map.getZoom(), z1 = cam.zoom, p0 = map.getPitch(), b0 = map.getBearing();
    const db = ((cam.bearing - b0 + 540) % 360) - 180;
    const q = map.project(anchor);
    const o0 = [q.x - W / 2, q.y - H / 2];
    // Schermafstand van het punt tot het midden bij bearing b en wereldgrootte w, en terug
    const toScreen = (dx, dy, b, w) => { const a = rad(b); return [(dx * Math.cos(a) + dy * Math.sin(a)) * w, (-dx * Math.sin(a) + dy * Math.cos(a)) * w]; };
    const toWorld = (ox, oy, b, w) => { const a = rad(b); return [(ox * Math.cos(a) - oy * Math.sin(a)) / w, (ox * Math.sin(a) + oy * Math.cos(a)) / w]; };
    const o1 = toScreen(A.x - C1.x, A.y - C1.y, cam.bearing, 512 * 2 ** z1);
    // Verschil tussen de vlakke berekening en het echte beginbeeld (kanteling, padding): loopt weg naar 0
    const w0 = 512 * 2 ** z0, f0 = toWorld(o0[0], o0[1], b0, w0);
    const err = [C0.x - (A.x - f0[0]), C0.y - (A.y - f0[1])];
    const t0 = performance.now();
    const step = () => {
      if (id !== legTourId) { res(); return; }
      const t = Math.min(1, (performance.now() - t0) / ms), e = t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
      const z = z0 + (z1 - z0) * e, w = 512 * 2 ** z, b = b0 + db * e;
      const f = toWorld(o0[0] + (o1[0] - o0[0]) * e, o0[1] + (o1[1] - o0[1]) * e, b, w);
      const c = new MC(A.x - f[0] + err[0] * (1 - e), A.y - f[1] + err[1] * (1 - e));
      map.jumpTo({ center: c.toLngLat(), zoom: z, bearing: b, pitch: p0 * (1 - e), padding: { top: 0, bottom: 0, left: 0, right: 0 } });
      if (t < 1) requestAnimationFrame(step); else res();
    };
    step();
  });
}
// De punten van de kaartjes: 0 = vertrek (of waar je nu bent), daarna de stops
function tourPoint(n, v) {
  if (v > 0) return n.shape[n.legs[n.legIdx + v - 1].endIdx];
  return state.nav && state.fix ? [state.fix.lon, state.fix.lat] : n.shape[0];
}
// Richting van het lijnstuk van punt v-1 naar v
const segBearing = (n, v) => bearing(tourPoint(n, v - 1), tourPoint(n, v));
// Kompas bij punt v: het midden tussen het lijnstuk ervoor en erna. Op het vertrekpunt de richting
// naar de eerste stop, op de bestemming die van het laatste lijnstuk.
function stopBearing(n, v) {
  const last = viewCount(n);
  if (!last) return map.getBearing();
  if (v <= 0) return segBearing(n, 1);
  if (v >= last) return segBearing(n, last);
  const a = rad(segBearing(n, v)), b = rad(segBearing(n, v + 1));
  return Math.atan2(Math.sin(a) + Math.sin(b), Math.cos(a) + Math.cos(b)) * 180 / Math.PI;
}

// Bladeren naar kaartje v: eerst uitzoomen en draaien tot punt lo onderin en punt lo+1 bovenin
// staat (het punt waar je stond blijft steeds in beeld), dan een duikvlucht naar v met een draai
// naar het midden van de lijnstukken daar. Lange stukken krijgen meer tijd, en het 3D-reliëf staat
// tijdens de vlucht even uit zodat de kaart niet schokt. Opnieuw swipen of zelf de kaart pakken breekt het af.
async function legTour(n, v, lo, hi) {
  const id = ++legTourId;
  const p = tourPoint(n, v);
  const here = map.getCenter().toArray();
  const a = lo ? n.legs[n.legIdx + lo - 1].endIdx : 0, z = n.legs[n.legIdx + hi - 1].endIdx;
  const pts = [...n.shape.slice(a, z + 1), tourPoint(n, lo), tourPoint(n, hi), here];
  const km = Math.max(...pts.map(q => dist(q, p))) / 1000;
  const long = km > 15;
  const restore = long ? pauseTerrain() : () => {};
  const bear = segBearing(n, hi);
  const h = map.getContainer().clientHeight, top = $('bottom-nav').getBoundingClientRect().top;
  const pad = landOn() ? { top: 40, bottom: 40, left: 40, right: 40 } : { top: 90, bottom: Math.max(50, h - top + 40), left: 50, right: 50 };
  const fit = fitRotated(pts, bear, pad, STOP_ZOOM - 0.5);
  if (fit) {
    // Uitzoomen: langer naarmate het stuk langer is
    const out = Math.min(2800, 1300 + km * 10);
    await zoomOutKeeping(here, { ...fit, bearing: bear }, out, id);
    // Meteen door naar de duikvlucht, zonder te blijven hangen
    if (id !== legTourId) { restore(); return; }
  }
  // Duikvlucht naar het punt; het vertrekpunt komt laag in beeld te staan, net als bij het begin.
  // Navigeer je, dan landt het eerste kaartje precies in het beeld van het meevolgen (op jou).
  const home = !v && state.nav;
  const cam = home
    ? { center: p, zoom: state.zoom, bearing: camBearing(), pitch: camPitch(), padding: camPadding() }
    : { center: p, zoom: STOP_ZOOM, bearing: stopBearing(n, v), pitch: camPitch(), offset: v ? [0, 0] : lowOffset() };
  // Grote draaiingen krijgen meer tijd
  const turn = Math.abs(((cam.bearing - map.getBearing() + 540) % 360) - 180);
  map.flyTo({ ...cam, curve: 1.3, duration: Math.min(5000, 2000 + km * 18 + turn * 10), essential: true });
  await mapSettled(long ? 4500 : 2500);
  restore();
  // Daarna volgt de kaart je weer
  if (home && id === legTourId && legView === null) follow();
}

// Vinger op het kaartje: het schuift mee; ver genoeg en het volgende of vorige kaartje komt
{
  const card = $('bottom-nav');
  let x0 = null, y0 = 0, dragging = false;
  card.addEventListener('pointerdown', e => {
    const n = legNav();
    if (!n || !n.legs.length || legSlide) return;
    x0 = e.clientX; y0 = e.clientY; dragging = false;
  });
  card.addEventListener('pointermove', e => {
    if (x0 === null) return;
    const dx = e.clientX - x0;
    if (!dragging && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(e.clientY - y0)) {
      dragging = true;
      card.setPointerCapture(e.pointerId);
      legCards().forEach(c => c.classList.add('dragging'));
    }
    if (!dragging) return;
    // Aan de rand (geen kaartje meer) schuift hij maar een beetje; de buren schuiven mee
    const n = legNav(), v = legView || 0;
    const edge = dx < 0 ? v >= viewCount(n) : v <= 0;
    const d = edge ? dx * 0.25 : dx;
    const [prev, main, next] = legCards();
    main.style.transform = `translateX(${d}px)`;
    next.style.transform = `translateX(calc(100% + 6px + ${d}px))`;
    prev.style.transform = `translateX(calc(-100% - 6px + ${d}px))`;
  });
  const end = e => {
    if (x0 === null) return;
    const dx = e.clientX - x0;
    x0 = null;
    if (!dragging) return;
    dragging = false;
    legCards().forEach(c => c.classList.remove('dragging'));
    card.dataset.swiped = '1';
    setTimeout(() => { delete card.dataset.swiped; }, 50);
    if (Math.abs(dx) > 60) slideLeg(dx < 0 ? 1 : -1);
    else legCards().forEach(c => { c.style.transform = ''; });
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', end);
  // Een swipe is geen tik op het potlood
  card.addEventListener('click', e => { if (card.dataset.swiped) { e.stopPropagation(); e.preventDefault(); } }, true);
}

// Valhalla-manoeuvretypes -> korte Nederlandse tekst en icoon
const SKIP_TYPES = new Set([0, 1, 2, 3, 27]);
// Rotonde-icoon met de pijl naar de echte afslag: ring, toerit van onderen, tegen de klok in rond
// tot de afslag (0° = rechtdoor, 90° = rechts, -90° = links, 135° = scherp rechts terug).
// Keren (rond de 180°): toerit iets rechts van het midden, de weg terug recht naar beneden links ervan.
function rbtSvg(a) {
  const c = [12, 12.5], r = 5.5, rad = x => x * Math.PI / 180, f = v => v.toFixed(2);
  const ring = `<circle cx="${c[0]}" cy="${c[1]}" r="${r}" stroke-width="1.4" stroke-opacity=".45"/>`;
  const svg = d => '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">'
    + ring + `<path stroke-width="2.2" d="${d}"/></svg>`;
  if (Math.abs(a) > 155) {
    const dx = 3, y = c[1] + Math.sqrt(r * r - dx * dx), xi = c[0] + dx, xo = c[0] - dx, end = 22.5;
    return svg(`M${xi} 23.5V${f(y)} A${r} ${r} 0 1 0 ${xo} ${f(y)} V${end} M${xo - 2.6} ${end - 2.6} L${xo} ${end} L${xo + 2.6} ${end - 2.6}`);
  }
  a = Math.max(-150, Math.min(150, a));
  const at = (d, k) => [c[0] + d * Math.sin(rad(k)), c[1] - d * Math.cos(rad(k))].map(f).join(' ');
  const tip = at(r + 5.5, a);
  const p = [c[0] + (r + 5.5) * Math.sin(rad(a)), c[1] - (r + 5.5) * Math.cos(rad(a))];
  const head = k => [p[0] - 3.2 * Math.sin(rad(a + k)), p[1] + 3.2 * Math.cos(rad(a + k))].map(f).join(' ');
  return svg(`M12 23.5V${c[1] + r} A${r} ${r} 0 ${a < 0 ? 1 : 0} 0 ${at(r, a)} L${tip} M${head(40)} L${tip} L${head(-40)}`);
}
// Hoek van de afslag op de rotonde: uit de route (richting erin en eruit), anders uit het nummer
function rbtAngle(n, m) {
  const b = m.begin_shape_index, sh = n && n.shape;
  const out = sh && n.maneuvers[n.maneuvers.indexOf(m) + 1];
  if (sh && b > 0 && out && out.begin_shape_index < sh.length - 1) {
    const e = out.begin_shape_index;
    // Een stukje verder kijken, zodat een bochtje bij de uitgang niet telt
    let k = e + 1;
    while (k < sh.length - 1 && dist(sh[e], sh[k]) < 25) k++;
    let d = bearing(sh[e], sh[k]) - bearing(sh[b - 1], sh[b]);
    d = ((d % 360) + 540) % 360 - 180;
    return d;
  }
  if (m.demoAngle != null) return m.demoAngle;
  return [90, 0, -90, 180][Math.min(4, m.roundabout_exit_count || 2) - 1];
}
function setInstrIcon(icon, rbt = null) {
  const el = $('instr-icon');
  if (rbt != null) { el.className = 'rbtic'; el.innerHTML = rbtSvg(rbt); return; }
  el.className = 'ti ' + icon;
  el.textContent = '';
}
function maneuverInfo(m) {
  const t = m.type;
  const table = {
    4: ['bestemming', 'ti-flag'], 5: ['bestemming rechts', 'ti-flag'], 6: ['bestemming links', 'ti-flag'],
    7: ['rechtdoor', 'ti-arrow-up'], 8: ['rechtdoor', 'ti-arrow-up'], 22: ['rechtdoor', 'ti-arrow-up'], 17: ['rechtdoor', 'ti-arrow-up'],
    9: ['houd rechts', 'ti-arrow-up-right'], 10: ['rechtsaf', 'ti-arrow-right'], 11: ['scherp rechtsaf', 'ti-arrow-right'],
    12: ['omkeren', 'ti-arrow-back-up'], 13: ['omkeren', 'ti-arrow-back-up'],
    14: ['scherp linksaf', 'ti-arrow-left'], 15: ['linksaf', 'ti-arrow-left'], 16: ['houd links', 'ti-arrow-up-left'],
    18: ['oprit rechts', 'ti-arrow-ramp-right'], 19: ['oprit links', 'ti-arrow-ramp-left'],
    20: ['afrit rechts', 'ti-arrow-ramp-right'], 21: ['afrit links', 'ti-arrow-ramp-left'],
    23: ['houd rechts', 'ti-arrow-up-right'], 24: ['houd links', 'ti-arrow-up-left'],
    25: ['invoegen', 'ti-arrow-merge'], 37: ['invoegen', 'ti-arrow-merge'], 38: ['invoegen', 'ti-arrow-merge'],
    28: ['veerpont', 'ti-ship'], 29: ['veerpont verlaten', 'ti-ship'],
  };
  if (t === 26) {
    const n = m.roundabout_exit_count;
    return { verb: n ? `rotonde, ${n}e afslag` : 'rotonde', icon: 'ti-roundabout-right' };
  }
  const [verb, icon] = table[t] || ['rechtdoor', 'ti-arrow-up'];
  // Flauw afslaan: de schuine pijl
  if (m.slight && (t === 10 || t === 15)) return { verb, icon: t === 10 ? 'ti-arrow-up-right' : 'ti-arrow-up-left' };
  return { verb, icon };
}

// Onder de instructie staat altijd iets (Rik, 25 dec): de richting van het bord, anders de naam van de straat of weg. De
// wegnummers komen als bordje naast de afstand, ook als je op dezelfde weg blijft
const TOWARD = / (?:richting|toward|Richtung|vers|en dirección a|verso|em direção a) (.+?)\.?$/;
// Een tankstation is geen richting (Rik, 2 jan: "richting TotalEnergies, geen idee wat dat is"): op de borden in de kaart staat soms het
// merk, los of met de weg erachter ("Shell A12 De Andel"). Alleen dan: plaatsen als Shell Beach of Corbeil-Essonnes blijven staan
const PUMP = /^(?:total(?: ?energies)?|esso|shell|bp|texaco|q8|aral|agip|eni|repsol|cepsa|tamoil|lukoil|omv|tinq|tango|gulf|avia|circle k|jet|argos)(?: (?:express|easy|access|station|tankstation|[a-z]{1,2} ?\d.*))?$/i;
const notPump = x => !PUMP.test(x.trim());
function towardOf(m) {
  let l = ((m.sign && m.sign.exit_toward_elements) || []).map(e => e.text);
  // Soms staat de richting alleen in de zin ("… te blijven richting Rotterdam-Centrum.")
  const s = !l.length && m.sign && (m.instruction || '').match(TOWARD);
  if (s) l = s[1].split('/').map(x => x.trim()).filter(x => x && !refOf(x));
  return l.filter(notPump).slice(0, 2).join(', ');
}
function streetOf(m) {
  for (const l of [m.street_names, m.begin_street_names, ((m.sign && m.sign.exit_branch_elements) || []).map(e => e.text)]) {
    const t = [...new Set(l || [])].filter(n => !refOf(n) && !/^Rijksweg\b/i.test(n) && notPump(n)).slice(0, 2).join(' / ');
    if (t) return t;
  }
  return '';
}
// Auto, nog ver van de volgende actie (Rik, 28 dec: 80 km lang alleen "rechts, Esso"): een pijl rechtdoor, de richting van de borden
// en de weg waar je op blijft. De richting is die van het laatste bord waar je langs kwam, aangevuld met de steden die aan je weg liggen.
// Geen naam: het wegnummer, anders de straat
const STAY_FROM = 5000, STAY_TYPES = new Set([7, 8, 17, 22, 23, 24, 25, 37, 38]);
const towardAll = m => {
  const l = ((m.sign && m.sign.exit_toward_elements) || []).map(e => e.text);
  const s = !l.length && m.sign && (m.instruction || '').match(TOWARD);
  return (s ? s[1].split('/').map(x => x.trim()).filter(x => x && !refOf(x)) : l).filter(notPump);
};
const stayPlaces = new Map();
const stayKey = name => name.replace(/[-\s](centre|centrum|zentrum|centro|center)$/i, '');
const placeKey = name => stayKey(name).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// De steden langs de weg die voor je ligt, uit de kaart (Rik, 2 jan: 80 km voor Antwerpen stond er "Breda, Haven"). De borden langs een
// doorgaande weg kent de routedienst niet, alleen die bij een splitsing. Echte borden noemen de volgende stad en een grotere verderop
const CITY_Z = 8, CITY_AHEAD = 300000, CITY_NEAR = 10000, CITY_RANK = 12;
const cityTiles = new Map();
function cityTile(key) {
  const t = { places: [] };
  cityTiles.set(key, t);
  const [x, y] = key.split('/').map(Number);
  poiTileTpl().then(tpl => mapFetch(tileUrl(tpl, CITY_Z, x, y))).then(res => { if (!res.ok) throw new Error(res.status); return res.arrayBuffer(); })
    .then(b => { t.places = decodePois(b, x, y, CITY_Z).places.filter(p => p.cls === 'city' || p.cls === 'town'); t.ok = true; })
    .catch(() => setTimeout(() => cityTiles.delete(key), 60000));
  return t;
}
// Alle steden uit die tegels met hoe ver ze van de route liggen (d) en waar langs de route (at)
function routeCities(n) {
  if (n.mode !== 'auto') return [];
  if (n.cityAt == null || Math.abs(n.along - n.cityAt) > 20000) {
    n.cityAt = n.along;
    n.cityKeys = n.cityKeys || new Set();
    for (let x = n.along; x <= Math.min(n.total, n.along + CITY_AHEAD); x += 5000) n.cityKeys.add(tileAt(...shapeAt(n.shape, n.cum, x), CITY_Z).join('/'));
  }
  const tiles = [...n.cityKeys].map(k => cityTiles.get(k) || cityTile(k)), ready = tiles.filter(t => t.ok).length;
  if (n.cities && n.cityReady === ready) return n.cities;
  n.cityReady = ready;
  const pts = [];
  for (let x = 0; x <= n.total; x += 1000) pts.push([x, shapeAt(n.shape, n.cum, x)]);
  return n.cities = tiles.flatMap(t => t.places).map(p => {
    let d = Infinity, at = 0;
    for (const [x, c] of pts) { const q = dist(c, [p.lon, p.lat]); if (q < d) { d = q; at = x; } }
    const two = p.own.split(' - '), text = two.length > 1 ? two.find(x => p.alias[0] === x && LANG === 'nl') || two[0] : p.latin || p.own;
    return { text, d, at, rank: p.cls === 'city' ? p.rank : 99, keys: new Set([p.own, ...two, p.name, ...p.alias].map(placeKey)) };
  }).sort((a, b) => a.at - b.at);
}
// De eerstvolgende stad en de eerste grotere daarna
function citiesAhead(n, from) {
  const l = routeCities(n).filter(c => c.rank <= CITY_RANK && c.d < CITY_NEAR && c.at > from + 3000);
  const far = l.slice(1).find(c => c.rank < l[0].rank) || l[1];
  return [l[0], far].filter(Boolean);
}
// Een naam op een bord: is het een plaats (niet "Haven"), en ligt hij nog voor je? Eerst de kaart, anders een keer de zoekdienst
function signPlace(n, name) {
  const key = placeKey(name), own = [name, ...name.split(/[()]/)].map(placeKey).filter(Boolean); // ook "Rijsel (Lille)"
  const hit = routeCities(n).filter(c => own.some(k => c.keys.has(k))).sort((a, b) => a.d - b.d)[0];
  if (hit) return hit;
  if (!stayPlaces.has(key)) {
    stayPlaces.set(key, null);
    const f = state.fix;
    // Mislukt: pas na een minuut nog eens, niet bij elke nieuwe positie
    if (f && navigator.onLine) photonGet(PHOTON, [['q', stayKey(name)], ['lat', f.lat.toFixed(1)], ['lon', f.lon.toFixed(1)], ['limit', '3'],
      ['osm_tag', 'place:city'], ['osm_tag', 'place:town']])
      .then(l => { const x = l.find(x => placeKey(x.properties.name || '') === key && dist(x.geometry.coordinates, [f.lon, f.lat]) < 800000); if (x) stayPlaces.set(key, x.geometry.coordinates); })
      .catch(() => setTimeout(() => stayPlaces.delete(key), 60000));
    else stayPlaces.delete(key);
  }
  const p = stayPlaces.get(key);
  if (!p) return null;
  n.stayAt = n.stayAt || {};
  if (n.stayAt[key] == null) {
    let best = Infinity;
    n.shape.forEach((c, i) => { const d = dist(c, p); if (d < best) { best = d; n.stayAt[key] = n.cum[i]; } });
  }
  return { at: n.stayAt[key], keys: new Set([key]) };
}
function stayInfo(n) {
  const list = n.maneuvers, now = list.findLastIndex(m => n.cum[m.begin_shape_index] <= n.along + 1), cur = list[now];
  if (!cur) return null;
  const names = cur.street_names || cur.begin_street_names || [], refs = roadParts(names);
  // Het laatste bord waar je langs kwam. Het volgende bord hoort hier niet: dat kan nog 80 km weg zijn
  let sign = [], far = false;
  for (let k = now; k >= 0; k--) {
    const l = towardAll(list[k]);
    if (l.length) { far = n.along - n.cum[list[k].begin_shape_index] > 10000; sign = l; break; }
    // Verder terug alleen zolang je de weg bleef volgen
    if (!STAY_TYPES.has(list[k].type)) break;
  }
  // Voorop de naam die het vaakst op de borden van je route staat: naar Lyon niet eerst "Clermont-Ferrand"
  if (sign.length > 1) {
    if (!n.signs) { n.signs = {}; for (const m of list) for (const x of new Set(towardAll(m).map(stayKey))) n.signs[x] = (n.signs[x] || 0) + 1; }
    const often = x => n.signs[stayKey(x)] || 0;
    sign = [...sign].sort((a, b) => often(b) - often(a));
  }
  const places = [], keys = new Set(), add = (text, c) => { if (places.length < 2 && ![...c.keys].some(k => keys.has(k))) { places.push(text); c.keys.forEach(k => keys.add(k)); } };
  for (const x of sign) { const c = signPlace(n, x); if (c && !(far && c.at < n.along - 2000)) add(x, c); }
  for (const c of citiesAhead(n, n.along)) add(c.text, c);
  // Kaart nog niet binnen (geen bereik): het bord zoals het is, maar niet verder dan 10 km erna
  const text = places.join(', ') || (!far && sign.slice(0, 2).join(', ')) || (refs[0] && refs[0].text) || streetOf(cur);
  return text ? { text, refs, cur } : null;
}
// Eén keer "houd rechtdoor aan", als de vorige actie achter je ligt en er niets anders klinkt
function voiceStay(n, next, cur) {
  if (!voice.on || !voice.bufs || n.stayFor === next || state.lost) return;
  if (n.along - n.cum[cur.begin_shape_index] < Math.max(150, navV() * 6)) return;
  if (voice.ac && voice.playing.length && voice.endAt > voice.ac.currentTime) return;
  n.stayFor = next;
  // Vlak na de start of na herberekenen is er niets geweest om op te volgen
  if (cur.type > 3) voicePlay(['rechtdoor-aanhouden']);
}
function maneuverSub(m) {
  const list = (state.nav && state.nav.maneuvers) || [], i = list.indexOf(m);
  // Een rotonde: de weg waar je hem op verlaat, niet de naam van het plein
  const off = m.type === 26 && i >= 0 ? list.slice(i + 1).find(x => x.type === 27 || !SKIP_TYPES.has(x.type)) : null, to = off && off.type === 27 ? off : m;
  let names = to.street_names || to.begin_street_names || [];
  // Rotonde zonder straatnaam: de naam staat alleen in de zin ("… 2e afslag naar Talmalaan.")
  let said = '';
  if (m.type === 26 && !(to !== m && names.length)) {
    const x = (m.instruction || '').match(/ naar (.+?)\.?$/);
    if (x) { const l = x[1].split('/').map(y => y.trim()).filter(Boolean); said = l.filter(y => !refOf(y)).slice(0, 2).join(' / '); if (!names.length) names = l; }
  }
  const branch = ((to.sign && to.sign.exit_branch_elements) || []).map(e => e.text);
  const exitNo = m.sign && m.sign.exit_number_elements && m.sign.exit_number_elements[0];
  const exit = exitNo ? { cls: 'x', text: exitNo.text, left: m.type === 21 || m.type === 19 } : null;
  // De weg waar je nu op rijdt alleen weglaten als je eraf gaat: er komt een andere van dezelfde soort voor in de plaats
  // (van de A1 de A27 op), of je neemt een afrit naar een andere weg
  const all = roadParts([...names, ...branch], i >= 0 ? turnCC(state.nav, m) : roadCC), here = (roadKey || '').split('|');
  const refs = all.filter(r => !here.includes(r.text) || !all.some(x => (exit || x.rank === r.rank) && !here.includes(x.text)));
  let text = towardOf(to) || (to !== m ? streetOf(to) : '') || said || streetOf(m);
  // Een pad zonder naam, of een weg met alleen een nummer: waar je daarna naartoe gaat. Een straat of je stop alleen als die er vlak
  // na komt (Rik, 2 jan: "over 3,7 km links, TotalEnergies", terwijl dat zijn stop over 40 minuten was). Anders het nummer zelf
  const soon = x => state.nav.cum[x.begin_shape_index] - state.nav.cum[m.begin_shape_index] < 2000;
  for (let k = i + 1; !text && i >= 0 && k < list.length; k++) {
    if (list[k].type >= 4 && list[k].type <= 6) {
      if (!soon(list[k])) break;
      const stop = state.nav.legStops && state.nav.legStops[list[k].leg]; text = (stop && stop.name) || ''; break; }
    // Ook een bord verderop alleen als het er vlak na komt; anders de steden langs de weg die je dan op gaat
    if (!soon(list[k])) break;
    text = towardOf(list[k]) || streetOf(list[k]);
  }
  if (!text && i >= 0 && all.length) text = citiesAhead(state.nav, state.nav.cum[m.begin_shape_index]).map(c => c.text).join(', ');
  const cross = ((m.sign && m.sign.exit_name_elements) || []).map(e => e.text)[0], { verb } = maneuverInfo(m);
  return { refs, text: text || all.map(r => r.text).join(' / ') || cross || verb[0].toUpperCase() + verb.slice(1), exit };
}

// Standaard korte instructies (pijl en afstand); 'Meer tekst' in het menu geeft de hele zin
let simpleNav = true;
try { simpleNav = localStorage.getItem('moreText') !== '1'; } catch (e) { /* geen opslag */ }
function syncSimple() {
  $('simplemenu').setAttribute('aria-checked', String(!simpleNav));
  $('instr').classList.toggle('simple', simpleNav);
}
$('simplemenu').addEventListener('click', e => {
  e.stopPropagation();
  simpleNav = !simpleNav;
  try { localStorage.setItem('moreText', simpleNav ? '0' : '1'); } catch (e2) { /* geen opslag */ }
  syncSimple();
  // Menu open laten: je ziet de schakelaar omgaan en kunt verder
  fitMapMenu();
  if (state.nav && state.fix) updateNav([state.fix.lon, state.fix.lat]);
});
syncSimple();

// Groot: waar je heen gaat (richting, straat of bestemming). Past het niet, dan eerst kleiner, dan alleen de eerste
// naam, en als het echt niet anders kan over twee regels (Rik, 25 dec: "draai het om")
function setInstrTitle(text) {
  const el = $('instr-title'), key = text + '|' + el.clientWidth;
  if (el.dataset.key === key && el.firstChild) return;
  const t = document.createElement('span'), first = text.split(/, | \/ /)[0];
  el.replaceChildren(t);
  for (const [txt, cls] of [[text, ''], [text, 'tight'], [first, ''], [first, 'tight'], [first, 'small'], [first, 'mini'], [first, 'small wrap']]) {
    el.className = 'instr-title ' + cls;
    t.textContent = txt;
    if (t.scrollWidth <= el.clientWidth) break;
  }
  el.dataset.key = key;
}
// Onder het icoon de afstand. Onder de titel, links uitgelijnd: de zin van 'Meer tekst', het afritnummer, de afslag van de
// rotonde en de wegnummers (Rik, 28 dec). De afstand eerst zetten: die bepaalt hoe breed de titel mag zijn
function setInstrSub(text, badges = []) {
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = text;
  $('instr-sub').replaceChildren(t, ...badges.map(p => {
    if (p.cls !== 'rbt') return refSpan(p);
    const b = document.createElement('span');
    b.className = 'rbt';
    b.setAttribute('aria-label', `${p.text}e afslag`);
    b.textContent = p.text;
    return b;
  }));
}

// Rijstroken om voor te sorteren (Rik, 26 dec), alleen met de auto: onder in de kaart één pijl per rijstrook, wit waar je
// moet rijden, grijs de rest. Op snelle wegen vanaf 2 km ervoor; in de stad pas vanaf 400 m, anders hoort de rij bij een kruising
// die nog komt. De routedienst geeft per strook de richtingen als optelsom; 'active' is de beste strook, 'valid' kan ook.
// Weet hij niet welke strook goed is, dan leiden we het af (zie lanesGood); kan dat niet zeker, dan geen rij
const LANES_FAST = 2000, LANES_TOWN = 400, LANES_KMH = 70;
const LANE_DIRS = [[2, 0], [16, -45], [32, 45], [8, -90], [64, 90], [4, -135], [128, 135], [512, -45], [1024, 45]];
function laneSvg(l) {
  const good = l.active || l.valid || 0, f = x => +x.toFixed(1);
  const path = (d, on) => `<path d="${d}"${on ? '' : ' class="no"'}/>`;
  // De pijl begint links in het vakje als hij naar rechts wijst en andersom, dan staat hij in het midden
  const dirs = LANE_DIRS.filter(([bit]) => l.directions & bit), has = s => dirs.some(([, deg]) => deg * s > 0);
  const x0 = 12 - 3.5 * (has(1) - has(-1));
  // Naast een pijl rechtdoor buigt hij lager af, anders lopen de punten door elkaar
  const low = l.directions & 2 ? 4 : 0;
  const arms = dirs.map(([bit, deg]) => {
    const a = rad(deg), y0 = { 0: 22, 45: 13, 90: 10, 135: 6 }[Math.abs(deg)] + (deg && low), len = deg ? 9.5 : 19;
    const x = x0 + Math.sin(a) * len, y = y0 - Math.cos(a) * len;
    const barb = t => `${f(x - Math.sin(a + t) * 5)} ${f(y + Math.cos(a + t) * 5)}`;
    return [`M${x0} 22${deg ? 'V' + y0 : ''}L${f(x)} ${f(y)}M${barb(0.75)}L${f(x)} ${f(y)}L${barb(-0.75)}`, good & bit];
  });
  // Keren
  if (l.directions & 256) arms.push(['M16 22V9a4 4 0 0 0-8 0v8M4 13l4 4 4-4', good & 256]);
  // Geen pijl op de weg: alleen een streep
  if (!arms.length) arms.push(['M12 22V4', good]);
  // De goede richting bovenop
  arms.sort((a, b) => !!a[1] - !!b[1]);
  return `<svg viewBox="0 0 24 24">${arms.map(([d, on]) => path(d, on)).join('')}</svg>`;
}
// Bij een splitsing met stroken zonder pijl of met een invoegpijl kiest de routedienst geen goede strook (A2 bij Maarssen, A4 bij
// Den Haag). Staan alle stroken met een pijl naar rechts samen aan de rechterkant, dan is het toch zeker: die zijn voor rechts
// aanhouden en de afrit, de rest voor links aanhouden. Nagemeten op 30 routes: waar de dienst het wel wist, 147 van de 147 gelijk.
// Zonder pijlen op de kaart: zie laneFill
const LANE_RIGHT = 32 | 64 | 128;
function lanesGood(m) {
  const all = m.lanes;
  if (!all || all.some(l => l.active || l.valid) || ![18, 20, 23, 24].includes(m.type)) return all;
  const k = all.findIndex(l => l.directions & LANE_RIGHT);
  if (k < 1 || all.some((l, i) => (i < k ? l.directions & LANE_RIGHT : !l.directions || l.directions & ~LANE_RIGHT))) return all;
  // Linksaf naast rechtdoor, of twee soorten rechtsaf: een gewoon kruispunt, daar is het niet zeker
  const mixed = (part, bits) => part.some(l => l.directions & bits) && !part.every(l => l.directions === part[0].directions);
  if (mixed(all.slice(0, k), 4 | 8 | 16) || mixed(all.slice(k), LANE_RIGHT)) return all;
  // Een invoegpijl wijst naar rechts en verwart naast "houd links aan": die strook wordt een streep
  return all.map((l, i) => {
    const directions = l.directions & 1024 ? 1 : l.directions;
    return { ...l, directions, ...((i >= k) === (m.type !== 24) && { active: directions || 1 }) };
  });
}
// Geen pijlen op de kaart (in Frankrijk de helft van de afslagen op de snelweg): dan uit het aantal stroken van de weg ervoor (N),
// je eigen tak (M) en de andere tak (K). Samen precies N: dan is de verdeling zeker. Samen meer: een strook gaat beide kanten op of
// komt er pas bij; dan alleen de stroken wit die niet naar de andere tak gaan. Bij een afrit is de rechterstrook altijd goed. Anders
// geen rij. Nagemeten op 44 routes: van de 192 die bekend zijn geen enkele fout (28 dec). Alleen op snelwegen en autowegen, en pas
// kort voor je er bent: hooguit twee kleine vragen per splitsing
const LANES_ASK = 8000;
function laneCount(N, M, K, type) {
  const exit = type === 18 || type === 20;
  if (!(N >= 2) || !(M >= 1)) return 0;
  if (K >= 1 && M + K === N) return M;
  if (K >= 1 && M + K > N && N - K >= 1) return N - K;
  return exit ? 1 : 0;
}
async function laneFill(n, m) {
  const ask = (path, body) => fetch(`${VALHALLA}/${path}`, { method: 'POST', signal: AbortSignal.timeout && AbortSignal.timeout(12000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(x => { if (!x.ok) throw new Error(x.status); return x.json(); });
  const at = m.begin_shape_index, c = n.cum;
  let a = at, b = at;
  while (a > 0 && c[at] - c[a] < 500) a--;
  while (b < n.shape.length - 1 && c[b] - c[at] < 500) b++;
  const { edges } = await ask('trace_attributes', { encoded_polyline: encodePolyline6(n.shape.slice(a, b + 1)), shape_match: 'walk_or_snap', costing: 'auto',
    filters: { attributes: ['edge.lane_count', 'edge.way_id', 'edge.begin_shape_index', 'edge.road_class', 'node.intersecting_edge.begin_heading', 'node.intersecting_edge.driveability'], action: 'include' } });
  // De dienst telt soms een punt verder door afronden
  const i = [0, 1, -1].map(o => edges.findIndex(e => e.begin_shape_index === at - a + o)).find(x => x > 0) || 0, before = edges[i - 1];
  if (i < 1 || !['motorway', 'trunk'].includes(before.road_class)) return;
  const N = before.lane_count, M = edges[i].lane_count;
  const off = ((before.end_node && before.end_node.intersecting_edges) || []).filter(x => ['forward', 'both'].includes(x.driveability));
  let K = 0;
  if (off.length === 1) {
    // Een punt 30 m op de andere tak
    const [lon, lat] = n.shape[at], h = rad(off[0].begin_heading);
    const [hit] = await ask('locate', { locations: [{ lat: lat + Math.cos(h) * 30 / 110540, lon: lon + Math.sin(h) * 30 / (111320 * Math.cos(rad(lat))), radius: 15 }], costing: 'auto', verbose: true });
    const own = new Set(edges.map(e => e.way_id));
    const other = ((hit && hit.edges) || []).filter(e => !own.has(e.edge_info.way_id)).sort((x, y) => x.distance - y.distance)[0];
    K = other ? other.edge.lane_count : 0;
  }
  const good = laneCount(N, M, K, m.type), left = m.type === 24;
  if (!good) return;
  // Van je eigen kant af geteld: eerst de goede stroken, dan die waar het niet zeker is (een streep), dan de andere kant op
  const rest = K && M + K > N ? Math.max(good, Math.min(N, M)) : good;
  const lanes = Array.from({ length: N }, (_, k) => {
    const mine = left ? 2 : 32, theirs = left ? 32 : 2;
    return k < good ? { directions: mine, active: mine } : { directions: k < rest ? 1 : theirs };
  });
  m.lanes = left ? lanes : lanes.reverse();
}
function setLanes(n, m, d) {
  if (n && n.mode === 'auto' && m && !(m.laneAsk > Date.now()) && d < LANES_ASK && [18, 20, 23, 24].includes(m.type) && !(lanesGood(m) || []).some(l => l.active || l.valid) && navigator.onLine) {
    m.laneAsk = Infinity;
    // Storing of geen bereik: na 15 seconden nog eens, hooguit drie keer
    laneFill(n, m).catch(() => { m.laneTry = (m.laneTry || 0) + 1; if (m.laneTry < 3) m.laneAsk = Date.now() + 15000; });
  }
  let lanes = n && n.mode === 'auto' && m && lanesGood(m);
  if (lanes) {
    const prev = n.maneuvers[n.maneuvers.indexOf(m) - 1];
    // Snelle weg: een afrit, een limiet van 80 of meer waar je nu rijdt, of een vlot stuk ervoor. Alleen dat laatste was te weinig:
    // met de oprit erbij leek de A10 vlak voor de A2 een stadsweg
    if (m.type === 20 || m.type === 21 || state.limit >= 80 || (prev && prev.length / prev.time * 3600 >= LANES_KMH)) m.laneFast = true;
    if (lanes.length < 2 || d > (m.laneFast ? LANES_FAST : LANES_TOWN) || !lanes.some(l => l.active || l.valid)) lanes = null;
  }
  const el = $('lanes'), key = lanes ? JSON.stringify(lanes) : '';
  el.hidden = !lanes;
  $('instr').classList.toggle('withlanes', !!lanes);
  if (!lanes || el.dataset.key === key) return;
  el.dataset.key = key;
  el.innerHTML = lanes.map(laneSvg).join('');
}

// ---------- Spraak: vaste, vooraf ingesproken zinnen (map stem/), aan te zetten in het menu ----------
// Alleen de hoofdzin, nooit straatnamen. "Over 300 meter" + "sla linksaf" worden aan elkaar geplakt.
const VOICE_CLIPS = ['over-100m', 'over-200m', 'over-300m', 'over-500m', 'over-800m', 'over-1km', 'over-1500m', 'over-2km',
  'linksaf', 'rechtsaf', 'flauw-linksaf', 'flauw-rechtsaf', 'scherp-linksaf', 'scherp-rechtsaf', 'rechtdoor',
  'links-aanhouden', 'rechts-aanhouden', 'rechtdoor-aanhouden', 'afrit-links', 'afrit-rechts', 'oprit-links', 'oprit-rechts',
  'invoegen', 'keer-om', 'rotonde-1', 'rotonde-2', 'rotonde-3', 'rotonde-4', 'rotonde-5',
  'bestemming', 'bestemming-links', 'bestemming-rechts', 'je-bestemming', 'daarna', 'veerpont', 'herberekenen',
  'tussenstop', 'tussenstop-links', 'tussenstop-rechts', 'veerpont-verlaten', 'rotonde-6',
  'betaald-parkeren', 'parkeren-starten', 'parkeren-stoppen',
  'file-verderop', 'file', 'stilstand', 'file-einde', 'afsluiting',
  'gladheid', 'onweer', 'hagel', 'windstoten', 'zware-regen', 'sneeuw', 'mist', 'te-hard', 'gps-weg', 'gps-terug', 'goede-weg', 'verderop',
  'oversteken', 'voetgangersweg', 'volg-rechts', 'volg-links', 'knik',
  'kort-linksaf', 'kort-rechtsaf', 'kort-flauw-linksaf', 'kort-flauw-rechtsaf', 'kort-scherp-linksaf', 'kort-scherp-rechtsaf', 'kort-rechtdoor',
  'park-in', 'park-uit', 'brug', 'kort-park-in', 'kort-park-uit', 'kort-brug'];
// Ontbreekt zo'n zin bij een stem, dan klinkt de oude zin (Roos en Adam hebben alles). Oversteken: een grote weg recht over.
// Volg de weg naar rechts: een bocht waar je niet kunt afslaan. Knik in de weg: even links en meteen rechts, maar je gaat
// gewoon rechtdoor
const VOICE_STANDIN = { oversteken: ['rechtdoor', 'rechtdoor'], 'goede-weg': ['rechtdoor-aanhouden'], voetgangersweg: ['invoegen'],
  'volg-rechts': ['rechts-aanhouden'], 'volg-links': ['links-aanhouden'], knik: ['rechtdoor'],
  'park-in': ['rechtdoor'], 'park-uit': ['rechtdoor'], brug: ['rechtdoor'] };
const VOICE_DIST = [[2000, 'over-2km'], [1500, 'over-1500m'], [1000, 'over-1km'], [800, 'over-800m'], [500, 'over-500m'],
  [300, 'over-300m'], [200, 'over-200m'], [100, 'over-100m']];
// Zelfde woorden als op het scherm (flauw rechtsaf heet daar "houd rechts", in de stem "houd rechts aan"). "Ga verder" (alleen een andere
// straatnaam) wordt niet uitgesproken.
// 4: de bestemming zonder kant, alleen vooraf ("Over 100 meter, je bestemming"); bij aankomst zie updateNav
const VOICE_TYPE = { 4: 'je-bestemming', 5: 'bestemming-rechts', 6: 'bestemming-links', 9: 'rechts-aanhouden', 10: 'rechtsaf',
  11: 'scherp-rechtsaf', 12: 'keer-om', 13: 'keer-om', 14: 'scherp-linksaf', 15: 'linksaf', 16: 'links-aanhouden',
  17: 'rechtdoor-aanhouden', 18: 'oprit-rechts', 19: 'oprit-links', 20: 'afrit-rechts', 21: 'afrit-links',
  22: 'rechtdoor-aanhouden', 23: 'rechts-aanhouden', 24: 'links-aanhouden', 25: 'invoegen', 37: 'invoegen', 38: 'invoegen',
  28: 'veerpont', 29: 'veerpont-verlaten' };
const voice = { on: false, muted: false, revealT: 0, ac: null, bufs: null, loading: null, playing: [], endAt: 0, msgEnd: 0, said: new WeakMap(),
  parkFor: null, wxFor: null, overSince: 0, fastAt: 0, gpsLost: false, visibleAt: Date.now() };
try { voice.on = localStorage.getItem('voice') === '1'; } catch (e) { /* geen opslag */ }
// Roos en sinds 23 dec de nieuwe Adam (Raymond van Narakeet), allebei met alle zinnen. Een nieuwe stem: map in stem/ en hier
// erbij. Van Javier, Darius en Victoria staan de oude opnames nog in stem/, maar daar ontbreken zinnen
const VOICES = [['roos', 'Roos'], ['adam', 'Adam']];
voice.name = 'roos';
try { const v = localStorage.getItem('voiceName'); if (VOICES.some(x => x[0] === v)) voice.name = v; } catch (e) { /* geen opslag */ }
// Geluid mag pas na een tik van jezelf (iOS): de klankkast bij een tik aanmaken en wekken
function voiceWake() {
  if (!voice.on) return; // spraak uit: helemaal geen geluid aanmaken
  try {
    if (!voice.ac) voice.ac = new (window.AudioContext || window.webkitAudioContext)();
    if (voice.ac.state !== 'running') voice.ac.resume().catch(() => {});
  } catch (e) { /* geen geluid */ }
}
// Bij het starten van een route (een tik van jezelf): een verse klankkast. iOS laat een oude na het scherm op
// slot, een oproep of de app op de achtergrond soms op "running" staan terwijl er niks meer uit komt: de stem
// deed het dan alleen bij de eerste route na het openen. De ingeladen zinnen blijven bruikbaar.
// Los geluid (zie voiceLoose) alvast vrijgeven, binnen een tik: een geluidje dat met een tik begon, mag later ook
// zonder tik spelen. Zo heeft de stem een reserve na het scherm op slot, zonder "Tik op het scherm" (19 dec). Eerst
// alleen bij de duim; dan had je die reserve meestal niet.
const SILENT_WAV = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQIAAAAAAA==';
function voiceElReady() {
  if (voice.el) return;
  voice.el = new Audio();
  voice.el.setAttribute('playsinline', '');
  voice.el.src = SILENT_WAV;
  // Muziek even zachter in plaats van stil (zie voiceDuck)
  voiceDuck(true);
  voice.el.play().catch(() => {}).finally(() => voiceDuck(false));
}
function voiceFresh() {
  if (!voice.on) { beepReady(); return; }
  voiceElReady();
  voiceStop();
  try {
    if (voice.ac) voice.ac.close().catch(() => {});
    voice.ac = new (window.AudioContext || window.webkitAudioContext)();
    // Een stil geluidje binnen de tik: daarmee mag hij spelen
    const s = voice.ac.createBufferSource();
    s.buffer = voice.ac.createBuffer(1, 1, 22050);
    s.connect(voice.ac.destination);
    s.start(0);
    if (voice.ac.state !== 'running') voice.ac.resume().catch(() => {});
  } catch (e) { /* geen geluid */ }
  voice.endAt = 0;
  voice.msgEnd = 0;
  voice.freshAt = Date.now();
}
// Andere geluiden (muziek) zachter tijdens een zin. Pas een tel na de laatste zin weer gewoon: niet bij elke zin heen
// en weer schakelen, daar kan iOS het geluid bij kwijtraken
let duckT = 0;
function voiceDuck(on) {
  clearTimeout(duckT);
  if (vtest.mic) return; // de microfoon staat open (zie vlisten)
  if (on) audioMode('transient'); else duckT = setTimeout(() => audioMode(AUDIO_REST), 1200);
}
// Komt er nog geluid uit de klankkast? iOS zegt soms "running" terwijl zijn klok stilstaat
const pause = ms => new Promise(r => setTimeout(r, ms));
async function voiceAlive(ac, ms = 250) {
  const t0 = ac.currentTime;
  await pause(ms);
  return ac.state === 'running' && ac.currentTime - t0 > ms / 4000;
}
// Dezelfde klankkast wekken: even pauze en weer aan. Dat mag zonder tik, want hij is al met een tik begonnen. Een
// nieuwe kast maken mag op de iPhone alleen bij een tik (die bleef anders op "suspended" staan)
async function voiceRevive(ac) {
  const max = (p, ms) => Promise.race([Promise.resolve(p).catch(() => {}), pause(ms)]);
  try {
    if (ac.state === 'running') await max(ac.suspend(), 400);
    await max(ac.resume(), 800);
  } catch (e) { return false; }
  return voiceAlive(ac);
}
// Los geluid, buiten de klankkast om, voor als die niet te wekken is: de zin als één geluidsbestandje
function voiceWav(keys) {
  const bufs = keys.map(k => voice.bufs && voice.bufs.get(k)).filter(Boolean);
  if (!bufs.length) return null;
  const rate = bufs[0].sampleRate, gap = Math.round(rate * 0.05), len = bufs.reduce((n, b) => n + b.length + gap, 0);
  const v = new DataView(new ArrayBuffer(44 + len * 2)), str = (at, x) => [...x].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + len * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, len * 2, true);
  let o = 44;
  for (const b of bufs) { for (const x of b.getChannelData(0)) { v.setInt16(o, Math.max(-1, Math.min(1, x)) * 32767, true); o += 2; } o += gap * 2; }
  return new Blob([v.buffer], { type: 'audio/wav' });
}
async function voiceLoose(keys) {
  const wav = voiceWav(keys), el = voice.el;
  if (!wav || !el) return false;
  if (voice.elUrl) URL.revokeObjectURL(voice.elUrl);
  el.src = voice.elUrl = URL.createObjectURL(wav);
  try { return await Promise.race([el.play().then(() => true, () => false), pause(1500).then(() => false)]); } catch (e) { return false; }
}
// Kort na het begin van elke zin: hoor je hem echt? Zo niet: de klankkast wekken (de zin gaat dan vanzelf verder),
// anders los geluid. Pas als dat ook niet lukt vragen we om een tik; daarna hoor je de zin alsnog (zie touchend)
function voiceCheck(keys) {
  const ac = voice.ac, t0 = ac.currentTime, said = vtest.said.at(-1), id = voice.checkId = (voice.checkId || 0) + 1;
  const mine = () => voice.ac === ac && voice.checkId === id && document.visibilityState === 'visible' && !vtest.mic;
  setTimeout(async () => {
    if (!mine()) return;
    const was = ac.state, log = x => { if (said) said.audio = x; };
    if (was === 'running' && ac.currentTime - t0 > 0.15) { log('ok'); voice.dead = null; return; }
    log(`dood (${was})`);
    if (await voiceRevive(ac)) { log(`gewekt (${was})`); voice.dead = null; return; }
    if (!mine()) return;
    voiceStop();
    voiceDuck(true);
    const loose = await voiceLoose(keys);
    voiceDuck(false);
    voice.stale = true; // bij de eerstvolgende tik een verse klankkast
    if (loose) { log(`los geluid (${was})`); return; }
    voice.dead = { keys, t: Date.now() };
    if (state.nav) toast('Tik op het scherm voor de stem', 8000);
  }, 700);
}
// Tijdens een rit elke 10 seconden kijken of de klankkast nog loopt, zodat hij al gewekt is voor de volgende aanwijzing
function voicePulse() {
  const ac = voice.ac, now = Date.now();
  if (!voice.on || !ac || vtest.mic || voice.waking || document.visibilityState !== 'visible' || now - (voice.pulseAt || 0) < 10000) return;
  voice.pulseAt = now;
  if (voice.playing.length) return;
  voice.waking = true;
  voiceAlive(ac).then(async ok => {
    if (!ok && voice.ac === ac && !voice.playing.length && !vtest.mic) { const r = await voiceRevive(ac); (vtest.woke = vtest.woke || []).push({ t: Date.now(), ok: r }); if (vtest.woke.length > 20) vtest.woke.shift(); }
  }).finally(() => { voice.waking = false; });
}
function voiceLoad() {
  if (voice.bufs || voice.loading || !voice.ac) return voice.loading;
  const name = voice.name, dir = name === 'javier' ? 'stem/' : `stem/${name}/`;
  // Een zin die (nog) niet is ingesproken (bijv. goede-weg) blijft gewoon stil: niet ophalen of omzetten,
  // anders meldt de browser een fout
  // Omzetten met een eigen, losse klankkast die nooit dicht gaat: Start maakt een verse klankkast (zie voiceFresh)
  // en sloot daarmee de kast waarin nog werd omgezet. De zinnen die nog niet klaar waren bleven dan stil, tot
  // de app opnieuw werd geladen (bijvoorbeeld door een taal te kiezen). Een omgezette zin speelt in elke kast.
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  try { if (!voice.dec && OAC) voice.dec = new OAC(1, 1, 44100); } catch (e) { /* dan de gewone kast */ }
  const dec = voice.dec || voice.ac;
  const decode = b => new Promise((ok, no) => { const pr = dec.decodeAudioData(b, ok, no); if (pr && pr.catch) pr.catch(no); });
  const p = voice.loading = Promise.all(VOICE_CLIPS.map(k => fetch(`${dir}${k}.m4a`).then(r => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('geen ' + k))))
    .then(decode).then(buf => [k, buf], () => [k, null])))
    // Intussen een andere stem gekozen: deze laten vallen
    .then(list => { if (voice.loading === p) voice.bufs = new Map(list.filter(x => x[1])); })
    .catch(() => { if (voice.loading === p) voice.loading = null; });
  return p;
}
function voiceStop() {
  voice.playing.forEach(s => { try { s.stop(); } catch (e) { /* al klaar */ } });
  voice.playing = [];
  // Muziek weer op gewone sterkte (onended zet dit niet terug na een onderbroken zin)
  voiceDuck(false);
}
// "Sla" en "ga" alleen op het moment zelf (Rik, 22 dec): na "verderop", "over 300 meter" en "daarna" alleen "linksaf" of "rechtdoor"
function voiceShort(keys, has) {
  return keys.map((k, i) => (keys.slice(0, i).some(x => /^over-|^verderop$|^daarna$/.test(x)) && VOICE_CLIPS.includes('kort-' + k) && has('kort-' + k) ? 'kort-' + k : k));
}
// Zinnen achter elkaar, met een heel kort pauzetje. Een nieuwe instructie onderbreekt een vorige
// instructie; een melding (queue) wacht tot de vorige zin klaar is, en een instructie wacht op een melding.
// soon: een aankondiging, die mag wachten tot je klaar bent met inspreken
function voicePlay(keys, queue = false, soon = false) {
  if (!voice.on || voice.muted || !voice.ac) return;
  // Je spreekt net een melding in: een aanwijzing die niet kan wachten klinkt er doorheen, de opname loopt door (23 dec: hij werd
  // na 1,6 seconde afgebroken). De rest wacht tot je klaar bent
  if (vtest.mic) {
if (soon || ['rechtdoor', 'goede-weg', 'oversteken', 'knik', 'brug', 'park-in', 'park-uit', 'over-100m'].includes(keys[0]) || (queue && !String(keys[0]).startsWith('tussenstop'))) {
      // Niet kwijt (hij telt al als gezegd): na het inspreken alsnog, als hij dan nog klopt (22 dec, zie voiceHeld)
      const n = state.nav;
      if (n && keys[0] !== 'goede-weg') vtest.held = { keys, n, at: n.along, next: voiceAhead(n) };
      return;
    }
    vtest.mic.longer();
  }
  // Stemmen nog niet (goed) geladen, bijvoorbeeld zonder internet bij het openen: opnieuw proberen
  if (!voice.bufs || !voice.bufs.size) { if (voice.bufs) { voice.bufs = null; voice.loading = null; } voiceLoad(); return; }
  // "Verderop" in plaats van "over 100 meter", als de stem dat heeft (Rik, 22 dec)
  if (voice.bufs.get('verderop')) keys = keys.map(k => (k === 'over-100m' ? 'verderop' : k));
  const asked = keys;
  keys = keys.flatMap(k => (!voice.bufs.get(k) && VOICE_STANDIN[k]) || [k]);
  keys = voiceShort(keys, k => voice.bufs.has(k));
  if (voice.ac.state !== 'running') voice.ac.resume().catch(() => {});
  const busy = voice.playing.length && voice.endAt > voice.ac.currentTime;
  const msg = queue;
  if (busy && voice.msgEnd > voice.ac.currentTime) queue = true;
  if (!queue || !busy) voiceStop();
  // Andere geluiden (muziek) even zachter tijdens de zin, waar de telefoon dat kan
  voiceDuck(true);
  let t = queue && busy ? voice.endAt + 0.4 : voice.ac.currentTime + 0.05, last = null;
  for (const k of keys) {
    const buf = voice.bufs.get(k);
    if (!buf) continue;
    const s = voice.ac.createBufferSource();
    s.buffer = buf;
    s.connect(voice.ac.destination);
    s.start(t);
    t += buf.duration + 0.05;
    voice.playing.push(s);
    last = s;
  }
  if (last) { vtestSaid(asked); if (!vtest.mic) voiceCheck(keys); }
  if (last) { voice.endAt = t; voice.spokeT = navClock(); if (msg) voice.msgEnd = t; }
  if (last && sim.on) simHeard(asked);
  if (last) last.onended = () => {
    if (voice.playing.at(-1) !== last) return;
    voice.playing = [];
    voiceDuck(false);
  };
}
// Waar de volgende aanwijzing ligt (meters langs de route), om te zien of een zin nog klopt
const voiceAhead = n => {
  if (n.stem) return (n.stem.punten.find(p => p.at > n.along + 1) || { at: Infinity }).at;
  const m = nextTurn(n);
  return m ? n.cum[m.begin_shape_index] : Infinity;
};
// Een zin die tijdens het inspreken wegviel: alleen nog als het dezelfde route is, met hetzelfde punt voor je, en je er niet te dicht op zit
function voiceHeld() {
  const h = vtest.held, n = state.nav;
  vtest.held = null;
  if (!h || h.n !== n || n.along - h.at > 40 || voiceAhead(n) !== h.next || h.next - n.along < (h.keys.some(k => k === 'daarna' || k === 'over-100m') ? 40 : 8)) return null;
  return h.keys;
}
function voiceClip(m, via) {
  if (via) return m.type === 5 ? 'tussenstop-rechts' : m.type === 6 ? 'tussenstop-links' : 'tussenstop';
  if (m.type === 26) return m.roundabout_exit_count >= 1 && m.roundabout_exit_count <= 6 ? 'rotonde-' + m.roundabout_exit_count : null;
  // Fietsen en lopen (zie stemMaak): "Sla flauw rechtsaf"
  if (m.slight && (m.type === 10 || m.type === 15)) return m.type === 10 ? 'flauw-rechtsaf' : 'flauw-linksaf';
  // Een bocht zonder afslag: "Volg de weg naar rechts"
  if (m.follow && (m.type === 23 || m.type === 24)) return m.type === 23 ? 'volg-rechts' : 'volg-links';
  return VOICE_TYPE[m.type] || null;
}
// Snelheid voor de stem (m/s), afgevlakt; stilstaan of heel langzaam telt als rustig rijden
const navV = (min = 4) => Math.max(min, state.vEma != null ? state.vEma : (state.fix && state.fix.speed) || 0);
// Fiets: waar je een park in en uit gaat (23 dec: "ga het park in", "ga het park uit"), uit de kaarttegels: [van, tot] in meters.
// Alleen als je er echt doorheen rijdt: 60 m of meer, niet langs de rand (ergens 10 m of meer van de rand af). Even eruit
// (een sloot, een hoekje) is er niet uit
const PARK_MIN = 60, PARK_GAP = 40, PARK_DEEP = 10;
async function parkRanges(n) {
  const keys = new Set();
  for (let x = 0; x <= n.total; x += 100) keys.add(tileAt(...shapeAt(n.shape, n.cum, x), POI_Z).join('/'));
  if (keys.size > 60) return [];
  const polys = (await Promise.all([...keys].map(k => poiTile(...k.split('/').map(Number))))).flatMap(t => t.parks || []).map(rs => {
    const all = rs.flat(), xs = all.map(p => p[0]), ys = all.map(p => p[1]);
    return { rs, box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
  });
  const inside = p => polys.some(({ rs, box }) => {
    if (p[0] < box[0] || p[0] > box[2] || p[1] < box[1] || p[1] > box[3]) return false;
    let odd = false;
    for (const ring of rs) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) odd = !odd;
    }
    return odd;
  });
  const out = [], STEP = 4;
  for (let x = 0; x <= n.total; x += STEP) {
    if (!inside(shapeAt(n.shape, n.cum, x))) continue;
    if (out.length && x - out.at(-1)[1] <= PARK_GAP) out.at(-1)[1] = x; else out.push([x, x]);
  }
  const deep = x => { const p = shapeAt(n.shape, n.cum, x), dy = PARK_DEEP / 110540, dx = PARK_DEEP / (111320 * Math.cos(rad(p[1]))); return [[dx, 0], [-dx, 0], [0, dy], [0, -dy]].every(([a, b]) => inside([p[0] + a, p[1] + b])); };
  return out.filter(([a, b]) => { if (b - a < PARK_MIN) return false; for (let x = a; x <= b; x += STEP) if (deep(x)) return true; return false; });
}
// ---------- De stem in de auto ----------
// Op de snelweg al op 2 km, vooraf (zo'n 30 seconden ervoor, met afstand) en vlak ervoor (zo'n 6 seconden).
// Mijlen-landen: geen afstand (er zijn alleen meters ingesproken), alleen vlak ervoor.
const nextTurn = n => n.maneuvers.find(m => !SKIP_TYPES.has(m.type) && !m.quiet && n.cum[m.begin_shape_index] > n.along + 1);
function voiceNav(n, next, d, via) {
  if (!voice.on) return;
  if (!voice.bufs) { voiceLoad(); return; }
  const clip = voiceClip(next, via);
  if (!clip) return;
  const v = navV(), nowAt = Math.max(30, v * 6), said = voice.said.get(next) || 0;
  // Tussenstop: één keer vooraf ("Over 300 meter tussenstop, daarna linksaf"); bij de stop zelf zie updateNav (stopLine)
  if (via) {
    if (said >= 2 || d < 40 || d > Math.max(100, v * 30) * 1.15) return;
    const step = VOICE_DIST.find(([m]) => m <= d * 1.05);
    if (!step || imperial()) return;
    voice.said.set(next, 2);
    const go = afterStop(n, next);
    if (go.turn) voice.said.set(go.turn, Math.max(voice.said.get(go.turn) || 0, 2));
    voicePlay([step[1], clip, 'daarna', go.clip]);
    return;
  }
  if (d <= nowAt) {
    // Bestemming: bij aankomst (zie updateNav), niet ook nog vlak ervoor
    if (said >= 3 || (next.type >= 4 && next.type <= 6)) return;
    voice.said.set(next, 3);
    // Vlak daarna nog een afslag: meteen meezeggen. De tweede zeggen we bij die afslag zelf nog een keer
    const pair = voicePair(n, next, v);
    if (pair) voice.said.set(pair.m, 2);
    voicePlay([clip, ...(pair ? ['daarna', pair.clip] : [])]);
    return;
  }
  if (said >= 2 || imperial()) return;
  if (v > 22 && said < 1 && d <= 2100) {
    voice.said.set(next, 1);
    if (d >= 1700) { voicePlay(['over-2km', clip]); return; }
  }
  if (d > Math.max(100, v * 30) * 1.15) return;
  // De afstand die net onder de werkelijke afstand ligt, en ruim voor het moment vlak ervoor
  const step = VOICE_DIST.find(([m]) => m <= d * 1.05 && m >= nowAt * 1.6);
  voice.said.set(next, 2);
  if (step) voicePlay([step[1], clip]);
}
// De eerste afslag na m (geen stop of bestemming), hooguit max meter verder
function turnAfter(n, m, max) {
  const at = n.cum[m.begin_shape_index];
  const a = n.maneuvers.slice(n.maneuvers.indexOf(m) + 1).find(o => !SKIP_TYPES.has(o.type) && !o.quiet && !(o.type >= 4 && o.type <= 6));
  return a && n.cum[a.begin_shape_index] - at <= max && voiceClip(a) ? a : null;
}
// Hoe je na een tussenstop verder gaat: altijd een aanwijzing. De afslag vlak erna, of de hoek die je bij de stop zelf
// omgaat (gemeten van 40 m ervoor tot 35 m erna), anders rechtdoor.
function afterStop(n, stop) {
  const at = m => n.cum[m.begin_shape_index], s = at(stop), turn = turnAfter(n, stop, Math.max(150, navV() * 10)), gap = turn ? at(turn) - s : Infinity;
  if (turn && gap < 25) return { clip: voiceClip(turn), turn, gap };
  // Niet terugkijken over een afslag heen die al genoemd is
  const prev = n.maneuvers.slice(0, n.maneuvers.indexOf(stop)).filter(m => !SKIP_TYPES.has(m.type) && !m.quiet && !(m.type >= 4 && m.type <= 6) && voiceClip(m) && at(m) > s - 42).at(-1);
  const a = prev ? at(prev) + 3 : s - 40, b = Math.min(s, a + 18);
  const dir = (x, y) => bearing(shapeAt(n.shape, n.cum, x), shapeAt(n.shape, n.cum, y));
  const d = b - a > 4 ? norm180(dir(s + 12, s + 35) - dir(a, b)) : 0;
  if (Math.abs(d) >= 150) return { clip: 'keer-om', gap: 0 };
  if (Math.abs(d) >= KEEP_MAX) {
    // Is dat de afslag die er vlak na komt (dezelfde kant op), dan is hij hiermee gezegd
    const one = turn && gap < 60 && ((d > 0 ? TURN_RIGHT : TURN_LEFT).has(turn.type));
    return { clip: d > 0 ? 'rechtsaf' : 'linksaf', gap: 0, ...(one && { turn, one }) };
  }
  return turn ? { clip: voiceClip(turn), turn, gap } : { clip: 'rechtdoor', gap: 0 };
}
// Bij een tussenstop: "Je hebt je tussenstop bereikt", en meteen hoe verder ("sla linksaf", of "daarna sla linksaf"
// als dat nog een stukje rijden is)
function stopLine(n, k) {
  const m = n.maneuvers.filter(o => o.leg === k && o.type >= 4 && o.type <= 6).at(-1);
  if (!m) return ['tussenstop'];
  const { clip, turn, gap, one } = afterStop(n, m);
  // Nog ver genoeg weg: vlak ervoor nog een keer; anders was dit hem
  if (turn) voice.said.set(turn, !one && n.cum[turn.begin_shape_index] - n.along > Math.min(50, Math.max(30, navV() * 7)) + 15 ? 2 : 3);
  return gap > 25 ? ['tussenstop', 'daarna', clip] : ['tussenstop', clip];
}
// Wat er vlak na m komt en meteen mee gezegd wordt ("daarna rechtsaf"): { clip, m }, of null
function voicePair(n, m, v) {
  const at = o => n.cum[o.begin_shape_index], after = n.maneuvers.find(o => !SKIP_TYPES.has(o.type) && !o.quiet && at(o) > at(m) + 1);
  if (!after) return null;
  const gap = at(after) - at(m), stop = after.type >= 4 && after.type <= 6;
  // De bestemming zeggen we bij aankomst; een tussenstop kort na de afslag (onder 100 m) noemen we nu al
  if (stop && after.leg >= n.legs.length - 1) return null;
  const clip = voiceClip(after, stop);
  return clip && gap < (stop ? 100 : Math.max(150, v * 10)) ? { clip, m: after } : null;
}

// ---------- De stem op de fiets en bij lopen ----------
// Alles wat er gezegd wordt komt uit stem.js. Hier alleen: wat die moet weten van de route (stemRoute), en het scherm dat
// dezelfde afslagen toont als de stem noemt (stemMaak).
const STEM_TURN = new Set([7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 22, 23, 24]);
function stemRoute(n) {
  const at = m => n.cum[m.ruw != null ? m.ruw : m.begin_shape_index];
  return { mode: n.mode, total: n.total, shape: n.shape, cum: n.cum, kaal: !!n.trail && !n.gpx, legs: n.legs.map(l => [l.begin, l.end]),
    mans: n.maneuvers.filter(m => !m.extra).map(m => ({ type: m.was != null ? m.was : m.type, at: at(m), exit: m.roundabout_exit_count })),
    side: n.maneuvers.filter(m => m.type >= 4 && m.type <= 6).map(m => [at(m), m.type, m.leg]),
    nodes: n.nodes || [], wide: n.over ? [n.over, ...(n.wide || [])] : n.wide || [], steek: n.steek || null, bridges: n.bridges || [], brugTot: n.brugTot || [], parken: n.parken || [], zonder: n.zonder || [], lopen: (n.mode === 'bicycle' && n.walkParts) || [] };
}
function stemMaak(n) {
  // Niet in de opslag bij de route (een functie kan daar niet in)
  Object.defineProperty(n, 'stem', { value: Stem.spreker(stemRoute(n), n.stem, n.stil), writable: true, configurable: true, enumerable: false });
  // Het scherm: van de afslagen van de routedienst blijven alleen die over die de stem ook noemt, op dezelfde plek
  const at = m => n.cum[m.begin_shape_index], list = n.maneuvers.filter(m => !m.extra), turns = list.filter(m => STEM_TURN.has(m.was != null ? m.was : m.type));
  for (const m of turns) {
    if (m.ruw != null) m.begin_shape_index = m.ruw;
    m.quiet = true;
    m.slight = m.follow = false;
  }
  for (const p of n.stem.punten) {
    // Links of rechts bij een stop of de bestemming: ook zoals de stem het zegt
    const eind = (p.zij || p.los[0]).match(/^(?:tussenstop|bestemming)-(links|rechts)$/), stop = eind && n.maneuvers.find(m => m.type >= 4 && m.type <= 6 && Math.abs(at(m) - p.at) < 1);
    if (stop) stop.type = eind[1] === 'rechts' ? 5 : 6;
    const w = p.bron && p.bron.kop, k = w && /^(flauw-|scherp-|volg-)?(links|rechts)/.exec(w);
    if (!k) continue;
    const right = k[2] === 'rechts', follow = k[1] === 'volg-';
    let i = n.cum.findIndex(x => x >= p.at - 0.5);
    if (i < 0) i = n.cum.length - 1;
    let m = turns.filter(o => o.quiet && Math.abs(at(o) - p.at) < 25).sort((a, b) => Math.abs(at(a) - p.at) - Math.abs(at(b) - p.at))[0];
    if (m) m.ruw = m.begin_shape_index;
    else list.push(m = { extra: true, end_shape_index: i, length: 0, time: 0, instruction: '', leg: Math.max(0, n.legs.findIndex(l => p.at <= l.end)) });
    Object.assign(m, { quiet: false, begin_shape_index: i, slight: k[1] === 'flauw-', follow,
      type: follow || w.endsWith('aanhouden') ? (right ? 23 : 24) : k[1] === 'scherp-' ? (right ? 11 : 14) : right ? 10 : 15 });
  }
  n.maneuvers = list.sort((a, b) => a.begin_shape_index - b.begin_shape_index);
}
// Een zijweg waar je op de fiets in kunt (geen stoep, inrit of parkeerplaats)
const BIKE_ALT = new Set(['road', 'living_street', 'cycleway', 'mountain_bike', 'track', 'path', 'alley', 'pedestrian']);
// De routedienst zegt per zijweg 'both', 'forward' (je mag erin), 'backward' (alleen tegemoetkomend) of niets (geen fietsweg)
const NO_SIDE = new Set(['pedestrian_crossing', 'driveway', 'drive_through', 'steps', 'sidewalk']);
const BIKE_IN = new Set(['both', 'forward']);
const XING_MAIN = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']), XING_CLASSES = new Set([...XING_MAIN, 'unclassified', 'residential']);
// Een hoekverschil tussen -180 en 180 graden
const norm180 = d => ((d % 360) + 540) % 360 - 180;
// Wat de stem van de kaart moet weten, één vraag per etappe (Valhalla trace_attributes): de kruispunten met hun zijwegen
// (nodes), waar je een grote weg oversteekt (wide), de bruggen, en uit de kaarttegels de parken. Tot dat er is, en als het
// niet lukt, praat de stem op de bochten van de route alleen.
async function walkCrossings(n) {
  if (!n.trip || n.kruis) return;
  n.kruis = true;
  const walk = n.mode === 'pedestrian', nodes = [], wide = [], bridges = [], zonder = [];
  // Tegelijk met de kruispunten; lukt dat niet, dan zonder
  const green = Promise.race([parkRanges(n), new Promise(r => setTimeout(r, 12000, []))]).catch(() => []);
  // Steek je na het begin de straat over (zie beginOver), dan is dat geen knik
  const steek = n.trip.legs[0].over ? null : Promise.race([beginOver(n.shape), new Promise(r => setTimeout(r, 12000, null))]).catch(() => null);
  let off = 0;
  for (const leg of n.trip.legs) {
    // De lijn zoals de routedienst hem gaf; op de onze zit er na het begin een punt meer in (zie meteenOver)
    const over = leg.over ? leg.over.length : 0, ruw = over ? encodePolyline6([...leg.over, ...decodePolyline6(leg.shape).slice(over + 1)]) : leg.shape;
    // Ook voor de fiets als voetganger nalopen: die mag overal waar de fiets mag, en volgt de lijn precies
    const body = { encoded_polyline: ruw, shape_match: 'edge_walk', costing: 'pedestrian',
      filters: { attributes: ['edge.begin_shape_index', 'edge.end_shape_index', 'edge.bridge', 'edge.names', 'edge.use', 'edge.length',
        'edge.begin_heading', 'edge.end_heading', 'node.intersecting_edge.road_class', 'node.intersecting_edge.use',
        'node.intersecting_edge.begin_heading', 'node.intersecting_edge.cyclability'], action: 'include' } };
    try {
      const ask1 = b => fetch(`${VALHALLA}/trace_attributes`, { method: 'POST', signal: AbortSignal.timeout && AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(x => { if (x.status >= 500 || x.status === 429) throw new Error('bezet'); return x.json(); });
      // Zonder kruispunten vallen alle regels voor "rechtdoor" en "houd aan" weg: bij een storing nog één keer proberen
      const ask = b => ask1(b).catch(() => new Promise(r => setTimeout(r, 2000)).then(() => ask1(b)));
      let r = await ask(body);
      // Een aan elkaar gezette route (fiets over de looproute, met omwegen) past niet precies op de wegen:
      // dan op de kaart leggen. Ook als maar een deel paste (de rest van de route had dan geen kruisingen)
      let at = i => n.cum[i + off + (over && i ? 1 : 0)];
      const legPts = decodePolyline6(leg.shape).length, lastEdge = (r.edges || []).at(-1);
      if (r.error_code || !lastEdge || lastEdge.end_shape_index == null || lastEdge.end_shape_index < legPts * 0.9 - 2) {
        r = await ask({ ...body, shape_match: 'walk_or_snap', filters: { ...body.filters, attributes: [...body.filters.attributes, 'shape'] } });
        // De punten liggen dan op een eigen lijn: terugzoeken waar ze op onze route liggen
        const mine = decodePolyline6(leg.shape), theirs = r.shape ? decodePolyline6(r.shape) : [];
        at = i => {
          const p = theirs[i];
          if (!p) return null;
          let best = { d: Infinity, k: 0, pt: p };
          for (let k = 0; k < mine.length - 1; k++) { const q = projectOnSegment(p, mine[k], mine[k + 1]); if (q.d < best.d) best = { d: q.d, k, pt: q.pt }; }
          return best.d < 25 ? n.cum[best.k + off] + dist(mine[best.k], best.pt) : null;
        };
      }
      let prev = null;
      const edges = r.edges || [];
      edges.forEach((e, i) => {
        // Een brug van 10 m of meer (een duiker of plankje is geen brug)
        if (e.bridge && prev && !prev.bridge && e.begin_shape_index != null) {
          let len = 0;
          for (let j = i; j < edges.length && edges[j].bridge; j++) len += (edges[j].length || 0) * 1000;
          if (len >= 10 && at(e.begin_shape_index) != null) bridges.push([at(e.begin_shape_index), at(e.begin_shape_index) + len]);
        }
        prev = e;
        const roads = ((e.end_node || {}).intersecting_edges || []).filter(x => x.use === 'road' && XING_CLASSES.has(x.road_class));
        // Fiets: even invoegen op een grote weg (een fietspad dat er schuin op uitkomt) of er schuin vanaf gaan is geen
        // oversteek: die weg ligt dan in het verlengde van je route, achter je of recht voor je. Alleen als je daar zelf
        // (bijna) rechtdoor gaat; voeg je met een flinke bocht in, dan blijft "rechtdoor" er een goede bevestiging
        // (19 dec, Mauritskade: "dat is een minimale invoeging, alsjeblieft niet meetellen")
        const next0 = edges[i + 1], bend0 = next0 && e.end_heading != null && next0.begin_heading != null ? Math.abs(norm180(next0.begin_heading - e.end_heading)) : 180;
        const inLine = x => bend0 < 45 && x.begin_heading != null
          && (Math.abs(norm180(x.begin_heading - next0.begin_heading - 180)) < 30 || Math.abs(norm180(x.begin_heading - e.end_heading)) < 30);
        // Je eigen weg die in twee rijbanen splitst (of weer samenkomt) is geen weg die je oversteekt (Rik, 24 dec, Plantage Middenlaan)
        const eigen = next0 && (e.names || []).some(x => (next0.names || []).includes(x)) && e.use === 'road';
        const ernaast = x => { const a = eigen && x.begin_heading != null ? Math.abs(norm180(x.begin_heading - e.end_heading)) : 90; return a < 45 || a > 135; };
        const main = roads.some(x => XING_MAIN.has(x.road_class) && (walk || !inLine(x)) && !ernaast(x));
        // Een straat met twee losse rijbanen (vaak met een tram ertussen) is ook een grote kruising, al staat hij op de
        // kaart als woonstraat: je rijdt dan een paar meter over een stukje met de naam van die andere straat
        const name = (e.names || [])[0], next = edges[i + 1], back = edges[i - 1];
        const has = (x, y) => !!x && (x.names || []).includes(y), road = x => ((x && x.end_node || {}).intersecting_edges || []).some(y => y.use === 'road' && XING_CLASSES.has(y.road_class));
        const split = !walk && !main && name && next && back && (e.length || 0) <= 0.025 && !has(next, name) && !has(back, name) && roads.length && road(back);
        if ((main || split) && e.end_shape_index != null && at(e.end_shape_index) != null) wide.push(at(e.end_shape_index));
        // De stukken zonder een enkele zijweg: een bocht daar is geen afslag (Rik, 24 dec). Een stoep, zebra of oprit is geen
        // zijweg; een pad waar je mag fietsen wel, en ook een voetpad dat rechtdoor gaat waar jij afbuigt
        const van = at(e.begin_shape_index), tot = at(e.end_shape_index), stuk = zonder[zonder.length - 1];
        if (van != null && tot != null) { if (stuk && stuk[2] && Math.abs(stuk[1] - van) < 1) stuk[1] = tot; else zonder.push([van, tot, true]); }
        if (zonder.length) zonder[zonder.length - 1][2] = !((e.end_node || {}).intersecting_edges || []).some(x => !NO_SIDE.has(x.use)
          && !(x.use === 'footway' && !BIKE_IN.has(x.cyclability) && x.begin_heading != null && e.end_heading != null && Math.abs(norm180(x.begin_heading - e.end_heading)) >= 45));
        // Een voetpad telt alleen als je er echt mag fietsen (in een park)
        const alts = ((e.end_node || {}).intersecting_edges || []).filter(x => x.begin_heading != null
          && (BIKE_ALT.has(x.use) || (x.use === 'footway' && BIKE_IN.has(x.cyclability))));
        if (alts.length && next && e.end_shape_index != null && e.end_heading != null && next.begin_heading != null) {
          const a = at(e.end_shape_index);
          if (a != null) nodes.push({ at: a, inH: e.end_heading, outH: next.begin_heading, alts: alts.map(x => x.begin_heading), open: alts.filter(x => BIKE_IN.has(x.cyclability)).map(x => x.begin_heading) });
        }
      });
    } catch (err) { /* zonder kruisingen */ }
    off += decodePolyline6(leg.shape).length - 1;
  }
  // Wat er lag waar de route eerst overstak telt niet meer
  const l0 = n.trip.legs[0], blijft = x => !l0.over || x < n.cum[l0.overVan + 1] - 1 || x > n.cum[l0.over.length] + 1;
  n.nodes = nodes.filter(k => blijft(k.at)).sort((a, b) => a.at - b.at);
  n.wide = wide.filter(blijft).sort((a, b) => a - b);
  bridges.sort((a, b) => a[0] - b[0]);
  n.bridges = bridges.map(b => b[0]);
  n.brugTot = bridges.map(b => b[1]);
  n.zonder = zonder.map(z => [z[0], z[1]]);
  stemMaak(n);
  const s = await steek;
  n.steek = s && [s.van, s.tot];
  n.parken = await green;
  if (n.parken.length || n.steek) stemMaak(n);
}

// Weer onderweg, in volgorde van belang: de eerste die in de komende uren voorkomt
// Meldingen tijdens het navigeren (bij elke positie): parkeren, weer, te hard, GPS terug
// Weer onderweg: bij vertrek één melding op het scherm (en de stem), één keer per bestemming
let navWxFor = null;
function navWx(n) {
  const dest = state.dest;
  if (!dest || navWxFor === dest) return;
  navWxFor = dest;
  routeWx(n).then(list => {
    if (!list.length || state.dest !== dest) return;
    const [a, b] = list;
    jamToast({ title: `${a.what} onderweg`, sub: b ? `Ook: ${b.what.toLowerCase()}` : `Rond ${fmtClock(a.at)}`, cls: 'warn', icon: WX_WARN[a.what][1], ttl: 10000 });
    if (voice.on && voice.bufs) voicePlay([WX_WARN[a.what][0]], true);
  }).catch(() => {});
}
function voiceExtras(n, remaining, totalSec) {
  if (!voice.on || !voice.bufs) return;
  if (voice.gpsLost) { voice.gpsLost = false; voicePlay(['gps-terug'], true); }
  const dest = state.dest;
  // Betaald parkeren op de bestemming: op zo'n 2 km, één keer per bestemming
  if (dest && n.mode === 'auto' && voice.parkFor !== dest && remaining < 2000 && remaining > 100) {
    voice.parkFor = dest;
    parkingAt(dest).then(info => {
      if (!info || !info.paid || info.mine || state.dest !== dest) return;
      const st = parkStatus(info.paid, info.special, new Date());
      if (st.kind === 'paid' || st.kind === 'soon') voicePlay(['betaald-parkeren'], true);
    }).catch(() => {});
  }
  // Te hard: 8 seconden lang ruim boven de limiet; hooguit eens per 3 minuten
  // Niet als je de route niet volgt (in de trein rij je niet zelf, zie reroute)
  const over = !state.lost && state.limit && state.speedKmh > state.limit * 1.1 + 3;
  if (!over) voice.overSince = 0;
  else if (!voice.overSince) voice.overSince = Date.now();
  else if (Date.now() - voice.overSince > 8000 && Date.now() - voice.fastAt > 180000) {
    voice.fastAt = Date.now();
    voicePlay(['te-hard'], true);
  }
}
// GPS weg: 20 seconden geen positie tijdens het navigeren (niet net na terugkomen in de app)
document.addEventListener('visibilitychange', () => { if (!document.hidden) voice.visibleAt = Date.now(); });
setInterval(() => {
  if (!voice.on || !voice.bufs || !state.nav || document.hidden || !state.fix || voice.gpsLost) return;
  const now = Date.now();
  if (now - (state.fix.t || now) > 20000 && now - voice.visibleAt > 20000) {
    voice.gpsLost = true;
    voicePlay(['gps-weg'], true);
  }
}, 5000);
// Afstand als woorden: de ingesproken afstand die net onder m ligt
const voiceDist = m => (VOICE_DIST.find(([d]) => d <= m * 1.05) || [])[1];
// Knopje linksonder: alleen tijdens het navigeren met Spraak aan, en pas na een tik op de kaart (5 seconden)
function syncMute(reveal = false) {
  const b = $('voicemute');
  clearTimeout(voice.revealT);
  const show = !!(state.nav && voice.on && (reveal || !b.hidden));
  b.hidden = !show;
  b.classList.toggle('off', voice.muted);
  b.querySelector('.ti').className = 'ti ' + (voice.muted ? 'ti-volume-off' : 'ti-volume');
  b.setAttribute('aria-label', voice.muted ? 'Spraak aan' : 'Spraak uit');
  if (show) voice.revealT = setTimeout(() => { b.hidden = true; }, 5000);
}
$('voicemute').addEventListener('click', () => {
  voice.muted = !voice.muted;
  if (voice.muted) voiceStop(); else voiceWake();
  syncMute(true);
});
// Een tik op de kaart tijdens het navigeren: 5 seconden het spraakknopje, het menu en de duim van Route testen, ook terwijl je rijdt
let ctlTimer = 0;
map.on('click', () => {
  if (!state.nav) return;
  if (voice.on) syncMute(true);
  document.body.classList.add('showctl');
  clearTimeout(ctlTimer);
  ctlTimer = setTimeout(() => document.body.classList.remove('showctl'), 5000);
});
function syncVoice() {
  $('voicemenu').setAttribute('aria-checked', String(voice.on));
  syncVoicePick();
  if (!voice.on) $('voicemute').hidden = true;
  syncVtest();
  if (voice.on) { voiceWake(); voiceLoad(); } else voiceStop();
}
$('voicemenu').addEventListener('click', e => {
  e.stopPropagation();
  voice.on = !voice.on;
  try { localStorage.setItem('voice', voice.on ? '1' : '0'); } catch (e2) { /* geen opslag */ }
  syncVoice();
  // Menu open laten (aan: zodat je meteen de stem kunt kiezen); het menu wordt korter of langer met Stem
  fitMapMenu();
});
// Stem kiezen: onder Spraak, klapt de vijf namen uit; bij een keuze hoor je meteen een voorbeeldzin
function syncVoicePick() {
  $('voicepick').hidden = !voice.on || VOICES.length < 2;
  if (!voice.on) voicePickOpen(false);
  $('voicename').textContent = VOICES.find(v => v[0] === voice.name)[1];
  $('voicelist').querySelectorAll('button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.voice === voice.name)));
}
function voicePickOpen(open) {
  $('voicelist').hidden = !open;
  $('voicepick').setAttribute('aria-expanded', String(open));
  if ($('mapmenu').hidden) return;
  fitMapMenu();
  // Op een klein scherm het menu doorschuiven, zodat alle vijf namen te zien zijn
  const m = $('mapmenu'), over = $('voicelist').getBoundingClientRect().bottom - m.getBoundingClientRect().bottom + 6;
  if (open && over > 0) m.scrollTop += over;
}
$('voicelist').replaceChildren(...VOICES.map(([id, label]) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.setAttribute('role', 'menuitemradio');
  b.dataset.voice = id;
  b.innerHTML = '<i class="ti ti-check" aria-hidden="true"></i>';
  b.append(label);
  return b;
}));
$('voicepick').addEventListener('click', e => {
  e.stopPropagation();
  voicePickOpen($('voicelist').hidden);
});
$('voicelist').addEventListener('click', e => {
  const b = e.target.closest('button[data-voice]');
  if (!b) return;
  e.stopPropagation();
  voice.name = b.dataset.voice;
  try { localStorage.setItem('voiceName', voice.name); } catch (e2) { /* geen opslag */ }
  voiceStop();
  voice.bufs = null;
  voice.loading = null;
  voiceWake();
  syncVoicePick();
  const want = voice.name;
  // Tijdens een rit geen verzonnen afslag als voorbeeld: dan de afslag die er echt aankomt
  const sample = () => {
    const n = state.nav;
    if (!n) return ['over-300m', 'linksaf'];
    const m = n.maneuvers.find(x => !SKIP_TYPES.has(x.type) && !x.quiet && n.cum[x.begin_shape_index] > n.along + 1);
    const clip = m && voiceClip(m, m.type >= 4 && m.type <= 6 && m.leg < n.legs.length - 1);
    const far = m && !imperial() && voiceDist(n.cum[m.begin_shape_index] - n.along);
    return clip ? [far, clip].filter(Boolean) : ['rechtdoor'];
  };
  Promise.resolve(voiceLoad()).then(() => { if (voice.name === want) voicePlay(sample()); });
});
// Taal: automatisch (die van de telefoon) of een vaste; na een keuze opnieuw laden
function langPickOpen(open) {
  $('langlist').hidden = !open;
  $('langpick').setAttribute('aria-expanded', String(open));
  if ($('mapmenu').hidden) return;
  fitMapMenu();
  const m = $('mapmenu'), over = $('langlist').getBoundingClientRect().bottom - m.getBoundingClientRect().bottom + 6;
  if (open && over > 0) m.scrollTop += over;
}
$('langname').textContent = LANGS[LANG];
$('langlist').replaceChildren(...[['auto', `${t('Automatisch')} (${LANGS[SYS_LANG]})`], ...Object.entries(LANGS)].map(([id, label]) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.setAttribute('role', 'menuitemradio');
  b.setAttribute('aria-checked', String(id === (LANGS[langPick] ? langPick : 'auto')));
  b.dataset.lang = id;
  b.dataset.nt = '';
  b.innerHTML = '<i class="ti ti-check" aria-hidden="true"></i>';
  b.append(label);
  return b;
}));
$('langpick').addEventListener('click', e => {
  e.stopPropagation();
  langPickOpen($('langlist').hidden);
});
$('langlist').addEventListener('click', e => {
  const b = e.target.closest('button[data-lang]');
  if (!b) return;
  e.stopPropagation();
  try { if (b.dataset.lang === 'auto') localStorage.removeItem('lang'); else localStorage.setItem('lang', b.dataset.lang); } catch (e2) { /* geen opslag */ }
  location.reload();
});
// Spraak stond al aan: bij de eerste tik klaarzetten (iOS)
document.addEventListener('pointerdown', () => { if (voice.on) syncVoice(); }, { once: true });
// iOS zet het geluid stil na een oproep, Siri of de app op de achtergrond: bij elke tik en bij terugkomen weer wekken
// Na het scherm op slot zegt iOS soms "running" terwijl er niks meer uit komt: dan bij de eerste tik daarna een
// verse klankkast (zie voiceFresh), niet alleen wekken
document.addEventListener('touchend', e => {
  // Niet terwijl je inspreekt: dan ging de microfoon dicht
  if (!voice.on || !voice.ac || vtest.mic) return;
  // Tijdens een rit bij elke tik een verse (hooguit elke 30 seconden, niet midden in een zin): ook als iOS zegt dat
  // het geluid werkt terwijl je niks hoort, is een tik dan genoeg om de stem terug te krijgen
  const speaking = voice.playing.length && voice.ac.state === 'running' && voice.endAt > voice.ac.currentTime;
  if (voice.stale || (state.nav && !speaking && Date.now() - (voice.freshAt || 0) > 30000)) {
    voice.stale = false;
    voiceFresh();
    const d = voice.dead;
    voice.dead = null;
    // Een tik op de duim: je gaat inspreken, dan de gemiste zin niet alsnog (die brak het inspreken af)
    if (d && Date.now() - d.t < 15000 && !(e.target.closest && e.target.closest('#voicebad'))) voicePlay(d.keys);
  } else if (voice.ac.state !== 'running') voiceWake();
}, true);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { voice.stale = true; return; }
  if (voice.on && voice.ac) voiceWake();
  // Tijdens het navigeren: kijken of de stem het nog doet, en anders wekken. Alleen als dat niet lukt en er ook geen
  // los geluid klaarstaat (zie voiceElReady) vragen we om een tik. Eerst vroegen we dat altijd, ook als de stem het
  // gewoon deed (19 dec: "Hij zegt weer 'tik op scherm voor de stem'"). Lukt de volgende zin toch niet, dan zegt
  // voiceCheck het alsnog.
  if (voice.on && voice.stale && state.nav && voice.ac) {
    const ac = voice.ac;
    setTimeout(async () => {
      const mine = () => document.visibilityState === 'visible' && voice.ac === ac && voice.stale && !vtest.mic && !voice.playing.length;
      if (!mine() || await voiceAlive(ac) || !mine() || await voiceRevive(ac)) return;
      if (mine() && !voice.el) toast('Tik op het scherm voor de stem', 4000);
    }, 500);
  }
});
$('voicemenu').setAttribute('aria-checked', String(voice.on));
syncVoicePick();

// ---------- Route testen: een knop op het live scherm voor als de stem iets niet goed zei ----------
// Een tik bewaart wat er de laatste twee minuten gezegd is, waar je reed, en de afslagen en de lijn van de route
// 500 m terug en vooruit (ook de afslagen die we stil houden). Geen adressen of namen van je bestemming. Het
// blijft op de telefoon (spraak naar tekst kan wel via Apple of Google lopen); alleen jij deelt het, als bestandje, via het menu.
const VTEST_MAX = 40, VTEST_REACH = 500, VTEST_REACH_CAR = 2000;
const vtest = { on: false, said: [], trail: [], log: [], doneT: 0 };
try { vtest.on = localStorage.getItem('voiceTest') === '1'; vtest.log = JSON.parse(localStorage.getItem('voiceLog') || '[]'); } catch (e) { /* geen opslag */ }
const r5 = x => Math.round(x * 1e5) / 1e5;
function vtestSaid(keys) {
  if (!vtest.on) return;
  vtest.said.push({ t: Date.now(), at: state.nav ? Math.round(state.nav.along) : null, say: keys.join(' '), nav: state.nav });
  if (vtest.said.length > 30) vtest.said.shift();
}
// Ook zonder route: de knop staat er zodra "Route testen" aan staat, en het spoor loopt mee
function vtestTick(n, p) {
  const show = vtest.on && !(n && n.trail);
  if ($('voicebad').hidden === show) $('voicebad').hidden = !show;
  if (!show) return;
  const f = state.fix || {};
  vtest.trail.push({ t: Date.now(), p: [r5(p[1]), r5(p[0])], ...(n && { at: Math.round(n.along), off: n.off, side: Math.round(n.side || 0) }), v: Math.round((f.speed || 0) * 3.6), acc: Math.round(f.acc || 0) });
  if (vtest.trail.length > 60) vtest.trail.shift();
}
// De laatste tikken op of vlak bij de duimknop: hoeveel pixels van het midden, en of de knop ze kreeg
vtest.taps = [];
document.addEventListener('pointerdown', e => {
  const b = $('voicebad');
  if (!b || !b.offsetHeight) return;
  const q = b.getBoundingClientRect(), x = Math.round(e.clientX - q.left - q.width / 2), y = Math.round(e.clientY - q.top - q.height / 2);
  if (Math.abs(x) > 90 || Math.abs(y) > 90) return;
  vtest.taps = [...vtest.taps.slice(-4), [x, y, b.contains(e.target) ? 1 : 0]];
}, true);
function vtestAdd() {
  // Zonder route: alleen je plek, het spoor en wat je inspreekt
  const n = state.nav, f = state.fix;
  const now = Date.now(), near = i => Math.abs(n.cum[i] - n.along) <= (n.mode === 'auto' ? VTEST_REACH_CAR : VTEST_REACH), ago = x => Math.round((x.t - now) / 1000);
  vtest.log.push({
    time: new Date(now).toISOString(), app: VERSION, muted: voice.muted, ...(f && { p: [r5(f.lat), r5(f.lon)] }),
    ...(n && { mode: n.mode, ...(n.mooi && { mooi: true }), at: Math.round(n.along), total: Math.round(n.total) }),
    audio: voice.ac ? voice.ac.state : 'geen',
    ...(!voice.on && { spraak: 'uit' }),
    // Auto: wat er op het scherm stond, en of de rijstroken te zien waren
    ...(n && n.mode === 'auto' && { scherm: [$('instr-title').textContent, $('instr-dist').textContent + ' ' + $('instr-sub').textContent, $('lanes').hidden ? 0 : $('lanes').children.length] }),
    // Waar je tikte ten opzichte van de knop, en of de pagina verschoven staat (23 dec: "je moet er net naast klikken")
    tik: { af: vtest.taps, view: [...vvOff(), innerHeight, Math.round(window.visualViewport ? visualViewport.height : 0)] },
    ...(vtest.woke && { woke: vtest.woke.filter(x => now - x.t < 120e3).map(x => ({ s: ago(x), ok: x.ok })) }),
    said: vtest.said.filter(x => now - x.t < 120e3).map(x => ({ s: ago(x), at: x.at, say: x.say, ...(x.audio && { audio: x.audio }), ...(x.nav && x.nav !== n && { oldRoute: true }) })),
    trail: vtest.trail.filter(x => now - x.t < 120e3).map(({ t, ...x }) => ({ s: ago({ t }), ...x })),
    ...(n && { turns: n.maneuvers.filter(m => near(m.begin_shape_index) && !(m.type >= 1 && m.type <= 3)).map(m => ({ at: Math.round(n.cum[m.begin_shape_index]), type: m.type, was: m.was,
      ...(m.street_names && { road: m.street_names[0] }), ...(m.lanes && { lanes: m.lanes.map(l => [l.directions, l.active || l.valid || 0]) }), ...['quiet', 'fork', 'pick', 'zig', 'curve', 'guide', 'afterStop', 'jog'].reduce((o, k) => (m[k] != null ? { ...o, [k]: m[k] } : o), {}) })),
    line: n.shape.filter((_, i) => near(i)).map(c => [r5(c[1]), r5(c[0])]) }),
  });
  if (vtest.log.length > VTEST_MAX) vtest.log.shift();
  vtestSave();
  const b = $('voicebad');
  b.classList.add('done');
  b.querySelector('.ti').className = 'ti ti-check';
  clearTimeout(vtest.doneT);
  vtest.doneT = setTimeout(() => { b.classList.remove('done'); b.querySelector('.ti').className = 'ti ti-thumb-down'; }, 2000);
  toast('Melding bewaard', 2000);
  return vtest.log.at(-1);
}
// Na de tik op de duim: een piep, en dan vertel je wat er fout was. De melding zelf is dan al bewaard. Eerst proberen
// we spraak naar tekst van de telefoon; die doet het op de iPhone niet altijd in een app op het beginscherm. Dan
// bewaren we een geluidsopname bij de melding (in een eigen opslagvak, en in het bestandje bij het delen).
// Klaar na een stilte, na een tweede tik, of als er een aanwijzing komt die niet kan wachten.
const VMIC_QUIET = 2500, VMIC_EMPTY = 8000, VMIC_MAX = 20000, VMIC_REC = 10000, VMIC_START = 12000;
vtest.audio = new Map();
function vbeep(...tones) {
  const ac = voice.ac || vtest.ac;
  if (!ac) return;
  try {
    if (ac.state !== 'running') ac.resume().catch(() => {});
    tones.forEach((f, i) => {
      const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime + 0.03 + i * 0.14;
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
      o.connect(g).connect(ac.destination);
      o.start(t);
      o.stop(t + 0.13);
    });
  } catch (e) { /* geen geluid */ }
}
function vmicButton(on) {
  const b = $('voicebad');
  clearTimeout(vtest.doneT);
  b.classList.remove('done');
  b.classList.toggle('mic', on);
  b.setAttribute('aria-label', on ? t('Stop met inspreken') : t('Stem was niet goed'));
  b.querySelector('.ti').className = on ? 'ti ti-microphone' : 'ti ti-thumb-down';
}
function vlisten(entry) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const canRec = !!(window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  let noText = !SR;
  try { noText = noText || (canRec && localStorage.getItem('voiceNoText') === '1'); } catch (e) { /* geen opslag */ }
  if (noText && !canRec) return;
  voiceStop();
  clearTimeout(duckT);
  // Los geluid alvast vrijgeven binnen deze tik (zie voiceLoose)
  voiceElReady();
  let over = false, timer = 0, maxT = 0, rec = null, sr = null, stream = null, text = '';
  const chunks = [];
  const wait = ms => { clearTimeout(timer); timer = setTimeout(() => mic.stop(), ms); };
  const ready = () => { mic.started = true; vmicButton(true); vbeep(880, 1175); toast('Vertel wat er fout was', 4000); };
  // Alles dicht, en de stem weer zoals hij was. Na de microfoon staat de klankkast op de iPhone vaak stil terwijl hij
  // "running" zegt: meteen wekken, niet pas bij de volgende aanwijzing. De lage piep is dan ook de proef.
  const finish = async msg => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    clearTimeout(maxT);
    if (stream) stream.getTracks().forEach(x => x.stop());
    audioMode(AUDIO_REST);
    vmicButton(false);
    if (msg) toast(msg, 4000);
    voice.freshAt = 0; // bij de eerstvolgende tik sowieso een verse
    const ac = voice.ac;
    if (ac) {
      // Een paar keer proberen: vlak na de microfoon schakelen de oortjes nog om
      let ok = false;
      for (let k = 0; k < 4 && !ok; k++) { await pause(k ? 700 : 300); ok = await voiceRevive(ac); }
      entry.na = ok ? 'ok' : `dood (${ac.state})`;
    }
    vtest.mic = null;
    vtestSave();
    const held = voiceHeld();
    vtest.held = null;
    if (held) voicePlay(held); else vbeep(660);
  };
  const mic = vtest.mic = {
    // Er klinkt een aanwijzing tussendoor: daarna heb je weer de volle tijd
    longer() { if (!over && mic.started) wait(rec ? VMIC_REC : VMIC_EMPTY); },
    stop() {
      if (over) return;
      clearTimeout(timer);
      // Niet wachten op een antwoord dat misschien nooit komt
      if (rec && rec.state === 'recording') { rec.stop(); timer = setTimeout(() => finish(), 1500); return; }
      if (sr) { try { sr.stop(); } catch (e) { /* al klaar */ } timer = setTimeout(textDone, 1500); return; }
      finish('De microfoon doet het niet. De melding is wel bewaard.');
    },
  };
  const textDone = () => {
    if (over || !sr) return;
    const s = sr;
    sr = null;
    try { s.abort(); } catch (e) { /* al klaar */ }
    if (text) { entry.comment = text; finish(`“${text}”`); return; }
    // Niks verstaan: de volgende keer meteen een opname
    entry.mic = entry.mic || 'tekst: niks verstaan';
    if (canRec) try { localStorage.setItem('voiceNoText', '1'); } catch (e) { /* geen opslag */ }
    finish('Ik hoorde niks. De melding is wel bewaard.');
  };
  const record = async () => {
    wait(VMIC_START);
    audioMode('play-and-record');
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (over) { st.getTracks().forEach(x => x.stop()); return; }
      stream = st;
      rec = new MediaRecorder(st, { audioBitsPerSecond: 32000 });
    } catch (e) {
      entry.mic = `opname: ${e.name}`;
      finish('De microfoon doet het niet. De melding is wel bewaard.');
      return;
    }
    rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/mp4' }), fr = new FileReader();
      if (blob.size) {
        entry.mic = 'opname';
        fr.onload = () => {
          vtest.audio.set(entry.time, fr.result);
          if (window.caches) caches.open('stem-opnames').then(c => c.put(`opname/${encodeURIComponent(entry.time)}`, new Response(fr.result))).catch(() => {});
        };
        fr.readAsDataURL(blob);
      }
      finish(blob.size ? 'Je opname is bewaard' : 'Ik hoorde niks. De melding is wel bewaard.');
    };
    rec.start();
    wait(VMIC_REC);
    ready();
  };
  if (noText) { record(); return; }
  // Inspreken: de iPhone kiest zelf, in de ruststand mag de microfoon niet
  audioMode('auto');
  const s = sr = new SR();
  s.lang = LOCALE;
  s.interimResults = true;
  s.continuous = true;
  wait(VMIC_START);
  s.onstart = () => {
    if (over || sr !== s) return;
    wait(VMIC_EMPTY);
    maxT = setTimeout(() => mic.stop(), VMIC_MAX);
    ready();
  };
  s.onresult = e => {
    if (over || sr !== s) return;
    text = Array.from(e.results).map(r => r[0].transcript.trim()).join(' ').trim();
    if (text) wait(VMIC_QUIET);
  };
  s.onerror = e => {
    if (over || sr !== s || text || e.error === 'no-speech' || e.error === 'aborted') return;
    // Spraak naar tekst mag of kan hier niet: meteen door met een opname
    entry.mic = `tekst: ${e.error}`;
    if (!canRec) return;
    sr = null;
    clearTimeout(maxT);
    if (e.error !== 'network') try { localStorage.setItem('voiceNoText', '1'); } catch (e2) { /* geen opslag */ }
    record();
  };
  s.onend = () => { if (sr === s) textDone(); };
  try { s.start(); } catch (e) { sr = null; if (canRec) record(); else finish(); }
}
// Opnames van een vorige keer klaarzetten: delen moet meteen na je tik kunnen
if (window.caches && vtest.log.some(x => x.mic === 'opname')) caches.open('stem-opnames').then(c => Promise.all(vtest.log.filter(x => x.mic === 'opname')
  .map(async x => { const r = await c.match(`opname/${encodeURIComponent(x.time)}`); if (r) vtest.audio.set(x.time, await r.text()); }))).catch(() => {});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && vtest.mic && vtest.mic.started) vtest.mic.stop(); });
function vtestSave() {
  try { localStorage.setItem('voiceLog', JSON.stringify(vtest.log)); } catch (e) { toast('Bewaren lukt niet: de opslag is vol.'); }
  // Opnames van meldingen die weg zijn ook weg
  for (const k of vtest.audio.keys()) if (!vtest.log.some(x => x.time === k)) {
    vtest.audio.delete(k);
    if (window.caches) caches.open('stem-opnames').then(c => c.delete(`opname/${encodeURIComponent(k)}`)).catch(() => {});
  }
  syncVtest();
}
function syncVtest() {
  const on = vtest.on;
  $('vtestmenu').setAttribute('aria-checked', String(vtest.on));
  // Nog iets te delen: ook als je het testen weer uit hebt gezet
  $('vlogmenu').hidden = !vtest.log.length;
  $('vlogcnt').textContent = vtest.log.length;
  // De afspeelknop en de duim staan er ook zonder spraak: een melding kan ook over de route of het scherm gaan (Rik, 28 dec)
  document.body.classList.toggle('routetest', vtest.on);
  document.body.classList.toggle('voicetest', on);
  // Ook zonder route (zie vtestTick)
  $('voicebad').hidden = !on || !!(state.nav && state.nav.trail);
}
$('voicebad').addEventListener('click', () => {
  if (vtest.mic) { vtest.mic.stop(); return; }
  // Spraak uit: een eigen klankkast voor de piepjes, binnen deze tik
  if (!voice.ac) try { vtest.ac = vtest.ac || new (window.AudioContext || window.webkitAudioContext)(); vtest.ac.resume().catch(() => {}); } catch (e) { /* geen geluid */ }
  const entry = vtestAdd();
  if (entry) vlisten(entry);
});
$('vtestmenu').addEventListener('click', e => {
  e.stopPropagation();
  vtest.on = !vtest.on;
  try { localStorage.setItem('voiceTest', vtest.on ? '1' : '0'); } catch (e2) { /* geen opslag */ }
  syncVtest();
  if (!$('mapmenu').hidden) fitMapMenu();
});
$('vlogmenu').addEventListener('click', async e => {
  e.stopPropagation();
  const count = vtest.log.length, name = `verlocidad-stem-${new Date().toISOString().slice(0, 10)}.txt`;
  const file = new File([JSON.stringify(vtest.log.map(x => (vtest.audio.has(x.time) ? { ...x, opname: vtest.audio.get(x.time) } : x)))], name, { type: 'text/plain' });
  toggleMapMenu(false);
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file] });
    else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
  } catch (err) { if (err.name !== 'AbortError') toast('Delen lukt niet. Probeer het opnieuw.'); return; }
  // Meldingen die er intussen bij kwamen blijven staan
  if (confirm(t('Is het bestand goed aangekomen? Dan wis ik de meldingen van deze telefoon.'))) { vtest.log.splice(0, count); vtestSave(); }
});
syncVtest();

// Waar je bent op de route: eerst rond de vorige plek zoeken, dan de hele route. Zolang je bij de etappe van nu bent telt een
// stuk na de volgende tussenstop niet mee: heen en terug over hetzelfde pad sprong hij anders naar de terugweg (23 dec)
function placeOn(n, p) {
  const leg = n.legs && n.legs[n.legIdx], stop = leg && n.legIdx < n.legs.length - 1 ? leg.end : Infinity;
  const find = (lo, hi) => {
    let best = { d: Infinity, i: n.idx, pt: p };
    const near = [];
    for (let i = lo; i < hi; i++) {
      const r = projectOnSegment(p, n.shape[i], n.shape[i + 1]);
      near.push({ d: r.d, i, pt: r.pt });
      if (r.d < best.d) best = { d: r.d, i, pt: r.pt };
    }
    // Ligt de route verderop weer over hetzelfde stuk (30 m of meer verder): het eerste stuk, niet een stuk verderop dat door
    // afronding een fractie dichterbij ligt. Dichterbij dan 30 m niet: net de hoek om bleef je anders op de hoek hangen
    const first = near.find(c => c.d <= best.d + 1);
    return first && n.cum[best.i] - n.cum[Math.min(first.i + 1, n.cum.length - 1)] > 30 ? first : best;
  };
  const last = n.shape.length - 1, end = n.cum.findIndex(x => x >= stop - 0.5), lim = end > 0 ? end : last;
  let best = find(Math.max(0, n.idx - 3), Math.min(lim, n.idx + 200));
  if (best.d > 40 && lim < last) best = find(Math.max(0, n.idx - 3), Math.min(last, n.idx + 200));
  if (best.d > 40) for (let i = 0; i < last; i++) {
    const r = projectOnSegment(p, n.shape[i], n.shape[i + 1]);
    if (r.d < best.d) best = { d: r.d, i, pt: r.pt };
  }
  return best;
}
function updateNav(p) {
  const n = state.nav;
  if (!n) return;
  voicePulse();

  const best = placeOn(n, p);

  const acc = state.fix ? state.fix.acc : 20;
  // Van de route af: zo'n 50 m ernaast (bij slechte GPS iets ruimer, tot 60 m), drie posities achter elkaar
  const tolerance = Math.max(35, Math.min(60, acc * 1.5));
  // Hemelsbreed tot het eind van de route: vlak bij de bestemming niet meer omrekenen (parkeerplaats, overkant).
  // Pas op de tweede helft van de route: bij een rondwandeling ligt het eind op het begin.
  const nearEnd = n.along > n.total / 2 && dist(p, n.shape[n.shape.length - 1]);
  if (best.d > tolerance) {
    n.off++;
    if (n.off >= 3 && !(nearEnd && nearEnd < (n.mode === 'pedestrian' ? 50 : 150)) && Date.now() - state.lastRouteAt > (state.lost ? 60000 : 8000)) { n.off = 0; reroute(); }
  } else {
    n.off = 0;
    n.idx = best.i;
    n.along = n.cum[best.i] + dist(n.shape[best.i], best.pt);
    // Aan welke kant van de lijn je rijdt (rechts positief), gemiddeld over de laatste posities: rijd je aan de
    // overkant van de weg, dan hoef je daar niet heen (zie voiceNav)
    const a = n.shape[best.i], b = n.shape[best.i + 1] || a, kx = Math.cos(rad(a[1])) * 111320, ky = 110540;
    const ux = (b[0] - a[0]) * kx, uy = (b[1] - a[1]) * ky, len = Math.hypot(ux, uy) || 1;
    const side = ((p[0] - best.pt[0]) * kx * uy - (p[1] - best.pt[1]) * ky * ux) / len;
    n.side = n.side == null ? side : n.side * 0.7 + side * 0.3;
    setRouteLine([best.pt, ...n.shape.slice(best.i + 1)]);
  }

  // Weer een minuut op de route en 300 m verder: de stem praat weer
  if (state.lost && n.off === 0 && best.d <= tolerance) {
    if (!n.onSince) n.onSince = { t: Date.now(), at: n.along };
    if (Date.now() - n.onSince.t > 60e3 && n.along - n.onSince.at > 300) { state.lost = null; state.reroutes = []; }
  } else if (n.onSince) n.onSince = null;

  // Bij een tussenstop (binnen 30 m) door naar de volgende etappe
  while (n.legIdx < n.legs.length - 1 && n.along >= n.legs[n.legIdx].end - 30) {
    n.legIdx++;
    if (n.mode === 'auto' && voice.on && voice.bufs) voicePlay(stopLine(n, n.legIdx - 1), true);
  }
  if (endsFor !== n || endsLeg !== n.legIdx) drawRouteEnds();
  const leg = n.legs[n.legIdx];
  const legLen = leg.end - leg.begin, legLeft = Math.max(0, leg.end - n.along);
  const legSec = leg.time * (legLen ? Math.min(1, legLeft / legLen) : 0);
  const totalSec = legSec + n.legs.slice(n.legIdx + 1).reduce((s, l) => s + l.time, 0);
  const remaining = Math.max(0, n.total - n.along);
  renderLegs(n, legSec, totalSec, remaining);
  trafficTick(n);
  if (!NAVDEMO) { navWx(n); voiceExtras(n, remaining, totalSec); }

  // Aangekomen: minder dan 30 m langs de route, of hemelsbreed dichtbij het eind (ook als je net naast de
  // route staat, op een parkeerplaats of aan de overkant; dan telde de afstand langs de route niet mee)
  // Lopen: pas echt bij de deur (10 m langs de route, of hemelsbreed 15 tot 25 m), anders hoorde je "bestemming
  // bereikt" terwijl je er nog een halve minuut vanaf liep
  // Fiets: ook pas vlak ervoor (15 m langs de route, of hemelsbreed 20 tot 35 m); op 60 m zei hij al "je bent op je
  // bestemming", met nog een afslag te gaan
  const walking = n.mode === 'pedestrian', biking = n.mode === 'bicycle';
  const endAlong = walking ? 10 : biking ? 15 : 30;
  const endNear = walking ? Math.max(15, Math.min(25, acc)) : biking ? Math.max(20, Math.min(35, acc)) : Math.max(50, Math.min(75, acc));
  if (remaining < endAlong || (nearEnd && nearEnd < endNear)) {
    $('injam').hidden = true;
    setInstrIcon('ti-flag');
    setLanes();
    $('instr-dist').textContent = '';
    setInstrTitle(t('Je bent er'));
    setInstrSub(state.dest ? state.dest.name : '');
    if (!n.arrivedAt) {
      n.arrivedAt = Date.now();
      wakeAfterArrival();
      // Aan welke kant, als de route dat weet
      const lastT = (n.maneuvers[n.maneuvers.length - 1] || {}).type;
      // "Je bent op je bestemming", en aan welke kant hij ligt
      if (voice.on) voicePlay(['bestemming', ...(lastT === 5 ? ['bestemming-rechts'] : lastT === 6 ? ['bestemming-links'] : [])]);
      if (n.mode === 'auto') parkArrive(state.fix || state.dest);
    } else if (Date.now() - n.arrivedAt > 15000) {
      const o = ovLive();
      stopRoute();
      // Bij de halte: de stappen van de reis weer in beeld
      if (o && !inSearch()) ovArrived(o);
    }
    return;
  }

  if (n.mode !== 'auto') { if (!n.stem) stemMaak(n); walkCrossings(n); }
  let next = nextTurn(n);
  if (!next) return;
  let d = n.cum[next.begin_shape_index] - n.along;
  if (NAVDEMO) ({ m: next, d } = navDemoFrame());
  const { verb, icon } = maneuverInfo(next);
  const isDest = next.type >= 4 && next.type <= 6;
  const via = isDest && next.leg < n.legs.length - 1;
  setInstrIcon(via ? 'ti-map-pin' : icon, !via && next.type === 26 ? rbtAngle(n, next) : null);
  const what = via ? 'Tussenstop' : 'Bestemming';
  const sub = via ? n.legStops[next.leg].name : isDest ? (state.dest ? state.dest.name : '') : maneuverSub(next);
  if (!NAVDEMO && !state.lost && voiceGo(n, p)) {
    if (n.mode === 'auto') voiceNav(n, next, d, via);
    else if (!voice.bufs) voiceLoad();
    else if (voice.on) {
      const keys = n.stem(n.along, navV(n.mode === 'pedestrian' ? 1 : 4), n.side);
      // Is de vorige zin bijna uit (een seconde), dan erachteraan in plaats van hem af te kappen
      const rest = voice.ac && voice.playing.length ? voice.endAt - voice.ac.currentTime : 0;
      if (keys) voicePlay(keys, keys[0] === 'tussenstop' || (rest > 0 && rest < 1), n.stem.vooraf);
    }
  }
  // Scherm aan vlak voor een afslag: fietsen vanaf 100 m, lopen vanaf 30 m
  dimTick(n.mode !== 'auto' && d < (n.mode === 'bicycle' ? Math.max(100, (state.fix && state.fix.speed || 0) * 22) : 30));
  const badges = typeof sub === 'object' ? [sub.exit, ...sub.refs].filter(Boolean) : [];
  if (simpleNav && next.type === 26 && next.roundabout_exit_count) badges.unshift({ cls: 'rbt', text: String(next.roundabout_exit_count) });
  const near = d < (!simpleNav && isDest && n.mode === 'pedestrian' ? 10 : 30);
  $('instr-dist').textContent = near ? 'Nu' : fmtDist(d);
  const stay = n.mode === 'auto' && !NAVDEMO && d > STAY_FROM ? stayInfo(n) : null;
  if (stay) {
    if (voiceGo(n, p)) voiceStay(n, next, stay.cur);
    setInstrIcon('ti-arrow-up');
    setInstrTitle(stay.text);
    setInstrSub(simpleNav || !stay.refs.length ? '' : 'Blijf op', stay.refs);
    setLanes(n, next, d);
    return;
  }
  setInstrTitle((typeof sub === 'object' ? sub.text : sub) || what);
  setInstrSub(simpleNav ? '' : isDest ? (near ? what + ' bereikt' : what) : verb, badges);
  setLanes(n, next, d);
}

// Pas praten als je 8 m van je vertrekpunt bent (stilstaand springt je positie wat heen en weer). Na herberekenen
// meteen. Fietsen en lopen: dan altijd meteen iets (19 dec, zie eerste in stem.js)
const VOICE_GO = 8;
function voiceGo(n, p) {
  if (n.voiceGo) return true;
  if (!n.goNow) {
    if (!n.startP) n.startP = p;
    if (dist(p, n.startP) < VOICE_GO) return false;
  }
  n.voiceGo = true;
  return true;
}

// ---------- Voorbeeld van de instructies (?navdemo=1) ----------
// Rijdt de demo-route, maar toont om de paar seconden een volgende soort instructie
// (eerst met afstand, dan 'Nu'), met de stem erbij.
const RBTDEMO = new URLSearchParams(location.search).has('rbtdemo');
const NAVDEMO = new URLSearchParams(location.search).has('navdemo') || RBTDEMO;
const NAVDEMO_STEPS = [
  [800, { type: 20, sign: { exit_number_elements: [{ text: '16' }], exit_toward_elements: [{ text: 'Utrecht-Centrum' }] } }],
  [300, { type: 26, roundabout_exit_count: 2, street_names: ['Croeselaan'] }],
  [200, { type: 10, street_names: ['Jaarbeursplein'] }],
  [500, { type: 18, street_names: ['A2'], sign: { exit_toward_elements: [{ text: 'Amsterdam' }] } }],
  [300, { type: 25, street_names: ['A2'] }],
  [1000, { type: 24, sign: { exit_branch_elements: [{ text: 'A9' }], exit_toward_elements: [{ text: 'Haarlem' }] } }],
  [800, { type: 21, sign: { exit_number_elements: [{ text: '3' }], exit_toward_elements: [{ text: 'Amstelveen' }] } }],
  [200, { type: 26, roundabout_exit_count: 4, street_names: ['Bovenkerkerweg'] }],
  [100, { type: 15, street_names: ['Keizersgracht'] }],
  [300, { type: 5, leg: 0 }],
];
// ?rbtdemo=1: alle soorten rotondes achter elkaar (afslag, richting van de afslag)
const RBTDEMO_STEPS = [[1, 135, 'Scherp rechts'], [1, 90, 'Rechts'], [2, 45, 'Schuin rechts'], [2, 0, 'Rechtdoor'], [3, -45, 'Schuin links'],
  [3, -90, 'Links'], [4, -135, 'Scherp links'], [4, 180, 'Keren'], [5, -150, 'Ver rond']]
  .map(([k, a, t]) => [200, { type: 26, roundabout_exit_count: k, demoAngle: a, street_names: [t] }]);
const navDemo = { t0: 0, key: '' };
function navDemoFrame() {
  if (!navDemo.t0) navDemo.t0 = Date.now();
  const steps = RBTDEMO ? RBTDEMO_STEPS : NAVDEMO_STEPS;
  const STEP = 8000, t = Date.now() - navDemo.t0, k = Math.floor(t / STEP) % steps.length;
  const [far, m] = steps[k], now = t % STEP >= 4500;
  const d = now ? 10 : far, key = k + (now ? 'n' : 'f');
  if (key !== navDemo.key) {
    navDemo.key = key;
    const clip = voiceClip(m, false), dist = VOICE_DIST.find(([v]) => v <= far);
    if (voice.on && clip) voicePlay(now ? [clip] : [dist[1], clip]);
  }
  return { m, d };
}
// Na de eerste positie meteen een route starten
function navDemoStart() {
  if (!NAVDEMO || state.nav || !state.fix || navDemo.started) return;
  navDemo.started = true;
  openSheet();
  stops = [HERE, { lat: 52.1561, lon: 5.3878, name: 'Voorbeeldrit' }];
  showPane('overview');
  renderStops();
  computePreview().then(() => { if (previewNav && planning()) confirmPreview(); });
}

// ---------- Demo-modus (?demo=1): rijdt zelf over de route ----------
const demo = { along: 0, speed: 0, pos: [5.1125, 52.0868], heading: 0, t0: Date.now() };

function pointAlong(n, s) {
  let i = 0;
  while (i < n.cum.length - 2 && n.cum[i + 1] < s) i++;
  const a = n.shape[i], b = n.shape[i + 1];
  const seg = n.cum[i + 1] - n.cum[i];
  const f = seg ? Math.min(1, Math.max(0, (s - n.cum[i]) / seg)) : 0;
  return { pt: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], heading: bearing(a, b) };
}

// ---------- Route testen zonder te fietsen: de route afspelen ----------
// Met "Route testen" aan staat in het overzicht een afspeelknop: de route wordt live gereden, met de stem erbij (18
// dec: "dan hoef ik niet steeds op de fiets te stappen"). Elke halve seconde een stap: de app denkt dat je 18 km/u
// fietst (lopen 5, auto 50), alleen de klok gaat sneller. Twee keer zo snel zodra de stem iets zegt, tot en met de
// afslag, kruising of stop waar het over gaat (zie simHeard); daartussen vier keer (19 dec). De klok van de stem
// loopt mee (navClock): "25 seconden niks gehoord" is dan ook 25 seconden fietsen. De echte GPS telt dan niet mee.
// Stoppen met de knop van de route; na aankomst weer de echte positie.
const sim = { on: false, timer: 0, nav: null, along: 0, end: 0, slowTo: 0, clock: 0, v: 0, x: 0, real: null, stops: null, mode: '' };
function navClock() { return sim.on ? sim.clock : Date.now(); }
// Een woord in een zin dat een actie is (een afslag, een stop), niet "over 100 meter", "daarna" of "rechtdoor"
const SIM_ACT = /^(links|rechts)-aanhouden$|^volg-|af$|^rotonde|^bestemming$|^tussenstop|^veerpont|^afrit|^oprit|^invoegen$|^keer-om$/;
function simHeard(keys) {
  const n = state.nav;
  if (!n) return;
  const along = n.along || 0, count = keys.filter(k => SIM_ACT.test(k)).length;
  let to = along;
  if (count) {
    // De laatste actie uit de zin ("rechtsaf, daarna linksaf": tot en met linksaf); te ver weg (een vroege
    // aankondiging met de auto): alleen tijdens de zin zelf
    const acts = n.stem ? n.stem.punten.filter(p => p.los.some(k => SIM_ACT.test(k))).map(p => p.at) : n.maneuvers.filter(m => !m.quiet && !SKIP_TYPES.has(m.type)).map(m => n.cum[m.begin_shape_index]);
    const ahead = acts.filter(x => x > along + 1), at = ahead.length ? ahead[Math.min(count, ahead.length) - 1] : Infinity;
    if (at - along < Math.max(400, sim.v * 45)) to = at + 15;
  } else if (n.stem) {
    // De kruising, brug of het park vlak voor je
    const x = voiceAhead(n) - along;
    to = along + (x < 150 ? x : 90) + 15;
  }
  sim.slowTo = Math.max(sim.slowTo, to);
}
function simFix(n, along, v) {
  const { pt, heading } = pointAlong(n, along);
  onFix({ lat: pt[1], lon: pt[0], speed: v, heading: v ? heading : null, acc: 5, t: Date.now(), sim: true });
}
// Na afspelen sta je weer waar je echt bent: de gespeelde plek wordt niet je eigen positie (19 dec: "de tweede keer
// start hij op de plek waar ik was gestopt, ook na opnieuw laden. Ik wil echt helemaal opnieuw beginnen")
function simStop() {
  clearInterval(sim.timer);
  sim.on = false;
  sim.nav = null;
  // De klok van de stem liep vooruit: weer gewoon
  voice.spokeT = 0;
  window.simNoDim = false;
  $('demo-badge').hidden = !DEMO;
  if (state.nav) stopRoute();
  const real = sim.real;
  sim.real = null;
  if (real) onFix({ ...real, speed: 0, heading: null, t: Date.now() });
  // En meteen een verse echte positie
  if (gpsOn) startGps();
}
function simBadge(x) {
  if (sim.x === x) return;
  sim.x = x;
  $('demo-badge').textContent = `AFSPELEN ${x}×`;
}
function simPlay() {
  if (!previewNav) return;
  const n0 = previewNav, v = (n0.mode === 'bicycle' ? 18 : n0.mode === 'pedestrian' ? 5 : 50) / 3.6;
  // Waar je echt bent, voor na het afspelen
  if (state.fix && !state.fix.sim) sim.real = state.fix;
  // Ook bij Recent, net als een gewone rit (Rik, 25 dec). Nu al, voor de gespeelde plek je positie wordt
  rememberStart(filled(), n0);
  sim.stops = [...stops];
  sim.mode = n0.mode;
  sim.on = true;
  // Afspelen is er voor de stem: een eerder gedempte rit telt niet
  voice.muted = false;
  sim.v = v;
  sim.clock = Date.now();
  sim.slowTo = 0;
  sim.x = 0;
  window.simNoDim = true;
  simBadge(2);
  $('demo-badge').hidden = false;
  // Eerst op het begin van de route staan, dan gewoon starten zoals met de groene knop
  simFix(n0, 0, 0);
  confirmPreview();
  sim.nav = null;
  sim.end = 0;
  clearInterval(sim.timer);
  sim.timer = setInterval(() => {
    const n = state.nav;
    if (!n || !sim.on) { simStop(); return; }
    // Een nieuwe route (herberekend): verder vanaf waar je op die route bent
    if (n !== sim.nav) { sim.nav = n; sim.along = n.along || 0; sim.slowTo = Math.min(sim.slowTo, sim.along); }
    // Twee keer zo snel: de stem praat nog, of de actie waar hij over ging komt nog
    const talking = voice.ac && voice.playing.length && voice.endAt > voice.ac.currentTime;
    const x = talking || sim.along < sim.slowTo ? 2 : 4;
    simBadge(x);
    sim.clock += x * 500;
    if (sim.along >= n.total - 1) {
      simFix(n, n.total, 0);
      // Aangekomen: de app sluit de route zelf na 15 seconden (zie updateNav); dan stopt het afspelen
      if (++sim.end > 40) simStop();
      return;
    }
    // Per halve seconde een seconde (2×) of twee seconden (4×) fietsen
    sim.along = Math.min(n.total, sim.along + v * x / 2);
    simFix(n, sim.along, v);
  }, 500);
}
$('qplay').addEventListener('click', e => { e.stopPropagation(); simPlay(); });

function startDemo() {
  $('demo-badge').hidden = false;
  if (NAVDEMO) { voice.on = true; syncVoice(); setInterval(navDemoStart, 1000); }
  setInterval(() => {
    const n = state.nav;
    if (n && demo.along < n.total - 5) {
      const k = (Date.now() - demo.t0) / 1000;
      const base = travelMode === 'bicycle' ? 18 : travelMode === 'pedestrian' ? 5 : (state.limit || 50);
      const target = base * (1 + 0.15 * Math.sin(k / 8)) / 3.6;
      demo.speed += Math.max(-3, Math.min(2.5, (target - demo.speed) * 0.35));
      demo.along = Math.min(n.total, demo.along + demo.speed);
      const { pt, heading } = pointAlong(n, demo.along);
      demo.pos = pt;
      demo.heading = heading;
    } else {
      demo.speed = Math.max(0, demo.speed - 3);
    }
    onFix({ lat: demo.pos[1], lon: demo.pos[0], speed: demo.speed, heading: demo.speed > 0.5 ? demo.heading : null, acc: 6, t: Date.now() });
  }, 1000);
}

renderBar();

// De app zelf ook zonder bereik kunnen openen (zie sw.js)
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

// ---------- Back-up: je gegevens bewaard buiten de telefoon ----------
// Eén geheime code per gebruiker; de link met die code (#herstel=…) haalt alles terug na opnieuw
// installeren of op een ander toestel. Uit de code volgen het adres van de back-up, de schrijfsleutel
// en de sleutel waarmee alles op de telefoon versleuteld wordt: de server ziet alleen onleesbare tekst.
const BACKUP_URL = 'https://verlocidad-backup.verlocidad.workers.dev';
const BACKUP_KEYS = ['bookmarks1', 'ovOff', 'sharePick', 'sportPick', 'sportChips', 'shopsPick', 'shopsChips', 'culturePick', 'cultureChips', 'foodPick', 'foodChips', 'outPick', 'outChips', 'archPick', 'voiceName', 'favorites', 'listTab', 'mapKind', 'nearCat', 'parkNoPermit', 'parkPermits', 'pins',
  'moreText', 'recent', 'routes', 'savedRoutes', 'screenOn', 'traffic', 'trailOff2', 'travelMode', 'walks'];
const store = {
  get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* geen opslag */ } },
};
sharePick = (store.get('sharePick') || 'name,addr,geo').split(',').filter(k => SHARE_PARTS[k]);
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const shaBytes = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');

async function backupKeys(secret) {
  const key = await crypto.subtle.importKey('raw', await shaBytes('vv-k:' + secret), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return { id: hex(await shaBytes('vv-id:' + secret)).slice(0, 32), w: hex(await shaBytes('vv-w:' + secret)), key };
}
function backupSecret(make) {
  let s = store.get('backupKey');
  if (!s && make) { s = b64u(crypto.getRandomValues(new Uint8Array(16))); store.set('backupKey', s); }
  return s;
}
const backupLink = s => location.origin + location.pathname + '#herstel=' + s;
const secretFrom = text => { const m = /herstel=([A-Za-z0-9_-]{20,})/.exec(text || ''); return m && m[1]; };
// Wat er nu bewaard is; leeg = niets om te bewaren
function backupSnapshot() {
  const data = {};
  for (const k of BACKUP_KEYS) { const v = store.get(k); if (v != null) data[k] = v; }
  return data;
}
const hasData = d => ['recent', 'favorites', 'pins', 'routes', 'savedRoutes', 'walks', 'parkPermits']
  .some(k => d[k] && d[k] !== '[]' && d[k] !== '{}');

async function backupPush(keepalive = false) {
  const secret = backupSecret(false);
  const data = backupSnapshot();
  const snap = JSON.stringify(data);
  if (!secret && !hasData(data)) return;
  if (secret && store.get('backupSent') === hex(await shaBytes(snap))) return;
  const s = secret || backupSecret(true);
  const { id, w, key } = await backupKeys(s);
  const t = Date.now();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const enc = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify({ v: 1, t, data }))));
  const body = b64u(new Uint8Array([...iv, ...enc]));
  try {
    const r = await fetch(`${BACKUP_URL}/b/${id}`, { method: 'PUT', headers: { 'X-Write': w, 'Content-Type': 'text/plain' }, body, keepalive });
    if (!r.ok) return;
    store.set('backupSent', hex(await shaBytes(snap)));
    store.set('backupT', String(t));
  } catch (e) { /* geen netwerk: de volgende keer */ }
}

// Haalt de back-up op; null = (nog) geen back-up, throws bij netwerkfout of verkeerde sleutel
async function backupPull(secret) {
  const { id, key } = await backupKeys(secret);
  const r = await fetch(`${BACKUP_URL}/b/${id}`, { cache: 'no-store' });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('back-up niet bereikbaar');
  const raw = unb64u(await r.text());
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, key, raw.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}
async function backupApply(secret, pack) {
  for (const k of BACKUP_KEYS) store.set(k, pack ? pack.data[k] : store.get(k));
  store.set('backupKey', secret);
  store.set('backupSent', hex(await shaBytes(JSON.stringify(backupSnapshot()))));
  store.set('backupT', String(pack ? pack.t : 0));
}

// Een herstel-link gebruiken: gegevens van de link ophalen en de app opnieuw laden
async function backupRestore(text) {
  const secret = secretFrom(text);
  if (!secret) { toast('Dat is geen herstel-link.'); return; }
  if (secret === backupSecret(false)) { toast('Deze link hoort al bij dit toestel.'); return; }
  let pack;
  try { pack = await backupPull(secret); } catch (e) { toast('Herstellen lukt nu niet. Controleer je internet en probeer het opnieuw.'); return; }
  if (hasData(backupSnapshot()) && !confirm(t('De gegevens van de link vervangen wat er nu op dit toestel staat. Doorgaan?'))) return;
  await backupApply(secret, pack);
  location.replace(location.origin + location.pathname);
}
async function pasteRestore() {
  let text = '';
  try { text = await navigator.clipboard.readText(); } catch (e) { /* plakken niet toegestaan */ }
  if (!secretFrom(text)) text = prompt(t('Plak hier je herstel-link')) || '';
  if (text) backupRestore(text);
}

function openBackupSheet() {
  const secret = backupSecret(true);
  const body = parkSheetShell('Back-up', 'Je gegevens terug na opnieuw installeren', '<i class="ti ti-cloud-upload bkic" aria-hidden="true"></i>');
  body.insertAdjacentHTML('beforeend', `<div class="bkstat"></div>
    <div class="bklink"></div>
    <div class="bkbtns"><button type="button" class="bkshare"><i class="ti ti-share" aria-hidden="true"></i>Deel link</button>
    <button type="button" class="bkcopy"><i class="ti ti-copy" aria-hidden="true"></i>Kopieer</button></div>
    <div class="vexpl">Bewaar deze link: mail hem naar jezelf of zet hem in WhatsApp. Na opnieuw installeren, of op een ander toestel,
    open je de app en tik je op <b>Menu › Back-up › Herstel-link plakken</b>. Toestellen met dezelfde link delen hun gegevens.
    Wie de link heeft, kan je gegevens zien, ook je thuisadres en vergunning. Deel hem dus alleen met jezelf.</div>
    <ul class="vlist"><li class="vadd" role="button"><i class="ti ti-clipboard" aria-hidden="true"></i>Herstel-link plakken</li></ul>`);
  const stat = () => {
    const t = +store.get('backupT');
    body.querySelector('.bkstat').textContent = t
      ? 'Laatste back-up: ' + new Date(t).toLocaleString(LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
      : 'Nog geen back-up: die komt zodra je iets zoekt of bewaart.';
  };
  stat();
  const link = backupLink(secret);
  body.querySelector('.bklink').textContent = link;
  body.querySelector('.bkshare').addEventListener('click', () => {
    if (navigator.share) navigator.share({ title: t('Verlocidad herstel-link'), url: link }).catch(() => {});
    else body.querySelector('.bkcopy').click();
  });
  body.querySelector('.bkcopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(link); toast('Link gekopieerd'); } catch (e) { toast('Kopiëren lukt niet; houd de link ingedrukt.'); }
  });
  body.querySelector('.vadd').addEventListener('click', () => { closeParkSheet(); pasteRestore(); });
  backupPush().then(stat);
}
$('backupmenu').addEventListener('click', e => { e.stopPropagation(); toggleMapMenu(false); openBackupSheet(); });

{
  // Geopend via een herstel-link (in Safari of op Android): meteen terugzetten
  const linked = secretFrom(location.hash);
  if (linked) {
    history.replaceState(null, '', location.pathname + location.search);
    backupRestore(location.hash || '#herstel=' + linked);
  }
  // Geopend via een gedeelde plek
  openPlaceLink();
  // Bij het openen: heeft een ander toestel met dezelfde link iets nieuwers bewaard en is hier
  // niets veranderd, dan dat overnemen (opnieuw laden zolang je de app nog niet hebt aangeraakt)
  const secret = !linked && backupSecret(false);
  if (secret) {
    (async () => {
      const pack = await backupPull(secret).catch(() => null);
      const mine = hex(await shaBytes(JSON.stringify(backupSnapshot())));
      if (pack && pack.t > +store.get('backupT') && mine === store.get('backupSent') && !state.started) {
        await backupApply(secret, pack);
        location.reload();
      }
    })();
  }
  // Bewaren: elke halve minuut als er iets veranderd is, en als je de app wegklikt
  setInterval(() => backupPush(), 30000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') backupPush(true); });
}
