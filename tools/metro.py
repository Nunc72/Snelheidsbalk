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
    data, names, seen, plain = {'elements': []}, {}, set(), {}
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
        for m in rel.get('members', []):
            if m['type'] == 'way' and not STOP_ROLES.match(m.get('role', '')) and m.get('geometry') and (rel['id'] in drawn or not (t.get('from') and t.get('to'))):
                ways[li][m['ref']] = [[round(p['lon'], 5), round(p['lat'], 5)] for p in m['geometry']]
            elif m['type'] == 'node' and STOP_ROLES.match(m.get('role', '')) and 'lat' in m:
                stops.append((m['lat'], m['lon'], li, *names.get(m['ref'], ('', ''))))
    # Haltes: één station = dezelfde naam binnen 600 m (Châtelet: vijf lijnen met perrons ver uit elkaar).
    # Niet op afstand alleen: dan smelt Louvre - Rivoli (lijn 1) samen met Pont Neuf (lijn 7).
    # Zonder naam: dezelfde plek binnen 150 m.
    norm = lambda t: re.sub(r'\s+', ' ', re.sub(r'[\u2013\u2014]', '-', t)).strip().casefold()
    # Raster van 0,01 graad (noord-zuid 1,1 km; oost-west tot 3 vakjes, ook bij Moermansk ruim 600 m) zodat niet elke halte met alle stations van de wereld vergeleken wordt;
    # net als zonder raster wint het eerst aangemaakte station dat past
    merged, at, grid = [], [], {}
    cell = lambda la, lo: (math.floor(la * 100), math.floor(lo * 100))
    for lat, lon, li, name, shown in stops:
        k = norm(name)
        cy, cx = cell(lat, lon)
        near = sorted(j for dy in (-1, 0, 1) for dx in range(-3, 4) for j in grid.get((cy + dy, cx + dx), ()))
        for j in near:
            s = merged[j]
            if (s[4] == k and k and km((s[0], s[1]), (lat, lon)) < 0.6) or (not k and km((s[0], s[1]), (lat, lon)) < 0.15):
                s[2].add(li)
                s[5].append((lat, lon))
                if name:
                    s[3].append(shown)
                at.append(j)
                break
        else:
            at.append(len(merged))
            grid.setdefault((cy, cx), []).append(len(merged))
            merged.append([lat, lon, {li}, [shown] if name else [], k, [(lat, lon)]])
    # Per lijn haar eigen haltes (op haar eigen perron), één per station, met het nummer van het station
    line_stops = {}
    for (lat, lon, li, _, _), j in zip(stops, at):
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
