#!/usr/bin/env python3
"""Grote wegen en spoorlijnen voor de uitgezoomde kaart.

De kaarttegels hebben spoor pas vanaf zoom 8, en weten pas vanaf zoom 6 welke snelweg een E-weg is. Bron: Natural Earth
(publiek domein, 1:10 miljoen). In Europa de E-wegen, in de VS de Interstates, elders de wegen van de hoogste rang.

  lines.json  GeoJSON; per soort (t = road of rail) en trap (z = vanaf welke zoom) een bundel lijnen

Draaien:  python3 tools/lines.py
"""
import json
import math
import urllib.request
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
UA = {'User-Agent': 'Verlocidad (github.com/Nunc72/Snelheidsbalk)'}
BASE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/'
# scalerank van een spoorlijn -> vanaf welke zoom
RAIL = {4: 3, 5: 3, 6: 4, 7: 5, 8: 6, 9: 7}  # 10: kleine zijlijnen, die tonen de tegels vanaf zoom 8
# Zo ver (in graden) mag een lijn afwijken, per trap: ongeveer een halve pixel op het scherm waar hij nog te zien is
SLACK = {3: 0.012, 4: 0.012, 5: 0.008, 6: 0.006, 7: 0.004}


def features(name):
    raw = urllib.request.urlopen(urllib.request.Request(f'{BASE}{name}.geojson', headers=UA), timeout=300).read()
    for f in json.loads(raw)['features']:
        g = f['geometry']
        if g:
            for line in [g['coordinates']] if g['type'] == 'LineString' else g['coordinates']:
                yield f['properties'], [(round(p[0], 3), round(p[1], 3)) for p in line]


def road(p):
    if p['featurecla'] != 'Road':
        return False
    if p['continent'] == 'Europe':
        return p['level'] == 'E'
    return p['level'] == 'Interstate' or p['scalerank'] <= 3


def road_zoom(p):
    """Hele werelddelen: alleen de doorgaande wegen (E- en Interstate-nummers op 0 of 5, zo zijn ze genummerd); daarna de rest"""
    if p['level'] not in ('E', 'Interstate'):
        return 3
    n = str(p['name'] or '')
    return 3 if n.isdigit() and int(n) < 100 and int(n) % 5 == 0 else 5


def chain(lines):
    """Stukken die op een punt met precies twee uiteinden aansluiten aan elkaar: minder punten en doorlopende streepjes"""
    ends = defaultdict(set)
    lines = {i: l for i, l in enumerate(l for l in lines if len(l) > 1)}
    for i, l in lines.items():
        ends[l[0]].add(i)
        ends[l[-1]].add(i)
    for point in list(ends):
        two = ends[point]
        if len(two) != 2:
            continue
        a, b = two
        la, lb = lines[a], lines[b]
        if la[0] == la[-1] or lb[0] == lb[-1]:
            continue
        la = la if la[-1] == point else la[::-1]
        lb = lb if lb[0] == point else lb[::-1]
        lines[a] = la + lb[1:]
        del lines[b]
        ends[point] = set()
        ends[lb[-1]].discard(b)
        ends[lb[-1]].add(a)
    return list(lines.values())


def simplify(line, slack):
    """Douglas-Peucker, met de lengtegraad ingekort naar de breedte"""
    k = math.cos(math.radians(line[0][1]))
    keep, todo = {0, len(line) - 1}, [(0, len(line) - 1)]
    while todo:
        i, j = todo.pop()
        (ax, ay), (bx, by) = line[i], line[j]
        dx, dy = (bx - ax) * k, by - ay
        far, at = slack, None
        for m in range(i + 1, j):
            px, py = (line[m][0] - ax) * k, line[m][1] - ay
            t = max(0, min(1, (px * dx + py * dy) / (dx * dx + dy * dy))) if dx or dy else 0
            d = math.hypot(px - t * dx, py - t * dy)
            if d > far:
                far, at = d, m
        if at:
            keep.add(at)
            todo += [(i, at), (at, j)]
    return [line[i] for i in sorted(keep)]


def main():
    groups = defaultdict(list)
    for p, line in features('ne_10m_roads'):
        if road(p):
            groups['road', road_zoom(p)].append(line)
    for p, line in features('ne_10m_railroads'):
        if p['featurecla'] == 'Railroad' and p['scalerank'] in RAIL:
            groups['rail', RAIL[p['scalerank']]].append(line)
    out = []
    for (t, z), lines in sorted(groups.items()):
        # Dubbele stukken (Noord-Amerika staat er deels twee keer in) maar één keer
        lines = list({min(tuple(l), tuple(l[::-1])): l for l in lines}.values())
        lines = [simplify(l, SLACK[z]) for l in chain(lines)]
        print(t, z, len(lines), 'lijnen', sum(map(len, lines)), 'punten')
        out.append({'type': 'Feature', 'properties': {'t': t, 'z': z}, 'geometry': {'type': 'MultiLineString', 'coordinates': lines}})
    (ROOT / 'lines.json').write_text(json.dumps({'type': 'FeatureCollection', 'features': out}, separators=(',', ':')))


if __name__ == '__main__':
    main()
