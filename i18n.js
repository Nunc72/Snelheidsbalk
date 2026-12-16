'use strict';
// Diagnose (?diag=1): foutmeldingen en wat er bovenop ligt waar je tikt, in een vakje op het scherm
if (/[?&]diag\b/.test(location.search)) {
  const lines = [];
  const show = s => {
    lines.unshift(s); lines.length = Math.min(lines.length, 12);
    let box = document.getElementById('diagbox');
    if (!box && document.body) {
      box = document.createElement('pre'); box.id = 'diagbox'; box.setAttribute('data-nt', '');
      box.style.cssText = 'position:fixed;left:4px;right:4px;top:40%;z-index:2147483647;pointer-events:none;margin:0;padding:6px;'
        + 'background:rgba(0,0,0,.8);color:#fff;font:10px/1.3 ui-monospace,monospace;white-space:pre-wrap;word-break:break-all;border-radius:6px';
      document.body.appendChild(box);
    }
    if (box) box.textContent = lines.join('\n');
  };
  const desc = e => (e ? e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.classList && e.classList.length ? '.' + [...e.classList].join('.') : '') : '-');
  addEventListener('error', e => show('FOUT ' + e.message + ' @' + String(e.filename).split('/').pop() + ':' + e.lineno));
  addEventListener('unhandledrejection', e => show('BELOFTE ' + (e.reason && (e.reason.stack || e.reason.message) || e.reason)));
  addEventListener('pointerdown', e => {
    const p = e;
    const stack = document.elementsFromPoint(p.clientX, p.clientY).slice(0, 4).map(el => {
      const cs = getComputedStyle(el);
      return desc(el) + ' z' + cs.zIndex + ' o' + cs.opacity + ' pe:' + cs.pointerEvents;
    });
    show(Math.round(p.clientX) + ',' + Math.round(p.clientY) + ' ' + stack.join(' > '));
  }, { capture: true, passive: true });
  // Komt de klik ook aan bij de knop zelf, of houdt iets hem tegen?
  addEventListener('click', e => show('klik aangekomen op ' + desc(e.target) + (e.defaultPrevented ? ' (tegengehouden)' : '')));
  addEventListener('DOMContentLoaded', () => show('start ' + navigator.language + ' ' + innerWidth + 'x' + innerHeight));
  // Loopt de app nog? Elke seconde een teller; staat hij stil, dan hangt het script
  let beat = 0;
  setInterval(() => { beat++; const b = document.getElementById('diagbeat') || document.body.appendChild(Object.assign(document.createElement('div'), { id: 'diagbeat' }));
    b.setAttribute('data-nt', ''); b.style.cssText = 'position:fixed;left:4px;top:35%;z-index:2147483647;pointer-events:none;background:#E5484D;color:#fff;font:10px monospace;padding:2px 4px';
    b.textContent = 'tik ' + beat + (typeof DICT !== 'undefined' && DICT ? ' vertaling aan' : ' vertaling uit'); }, 1000);
}
// ---------- Talen ----------
// Nederlands is de brontaal: alle teksten staan in het Nederlands in index.html en app.js. Voor een andere taal
// staat per taal een woordenlijst in lang/xx.json (Nederlandse tekst → vertaling, met {0}, {1} voor wat
// ertussen komt). De taal volgt die van de telefoon (iOS); in het menu kun je hem omzetten.
// Wat op het scherm komt, vertalen we bij het tonen: alle tekst en de labels (aria-label, placeholder, title)
// die precies in de lijst staan. Teksten met getallen of namen erin ("Over 300 m linksaf") vinden we via de
// patronen met {0}; wat daarin staat wordt zelf ook weer vertaald. Wat niet op het scherm komt (een vraag,
// delen) gaat via t(). In het Nederlands doet dit allemaal niets.
// De stem blijft voorlopig Nederlands: die zinnen zijn opgenomen.
const LANGS = { nl: 'Nederlands', en: 'English', fr: 'Français', es: 'Español', de: 'Deutsch', it: 'Italiano', pt: 'Português' };
const LOCALES = { nl: 'nl-NL', en: 'en-GB', fr: 'fr-FR', es: 'es-ES', de: 'de-DE', it: 'it-IT', pt: 'pt-PT' };
let langPick = 'auto';
try { langPick = localStorage.getItem('lang') || 'auto'; } catch (e) { /* geen opslag */ }
// De eerste taal van de telefoon die we kennen; anders Engels
const SYS_LANG = (navigator.languages || [navigator.language || 'nl']).map(l => String(l).slice(0, 2).toLowerCase()).find(l => LANGS[l]) || 'en';
const LANG = LANGS[langPick] ? langPick : SYS_LANG;
const LOCALE = LOCALES[LANG];
document.documentElement.lang = LANG;
// Decimalen: alleen Engels met een punt
const dec = x => (LANG === 'en' ? String(x) : String(x).replace('.', ','));

