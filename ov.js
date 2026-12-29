'use strict';
// ---------- OV-planner ----------
// Reizen met trein, tram, metro, bus en boot, van Transitous (transitous.org): een gratis dienst van vrijwilligers,
// voor open en niet-commerciele apps. Zuinig mee omgaan: een aanvraag per zoekopdracht, en hooguit drie extra per tussenstop.
// Dit bestand hoort bij de planner in app.js en gebruikt wat daar staat (stops, map, previewData, $).
// Buiten de planner telt OV als lopen (zie setTravelMode).
const OV_API = 'https://api.transitous.org/api/v5/plan';
const OV_MAX = 3;
const OV_STAY = [0, 15, 30, 45, 60, 90, 120, 180, 240, 360, 480];
const ov = {
  trips: [], sel: 0,
  steps: false,       // het stappenoverzicht staat open in plaats van de lijst
  when: '',           // gekozen vertrektijd (JJJJ-MM-DDTUU:MM), leeg = nu
  tz: undefined,      // tijdzone van het vertrekpunt
  at: 0, busy: false,
  live: null,         // de reis waarvan je nu een stuk loopt: { trips, sel, stops, dest }
};
const ovMemo = new Map();
// Welk vervoer mee mag doen (namen van Transitous). Staat alles aan, dan vragen we gewoon alles, ook een kabelbaan
const OV_KINDS = {
  Trein: 'HIGHSPEED_RAIL,LONG_DISTANCE,NIGHT_RAIL,REGIONAL_RAIL,SUBURBAN', Metro: 'SUBWAY', Tram: 'TRAM,FUNICULAR,AERIAL_LIFT', Bus: 'BUS,COACH', Boot: 'FERRY',
};
let ovOff = (store.get('ovOff') || '').split(',').filter(k => OV_KINDS[k]);
const ovKinds = () => Object.keys(OV_KINDS).filter(k => !ovOff.includes(k));

// Tijden staan in de tijd van die plek zelf
const ovClock = (iso, tz) => new Date(iso).toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit', timeZone: tz });
const ovDate = (d, tz) => d.toLocaleDateString('en-CA', { timeZone: tz });
const ovDay = (iso, tz) => (ovDate(new Date(iso), tz) === ovDate(new Date(), tz) ? ''
  : new Date(iso).toLocaleDateString(LOCALE, { weekday: 'short', timeZone: tz }).replace('.', '') + ' ');
const ovSecs = (a, b) => (new Date(b) - new Date(a)) / 1000;
// Een ingevulde tijd is de tijd op het vertrekpunt
function ovWhen() {
  if (!ov.when) return new Date();
  const utc = new Date(ov.when + ':00Z'), there = new Date(utc.toLocaleString('sv-SE', { timeZone: ov.tz }).replace(' ', 'T') + 'Z');
  return new Date(utc - (there - utc));
}

