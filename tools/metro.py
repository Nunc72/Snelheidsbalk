#!/usr/bin/env python3
"""Metrolijnen wereldwijd klaarzetten: welke lijnen bij een metrostation stoppen, en hun loop.

Bron: OpenStreetMap (ODbL) via Overpass, alle relaties route=subway per gebied (REGIONS). Eén lijn = alle
relaties met hetzelfde netwerk en nummer (beide richtingen samen).

  metro.json        {"l": [[nummer, kleur, netwerk, van, naar], ...],
                     "s": [[lat, lon, [lijn, ...], naam], ...]}
  metro/<lijn>.json {"g": [[[lon, lat], ...], ...],   de sporen van die lijn (vereenvoudigd)
                     "s": [[lat, lon, station], ...]}  haar haltes (eigen perron), station = plek in metro.json

Een tik op een metrostation in de app zoekt het dichtstbijzijnde station in metro.json (de
kaarttegels hebben de stations, maar niet de lijnen) en laadt de loop pas als je een lijn kiest.

Gebruik: python3 tools/metro.py [map]   (de opvraag is groot; bij een volle server opnieuw proberen)
"""
import json
import math
import os
import re
import sys
import time
import urllib.parse
import urllib.request

# overpass-api.de weigert ons sinds december 2026 (verbannen); de andere servers wel
SERVERS = ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.kumi.systems/api/interpreter',
           'https://overpass.private.coffee/api/interpreter']
# Gebied: zuid, west, noord, oost. Europa houdt zijn oude bestandsnaam (cache).
REGIONS = {'': '34,-11,71,45',              # Europa
           '-na': '14,-170,72,-50',          # Noord-Amerika: VS, Canada, Mexico, Caribisch gebied
           '-sa': '-56,-120,14,-30',         # Zuid- en Midden-Amerika
           '-ea': '18,95,50,150',            # Oost-Azië: China, Japan, Korea, Taiwan, Hongkong
           '-sea': '-11,90,18,130',          # Zuidoost-Azië: Singapore, Bangkok, Kuala Lumpur, Jakarta, Manila
           '-me': '12,25,45,95',             # Midden-Oosten, Kaukasus, Centraal-Azië, India, Caïro
           '-ru': '45,45,70,180',            # Rusland ten oosten van Europa
           '-oc': '-50,110,-10,180',         # Australië en Nieuw-Zeeland
           '-af': '-35,-20,12,45',           # Afrika onder de Sahara
           '-afn': '12,-20,34,25'}           # Noord-Afrika (Algiers)
QUERY = '[out:json][timeout:600];rel[type=route][route=subway]({});out geom;'
# De namen van de haltes (out geom geeft alleen de plek)
QUERY_NAMES = '[out:json][timeout:600];rel[type=route][route=subway]({});node(r);out tags;'
# De stationspunten zelf: het anker van een station (New York heeft vijf stations '23rd Street' vlak naast elkaar)
QUERY_STATIONS = '[out:json][timeout:600];(nwr[railway=station][station=subway]({0});nwr[public_transport=station][subway=yes]({0}););out center tags;'
# Geen echte metro: een plan (Orlando 'Star Plan') dat als route=subway in OSM staat
SKIP_NETWORKS = {'Orlando Star Plan'}
# In aanbouw of gepland (Abidjan, Jurong Region Line, Metro D Lyon, 'Red Line ... (u/c)')
FUTURE = re.compile(r'\(u/c\)|construction|construcci|proyectad|verlängerung|\bplanned\b', re.I)
def future(t):
    return any(t.get(k) for k in ('construction', 'proposed', 'disused', 'abandoned')) or t.get('state') == 'proposed' \
        or FUTURE.search(t.get('name', '') + ' ' + t.get('note', ''))
# Richting in de naam ('Skyline - Eastbound', Honolulu): één lijn
DIRECTION = re.compile(r'\s*[-–]\s*(east|west|north|south)bound$', re.I)
# Schrift dat een Nederlander niet kan lezen (Arabisch, Indiaas, Thai, Chinees, Japans, Koreaans, Armeens,
# Georgisch, Hebreeuws): dan de Engelse of Nederlandse naam erbij. Cyrillisch en Grieks blijven zoals ze zijn.
NONLATIN = re.compile(r'[\u0530-\u08ff\u0900-\u0dff\u0e00-\u0fff\u10a0-\u10ff\u1100-\u11ff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]')
def readable(t, key='name', local=True):
    n = t.get(key, '')
    alt = t.get(key + ':nl') or t.get(key + ':en')
    if not NONLATIN.search(n) or not alt or NONLATIN.search(alt):
        return n
    return f'{alt} ({n})' if local else alt
