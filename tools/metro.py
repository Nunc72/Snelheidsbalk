#!/usr/bin/env python3
"""Metrolijnen in Europa klaarzetten: welke lijnen bij een metrostation stoppen, en hun loop.

Bron: OpenStreetMap (ODbL) via Overpass, alle relaties route=subway in Europa. Eén lijn = alle
relaties met hetzelfde netwerk en nummer (beide richtingen samen).

  metro.json        {"l": [[nummer, kleur, netwerk, van, naar], ...],
                     "s": [[lat, lon, [lijn, ...], naam], ...]}
  metro/<lijn>.json [[[lon, lat], ...], ...]   de sporen van die lijn (vereenvoudigd)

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

SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter',
           'https://overpass.kumi.systems/api/interpreter']
BBOX = '34,-11,71,45'
QUERY = f'[out:json][timeout:600];rel[type=route][route=subway]({BBOX});out geom;'
# De namen van de haltes (out geom geeft alleen de plek)
QUERY_NAMES = f'[out:json][timeout:600];rel[type=route][route=subway]({BBOX});node(r);out tags;'
STOP_ROLES = re.compile(r'^(stop|platform)(_entry_only|_exit_only)?$')


def fetch(cache, query=QUERY):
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
    data = fetch(os.path.join(tmp, 'metro-overpass.json'))
    names = {e['id']: e.get('tags', {}).get('name', '') for e in fetch(os.path.join(tmp, 'metro-names.json'), QUERY_NAMES)['elements']}
    lines, line_ix, ways, stops = [], {}, {}, []
    for rel in data['elements']:
        t = rel.get('tags', {})
        ref = (t.get('ref') or t.get('name', '').split(':')[0]).strip()
        if not ref:
            continue
        net = t.get('network') or t.get('operator') or ''
        key = (net, ref)
        if key not in line_ix:
            line_ix[key] = len(lines)
            colour = t.get('colour') or t.get('color') or ''
            lines.append([ref, colour if re.match(r'^#[0-9A-Fa-f]{6}$', colour) else '', net, t.get('from', ''), t.get('to', '')])
            ways[line_ix[key]] = {}
        li = line_ix[key]
        for m in rel.get('members', []):
            if m['type'] == 'way' and not STOP_ROLES.match(m.get('role', '')) and m.get('geometry'):
                ways[li][m['ref']] = [[round(p['lon'], 5), round(p['lat'], 5)] for p in m['geometry']]
            elif m['type'] == 'node' and STOP_ROLES.match(m.get('role', '')) and 'lat' in m:
                stops.append((m['lat'], m['lon'], li, names.get(m['ref'], '')))
    # Haltes: dezelfde plek (binnen 250 m) is hetzelfde station; de kortste naam (zonder 'perron 1')
    merged = []
    for lat, lon, li, name in stops:
        for s in merged:
            if km((s[0], s[1]), (lat, lon)) < 0.25:
                s[2].add(li)
                if name:
                    s[3].append(name)
                break
        else:
            merged.append([lat, lon, {li}, [name] if name else []])
    os.makedirs(os.path.join(out, 'metro'), exist_ok=True)
    for li, wl in ways.items():
        segs = [simplify(w, 0.00004) for w in wl.values()]
        with open(os.path.join(out, 'metro', f'{li}.json'), 'w') as f:
            json.dump(segs, f, separators=(',', ':'))
    with open(os.path.join(out, 'metro.json'), 'w', encoding='utf-8') as f:
        json.dump({'l': lines, 's': [[round(s[0], 4), round(s[1], 4), sorted(s[2]), min(s[3], key=len) if s[3] else ''] for s in merged]}, f,
                  ensure_ascii=False, separators=(',', ':'))
    print(f'{len(lines)} lijnen, {len(merged)} stations')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else '.')