async function ovPlan(a, b, date) {
  const time = new Date(Math.floor(date / 6e4) * 6e4).toISOString();
  const url = `${OV_API}?` + new URLSearchParams({ fromPlace: `${a.lat.toFixed(5)},${a.lon.toFixed(5)}`, toPlace: `${b.lat.toFixed(5)},${b.lon.toFixed(5)}`, time, numItineraries: 5,
    ...(ovOff.length ? { transitModes: ovKinds().map(k => OV_KINDS[k]).join(',') } : {}) });
  // Ook wat nog onderweg is telt: twee reizen die tegelijk aankomen, vragen samen maar een keer
  const hit = ovMemo.get(url);
  if (hit && Date.now() - hit.at < 60000) return hit.trips;
  if (ovMemo.size > 40) ovMemo.clear();
  // Een keer opnieuw als het even niet lukt
  const trips = ovFetch(url).catch(() => new Promise(ok => setTimeout(ok, 1500)).then(() => ovFetch(url)));
  ovMemo.set(url, { at: Date.now(), trips });
  trips.catch(() => ovMemo.delete(url));
  return trips;
}
async function ovFetch(url) {
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 20000);
  try {
    const res = await fetch(url, { signal: stop.signal });
    if (!res.ok) throw new Error('fout ' + res.status);
    const d = await res.json();
    // Een loopstukje kan ook als vervallen gemarkeerd zijn; alleen de ritten zelf tellen
    return [...(d.itineraries || []), ...(d.direct || [])].filter(x => !x.legs.some(l => l.cancelled && l.mode !== 'WALK')).map(ovTrip);
  } catch (e) {
    throw e.name === 'AbortError' ? new Error('te traag') : e instanceof TypeError ? new Error('geen verbinding') : e;
  } finally { clearTimeout(timer); }
}
// "Amsterdam, Rijksmuseum": zonder de plaatsnaam ervoor, die past niet op de kaart en in de stappen
const ovName = n => n.replace(/^[^,\d]+, (?=.{3})/, '');
function ovTrip(i) {
  const legs = i.legs.map((l, q) => {
    const walk = l.mode === 'WALK', p = x => ({ name: ovName(x.name), lat: x.lat, lon: x.lon, tz: x.tz });
    const g = l.legGeometry, k = 10 ** (6 - g.precision);
    const leg = { walk, mode: l.mode, a: l.startTime, b: l.endTime, sa: l.scheduledStartTime, live: !!l.realTime, from: p(l.from), to: p(l.to), m: l.distance || 0,
      line: decodePolyline6(g.points).map(c => (k === 1 ? c : [c[0] * k, c[1] * k])), stops: (l.intermediateStops || []).map(p) };
    if (walk) { leg.tube = ovTransfer(i.legs, q) && !ovOutLeg(i.legs, q); return leg; }
    // Rare codes uit de brondata ("NLAMA -> GBSPX", "SOFA") niet tonen
    const n = l.routeShortName || l.displayName || '', h = l.headsign || '';
    leg.name = !n || n.includes('->') || n.length > 14 ? l.agencyName || n : n;
    leg.head = /^[A-Z]{4}$/.test(h) ? '' : h;
    const spoor = x => /RAIL|SUBURBAN/.test(l.mode) && x.track || '';
    leg.track = spoor(l.from);
    leg.trackTo = spoor(l.to);
    leg.route = l.routeId;
    // De kleur van de vervoerder; geeft die er geen (of bijna wit), dan het blauw van de app
    const c = /^[0-9a-f]{6}$/i.test(l.routeColor || '') ? l.routeColor : '';
    const light = c && [0, 2, 4].reduce((s, j, q) => s + parseInt(c.substr(j, 2), 16) * [.3, .59, .11][q], 0);
    const own = c && light < 235;
    leg.color = own ? '#' + c : '#1F6FE0';
    leg.ink = own ? (/^[0-9a-f]{6}$/i.test(l.routeTextColor || '') ? '#' + l.routeTextColor : light > 150 ? '#000000' : '#ffffff') : '#ffffff';
    return leg;
  });
  return { a: i.startTime, b: i.endTime, legs, out: ovOutside(i.legs) };
}
// Overstappen van of op de metro via de straat, naar een ander station: dan ga je de poortjes uit en kost het een extra kaartje
// (Rik, 29 dec). De dienst zegt niets over poortjes, dus: een ander station (eigen nummer en een andere naam), en minstens driekwart
// van het looppad op straathoogte of hoger. Een ondergrondse gang tussen twee stations telt dus niet
const OV_METRO = /^(SUBWAY|METRO)$/, OV_CITY = /^(SUBWAY|METRO|REGIONAL_RAIL|SUBURBAN)$/;
const OV_COMMON = ['underground', 'saint', 'place', 'porte', 'street'];
const ovStem = n => ovWords(n.replace(/\(.*?\)/g, '')).filter(w => !OV_COMMON.includes(w));
// Is dit loopstuk een overstap van of op de metro?
function ovTransfer(legs, i) {
  const p = legs[i - 1], n = legs[i + 1];
  return legs[i].mode === 'WALK' && !!p && !!n && [p, n].every(x => OV_CITY.test(x.mode)) && [p, n].some(x => OV_METRO.test(x.mode));
}
function ovOutLeg(legs, i) {
  if (!ovTransfer(legs, i)) return false;
  const l = legs[i], a = l.from, b = l.to, words = ovStem(a.name);
  if ((a.parentId && a.parentId === b.parentId) || a.name === b.name || ovStem(b.name).some(w => words.includes(w))) return false;
  const len = q => (l.steps || []).filter(q).reduce((s, x) => s + x.distance, 0), all = len(() => true);
  return all > 30 && len(x => x.fromLevel >= 0 && x.toLevel >= 0) >= all * .75;
}
const ovOutside = legs => legs.some((l, i) => ovOutLeg(legs, i));
// Alleen als er echt geen andere reis is, blijft zo'n overstap staan
const ovInside = list => { const good = list.filter(t => !t.out); return good.some(t => ovRides(t).length) ? good : list; };
const ovRides = tr => tr.legs.filter(l => !l.walk);
// Bij een adres klopt de tijdzone niet altijd (Londen kreeg de Nederlandse): die van de halte ernaast nemen
function ovZones(tr) {
  tr.legs.forEach((l, i) => {
    if (!l.walk) return;
    const next = tr.legs.slice(i).find(x => !x.walk), prev = tr.legs.slice(0, i).reverse().find(x => !x.walk);
    const tz = next ? next.from.tz : prev && prev.to.tz;
    if (tz) l.from.tz = l.to.tz = tz;
  });
  return tr;
}
// De beste paar: eerst wat door geen andere reis verslagen wordt (later weg en eerder daar), op vertrektijd
function ovPick(list) {
  const seen = new Set(), better = (x, y) => x !== y && x.a >= y.a && x.b <= y.b && (x.a > y.a || x.b < y.b);
  const uniq = list.filter(x => { const k = [x.a, x.b, ...ovRides(x).map(l => l.name)].join('|'); return !seen.has(k) && seen.add(k); });
  // Met dezelfde lijn voorbij het station en weer terug
  const back = x => ovRides(x).some((l, i, r) => i && l.route === r[i - 1].route && l.name === r[i - 1].name);
  const rank = x => (uniq.some(y => better(y, x)) ? 1 : 0) + (back(x) ? 2 : 0);
  return uniq.map(x => ({ x, r: rank(x) })).sort((p, q) => p.r - q.r || (p.x.b < q.x.b ? -1 : p.x.b > q.x.b ? 1 : 0))
    .slice(0, OV_MAX).map(o => o.x).sort((p, q) => (p.a < q.a ? -1 : p.a > q.a ? 1 : p.b < q.b ? -1 : 1));
}
// ---------- Begint of eindigt de reis bij een station, dan geen loopstukje door dat station ----------
const ovWords = n => n.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^\p{L}]+/u).filter(w => w.length > 3 && !['station', 'gare'].includes(w));
// Is deze plek zelf een station? Een adres of je eigen positie ernaast niet: daar loop je echt
async function ovStation(s) {
  const name = s.here ? '' : withoutPostcode(s.name || '').split(',')[0];
  if (!name || /\d/.test(name)) return false;
  if (/\b(station|terminal|gare|bahnhof|hauptbahnhof|hbf|stazione|estaci[oó]n|esta[cç][aã]o)\b/i.test(name)) return true;
  const words = ovWords(name);
  return (await loadStations()).some(x => dist([x[2], x[1]], ll(s)) < 300 && ovWords(x[0]).some(w => words.includes(w)));
}
// Het perron van de trein of metro ligt bij dat station (dus niet: de tram om de hoek, of een ander station)
const ovAtStation = (s, stop, ride) => /RAIL|SUBURBAN|SUBWAY|METRO/.test(ride.mode) && dist(ll(s), ll(stop)) < 350;
// Alles voor de laatste trein vanaf je beginstation valt weg (ook een bus om het blok terug naar datzelfde station), en alles na
// de eerste trein die op je eindstation aankomt
function ovTrim(tr, a, b, aStation, bStation) {
  let legs = tr.legs, near = false;
  const from = aStation ? legs.reduce((n, l, i) => (!l.walk && ovAtStation(a, l.from, l) ? i : n), -1) : -1;
  if (from > 0) { legs = legs.slice(from); near = true; }
  const to = bStation ? legs.findIndex(l => !l.walk && ovAtStation(b, l.to, l)) : -1;
  if (to >= 0) legs = legs.slice(0, to + 1);
  if (legs.length === tr.legs.length) return tr;
  if (near) legs[0] = { ...legs[0], near };
  return { a: legs[0].a, b: legs.at(-1).b, legs };
}
const ovBest = list => list.reduce((s, x) => (!s || x.b < s.b || (x.b === s.b && x.a > s.a) ? x : s), null);
// Door de tussenstops heen: per reis verder vanaf de aankomst, plus hoelang je daar blijft
async function ovSearch(pts, stays, places) {
  const station = await Promise.all(places.map(ovStation));
  const plan = async (k, when) => ovInside(await ovPlan(pts[k], pts[k + 1], when)).map(tr => ovTrim(tr, pts[k], pts[k + 1], station[k], station[k + 1]));
  let trips = ovPick(await plan(0, ovWhen()));
  for (let k = 1; k < pts.length - 1; k++) {
    const found = await Promise.all(trips.map(async tr => {
      const next = ovBest(await plan(k, new Date(+new Date(tr.b) + stays[k] * 6e4)));
      return next && { a: tr.a, b: next.b, legs: [...tr.legs, ...next.legs.map((l, i) => (i ? l : { ...l, via: k, arr: tr.b }))] };
    }));
    trips = ovPick(found.filter(Boolean));
  }
  return trips.map(ovZones);
}

