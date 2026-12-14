// Routesimulator (sim.html): de app draait in een kader en krijgt zijn positie van de simulator in plaats van
// de GPS. Alleen geladen met ?sim in het adres.
(function () {
  const watchers = new Map();
  let id = 0;
  const start = /[?&]sim=(-?[\d.]+),(-?[\d.]+)/.exec(location.search);
  const sim = window.__sim = {
    pos: { lat: start ? +start[1] : 52.3667, lon: start ? +start[2] : 4.9165, heading: 0, speed: 0 },
    emit() {
      const p = sim.pos, fix = { coords: { latitude: p.lat, longitude: p.lon, accuracy: 6, speed: p.speed, heading: p.heading,
        altitude: null, altitudeAccuracy: null }, timestamp: Date.now() };
      watchers.forEach(cb => { try { cb(fix); } catch (e) { console.error(e); } });
    },
    // Wat de app zegt, voor de ondertitels en de notities
    said: [],
    onSay: null,
    // Dingen uit de app zelf (globale namen van app.js)
    nav: () => (typeof state !== 'undefined' ? state.nav : null),
    dest: () => (typeof state !== 'undefined' ? state.dest : null),
    at: (n, d) => shapeAt(n.shape, n.cum, d),
    bearing: (a, b) => bearing(a, b),
    center: () => map.getCenter(),
    instr: () => {
      const t = document.getElementById('instr-title'), s = document.getElementById('instr-sub'), box = document.getElementById('instr');
      return box && !box.hidden ? [t && t.textContent, s && s.textContent].filter(Boolean).join(' · ') : '';
    },
    mark(lon, lat, label) {
      const el = document.createElement('div');
      el.style.cssText = 'width:22px;height:22px;border-radius:50%;background:#1F6FE0;color:#fff;font:600 12px/22px system-ui;text-align:center;box-shadow:0 1px 4px rgba(0,0,0,.4)';
      el.textContent = label;
      return new maplibregl.Marker({ element: el }).setLngLat([lon, lat]).addTo(map);
    },
    voiceOn() {
      if (typeof voice === 'undefined') return;
      if (!voice.on) { voice.on = true; try { localStorage.setItem('voice', '1'); } catch (e) { /* geen opslag */ } syncVoice(); }
    },
  };
  const g = {
    getCurrentPosition(ok) { setTimeout(() => { const p = sim.pos; ok({ coords: { latitude: p.lat, longitude: p.lon, accuracy: 6, speed: 0, heading: 0 }, timestamp: Date.now() }); }, 50); },
    watchPosition(ok) { const k = ++id; watchers.set(k, ok); setTimeout(sim.emit, 50); return k; },
    clearWatch(k) { watchers.delete(k); },
  };
  Object.defineProperty(navigator, 'geolocation', { value: g, configurable: true });
  if (navigator.permissions) {
    const q = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = d => (d && d.name === 'geolocation' ? Promise.resolve({ state: 'granted', onchange: null, addEventListener() {} }) : q(d));
  }
  // Stilstaan zonder simulatie: toch elke seconde een positie (anders meldt de app "GPS weg")
  setInterval(() => { if (!sim.driving) sim.emit(); }, 1000);
  // De stem afluisteren: elke zin die de app afspeelt
  window.addEventListener('load', () => {
    if (typeof voicePlay !== 'function') return;
    const play = voicePlay;
    voicePlay = function (keys, queue) {
      const n = sim.nav();
      const line = { keys: keys.slice(), at: n ? Math.round(n.along || 0) : null, t: Date.now() };
      sim.said.push(line);
      if (sim.said.length > 200) sim.said.shift();
      if (sim.onSay) try { sim.onSay(line); } catch (e) { /* kader weg */ }
      return play.apply(this, arguments);
    };
  });
})();
