// De stem voor fietsen en lopen: welke zin klinkt waar op de route. De auto heeft zijn eigen, eenvoudige regels in app.js.
// Alleen rekenen, geen geluid en geen scherm: app.js geeft de route (zie stemRoute) en speelt wat hieruit komt. De vaste
// controle gebruikt precies dit bestand. Drie stappen:
//   1. tegenkomen(r): wat kom je onderweg tegen? afslag, knik, oversteek, brug, park, stop - elk een punt op de route
//   2. bijElkaar(l):  punten die vlak na elkaar komen horen in een zin ("oversteken, daarna linksaf")
//   3. spreker(r):    wanneer klinkt het? aankondigen (75 tot 50 m ervoor) en op de plek zelf; en nooit lang stil
// Hoeken: min is links, plus is rechts. Afstanden in meters langs de route.
const Stem = (() => {
const STEM = {
  HOEK: 40,        // vanaf hier is het een afslag
  FLAUW: 25,       // tussen FLAUW en HOEK: alleen iets zeggen als je echt kunt kiezen
  SCHERP: 120,
  RUIM: 50,        // "volg de weg" pas vanaf hier; flauwer valt er niks te doen
  RECHT: 25,       // zoveel mag de richting voor en na een knik verschillen
  KNIK: 50,        // twee hoeken van zoveel, heen en terug
  LANG: 30,        // en binnen 30 m
  OPZIJ: 20,       // Rik: een knik is hooguit 20 m opzij, daarboven zijn het twee afslagen
  OPZIJ_WEG: 23,   // zonder zijweg iets ruimer: zijn eigen voorbeeld van een knik meet 22 m
  STILLE: 10,      // en onder 10 m zeg je er alleen iets over bij twee duidelijke hoeken
  KLEIN: 7.5,      // een knik van een paar meter noem je nooit (de kleinste die Rik wel wilde horen meet 7,8)
  SAMEN: 80,       // Rik: zit er minder dan 80 m tussen twee instructies, dan noem je de tweede bij de eerste, met "daarna"
  OM_DE_HOEK: 15,  // ligt de bestemming zo dicht na de laatste hoek, dan noem je die hoek niet
  AANKONDIGEN: 75, // Rik: hooguit 75 m vooraf
  STIL: 200,       // na 200 m stilte: rechtdoor of goede weg
};
const g180 = d => ((d % 360) + 540) % 360 - 180;
const koers = (a, b) => Math.atan2((b[0] - a[0]) * Math.cos((a[1] + b[1]) * Math.PI / 360), b[1] - a[1]) * 180 / Math.PI;
const meter = (a, b) => Math.hypot((b[0] - a[0]) * Math.cos((a[1] + b[1]) * Math.PI / 360) * 111320, (b[1] - a[1]) * 110540);
function opLijn(r, at) {
  at = Math.max(0, Math.min(r.total, at));
  let i = 1, z = r.cum.length - 1;
  while (i < z) { const k = (i + z) >> 1; if (r.cum[k] < at) i = k + 1; else z = k; }
  const f = r.cum[i] > r.cum[i - 1] ? (at - r.cum[i - 1]) / (r.cum[i] - r.cum[i - 1]) : 0, a = r.shape[i - 1], b = r.shape[i];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}
const richting = (r, a, b) => koers(opLijn(r, a), opLijn(r, b));
// Riks maat voor een knik: de wegdelen ervoor (vanaf lo) en erna (tot hi) doortrekken, en de afstand ertussen meten
function opzij(r, lo, a, b, hi) {
  const h = richting(r, lo, a - .3), h2 = richting(r, b + .3, hi), p = opLijn(r, a), q = opLijn(r, b);
  return meter(p, q) * Math.sin((koers(p, q) - h - g180(h2 - h) / 2) * Math.PI / 180); // min is naar links, plus naar rechts
}

// ---- Stap 1: wat kom je tegen? ----
// Elke draai in de lijn, eerst los
function draaien(r) {
  const l = [];
  for (let i = 1; i < r.shape.length - 1; i++) {
    if (r.cum[i + 1] - r.cum[i] < 0.5) continue;
    let j = i - 1; while (j > 0 && r.cum[i] - r.cum[j] < 0.5) j--;
    const t = g180(koers(r.shape[i], r.shape[i + 1]) - koers(r.shape[j], r.shape[i]));
    if (Math.abs(t) >= 8) l.push({ at: r.cum[i], van: r.cum[i], tot: r.cum[i], t, top: Math.abs(t) });
  }
  return l;
}
// Eerst weg wat elkaar opheft (heen en meteen weer terug), dan samen wat een bocht is
function hoeken(r) {
  const los = [], l = [];
  const keus = x => r.nodes.some(n => Math.abs(n.at - x) < 7 && n.open.length);
  // Een piekje in de lijn (binnen 3,5 m heen en terug) is tekenwerk, geen bocht
  for (const x of draaien(r)) {
    const h = los[los.length - 1];
    if (h && Math.sign(h.t) !== Math.sign(x.t) && x.at - h.at < 3.5) { h.t += x.t; h.top = Math.abs(h.t); h.tot = x.at; if (h.top < 8) los.pop(); } else los.push(x);
  }
  for (let i = 0; i < los.length; i++) {
    let g = null;
    const p = los[i - 1], midden = p && !p.op && Math.sign(p.t) === Math.sign(los[i].t) && los[i].at - p.at < 10 && p.top >= 25 && p.top < 60;
    for (let j = i + 1; !midden && j < Math.min(los.length, i + 9) && !g; j++) {
      const h = los.slice(i, j + 1), a = h[0], b = h[h.length - 1], net = h.reduce((s, x) => s + x.t, 0);
      if (b.at - a.at > STEM.LANG) break;
      if (Math.abs(net) > STEM.RECHT || !h.some(x => x.t > 0) || !h.some(x => x.t < 0)) continue;
      const zij = [-1, 1].map(k => h.reduce((s, x) => s + (Math.sign(x.t) === k ? Math.abs(x.t) : 0), 0));
      if (Math.min(...zij) < .6 * Math.max(...zij)) continue;
      // Een scherpe hoek die daarna langzaam terugbuigt is geen niks
      const top = [-1, 1].map(k => Math.max(0, ...h.filter(x => Math.sign(x.t) === k).map(x => x.top)));
      if (r.nodes.some(n => Math.abs(n.at - a.at) < 7) && Math.max(...top) >= STEM.HOEK && Math.min(...top) < 22) continue;
      const lo = Math.max(0, a.at - 30, los[i - 1] ? los[i - 1].tot + .5 : 0), hi = Math.min(r.total, b.tot + 30, los[j + 1] ? los[j + 1].at - .5 : r.total);
      const zijde = opzij(r, lo, a.at, b.tot, hi), op = Math.abs(zijde);
      if (op <= (keus(a.at) ? STEM.OPZIJ : STEM.OPZIJ_WEG)) { g = h; g.op = op; g.naar = Math.sign(zijde); g.bij = g180(richting(r, b.tot + .3, hi) - richting(r, lo, a.at - .3)); }
    }
    if (g) {
      // Twee duidelijke hoeken: een knik. Anders is het niks
      g.forEach(x => { x.op = true; });
      const kop = [0, 0]; for (const x of g) kop[x.t > 0 ? 1 : 0] += Math.abs(x.t);
      const eerste = g.find(x => x.top >= 25) || g[0];
      l.push({ at: eerste.at, van: g[0].at, tot: g[g.length - 1].tot, t: 0, top: 0, breed: g.op, naar: g.naar, bij: g.bij, knik: g.op > STEM.STILLE || g.op >= STEM.KLEIN && Math.min(...kop) >= STEM.KNIK });
      i += g.length - 1; continue;
    }
    const x = { ...los[i] }, h = l[l.length - 1];
    // Hoeveel er binnen 8 m draait: twee halve hoeken vlak na elkaar zijn een hoek
    x.dicht = Math.abs(los.filter(y => Math.abs(y.at - x.at) <= 8 && y.at >= x.at && y.top >= 20 && Math.sign(y.t) === Math.sign(x.t)).reduce((s, y) => s + y.t, 0));
    if (h && h.t && Math.sign(h.t) === Math.sign(x.t) && x.at - h.tot <= 18) { h.t += x.t; h.tot = x.tot; h.dicht = Math.max(h.dicht, x.dicht); if (x.top >= 30) h.hard = (h.hard || h.top) + x.top; if (x.top > h.top) { h.top = x.top; h.at = x.at; } }
    else l.push(x);
  }
  return l;
}
const kant = t => (t < 0 ? 'links' : 'rechts');
function tegenkomen(r) {
  const uit = [], inPark = x => r.parken.some(([a, b]) => x > a + 3 && x < b - 3);
  const stops = r.legs.slice(0, -1).map(l => l[1]);
  const bijStop = x => x < 3 || x > r.total - 3 || stops.some(s => Math.abs(s - x) < 12);
  const knoop = x => r.nodes.filter(n => Math.abs(n.at - x) <= 7).sort((a, b) => Math.abs(a.at - x) - Math.abs(b.at - x))[0];
  const takken = n => n.alts.filter(x => n.open.includes(x)).map(x => g180(x - n.inH));
  // Een Y-samenvoeging: schuin achter je komt een andere weg erbij, aan kant k. Die mag je zelf niet altijd in, dus alle wegen tellen
  const samen = (van, tot, k) => r.nodes.find(n => n.at >= van && n.at <= tot && n.alts.some(x => { const a = g180(x - n.inH) * k; return a >= 120 && a <= 155; }));
  // Een rotonde: alleen noemen als je er niet meteen bij de eerste afslag af gaat; eraf is altijd rechtsaf
  const rond = [];
  for (const m of r.mans) {
    if (m.type === 26) { rond.push([m.at, (r.mans.find(o => o.type === 27 && o.at > m.at) || m).at]); if (m.exit >= 2 && m.exit <= 6) uit.push({ at: m.at, tot: m.at, soort: 'rotonde', zeg: ['rotonde-' + m.exit] }); }
    if (m.type === 27) uit.push({ at: m.at, tot: m.at, soort: 'afslag', kant: 1, rond: true, zeg: ['rechtsaf'] });
  }
  // Een pont: daar valt niks af te slaan
  const ponten = r.mans.filter(m => m.type === 28).map(m => [m.at, (r.mans.find(o => o.type === 29 && o.at > m.at) || { at: r.total }).at]);
  for (const [a, b] of ponten) { uit.push({ at: a, tot: a, soort: 'pont', zeg: ['veerpont'] }); if (b < r.total) uit.push({ at: b, tot: b, soort: 'pont', zeg: ['veerpont-verlaten'] }); }
  // Niet afslaan: op een rotonde, op een pont, en langs een getekend wandelpad (dat volg je gewoon)
  const opRotonde = x => r.kaal || rond.some(([a, b]) => x >= a - 3 && x <= b + 25) || ponten.some(([a, b]) => x >= a - 3 && x <= b + 3);
  const recht = []; // knikjes waar je niks over zegt: daar buigt de weg ook niet
  const alle = hoeken(r);
  for (const h of alle) {
    if (!h.t && !h.knik) recht.push(h);
    if (bijStop(h.at) || opRotonde(h.at)) continue;
    // Rik, 24 dec: twee wegen die samenkomen zijn geen knik. Van rechts erbij: flauw rechtsaf. Van links: oversteken, daarna flauw linksaf
    if (h.knik && samen(h.tot - 3, h.tot + 18, h.naar) && !alle.some(x => Math.abs(x.t) >= STEM.HOEK && x.at > h.tot && x.at - h.tot < 22)) {
      const over = r.wide.some(x => x > h.van - 8 && x < h.tot + 14);
      if (over || h.bij * -h.naar >= STEM.FLAUW) { uit.push({ at: h.tot, tot: h.tot, soort: 'afslag', voeg: over ? h.at : null, kant: -h.naar, zeg: ['flauw-' + kant(-h.naar) + 'af'] }); recht.push(h); continue; }
    }
    // Na het begin de straat over naar de andere kant: geen knik maar oversteken (Rik, 25 dec)
    if (h.knik && r.steek && h.van < r.steek[1] && h.tot > r.steek[0]) { uit.push({ at: h.at, tot: h.tot, soort: 'oversteek', straat: true, zeg: ['oversteken'] }); continue; }
    if (h.knik) { uit.push({ at: h.at, tot: h.tot, soort: 'knik', breed: h.breed, zeg: ['knik', 'rechtdoor-aanhouden'] }); continue; }
    const a = Math.abs(h.t), k = knoop(h.at), open = k ? takken(k) : [], d = Math.sign(h.t);
    const echt = Math.abs(g180(richting(r, h.tot + 1, h.tot + 21) - richting(r, h.van - 21, h.van - 1)));
    if (a >= STEM.HOEK && (h.top >= 35 || a >= 55 && h.tot - h.van <= 12 || h.dicht >= 50)) {
      // Geen zijweg in de buurt: de weg zelf buigt, je slaat niet af (Rik, 24 dec, Plantage Muidergracht). Niet vlak bij een oversteek
      if ((r.zonder || []).some(([p, q]) => h.van > p + 12 && h.tot < q - 12) && !r.wide.some(x => Math.abs(x - h.at) < 30)) { uit.push({ at: h.at, tot: h.tot, soort: 'afslag', kant: d, zeg: ['volg-' + kant(d)] }); continue; }
      // Een flauwe hoek waar je niks te kiezen hebt (de enige andere weg ligt schuin achter je) is geen afslag maar een bocht: die
      // noem je alleen als hij ruim genoeg is, zie hieronder (Rik, 24 dec, Valkenburgerstraat). Niet vlak voor een oversteek
      if (a < 60 && k && !k.alts.some(x => Math.abs(g180(x - k.inH)) < 100) && !r.wide.some(x => x > h.at - 7 && x < h.at + 30)) continue;
      // Een Y: de andere tak gaat net zo schuin de andere kant op
      const y = a <= 75 && open.some(x => Math.sign(x) === -d && Math.abs(x) >= 45 && Math.abs(x) <= 75);
      uit.push({ at: h.at, tot: h.tot, soort: 'afslag', kant: d, zeg: [(y ? 'flauw-' : (h.hard || h.top) >= STEM.SCHERP && echt >= STEM.SCHERP - 10 || a >= 90 && r.mans.some(m => (m.type === 11 || m.type === 14) && Math.abs(m.at - h.at) < 20) ? 'scherp-' : '') + kant(d) + 'af'] });
    }
  }
  // Een Y: jouw weg buigt de ene kant op en een andere weg gaat min of meer rechtdoor of de andere kant op. Dan moet je kiezen
  const splitsing = (n, d) => takken(n).some(x => { const o = g180(n.outH - n.inH); return Math.abs(o) < STEM.HOEK && Math.abs(x) < 60 && Math.sign(x - o) === -d && Math.abs(x - o) >= 20; });
  // De weg zelf buigt, zonder dat je afslaat. Rik, 23 dec: met een Y erin: houd aan; ruim: volg de weg; twee ongeveer
  // even grote bochten heen en terug vlak na elkaar: houd rechtdoor aan; anders niks
  let bocht = null;
  const bochten = [];
  // Per 100 m alleen wat in de buurt ligt, anders wordt een lange route traag
  let blok = -Infinity, U, R, N;
  for (let x = 20; x < r.total - 20; x += 3) {
    if (x > blok + 100) { blok = x; const bij = (a, b) => b > x - 60 && a < x + 160; U = uit.filter(u => bij(u.at, u.tot)); R = recht.filter(u => bij(u.van, u.tot)); N = r.nodes.filter(n => bij(n.at, n.at)); }
    if (opRotonde(x) || R.some(u => x > u.van - 8 && x < u.tot + 12) || U.some(u => x > u.at - 25 && x < u.tot + 12)) { bocht = null; continue; }
    const vorige = Math.max(0, ...U.filter(u => u.tot < x).map(u => u.tot)) + 1, volg = Math.min(r.total, ...U.filter(u => u.at > x).map(u => u.at)) - 1;
    const t = g180(richting(r, x + 4, Math.min(volg, x + 34)) - richting(r, Math.max(vorige, x - 34), x - 4)), d = Math.sign(t);
    const rechtdoor = N.some(n => n.at > x - 30 && n.at < x + 12 && takken(n).some(q => Math.sign(q) === -d && Math.abs(q) < 60));
    if (Math.abs(t) < (rechtdoor ? 35 : 40)) { bocht = null; continue; }
    if (bocht && x - bocht.x < 80) { bocht.x = x; if (Math.abs(t) > bocht.t) { bocht.t = Math.abs(t); bocht.at = x - 10; bocht.d = d; } continue; }
    bochten.push(bocht = { x, t: Math.abs(t), at: x - 10, d });
  }
  for (let i = 0; i < bochten.length; i++) {
    const b = bochten[i], c = bochten[i + 1], y = r.nodes.find(n => n.at > b.at - 20 && n.at < b.at + 22 && splitsing(n, b.d));
    const v = !y && b.t >= STEM.RUIM && b.t < 60 && samen(b.at - 20, b.at + 22, -b.d);
    // Op een kruispunt de hoek om terwijl je ook rechtdoor kunt: een afslag, ook als de hoek in kleine stukjes getekend is (Rik, 24 dec)
    const om = r.nodes.find(n => n.at > b.at - 20 && n.at < b.at + 22 && g180(n.outH - n.inH) * b.d >= STEM.HOEK && takken(n).some(x => Math.abs(x) <= 35));
    if (om) uit.push({ at: om.at, tot: om.at, soort: 'afslag', kant: b.d, zeg: [kant(b.d) + 'af'] });
    else if (v) uit.push({ at: v.at, tot: v.at, soort: 'afslag', kant: b.d, zeg: ['flauw-' + kant(b.d) + 'af'] });
    else if (y) uit.push({ at: y.at, tot: y.at, soort: 'houd', kant: b.d, zeg: [kant(b.d) + '-aanhouden'] });
    else if (c && c.d === -b.d && c.at - b.at < 85 && Math.min(b.t, c.t) >= .65 * Math.max(b.t, c.t) && !uit.some(u => u.at > b.at && u.at < c.at)) { uit.push({ at: b.at, tot: c.at, soort: 'slinger', zeg: ['rechtdoor-aanhouden'] }); i++; }
    else if (b.t >= STEM.RUIM) uit.push({ at: b.at, tot: b.at, soort: 'volg', kant: b.d, zeg: ['volg-' + kant(b.d)] });
  }
  // Een Y zonder bocht: buig je er zelf merkbaar bij, dan houd links of rechts aan. In een park ook als je pad rechtdoor gaat
  for (const n of r.nodes) {
    if (uit.some(u => u.soort !== 'rotonde' && u.at - n.at < 12 && n.at - u.tot < 12) || bijStop(n.at) || opRotonde(n.at)) continue;
    const o = g180(n.outH - n.inH), d = Math.sign(o), park = inPark(n.at);
    if (Math.abs(o) >= STEM.HOEK) continue;
    if (park) { const ander = takken(n).filter(x => Math.abs(x - o) >= 20 && Math.abs(x - o) <= 60 && Math.abs(x) < 60); if (ander.length) { uit.push({ at: n.at, tot: n.at, soort: 'houd', zeg: [(ander.some(x => x > o) ? 'links' : 'rechts') + '-aanhouden'] }); continue; } }
    const blijft = g180(richting(r, n.at + 2, Math.min(r.total, n.at + 30)) - richting(r, Math.max(0, n.at - 30), n.at - 2)) * d;
    if (Math.abs(o) >= 12 && blijft >= 12 && splitsing(n, d)) uit.push({ at: n.at, tot: n.at, soort: 'houd', zeg: [kant(o) + '-aanhouden'] });
  }
  for (const x of r.bridges) uit.push({ at: x, tot: x, soort: 'brug', zeg: ['brug'] });
  for (const [a, b] of r.parken) {
    if (a > 20) uit.push({ at: a, tot: a, soort: 'park-in', zeg: ['park-in'] });
    if (b < r.total - 20) uit.push({ at: b, tot: b, soort: 'park-uit', zeg: ['park-uit'] });
  }
  // Een grote weg over: alle rijbanen samen zijn een oversteek
  let o = null;
  for (const x of r.wide) if (!opRotonde(x)) { if (o && x - o.tot < 35) o.tot = x; else uit.push(o = { at: x, tot: x, soort: 'oversteek', zeg: ['oversteken'] }); }
  for (const [x, t, leg] of r.side) {
    // De bestemming vlak om de laatste hoek (15 m): die hoek noem je niet, en hij ligt aan die kant. Verder weg: de afslag, en de kant
    // zoals je hem na de hoek ziet. Nooit van allebei de helft (Rik, 24 dec). Bij een tussenstop rijd je door, daar blijft de hoek klinken
    const eind = leg === r.legs.length - 1, h = alle.filter(h => Math.abs(h.t) >= STEM.HOEK && h.at <= x + 1 && x - h.at <= STEM.OM_DE_HOEK).pop();
    if (h && eind) for (let i = uit.length - 1; i >= 0; i--) if (['afslag', 'volg', 'houd'].includes(uit[i].soort) && !uit[i].rond && x - uit[i].at <= STEM.OM_DE_HOEK) uit.splice(i, 1);
    const s = h ? '-' + kant(h.t) : { 5: '-rechts', 6: '-links' }[t] || '';
    uit.push({ at: x, tot: x, soort: eind ? 'eind' : 'stop', zeg: [eind ? (s ? 'bestemming' + s : 'je-bestemming') : 'tussenstop' + s] });
  }
  // De kop is wat het scherm toont (de afslag van een rotonde af staat daar al bij de rotonde)
  for (const u of uit) if (DRAAI.has(u.soort) && !u.rond) u.kop = u.zeg[0];
  return uit.sort((a, b) => a.at - b.at);
}

// ---- Stap 2: wat hoort bij elkaar? ----
// Per punt de zin die je er hoort: het punt zelf en wat er vlak na komt. Geeft [{ at, los, samen }]: los is alleen dit punt,
// samen is met het volgende erbij
const DRAAI = new Set(['afslag', 'houd', 'volg', 'rotonde']);
// Een grote weg die je echt kruist: aan weerszijden van je route ligt een andere weg, en zelf ga je (bijna) rechtdoor
function kruisingen(r, l) {
  const uit = [], hoek = l.filter(x => x.soort === 'afslag' || x.soort === 'houd');
  for (const x of r.wide) {
    const n = l.some(o => o.soort === 'oversteek' && x >= o.at - 1 && x <= o.tot + 1) && r.nodes.find(n => Math.abs(n.at - x) < 1), t = n ? g180(n.outH - n.inH) : 180;
    if (Math.abs(t) > 50) continue;
    const zij = k => n.alts.some(q => { const a = ((g180(q - n.inH) - t) * k + 720) % 360; return a > 25 && a < 155 - t * k; }), h = uit[uit.length - 1];
    if (!zij(1) || !zij(-1)) continue;
    if (h && x - h.tot < 35 && !hoek.some(a => a.at > h.tot && a.at < x)) h.tot = x; else uit.push({ at: x, tot: x });
  }
  return uit;
}
// Rik, 24 dec: oversteken noem je altijd. Wat nog niet genoemd is: "sla rechtsaf, oversteken", "ga rechtdoor, oversteken"
function noemKruisingen(uit, kruis) {
  for (const x of kruis) {
    const voor = uit.filter(p => p.at <= x.at + 1 && p.soort !== 'na' && p.soort !== 'recht').pop(), na = uit.find(p => p.at > x.tot + 1 && p.at - x.tot < 25 && ['afslag', 'houd', 'knik'].includes(p.soort) && !p.los[0].startsWith('volg-'));
    if (uit.some(p => p.los.includes('oversteken') && (p === voor || p.at > x.at && p.at <= x.tot + 7) && x.at - (p.tot || p.at) < 35)) continue;
    const recht = uit.find(p => p.soort === 'recht' && Math.abs(p.at - x.at) < 35);
    const bij = voor && voor.soort !== 'eind' && voor.soort !== 'brug' && x.at - (voor.tot || voor.at) < 25 ? voor : na && na.soort === 'knik' && na.at - x.tot < 7 ? na : null;
    // In een zin met de afslag of knik van daarnet; anders bij het "rechtdoor" dat er al is
    if (recht && !bij) { recht.los = recht.samen = ['rechtdoor', 'oversteken']; continue; }
    if (bij) {
      if (recht) uit.splice(uit.indexOf(recht), 1);
      const i = bij.soort === 'stop' ? bij.los.length : bij.bron ? bij.bron.zeg.length : 1;
      for (const k of ['los', 'samen']) bij[k] = [...bij[k].slice(0, i), 'oversteken', ...bij[k].slice(i)];
    } else if (na && na.at - x.tot < 7) {
      // Linksaf over de weg heen is gewoon linksaf (Rik, 21 dec, Beukenweg)
      if (na.bron.kant !== -1) { na.los = ['oversteken', 'daarna', ...na.los]; na.samen = ['oversteken', 'daarna', ...na.samen]; }
    } else if (na) uit.push({ at: x.at, tot: x.tot, soort: 'oversteek', los: ['oversteken', 'daarna', ...na.bron.zeg], samen: ['oversteken', 'daarna', ...na.bron.zeg], na: na.bron });
    else uit.push({ at: x.at, tot: x.tot, soort: 'recht', los: ['rechtdoor', 'oversteken'], samen: ['rechtdoor', 'oversteken'] });
  }
  return uit.sort((a, b) => a.at - b.at);
}
function bijElkaar(r, l) {
  const kruis = l.map(x => ({ ...x }));
  // Oversteken en meteen het park in: een zin. Alle hoekjes van de lijn daar horen bij het oversteken
  for (const p of l.filter(x => x.soort === 'park-in')) {
    const keten = []; let tot = p.at;
    for (const x of l.filter(x => x.at <= p.at && x !== p).reverse()) { if (!x.straat && (tot - x.at > 30 || p.at - x.at > 60) || x.straat && tot - x.tot > 40 || x.soort === 'stop') break; keten.push(x); tot = x.at; }
    const o = keten.find(x => x.soort === 'oversteek');
    if (!o || !keten.some(x => x.soort === 'afslag' || x.soort === 'knik') || keten.some(x => x.soort === 'afslag' && x.at > o.at + 7)) continue;
    keten.forEach(x => { x.weg = true; }); o.weg = false; o.at = keten[keten.length - 1].at; o.park = p; p.weg = true; o.zeg = ['oversteken', 'park-in']; o.tot = p.at;
  }
  // Een knik vlak na of vlak voor een afslag, op een brug, of een kleine bij de ingang van een park noem je niet apart. Voor een afslag aan de overkant is het oversteken
  for (const k of l.filter(x => x.soort === 'knik')) {
    const na = l.find(x => x.soort === 'afslag' && x.at >= k.tot && x.at - k.tot < 22), o = l.find(x => x.soort === 'oversteek' && x.at > k.at - 8 && x.at < k.tot + 14);
    if (na && o) { k.weg = true; o.voor = true; o.at = Math.min(o.at, k.at); }
    else if (l.some(x => x.soort === 'afslag' && k.at >= x.at && k.at - x.tot < 25) || l.some(x => x.soort === 'brug' && Math.abs(x.at - k.at) < 8 || x.soort === 'park-in' && k.breed < STEM.STILLE && Math.abs(x.at - k.at) < 20)) k.weg = true;
    if (o && !k.weg) o.weg = true;
  }
  // Van links bij een Y-samenvoeging: eerst de andere weg over
  for (const a of l.filter(x => x.voeg != null)) { const o = l.find(x => x.soort === 'oversteek' && x.at > a.voeg - 14 && x.at < a.at + 14); if (o) { o.voor = true; o.weg = false; o.at = Math.min(o.at, a.voeg); } }
  // Schuin een grote weg over: even links, en aan de overkant rechtsaf. Ook dat is oversteken
  for (const o of l.filter(x => x.soort === 'oversteek' && !x.weg && !x.voor)) {
    const a = l.find(x => x.soort === 'afslag' && !x.weg && x.at <= o.at && o.at - x.at < 10), b = a && l.find(x => x.soort === 'afslag' && x.at > o.at && x.at - a.at < 22 && x.kant !== a.kant);
    if (b) { a.weg = true; o.voor = true; o.at = a.at; }
  }
  l = l.filter(x => !x.weg).sort((a, b) => a.at - b.at);
  // Twee keer dezelfde bocht vlak na elkaar is een bocht
  l = l.filter((x, i) => !(i && x.soort === 'volg' && l[i - 1].soort === 'volg' && x.zeg[0] === l[i - 1].zeg[0] && x.at - l[i - 1].tot < 25));
  const uit = [];
  for (let i = 0; i < l.length; i++) {
    const a = l[i], b = l[i + 1], gat = b ? b.at - a.tot : Infinity;
    if (a.op) continue;
    // Een oversteek noem je alleen als er iets op volgt; vlak bij de hoek zelf hoort hij bij de afslag
    if (a.soort === 'oversteek' && !a.park && !a.voor) {
      const t = l.slice(i + 1).find(x => DRAAI.has(x.soort) || x.soort === 'stop' || x.soort === 'eind');
      const bij = l.some(x => x !== a && (x.soort === 'afslag' || x.soort === 'knik') && x.at >= a.at - 14 && x.at <= a.tot + 7 && !(x.at > a.at + 6.9));
      if (bij) continue;
      if (b && b.soort === 'park-in' && gat < 30) { a.zeg = ['oversteken', 'park-in']; b.op = true; a.tot = b.at; }
      else if (!(t && t.soort === 'afslag' && !t.zeg[0].startsWith('volg-') && t.at - a.at >= 7 && t.at - a.at < STEM.SAMEN)) { if (!(b && (DRAAI.has(b.soort) || b.soort === 'brug') && gat < 25)) uit.push({ at: a.at, soort: 'recht', los: a.straat ? ['rechtdoor', 'oversteken'] : ['rechtdoor'], samen: a.straat ? ['rechtdoor', 'oversteken'] : ['rechtdoor'] }); continue; }
    }
    // Bij een tussenstop: hoe je daarna verder gaat
    if (a.soort === 'stop') {
      const t = g180(richting(r, a.at + 8, a.at + 30) - richting(r, a.at - 30, a.at - 8)), n = l.slice(i + 1).find(x => x.soort === 'afslag' && x.at - a.at < 25);
      const z = Math.abs(t) >= 150 ? 'keer-om' : Math.abs(t) >= 55 ? kant(t) + 'af' : n ? n.zeg[0] : 'rechtdoor';
      uit.push({ at: a.at, soort: 'stop', los: ['tussenstop', z], samen: ['tussenstop', z], vooraf: [a.zeg[0], 'daarna', z], zij: a.zeg[0], bron: a }); continue;
    }
    if (a.soort === 'eind') { uit.push({ at: a.at, soort: 'eind', los: a.zeg, samen: a.zeg }); continue; }
    let tot = a.tot, los = a.zeg.slice(), n = l.slice(i + 1).find(x => !x.op);
    // Een brug en een oversteek kondig je niet aan, ook niet met "daarna" (Rik, 23 dec): dan is wat erna komt de volgende
    const later = x => x && (x.soort === 'brug' || x.soort === 'oversteek' && !x.park) ? l.slice(l.indexOf(x) + 1).find(y => !y.op && y.soort !== 'brug' && !(y.soort === 'oversteek' && !y.park)) : x;
    // Meteen het park in of uit na een afslag: in dezelfde zin
    if ((a.soort === 'afslag' || a.soort === 'knik') && n && (n.soort === 'park-in' || n.soort === 'brug' || n.soort === 'park-uit' && (n.at - a.tot < 8 || !l.some(x => x.soort === 'oversteek' && x.at > n.at - 5 && x.at < n.at + 45))) && n.at - a.tot < (n.soort === 'park-in' ? 40 : n.soort === 'brug' ? 20 : 25)) { los = [...los, ...n.zeg]; n.op = true; tot = n.at; n = l.slice(l.indexOf(n) + 1).find(x => !x.op); }
    let samen = los, na = null;
    n = later(n);
    const slot = x => x.soort === 'knik' && l.some(y => y.soort === 'eind' && y.at - x.tot < 50); // daar klinkt gewoon rechtdoor
    if (n && n.at - tot < STEM.SAMEN && !n.zeg[0].startsWith('volg-') && n.soort !== 'slinger' && !slot(n)) { samen = [...los, 'daarna', n.soort === 'oversteek' ? 'park-in' : n.zeg[0]]; na = n; }
    if (a.soort === 'knik' && n && n.soort === 'eind' && n.at - a.tot < 50) { los = ['rechtdoor']; samen = ['rechtdoor', 'daarna', n.zeg[0]]; }
    uit.push({ at: a.at, tot: a.tot, soort: a.soort, los, samen, bron: a, na });
    // Na een knik waar verder niets volgt: gewoon rechtdoor
    if (a.soort === 'knik' && !na && !l.some(x => x.at > a.tot + 14 && x.at < a.tot + 35)) uit.push({ at: a.tot + 9, soort: 'na', los: ['rechtdoor'], samen: ['rechtdoor'] });
  }
  // Na een knik geen losse "rechtdoor" als die er bij de volgende kruising al vlak achteraan komt
  noemKruisingen(uit, kruisingen(r, kruis));
  return uit.filter((x, i) => !(x.soort === 'na' && uit[i + 1] && uit[i + 1].soort === 'recht' && uit[i + 1].at - x.at < 60));
}
// ---- Stap 3: wanneer zeg je het? ----
// Voor alles hetzelfde: aankondigen tussen 75 en 50 m ervoor (samen met wat er vlak na komt), en op de plek zelf (los).
// Is er geen ruimte om aan te kondigen, dan klinkt op de plek zelf de zin met wat er vlak na komt.
// oud: de vorige spreker van dezelfde route (de kruispunten kwamen net binnen): wat al gezegd is blijft gezegd.
// Geeft een functie: waar je bent, hoe hard, en hoeveel je naast de lijn rijdt (rechts is plus) -> de zin, of null
function spreker(r, oud, stil = false) {
  const z = bijElkaar(r, tegenkomen(r)), staat = new Map();
  let { laatst, bezig, eerste } = oud ? oud.stand() : { laatst: 0, bezig: 0, eerste: !stil };
  if (oud) for (const p of z) { const q = oud.punten.find(q => Math.abs(q.at - p.at) < 15 && q.los[0] === p.los[0]); if (q && oud.staat.get(q)) staat.set(p, oud.staat.get(q)); }
  // Een stuk lopen met de fiets aan de hand (20 m of meer): "voetgangersweg", achter wat er toch al klinkt. Niet als het de
  // oversteek naar een park is, die hoor je al
  const lopen = r.lopen.filter(([a, b]) => b - a >= 20 && !z.some(p => p.soort === 'oversteek' && p.bron && p.bron.park && b > p.at - 10 && a < p.tot + 10)), gelopen = oud ? oud.gelopen : new Set();
  const spreek = (at, v, naast) => {
    const k = zin(at, v, naast), l = lopen.find(([a]) => a - at <= Math.max(15, v * 4) && a - at > -15 && !gelopen.has(a));
    if (!l || !k && at < bezig || spreek.vooraf && k && k[0] !== 'goede-weg') return k;
    gelopen.add(l[0]);
    if (!k) { spreek.vooraf = false; laatst = at; }
    bezig = Math.max(bezig, at) + v * 1.3;
    return k && k[0] !== 'goede-weg' ? [...k, 'voetgangersweg'] : ['voetgangersweg'];
  };
  const zin = (at, v, naast) => {
    // Terug op de route (de GPS sprong vooruit): opnieuw tellen vanaf hier
    if (at < laatst - 20) laatst = bezig = at;
    // Een knik of oversteek mag je nog noemen zolang je erop rijdt
    // Een park, brug of oversteek die al genoemd is houdt de volgende zin niet tegen
    const lang = p => p.soort === 'knik' || !!(p.bron && p.bron.park), tot = p => (lang(p) ? p.tot : p.at), i = z.findIndex(p => tot(p) > at && !(staat.get(p) === 2 && (lang(p) ? p.tot > p.at : ['brug', 'recht', 'park-in', 'park-uit'].includes(p.soort)))), p = z[i];
    if (!p) return null;
    const d = p.at - at, was = staat.get(p) || 0;
    // Een zin moet uitgesproken zijn voor de volgende komt, behalve als je er anders al voorbij bent (een positie per seconde)
    if (at < bezig && tot(p) - at > Math.max(4, v * 1.1)) return null;
    // Even naar de overkant (linksaf, meteen rechtsaf), maar daar rijd je al: niks zeggen (17 dec)
    const m = p.na && p.na.soort === 'afslag' && p.soort === 'afslag' && p.na.kant === -p.kant && p.na.at - p.at <= 60 && p.na;
    if (naast != null && was < 2 && m) {
      const h = richting(r, p.at - 30, p.at), a = opLijn(r, p.at), b = opLijn(r, m.at + 10), over = meter(a, b) * Math.sin(g180(koers(a, b) - h) * Math.PI / 180);
      if (Math.abs(over) >= 12 && Math.sign(over) === Math.sign(naast) && Math.abs(naast) >= Math.max(Math.abs(over) * 0.6, 8)) { staat.set(p, 2); const q = z.find(x => x.bron === m); if (q) staat.set(q, 2); return null; }
    }
    const zeg = (keys, nu) => { spreek.vooraf = !nu; staat.set(p, nu ? 2 : 1); laatst = at; eerste = false; bezig = at + v * (0.6 + 0.7 * keys.length);
      // De volgende is hiermee al aangekondigd
      const q = p.na && keys.includes('daarna') && z.find(x => x.bron === p.na);
      if (q && !staat.get(q)) staat.set(q, .5);
      return keys; };
    const wandel = r.mode === 'pedestrian', snel = ['brug', 'oversteek', 'recht'].includes(p.soort), kan = p.soort !== 'na' && !(snel && !(p.bron && p.bron.park)); // brug en oversteken: alleen op de plek zelf
    // Vooruit genoeg tijd om te horen; al aangekondigd: dan pas echt op de plek zelf
    const draai = p.soort === 'afslag' || p.soort === 'rotonde', vroeg = draai ? (was ? Math.max(12, v * 3) : wandel ? 15 : Math.max(20, v * 5)) : p.soort === 'eind' ? 0 : p.soort === 'na' ? 7 : p.soort === 'stop' && was === 1 || wandel && (was === 1 || snel) ? Math.max(15, v * 4) : Math.max(wandel ? 20 : 30, v * 6);
    // Rik, 24 dec: op de fiets een afslag 25 m (5 s) ervoor, de rest 30 m. Ligt er nog een oversteek of brug tussen, dan pas erna
    const plek = !draai || wandel || r.wide.some(x => x > at && x < p.at - 7) || (r.brugTot || []).some(x => x > at && x < p.at - 7) ? vroeg : Math.max(25, v * 5);
    if (was < 2 && p.soort !== 'eind' && d <= plek) return zeg(was === 1 || was && !(p.na && !(staat.get(z.find(x => x.bron === p.na)) || 0)) ? p.los : p.samen, true);
    if (was < .5 && kan && d <= STEM.AANKONDIGEN && (d > 45 || eerste && d > plek + 3) && (!i || at > (z[i - 1].tot || z[i - 1].at) + 5)) {
      return zeg(['over-100m', ...(p.vooraf || p.samen).filter(k => k !== 'brug' && k !== 'oversteken')], false);
    }
    if (eerste && (d > STEM.AANKONDIGEN || !kan && d > plek + v * 3) || at - laatst >= STEM.STIL && d > plek + v * 2.5) { const k = eerste ? ['rechtdoor'] : ['goede-weg']; laatst = at; eerste = false; bezig = at + v * 2; spreek.vooraf = true; return k; }
    return null;
  };
  return Object.assign(spreek, { punten: z, staat, gelopen, vooraf: false, stand: () => ({ laatst, bezig, eerste }) });
}
function rijd(r, v) {
  const s = spreker(r), uit = [];
  for (let at = 0; at < r.total; at += v / 2) { const k = s(at, v); if (k) uit.push([at, k.join(' ')]); }
  return uit;
}
return { STEM, tegenkomen, bijElkaar, spreker, rijd, hoeken, draaien, richting };
})();
if (typeof module !== 'undefined') module.exports = Stem;