// ---------- Zoeken vanuit de planner (zie computePreview) ----------
async function ovLoad(seq, pts, { fitted = false, note, undo = null } = {}) {
  const stays = filled().map(s => s.stay || 0);
  ov.busy = true;
  ovRender();
  $('psum').textContent = 'Route berekenen…';
  const show = msg => { ov.busy = false; $('psum').textContent = msg; ovRender(); };
  try {
    if (!navigator.onLine) throw new Error('geen verbinding');
    const trips = await ovSearch(pts, stays, filled());
    if (seq !== previewSeq) return;
    ov.trips = trips;
    ov.sel = Math.max(0, trips.indexOf(ovBest(trips)));
    ov.at = Date.now();
    if (trips.length) ov.tz = trips[0].legs[0].from.tz;
    else ov.steps = false;
    show(trips.length ? '' : 'Geen reis met OV gevonden');
  } catch (e) {
    if (seq !== previewSeq) return;
    // Alleen de tijd veranderd: de reizen die er stonden blijven staan
    if (undo && ov.trips.length) {
      undo();
      show('');
      $('qok').disabled = false;
      toast('Route berekenen lukt niet: ' + e.message);
      return;
    }
    ov.trips = [];
    ov.steps = false;
    show('Route berekenen lukt niet: ' + e.message);
  }
  previewData = { coords: [], pts, routes: null, sel: 0, note, ov: true, fitted };
  $('qok').disabled = !ov.trips.length;
  drawPreview();
}
// Opnieuw zoeken met dezelfde adressen (andere tijd of verblijfstijd): de kaart blijft staan
function ovAgain(undo = () => {}) {
  const pts = filled().map(resolveStop);
  if (!ovOn || pts.length < 2 || pts.some(p => !p)) return;
  $('qok').disabled = true;
  ovLoad(++previewSeq, pts, { fitted: true, undo });
}
function ovClear() {
  ov.trips = [];
  ov.steps = false;
  ov.busy = false;
  ovRender();
}
// Een nieuwe planner: weer vanaf nu
function ovNew() { ov.when = ''; ov.tz = undefined; ovClear(); }