STOP_ROLES = re.compile(r'^(stop|platform)(_entry_only|_exit_only)?$')


def fetch(cache, query):
    if os.path.exists(cache):
        return json.load(open(cache))
    for attempt in range(12):
        for url in SERVERS:
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({'data': query}).encode(),
                                             headers={'User-Agent': 'Verlocidad (github.com/Nunc72/Snelheidsbalk)'})
                raw = urllib.request.urlopen(req, timeout=900).read()
                data = json.loads(raw)
                json.dump(data, open(cache, 'w'))
                return data
            except Exception as e:  # vol of kapot: volgende server, en daarna langer wachten
                print(f'  {url}: {str(e)[:80]}', file=sys.stderr)
        time.sleep(min(300, 15 * 2 ** attempt))
    sys.exit('Overpass gaf geen antwoord')


def km(a, b):
    dy = (a[0] - b[0]) * 111
    dx = (a[1] - b[1]) * 111 * math.cos(math.radians(a[0]))
    return math.hypot(dx, dy)


def simplify(pts, tol):
    """Douglas-Peucker op [lon, lat]-punten, tol in graden."""
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        i, j = stack.pop()
        (x1, y1), (x2, y2) = pts[i], pts[j]
        dx, dy = x2 - x1, y2 - y1
        n = math.hypot(dx, dy) or 1e-12
        best, k = -1, None
        for m in range(i + 1, j):
            d = abs(dy * (pts[m][0] - x1) - dx * (pts[m][1] - y1)) / n
            if d > best:
                best, k = d, m
        if best > tol:
            keep[k] = True
            stack += [(i, k), (k, j)]
    return [p for p, f in zip(pts, keep) if f]