let DICT = null;
const PATS = [];
const DICT_V = 18;
function setDict(d) {
  DICT = d;
  PATS.length = 0;
  // Stukjes die in de code achter een komma of punt komen (", {0} lopen"): ook zonder dat begin
  for (const [k, v] of Object.entries(DICT)) {
    const k2 = k.replace(/^[\s,·:]+/, ''), v2 = v.replace(/^[\s,·:]+/, '');
    if (k2 !== k && k2 && !DICT[k2]) DICT[k2] = v2;
    // Een melding met daarachter de fout ("Route berekenen lukt niet: geen route"): ook zonder dubbele punt
    const k3 = k.replace(/\s*:\s*$/, '');
    if (k3 !== k && k3 && !DICT[k3]) DICT[k3] = v.replace(/\s*:\s*$/, '');
  }
  for (const [k, v] of Object.entries(DICT)) {
    if (!/\{\d\}/.test(k)) continue;
    PATS.push({ segs: k.split(/\{\d\}/), order: [...k.matchAll(/\{(\d)\}/g)].map(m => +m[1]), v, len: k.length });
  }
  PATS.sort((a, b) => b.len - a.len);
}
// De woordenlijst bewaren we in de telefoon: dan staat hij er bij het opstarten meteen, zonder te wachten.
// Nooit synchroon van internet laden: op iOS kan dat met de service worker het scherm laten vastlopen.
let dictReady = null;
if (LANG !== 'nl') {
  let kept = null;
  try { kept = JSON.parse(localStorage.getItem('langDict') || 'null'); } catch (e) { kept = null; }
  if (kept && kept.lang === LANG && kept.v === DICT_V && kept.dict) setDict(kept.dict);
  dictReady = fetch(`lang/${LANG}.json?v=${DICT_V}`)
    .then(r => (r.ok ? r.json() : null))
    .then(d => {
      if (!d) return;
      try { localStorage.setItem('langDict', JSON.stringify({ lang: LANG, v: DICT_V, dict: d })); } catch (e) { /* vol */ }
      if (!DICT) setDict(d);
    })
    .catch(() => {});
} else {
  try { localStorage.removeItem('langDict'); } catch (e) { /* geen opslag */ }
}
// Een tekst vertalen in code; {0}, {1} worden de argumenten
function t(s, ...args) {
  const v = (DICT && DICT[s]) || s;
  return args.length ? v.replace(/\{(\d)\}/g, (_, i) => (args[i] != null ? args[i] : '')) : v;
}
// Waar de vaste stukken van een patroon in de tekst kunnen staan: elke verdeling van wat ertussen staat
function splits(str, segs) {
  if (!str.startsWith(segs[0]) || !str.endsWith(segs[segs.length - 1]) || str.length < segs.join('').length) return [];
  const out = [], rest = str.slice(segs[0].length);
  let steps = 0;
  (function go(s, i, acc) {
    if (out.length > 20 || ++steps > 500) return;
    if (i === segs.length - 1) { if (s.length > segs[i].length && s.endsWith(segs[i])) out.push([...acc, s.slice(0, s.length - segs[i].length)]); else if (!segs[i] && s) out.push([...acc, s]); return; }
    // Let op: indexOf('') blijft aan het eind steeds dezelfde plek geven; daarom stoppen vóór het eind
    // (anders een oneindige lus bij twee invulplekken achter elkaar, zoals "Bijgewerkt {0}{1}": de app bevroor)
    for (let at = s.indexOf(segs[i], 1); at > 0 && at < s.length && steps <= 500; at = s.indexOf(segs[i], at + 1)) go(s.slice(at + segs[i].length), i + 1, [...acc, s.slice(0, at)]);
  })(rest, 1, []);
  return out;
}
// Een tekst op het scherm: precies in de lijst, via een patroon, of in stukjes (" · ", ", ")
// Wat al vertaald is onthouden: dezelfde tekst komt steeds terug (snelheid, tijden)
const trMemo = new Map();
function trText(s, depth = 0) {
  if (!DICT || !s || depth > 3) return s;
  if (depth === 0) {
    if (trMemo.has(s)) return trMemo.get(s);
    const r = trText(s, 0.5);
    if (trMemo.size > 3000) trMemo.clear();
    trMemo.set(s, r);
    return r;
  }
  const core = s.trim();
  if (!core || !/[A-Za-zÀ-ÿ]/.test(core)) return s;
  const pad = (x) => s.slice(0, s.indexOf(core)) + x + s.slice(s.indexOf(core) + core.length);
  if (DICT[core]) return pad(DICT[core]);
  // Alle manieren om de tekst over de {0}, {1} te verdelen ("Over 1,2 km houd rechts": "1,2 km" en "houd rechts");
  // de beste is die waarin het meeste vertaald wordt of een getal is
  for (const p of PATS) {
    let best = null;
    for (const vals of splits(core, p.segs)) {
      const out = vals.map(x => trText(x, depth + 1));
      const score = vals.reduce((n, x, i) => n + (out[i] !== x || /^[^A-Za-zÀ-ÿ]*(m|km|mi|min|ft|h|u)?$/.test(x) ? 1 : 0), 0);
      if (!best || score > best.score) best = { score, out };
    }
    if (!best) continue;
    const vals = {};
    p.order.forEach((n, i) => { vals[n] = best.out[i]; });
    return pad(p.v.replace(/\{(\d)\}/g, (_, n) => (vals[n] != null ? vals[n] : '')));
  }
  for (const sep of [' · ', ' – ', ', ', ': ']) {
    if (!core.includes(sep)) continue;
    const parts = core.split(sep), out = parts.map(x => trText(x, depth + 1));
    if (out.some((x, i) => x !== parts[i])) return pad(out.join(sep));
  }
  return s;
}
const TR_ATTRS = ['aria-label', 'placeholder', 'title', 'alt'];
const trDone = new WeakMap(), trAttrDone = new WeakMap();
// Een label één keer vertalen: een vertaling kan zelf ook een Nederlands woord zijn ("NO" is noordwest in het Spaans)
function trAttr(el, a) {
  const v = el.getAttribute(a);
  if (!v) return;
  const done = trAttrDone.get(el) || {};
  if (done[a] === v) return;
  const w = trText(v);
  done[a] = w;
  trAttrDone.set(el, done);
  if (w !== v) el.setAttribute(a, w);
}
// Namen van plekken en wegen niet vertalen: die staan in een element met data-nt (of een invoerveld)
const trSkip = el => !el || el.closest('script, style, textarea, [data-nt], .maplibregl-ctrl-attrib');
function trNode(node) {
  if (node.nodeType === 3) {
    if (trDone.get(node) === node.data || trSkip(node.parentElement)) return;
    const v = trText(node.data);
    if (v !== node.data) node.data = v;
    trDone.set(node, node.data);
    return;
  }
  if (node.nodeType !== 1 || trSkip(node)) return;
  for (const a of TR_ATTRS) trAttr(node, a);
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === 3) trNode(n);
    else if (!trSkip(n)) for (const a of TR_ATTRS) trAttr(n, a);
  }
}
let trStarted = false;
function startTranslate() {
  if (trStarted) return;
  // Eerste keer in deze taal: wachten tot de woordenlijst binnen is
  if (!DICT) { if (dictReady) dictReady.then(() => { if (DICT) startTranslate(); }); return; }
  trStarted = true;
  trNode(document.body);
  new MutationObserver(list => {
    for (const m of list) {
      if (m.type === 'characterData') trNode(m.target);
      else if (m.type === 'attributes') { if (!trSkip(m.target)) trAttr(m.target, m.attributeName); }
      else m.addedNodes.forEach(trNode);
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: TR_ATTRS });
}
if (document.body) startTranslate(); else document.addEventListener('DOMContentLoaded', startTranslate);