// ---------- De kaartjes ----------
const ovIcon = m => (m === 'BUS' || m === 'COACH' ? 'ti-bus' : m === 'FERRY' ? 'ti-ship' : m === 'AIRPLANE' ? 'ti-plane' : 'ti-train');
const ovEl = (tag, cls, html = '', text = null) => { const e = document.createElement(tag); if (cls) e.className = cls; e.innerHTML = html; if (text != null) e.append(text); return e; };
function ovBadge(l, plain) {
  const e = ovEl('span', 'ovbadge', plain ? '' : iconHtml(ovIcon(l.mode)), l.name);
  e.dataset.nt = '';
  e.style.cssText = `background:${l.color};color:${l.ink}`;
  return e;
}
function ovHead(tr) {
  const first = tr.legs[0], last = tr.legs.at(-1);
  const e = ovEl('span', 'ovhead');
  const times = ovEl('span', '', '', `${ovDay(tr.a, first.from.tz)}${ovClock(tr.a, first.from.tz)} – ${ovClock(tr.b, last.to.tz)}`);
  times.dataset.nt = '';
  e.append(times, ovEl('b', '', '', fmtDuration(ovSecs(tr.a, tr.b))));
  return e;
}
function ovRender() {
  const card = $('overview'), on = ovOn && filled().length > 1, steps = on && ov.steps && ov.trips.length > 0;
  card.classList.toggle('ov', on);
  card.classList.toggle('ovsteps', steps);
  $('ovbox').hidden = !on || steps;
  $('ovcards').hidden = !steps;
  if (!on) return;
  $('ovtime').textContent = ov.when ? `Vertrek ${ovDay(ovWhen(), ov.tz)}${ovClock(ovWhen(), ov.tz)}` : 'Vertrek nu';
  if ($('ovwhen').value !== ov.when) $('ovwhen').value = ov.when;
  ovModes();
  card.classList.toggle('ovbusy', ov.busy);
  if (steps) { ovCards(); return; }
  $('ovcards').textContent = '';
  const list = $('ovlist'), y = list.scrollTop;
  list.textContent = '';
  ov.trips.forEach((tr, i) => {
    const b = ovEl('button', 'ovtrip'), rides = ovRides(tr), row = ovEl('span', 'ovlines');
    b.type = 'button';
    b.setAttribute('aria-pressed', String(i === ov.sel));
    row.append(...(rides.length ? rides.map(l => ovBadge(l, rides.length > 3)) : [ovEl('span', '', iconHtml('ti-walk'))]));
    b.append(ovHead(tr), row);
    b.addEventListener('click', () => ovSelect(i));
    list.append(b);
  });
  list.scrollTop = y;
  const sel = list.children[ov.sel];
  if (sel && planning()) sel.scrollIntoView({ block: 'nearest' });
  // Schuift de lijst, dan is omlaag vegen daar schuiven; anders klapt het de planner in
  list.classList.toggle('scrolls', list.scrollHeight > list.clientHeight + 2);
}
// Een andere reis: op de kaart en in de lijst; in de lijst blijft de kaart staan
function ovSelect(i) {
  if (i === ov.sel || !ov.trips[i]) return;
  ov.sel = i;
  if (!ov.steps) ovRender();
  else [...$('ovcards').children].forEach((c, k) => c.classList.toggle('on', k === i));
  ovDraw();
  if (ov.steps) ovFit();
}
// De stappen van elke reis naast elkaar; de vorige en volgende piepen opzij
function ovCards() {
  const box = $('ovcards');
  const tops = [...box.querySelectorAll('.ovrows')].map(e => e.scrollTop);
  box.textContent = '';
  ov.trips.forEach((tr, i) => {
    const c = ovEl('div', 'ovcard' + (i === ov.sel ? ' on' : '')), rows = ovEl('div', 'ovrows');
    ovSteps(tr).forEach(r => rows.append(r));
    const btns = ovEl('div', 'pbtns');
    const back = ovEl('button', 'roundbtn stopbig backbig', iconHtml('ti-arrow-left')), go = ovEl('button', 'roundbtn okbig', iconHtml('ti-arrow-ramp-right'));
    back.type = go.type = 'button';
    back.setAttribute('aria-label', 'Terug');
    go.setAttribute('aria-label', 'Navigatie starten');
    back.addEventListener('click', () => { ov.steps = false; ovRender(); ovFit(); });
    go.addEventListener('click', () => ovGo(go));
    go.disabled = !ovWalk(tr);
    btns.append(back, go);
    c.append(ovHead(tr), rows, btns);
    box.append(c);
    // Net geopend en al onderweg: meteen bij de stap van nu
    const now = [...rows.children].filter(r => +new Date(r.dataset.at) <= Date.now() + 60000).at(-1);
    if (tops.length === ov.trips.length) rows.scrollTop = tops[i];
    else if (now && +new Date(tr.b) > Date.now()) rows.scrollTop = now.getBoundingClientRect().top - rows.getBoundingClientRect().top;
  });
  ovLift();
  const on = box.children[ov.sel];
  box.scrollLeft = on.offsetLeft - box.children[0].offsetLeft;
}
// Ingeklapt zakt alles zover als het hoogste kaartje hoog is: een korter kaartje komt dat verschil omhoog, anders is het uit beeld
function ovLift() {
  const cards = [...$('ovcards').children], top = Math.max(0, ...cards.map(c => c.offsetHeight));
  for (const c of cards) c.style.setProperty('--lift', `${c.offsetHeight - top}px`);
}
let ovSlide = 0;
$('ovcards').addEventListener('scroll', () => {
  clearTimeout(ovSlide);
  ovSlide = setTimeout(() => {
    const box = $('ovcards'), n = box.children.length;
    if (box.hidden || n < 2) return;
    ovSelect(Math.max(0, Math.min(n - 1, Math.round(box.scrollLeft / (box.children[1].offsetLeft - box.children[0].offsetLeft)))));
  }, 90);
}, { passive: true });