def main(out):
    tmp = os.environ.get('TMPDIR', '/tmp')
    data, names, seen, plain, anchors, aseen = {'elements': []}, {}, set(), {}, [], set()
    for tag, bbox in REGIONS.items():
        for e in fetch(os.path.join(tmp, f'metro-overpass{tag}.json'), QUERY.format(bbox))['elements']:
            if e['id'] not in seen:
                seen.add(e['id'])
                data['elements'].append(e)
        for e in fetch(os.path.join(tmp, f'metro-names{tag}.json'), QUERY_NAMES.format(bbox))['elements']:
            t = e.get('tags', {})
            names[e['id']] = (t.get('name', ''), readable(t))
            if t.get('name') and readable(t, local=False) != t['name']:
                plain[t['name']] = readable(t, local=False)
        for e in fetch(os.path.join(tmp, f'metro-stations{tag}.json'), QUERY_STATIONS.format(bbox))['elements']:
            c, n = e.get('center', e), e.get('tags', {}).get('name', '')
            if n and 'lat' in c and (e['type'], e['id']) not in aseen:
                aseen.add((e['type'], e['id']))
                anchors.append((c['lat'], c['lon'], n, e['tags'].get('wikidata')))
    lines, line_ix, ways, stops = [], {}, {}, []
    # Heen en terug zijn in OSM twee relaties, vaak over aparte sporen naast elkaar (lijn 11 bij Châtelet):
    # voor de lijn op de kaart per paar eindpunten alleen de vollediger van de twee. De haltes van allebei.
    ends = lambda t: frozenset(re.sub(r'[^a-z0-9]', '', re.sub(r'\(.*?\)', '', x.casefold())) for x in (t.get('from', ''), t.get('to', '')))
    best = {}
    data['elements'] = [r for r in data['elements'] if not future(r.get('tags', {}))]
    for rel in data['elements']:
        t = rel.get('tags', {})
        if t.get('from') and t.get('to'):
            k = ((t.get('network') or t.get('operator') or ''), (t.get('ref') or t.get('name', '').split(':')[0]).strip(), ends(t))
            n = sum(1 for m in rel.get('members', []) if m['type'] == 'way' and m.get('geometry'))
            if k not in best or n > best[k][0]:
                best[k] = (n, rel['id'])
    drawn = {v[1] for v in best.values()}
    for rel in data['elements']:
        t = rel.get('tags', {})
        if (t.get('network') or t.get('operator') or '') in SKIP_NETWORKS:
            continue
        ref = DIRECTION.sub('', (t.get('ref') or t.get('name', '').split(':')[0]).strip())
        if not ref:
            continue
        net = t.get('network') or t.get('operator') or ''
        key = (net, ref)
        if key not in line_ix:
            line_ix[key] = len(lines)
            colour = t.get('colour') or t.get('color') or ''
            # Netwerk en eindpunten leesbaar (Beijing Subway i.p.v. 北京地铁); de sleutel blijft de echte naam
            shown = net if not NONLATIN.search(net) else (t.get('network:en') or t.get('network:nl') or net)
            end = lambda x: plain.get(x, x)
            lines.append([ref, colour if re.match(r'^#[0-9A-Fa-f]{6}$', colour) else '', shown, end(t.get('from', '')), end(t.get('to', ''))])
            ways[line_ix[key]] = {}
        li = line_ix[key]
        first = len(stops)
        for m in rel.get('members', []):
            if m['type'] == 'way' and not STOP_ROLES.match(m.get('role', '')) and m.get('geometry') and (rel['id'] in drawn or not (t.get('from') and t.get('to'))):
                ways[li][m['ref']] = [[round(p['lon'], 5), round(p['lat'], 5)] for p in m['geometry']]
            elif m['type'] == 'node' and STOP_ROLES.match(m.get('role', '')) and 'lat' in m:
                stops.append((m['lat'], m['lon'], li, *names.get(m['ref'], ('', '')), None))
        # De richting van de lijn bij elke halte (van de vorige naar de volgende halte, als hoek 0-180 graden):
        # zo zie je of twee lijnen evenwijdig lopen
        mine = stops[first:]
        for x, st in enumerate(mine):
            a = next((q for q in reversed(mine[:x]) if km(q[:2], st[:2]) > 0.15), st)
            b = next((q for q in mine[x + 1:] if km(q[:2], st[:2]) > 0.15), st)
            if a is not b:
                ang = math.degrees(math.atan2(b[0] - a[0], (b[1] - a[1]) * math.cos(math.radians(st[0])))) % 180
                stops[first + x] = st[:5] + (ang,)
    # Haltes bij elkaar tot stations. Afstand alleen werkt niet: de perrons van één station liggen soms even ver
    # uit elkaar (Châtelet, King's Cross, Montparnasse: 200-300 m) als vijf losse stations '23rd Street' in New York.
    # Daarom eerst de stationspunten van OSM als ankers: een halte hoort bij het dichtstbijzijnde stationspunt met
    # dezelfde (of verwante) naam binnen 400 m. Stationspunten met hetzelfde Wikidata-nummer zijn één station
    # (Montparnasse-Bienvenüe, Passeig de Gràcia: punten 300-400 m uit elkaar; Times Square: vier punten); met
    # verschillende nummers twee (23rd Street van de F en die van PATH liggen 3 m uit elkaar). Zonder nummer:
    # verwante naam binnen 200 m.
    # Haltes zonder anker: dezelfde naam binnen 600 m (Châtelet). Niet op afstand alleen: dan smelt Louvre - Rivoli
    # (lijn 1) samen met Pont Neuf (lijn 7). Zonder naam: dezelfde plek binnen 150 m.
    norm = lambda t: re.sub(r'\s+', ' ', re.sub(r'[\u2013\u2014]', '-', t)).strip().casefold()
    # Verwante naam: gelijk, of de een is het begin van de ander ('Times Square' en 'Times Square–42nd Street')
    def akin(a, b):
        if not a or not b:
            return False
        if a == b:
            return True
        x, y = (a, b) if len(a) < len(b) else (b, a)
        return y.startswith(x) and y[len(x)] in ' -/(,'
    # Raster van 0,01 graad (noord-zuid 1,1 km; oost-west tot 3 vakjes, ook bij Moermansk ruim 600 m) zodat niet
    # elke halte met alle stations van de wereld vergeleken wordt
    cell = lambda la, lo: (math.floor(la * 100), math.floor(lo * 100))
    around = lambda grid, la, lo: sorted(j for dy in (-1, 0, 1) for dx in range(-3, 4) for j in grid.get((cell(la, lo)[0] + dy, cell(la, lo)[1] + dx), ()))
    agrid = {}
    for j, (la, lo, n, _) in enumerate(anchors):
        agrid.setdefault(cell(la, lo), []).append(j)
    anames = [norm(n) for _, _, n, _ in anchors]
    # Stationspunten die bij elkaar horen: één groep (union-find)
    up = list(range(len(anchors)))
    def root(j):
        while up[j] != j:
            up[j] = up[up[j]]
            j = up[j]
        return j
    for j, (la, lo, _, wd) in enumerate(anchors):
        for i in around(agrid, la, lo):
            if i >= j:
                continue
            wi, d = anchors[i][3], km((la, lo), anchors[i][:2])
            if (wd and wi and wd == wi and d < 1) or (not (wd and wi) and akin(anames[i], anames[j]) and d < 0.2):
                up[root(i)] = root(j)
    merged, at, grid, by_anchor = [], [], {}, {}
    for lat, lon, li, name, shown, _ in stops:
        k = norm(name)
        best, bd = None, 0.4
        if k:
            for i in around(agrid, lat, lon):
                d = km((lat, lon), anchors[i][:2])
                if d < bd and akin(anames[i], k):
                    best, bd = i, d
        j = None
        if best is not None:
            j = by_anchor.get(root(best))
        else:
            for c in around(grid, lat, lon):
                s = merged[c]
                if ((s[4] == k and k and km((s[0], s[1]), (lat, lon)) < 0.6) or (not k and km((s[0], s[1]), (lat, lon)) < 0.15)):
                    j = c
                    break
        if j is not None:
            s = merged[j]
            s[2].add(li)
            s[5].append((lat, lon))
            if name:
                s[3].append(shown)
            at.append(j)
        else:
            j = len(merged)
            at.append(j)
            grid.setdefault(cell(lat, lon), []).append(j)
            merged.append([lat, lon, {li}, [shown] if name else [], k, [(lat, lon)], None if best is None else root(best)])
            if best is not None:
                by_anchor[root(best)] = j
    # Stations met dezelfde naam maar een eigen Wikidata-nummer, tot 400 m uit elkaar: één station als hun lijnen
    # elkaar kruisen (overstapstations in Moskou, Shanghai, Istanbul: ring en radiaal elk een eigen nummer), twee als
    # ze evenwijdig lopen (New York: 23rd Street onder de 7th en de 8th Avenue zijn losse stations).
    angs = {}
    for st, j in zip(stops, at):
        if st[5] is not None:
            angs.setdefault(j, []).append(st[5])
    def axis(j):
        a = angs.get(j)
        if not a:
            return None
        x = sum(math.cos(math.radians(2 * v)) for v in a)
        y = sum(math.sin(math.radians(2 * v)) for v in a)
        return math.degrees(math.atan2(y, x)) / 2 % 180
    up2 = list(range(len(merged)))
    def root2(j):
        while up2[j] != j:
            up2[j] = up2[up2[j]]
            j = up2[j]
        return j
    sgrid = {}
    for j, m in enumerate(merged):
        sgrid.setdefault(cell(m[0], m[1]), []).append(j)
    for j, m in enumerate(merged):
        if not m[4]:
            continue
        for i in around(sgrid, m[0], m[1]):
            o = merged[i]
            if i >= j or o[4] != m[4] or root2(i) == root2(j) or km((o[0], o[1]), (m[0], m[1])) > 0.4:
                continue
            ai, aj = axis(i), axis(j)
            # Een lijn die bij allebei stopt (de F en PATH bij 23rd Street liggen 3 m uit elkaar en delen haltes): één
            cross = ai is None or aj is None or 30 < abs(ai - aj) < 150 or o[2] & m[2]
            if cross:
                up2[root2(i)] = root2(j)
    keep = {}
    for j in range(len(merged)):
        r = root2(j)
        if r != j:
            m, o = merged[r], merged[j]
            m[2] |= o[2]
            m[3] += o[3]
            m[5] += o[5]
    newix = {}
    for j in range(len(merged)):
        if root2(j) == j:
            newix[j] = len(newix)
    merged = [merged[j] for j in newix]
    at = [newix[root2(j)] for j in at]
    # Per lijn haar eigen haltes (op haar eigen perron), één per station, met het nummer van het station
    line_stops = {}
    for (lat, lon, li, _, _, _), j in zip(stops, at):
        ls = line_stops.setdefault(li, {})
        ls.setdefault(j, [round(lat, 5), round(lon, 5), j])
    os.makedirs(os.path.join(out, 'metro'), exist_ok=True)
    for li, wl in ways.items():
        segs = [simplify(w, 0.00004) for w in wl.values()]
        with open(os.path.join(out, 'metro', f'{li}.json'), 'w') as f:
            json.dump({'g': segs, 's': list(line_stops.get(li, {}).values())}, f, separators=(',', ':'))
    # Het station zelf: het midden van zijn perrons
    mid = lambda pts: (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts))
    with open(os.path.join(out, 'metro.json'), 'w', encoding='utf-8') as f:
        json.dump({'l': lines, 's': [[round(mid(s[5])[0], 5), round(mid(s[5])[1], 5), sorted(s[2]), max(sorted(set(s[3])), key=s[3].count) if s[3] else '']
                                     for s in merged]}, f, ensure_ascii=False, separators=(',', ':'))
    print(f'{len(lines)} lijnen, {len(merged)} stations')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else '.')