function ovSteps(tr) {
  const list = filled(), rows = [], legs = tr.legs, last = legs.at(-1);
  const short = s => withoutPostcode(s.name).split(',')[0];
  const row = (cls, color, iso, tz, name, zoom, late = 0) => {
    const r = ovEl('div', 'ovrow ' + cls), time = ovEl('span', 'ovt', '', ovClock(iso, tz)), body = ovEl('div', 'ovx');
    time.dataset.nt = '';
    if (late) time.append(ovEl('em', '', '', `+${late}`));
    r.style.setProperty('--c', color);
    r.dataset.at = iso;
    if (name) { const n = ovEl('div', 'ovn', '', name.replace(/\//g, '/\u200b')); if (name !== 'Huidige locatie') n.dataset.nt = ''; body.append(n); }
    r.append(time, ovEl('span', 'ovr'), body);
    if (zoom) r.addEventListener('click', e => { if (!e.target.closest('.ovstay')) ovZoom(zoom); });
    rows.push(r);
    return body;
  };
  legs.forEach((l, i) => {
    const prev = legs[i - 1], next = legs[i + 1], via = l.via != null;
    const change = l.walk && !via && prev && next && l.from.name === l.to.name;
    const start = i === 0, name = start ? short(list[0]) : via ? short(list[l.via]) : l.from.name;
    // Aankomst bij een tussenstop: de tijd dat je er bent, en hoelang je blijft
    if (via) {
      const body = row('o-walk o-via', '#8E8E93', l.arr, l.from.tz, name, l);
      body.append(ovStay(list[l.via]));
      if (l.walk) {
        const go = ovSecs(l.arr, l.a) >= 60 ? row('o-walk', '#8E8E93', l.a, l.from.tz, '', l) : body;
        go.append(ovEl('div', 'ovi', iconHtml('ti-walk'), `${fmtDuration(ovSecs(l.a, l.b))} lopen`));
        return;
      }
    }
    // Overstappen: ook op welk spoor je aankomt
    const arrive = prev && !prev.walk && !via && prev.trackTo ? [ovEl('div', 'ovi', '', `Aankomst spoor ${prev.trackTo}`)] : [];
    if (l.walk) {
      const body = row('o-walk' + (start ? ' o-start' : ''), '#8E8E93', l.a, l.from.tz, name, l);
      body.append(...(next ? arrive : []), change ? ovEl('div', 'ovi', '', `Overstappen · ${fmtDuration(ovSecs(l.a, next.a))}`) : ovEl('div', 'ovi', iconHtml('ti-walk'), `${fmtDuration(ovSecs(l.a, l.b))} lopen`));
      return;
    }
    // Na een overstap op hetzelfde station de naam niet herhalen
    const same = prev && prev.walk && prev.via == null && i > 1 && prev.from.name === prev.to.name;
    const late = l.live ? Math.round(ovSecs(l.sa, l.a) / 60) : 0;
    const body = row(start ? 'o-start' : '', l.color, l.a, l.from.tz, same || (via && l.near) ? '' : via ? l.from.name : name, l, Math.max(0, late));
    const line = ovEl('div', 'ovi');
    line.append(ovBadge(l));
    if (l.head) { const h = ovEl('span', '', '', ' ' + l.head); h.dataset.nt = ''; line.append(h); }
    const n = l.stops.length + 1;
    body.append(...arrive, line, ovEl('div', 'ovi', '', [l.track && `Spoor ${l.track}`, `${n} ${n > 1 ? 'haltes' : 'halte'}`, fmtDuration(ovSecs(l.a, l.b))].filter(Boolean).join(' · ')));
  });
  row('o-end', 'transparent', tr.b, last.to.tz, short(list.at(-1)), last);
  return rows;
}
// Hoelang je bij een tussenstop blijft: een gewone keuzelijst van de telefoon
function ovStay(s) {
  const e = ovEl('label', 'ovstay'), sel = document.createElement('select'), now = s.stay || 0;
  sel.setAttribute('aria-label', 'Verblijfstijd');
  for (const m of OV_STAY) sel.add(new Option(m ? (m % 60 ? fmtDuration(m * 60) : `${m / 60} u`) : t('Meteen verder'), m, false, m === now));
  sel.addEventListener('change', () => { s.stay = +sel.value; ovAgain(() => { s.stay = now; }); });
  e.append(ovEl('span', '', '', now ? `${now % 60 ? fmtDuration(now * 60) : now / 60 + ' u'} blijven` : 'Meteen verder'), ovEl('i', 'ti ti-chevron-down'), sel);
  return e;
}
$('qok').addEventListener('click', e => {
  if (!ovOn || lookMode()) return;
  e.stopImmediatePropagation();
  if (!ov.trips.length) return;
  ov.steps = true;
  // Een reis die je bekijkt staat bij Recent
  const list = filled();
  saveRecent(list[0].here && list.length === 2 ? place(list[1]) : routeEntry(list, 'ov'));
  ovRender();
  ovFit();
}, true);
let ovTyping = 0;
// Het vervoer kiezen: meer dan een mag, en minstens een blijft aan
function ovModes() {
  $('ovkind').textContent = ovOff.length ? ovKinds().map(k => t(k)).join(', ') : t('Vervoer');
  for (const b of $('ovkinds').children) b.setAttribute('aria-pressed', String(!ovOff.includes(b.dataset.kind)));
}
for (const k of Object.keys(OV_KINDS)) {
  const b = ovEl('button', '', '', k);
  b.type = 'button';
  b.dataset.kind = k;
  b.addEventListener('click', () => {
    const was = ovOff, next = ovOff.includes(k) ? ovOff.filter(x => x !== k) : [...ovOff, k];
    if (next.length === Object.keys(OV_KINDS).length) return;
    const put = list => { ovOff = list; store.set('ovOff', list.join(',')); ovModes(); };
    put(next);
    // Even wachten: vaak tik je er meer dan een aan of uit
    clearTimeout(ovTyping);
    ovTyping = setTimeout(() => ovAgain(() => put(was)), 900);
  });
  $('ovkinds').append(b);
}
$('ovkindbtn').addEventListener('click', () => {
  const open = $('ovkinds').hidden;
  $('ovkinds').hidden = !open;
  $('ovkindbtn').setAttribute('aria-expanded', String(open));
  ovRender();
});
$('ovwhen').addEventListener('click', e => { try { e.target.showPicker(); } catch (err) { /* de telefoon opent hem zelf */ } });
$('ovwhen').addEventListener('change', e => {
  const was = ov.when;
  ov.when = e.target.value;
  $('ovtime').textContent = ov.when ? `Vertrek ${ovDay(ovWhen(), ov.tz)}${ovClock(ovWhen(), ov.tz)}` : 'Vertrek nu';
  // Op de iPhone komt er bij elke draai aan het wiel een wijziging
  clearTimeout(ovTyping);
  ovTyping = setTimeout(() => ovAgain(() => { ov.when = was; }), 900);
});
// Terug in de app met een oude lijst: opnieuw zoeken (niet als je de stappen van een reis bekijkt)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && planning() && ovOn && !ov.steps && !ov.when && !ov.busy && ov.trips.length && Date.now() - ov.at > 120000) ovAgain();
});

// ---------- De reis lopen ----------
// De groene knop bij de stappen: lopen naar de halte (of, later in de reis, naar de volgende halte of je bestemming)
function ovWalk(tr) {
  const walks = tr.legs.filter(l => l.walk && l.m >= 40), now = Date.now();
  return walks.find(l => +new Date(l.b) > now) || walks.at(-1);
}
async function ovGo(btn) {
  const tr = ov.trips[ov.sel], list = filled(), leg = tr && ovWalk(tr);
  if (!leg) { toast('Geen stuk om te lopen'); return; }
  const here = list[0].here && hereNow(), from = here || leg.from;
  const end = tr.legs.at(-1) === leg;
  const viaTo = tr.legs[tr.legs.indexOf(leg) + 1];
  const goal = end ? list.at(-1) : viaTo && viaTo.via != null ? list[viaTo.via] : leg.to;
  const dest = { lat: goal.lat ?? leg.to.lat, lon: goal.lon ?? leg.to.lon, name: goal.here ? leg.to.name : goal.name };
  btn.disabled = true;
  try {
    const [nav] = await fetchRoutes([from, dest], 0, 'pedestrian');
    if (!planning() || !ov.steps) return;
    nav.legStops = [dest];
    const live = { trips: ov.trips, sel: ov.sel, stops: [...stops], when: ov.when, tz: ov.tz, dest };
    setHomeStart(false);
    closeSearch();
    if (here) {
      clearConcept(true);
      voiceFresh();
      voiceWake();
      voiceLoad();
      goLive(nav, dest, false);
    } else showConcept({ nav, stops: [{ lat: from.lat, lon: from.lon, name: short0(list[0]) }, dest], mode: 'pedestrian' });
    ov.live = live;
  } catch (e) {
    toast('Route berekenen lukt niet: ' + e.message);
  } finally { btn.disabled = false; }
}
const short0 = s => withoutPostcode(s.name);
// Loop je nu een stuk van een reis? Dan is de planner die reis
const ovLive = () => (ov.live && (state.nav || state.concept) && state.dest && state.dest.name === ov.live.dest.name ? ov.live : null);
function ovRestore(l) {
  ov.trips = l.trips;
  ov.sel = l.sel;
  ov.when = l.when;
  ov.tz = l.tz;
  ov.at = Date.now();
  ov.steps = true;
}
// Aangekomen bij de halte: de stappen van de reis weer in beeld
function ovArrived(l) {
  openSheet();
  setTravelMode('ov');
  plan.backHome = true;
  stops = l.stops;
  ov.keep = l;
  showOverview();
}

// ---------- De reis op de kaart ----------
const OV_LAYERS = ['ov-walk', 'ov-edge', 'ov-line', 'ov-tube-edge', 'ov-tube', 'ov-dots', 'ov-changes', 'ov-names', 'ov-changenames', 'ov-signs'];
function addOvLayers(m) {
  const dark = mapDark(), cap = { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' };
  const wide = (a, b, c) => ['interpolate', ['linear'], ['zoom'], 5, a, 12, b, 16, c];
  for (const id of ['ovlines', 'ovtubes', 'ovstops', 'ovchanges', 'ovsigns']) m.addSource(id, { type: 'geojson', data: EMPTY_FC });
  m.addLayer({ id: 'ov-walk', type: 'line', source: 'ovlines', filter: ['get', 'walk'], layout: cap, paint: { 'line-color': dark ? '#C7C7CC' : '#8E8E93', 'line-width': 4, 'line-dasharray': [0.1, 1.8] } });
  m.addLayer({ id: 'ov-edge', type: 'line', source: 'ovlines', filter: ['!', ['get', 'walk']], layout: cap, paint: { 'line-color': '#ffffff', 'line-width': wide(6, 9, 12) } });
  m.addLayer({ id: 'ov-line', type: 'line', source: 'ovlines', filter: ['!', ['get', 'walk']], layout: cap, paint: { 'line-color': ['get', 'color'], 'line-width': wide(4, 6, 8) } });
  // Overstap binnen het metrostation: een grijze buis van perron naar perron, zoals bij een gekozen metrolijn (metrocaps in app.js)
  m.addLayer({ id: 'ov-tube-edge', type: 'line', source: 'ovtubes', layout: cap, paint: { 'line-color': dark ? '#C9CDD4' : '#4E5866', 'line-opacity': 0.38, 'line-width': wide(12, 19, 19) } });
  m.addLayer({ id: 'ov-tube', type: 'line', source: 'ovtubes', layout: cap, paint: { 'line-color': dark ? '#3E4146' : '#D8D9D9', 'line-width': wide(9, 15, 15) } });
  // Tussenhaltes pas als ze op het scherm ver genoeg uit elkaar liggen
  m.addLayer({ id: 'ov-dots', type: 'circle', source: 'ovstops', filter: ['>=', ['zoom'], ['get', 'z']], layout: { visibility: 'none' },
    paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, 3, 15, 4.5], 'circle-color': '#ffffff', 'circle-stroke-color': ['get', 'color'], 'circle-stroke-width': 2 } });
  m.addLayer({ id: 'ov-changes', type: 'circle', source: 'ovchanges', layout: { visibility: 'none' },
    paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, ['case', ['get', 'tube'], 2, 3.5], 12, ['case', ['get', 'tube'], 3.5, 6]], 'circle-color': '#ffffff', 'circle-stroke-color': '#1c1c1e', 'circle-stroke-width': ['case', ['get', 'tube'], 2, 2.5] } });
  if (!m.getStyle().glyphs) return;
  const text = { 'text-color': dark ? '#f2f2f7' : '#1c1c1e', 'text-halo-color': dark ? '#1c1c1e' : '#ffffff', 'text-halo-width': 1.5 };
  const label = (size, font) => ({ visibility: 'none', 'text-field': ['get', 'name'], 'text-font': [font], 'text-size': size, 'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
    'text-radial-offset': 0.8, 'text-justify': 'auto', 'text-max-width': 9 });
  m.addLayer({ id: 'ov-names', type: 'symbol', source: 'ovstops', filter: ['>=', ['zoom'], ['+', ['get', 'z'], 1]], layout: label(12, 'Noto Sans Regular'), paint: text });
  m.addLayer({ id: 'ov-changenames', type: 'symbol', source: 'ovchanges', minzoom: 7, layout: label(13, 'Noto Sans Bold'), paint: text });
  m.addLayer({ id: 'ov-signs', type: 'symbol', source: 'ovsigns', filter: ['>=', ['zoom'], ['get', 'z']], layout: { visibility: 'none', 'icon-image': ['get', 'img'], 'icon-padding': 3 } });
}
// Het lijnnummer als bordje; als plaatje op de kaart, zodat haltenamen eromheen schuiven
function ovSign(l) {
  const id = `ov-${l.name}-${l.color}`;
  if (map.hasImage(id)) return id;
  const c = document.createElement('canvas'), x = c.getContext('2d'), font = '600 39px system-ui, -apple-system, sans-serif';
  x.font = font; c.width = Math.ceil(x.measureText(l.name).width) + 48; c.height = 66;
  x.font = font; x.textAlign = 'center'; x.textBaseline = 'middle';
  const box = (d, r) => { x.beginPath(); x.moveTo(d + r, d); x.arcTo(c.width - d, d, c.width - d, c.height - d, r); x.arcTo(c.width - d, c.height - d, d, c.height - d, r); x.arcTo(d, c.height - d, d, d, r); x.arcTo(d, d, c.width - d, d, r); x.fill(); };
  x.fillStyle = '#ffffff'; box(1, 18); x.fillStyle = l.color; box(6, 14);
  x.fillStyle = l.ink; x.fillText(l.name, c.width / 2, c.height / 2 + 2);
  map.addImage(id, x.getImageData(0, 0, c.width, c.height), { pixelRatio: 3 });
  return id;
}
function ovDraw() {
  if (!map.getSource('ovlines')) return;
  const tr = ovOn && planning() && !ov.busy ? ov.trips[ov.sel] : null;
  const set = (id, features) => map.getSource(id).setData({ type: 'FeatureCollection', features });
  if (ovOn && ov.busy) return;
  if (!tr) { for (const id of ['ovlines', 'ovtubes', 'ovstops', 'ovchanges', 'ovsigns']) set(id, []); return; }
  const pt = (c, properties) => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates: c } });
  // Het zoomniveau waarop deze afstand (in meters) zoveel punten op het scherm is
  const zoomFor = (px, m, lat) => Math.max(0, Math.log2(px * 40075016 * Math.cos(lat * Math.PI / 180) / (512 * Math.max(1, m))));
  const rides = ovRides(tr), len = c => c.slice(1).reduce((n, p, k) => n + dist(c[k], p), 0);
  const tubes = tr.legs.filter(l => l.tube && dist(ll(l.from), ll(l.to)) > 5);
  set('ovtubes', tubes.map(l => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [ll(l.from), ll(l.to)] } })));
  set('ovlines', tr.legs.filter(l => l.line.length > 1 && !tubes.includes(l)).map(l => ({ type: 'Feature', properties: { walk: l.walk, color: l.color || '' }, geometry: { type: 'LineString', coordinates: l.line } })));
  set('ovstops', rides.flatMap(l => {
    const gap = len([l.from, ...l.stops, l.to].map(ll)) / (l.stops.length + 1), z = Math.min(16, zoomFor(22, gap, l.from.lat));
    return l.stops.map(s => pt(ll(s), { name: s.name, color: l.color, z }));
  }));
  // Elk station een keer, maar bij een buis een bolletje op allebei de perrons (de naam een keer)
  const names = new Set(), ends = [], end = (p, tube) => {
    if (!tube && names.has(p.name)) return;
    ends.push(pt(ll(p), { name: names.has(p.name) ? '' : p.name, tube }));
    names.add(p.name);
  };
  for (const l of tubes) { end(l.from, true); end(l.to, true); }
  for (const l of rides) { end(l.from, false); end(l.to, false); }
  set('ovchanges', ends);
  set('ovsigns', rides.filter(l => l.line.length > 1).map(l => {
    const total = len(l.line); let n = 0, k = 1;
    while (k < l.line.length - 1 && (n += dist(l.line[k - 1], l.line[k])) < total / 2) k++;
    return pt(l.line[k], { img: ovSign(l), z: zoomFor(70, total, l.from.lat) });
  }));
}
// Alle punten van de gekozen reis, om een keer op in te zoomen
const ovCoords = () => (ov.trips[ov.sel] ? ov.trips[ov.sel].legs.flatMap(l => l.line) : []);
// Een tik op een stap: dat stuk in beeld
function ovZoom(l) {
  ovFit(l.line.length ? l.line : [ll(l.from), ll(l.to)]);
}
// De hele gekozen reis in beeld: bij het openen van de stappen, bij een andere reis daar, en terug bij de (hogere) lijst
function ovFit(c = ovCoords()) {
  if (!c.length) return;
  const b = c.reduce((x, p) => x.extend(p), new maplibregl.LngLatBounds(c[0], c[0])), pad = planPadding();
  if (ov.steps) {
    // Zo groot mogelijk; alleen als de route onder de ronde knoppen rechts zou liggen, daar ruimte laten
    pad.left = pad.right = 28;
    const cam = map.cameraForBounds(b, { padding: pad, maxZoom: 16, bearing: 0 }), box = $('overview').querySelector('.pfloats').getBoundingClientRect();
    if (cam) {
      const at = p => maplibregl.MercatorCoordinate.fromLngLat(p), mid = at(cam.center), size = 512 * 2 ** cam.zoom, el = map.getContainer();
      const under = c.some(p => {
        const m = at(p), x = el.clientWidth / 2 + (m.x - mid.x) * size, y = el.clientHeight / 2 + (m.y - mid.y) * size;
        return x > box.left - 10 && y > box.top - 10;
      });
      if (under) pad.right = 66;
    }
  }
  map.fitBounds(b, { padding: pad, maxZoom: 16, duration: 700, bearing: 0, pitch: 0 });
}
