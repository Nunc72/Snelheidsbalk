#!/usr/bin/env python3
"""Parkeertarieven op straat uit het Nationaal Parkeer Register (RDW open data) klaarzetten.

Draait elke nacht als GitHub Action (.github/workflows/parking.yml). De losse datasets van
de RDW (gebieden, regelingen, tijdvakken, tarieven) zijn samen ruim 20 MB en moeten aan
elkaar geknoopt worden; de app krijgt per vak van 0,05 graad alleen wat daar ligt:

  p/<rij>_<kolom>.json  {"a": betaalde gebieden, "v": vergunninggebieden, "g": garages, "s": speciale dagen}
  meta.json             wanneer dit is gemaakt

Het buitenland komt erbij uit tools/parking_abroad.py, in dezelfde vorm.

Een betaald gebied: {"m": beheerder, "id", "n": naam, "g": gemeente, "r": ringen,
  "w": {dag: [[van, tot, tarief], ...]}, "f": [tarieven], "x": max per dag (centen)}
  dag = MAANDAG … ZONDAG of de naam van een speciale dag (FEESTDAG); van/tot in minuten.
  tarief = {"h": centen per uur, "s": [[na minuten, centen per uur], ...], "b": blok in minuten}
Een vergunninggebied: {"m", "id", "k": sleutel van de vergunning, "n": naam, "g", "r"}
Een garage of parkeerterrein: {"m", "id", "n", "g", "p": [lon, lat], en als het tarief bekend is "w", "f", "x"}

Gebruik: python3 tools/parking.py <uitvoermap>
"""
import csv
import io
import json
import math
import os
import re
import sys
import time
import urllib.request
from collections import defaultdict
from datetime import date, timedelta

import parking_abroad

# De oude export (/api/views/<id>/rows.csv) stopt op 22 december 2026 en viel daarvoor al af en toe uit (410 Gone);
# deze geeft dezelfde kolommen en datums
BASE = 'https://opendata.rdw.nl/api/v3/views/{}/export.csv'
SETS = {'geo': 'nsk3-v9n7', 'area': 'adw6-9hsg', 'name': 'mz4f-59fw', 'areg': 'qtex-qwd8', 'reg': 'yefi-qfiq',
        'tv': 'ixf8-gtwq', 'fare': '534e-5vdg', 'special': 'hpi4-mynq', 'mgr': '2uc2-nnv3'}
GRID = 0.05
TODAY = date.today()
NOW = TODAY.strftime('%Y%m%d')
# Namen van gebieden die over andere heen liggen
UMBRELLA = re.compile(r'overkoepelend|^(heel|geheel|de gehele|gehele|alle zones)\b|niet[- ]fiscaal|totaalgebied|fictief', re.I)
DAYS = ['MAANDAG', 'DINSDAG', 'WOENSDAG', 'DONDERDAG', 'VRIJDAG', 'ZATERDAG', 'ZONDAG']


def fetch(key, folder=None):
    if folder:
        with open(os.path.join(folder, SETS[key] + '.csv'), encoding='utf-8') as f:
            return list(csv.DictReader(f))
    req = urllib.request.Request(BASE.format(SETS[key]), headers={'User-Agent': 'Verlocidad (github.com/Nunc72/Snelheidsbalk)'})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=300) as res:
                return list(csv.DictReader(io.StringIO(res.read().decode('utf-8'))))
        except OSError:
            if attempt == 2:
                raise
            time.sleep(20)


def ymd(s):
    s = (s or '').strip()
    if not s:
        return '29991231'
    m = re.match(r'(\d{2})/(\d{2})/(\d{4})', s)
    return m.group(3) + m.group(2) + m.group(1) if m else s[:8]


def current(start, end):
    return ymd(start) <= NOW < ymd(end)


def num(s, default=0.0):
    try:
        return float(s)
    except (TypeError, ValueError):
        return default


# ---------- Vormen ----------
def rings(wkt):
    out = []
    for ring in re.findall(r'\(([^()]+)\)', wkt or ''):
        pts = []
        for p in ring.split(','):
            xy = p.split()
            if len(xy) >= 2:
                pts.append((float(xy[0]), float(xy[1])))
        if len(pts) >= 4:
            out.append(simplify(pts, 0.00002))
    return out


def simplify(pts, tol):
    # Douglas-Peucker, dan op 5 decimalen (ongeveer een meter)
    if len(pts) < 5:
        return [[round(x, 5), round(y, 5)] for x, y in pts]
    keep = [False] * len(pts)
    # Een gesloten ring (begin = eind) in twee helften, anders valt alles weg
    mid = len(pts) // 2
    keep[0] = keep[mid] = keep[-1] = True
    stack = [(0, mid), (mid, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (x1, y1), (x2, y2) = pts[a], pts[b]
        dx, dy = x2 - x1, y2 - y1
        L = math.hypot(dx, dy) or 1e-12
        best, idx = 0, -1
        for i in range(a + 1, b):
            d = abs(dy * (pts[i][0] - x1) - dx * (pts[i][1] - y1)) / L
            if d > best:
                best, idx = d, i
        if best > tol:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [[round(x, 5), round(y, 5)] for (x, y), k in zip(pts, keep) if k]


def bbox(rs):
    xs = [p[0] for r in rs for p in r]
    ys = [p[1] for r in rs for p in r]
    return min(xs), min(ys), max(xs), max(ys)


def clean_name(s):
    s = re.sub(r'\s*\([^)]*\)\s*$', '', (s or '').strip())
    # Amsterdam zet de code ervoor: "SO36 Oost-2" wordt "Oost-2"
    s = re.sub(r'^[A-Z]{2,3}\d{2,3}[A-Z]?(?:_U\d+)?\s+(?=\S)', '', s)
    return re.sub(r'\s+', ' ', s)


# ---------- Tarieven ----------
def fare_of(parts):
    """Centen per uur bij de start, en hoe het daarna verandert (staffel)."""
    parts = sorted(parts, key=lambda p: num(p['StartDurationFarePart']))
    if not parts:
        return None
    steps = []
    for p in parts:
        step = max(1.0, num(p['StepSizeFarePart'], 1))
        steps.append([int(num(p['StartDurationFarePart'])), round(num(p['AmountFarePart']) * 60 / step * 100), int(step)])
    f = {'h': steps[0][1]}
    if steps[0][2] > 60:
        f['b'] = steps[0][2]
    later = [[s, h] for s, h, _ in steps[1:] if h != steps[0][1]]
    if later:
        f['s'] = later
    return f


def edge(sg, dr, dc, margin=110):
    """Ligt een straatdeel (in 1/100.000 graad) binnen ~90 m van het buurvak (dr, dc)?"""
    size = round(GRID * 1e5)
    xs, ys = (sg[0], sg[0] + sg[2]), (sg[1], sg[1] + sg[3])
    ok_x = dc == 0 or (dc < 0 and min(xs) < margin) or (dc > 0 and max(xs) > size - margin)
    ok_y = dr == 0 or (dr < 0 and min(ys) < margin) or (dr > 0 and max(ys) > size - margin)
    return ok_x and ok_y


def put_point(tiles, item, special):
    t = tiles[(math.floor(item['p'][1] / GRID), math.floor(item['p'][0] / GRID))]
    t['g'].append(item)
    if item['m'] in special:
        t['s'][item['m']] = special[item['m']]


def fetch_json(url):
    req = urllib.request.Request(url, headers={'User-Agent': 'Verlocidad (github.com/Nunc72/Snelheidsbalk)'})
    with urllib.request.urlopen(req, timeout=300) as res:
        return json.loads(res.read().decode('utf-8'))


def place(tiles, items, rs, m, special):
    x1, y1, x2, y2 = bbox(rs)
    for row in range(math.floor(y1 / GRID), math.floor(y2 / GRID) + 1):
        for col in range(math.floor(x1 / GRID), math.floor(x2 / GRID) + 1):
            t = tiles[(row, col)]
            for kind, item in items:
                t[kind].append(item)
            if m in special:
                t['s'][m] = special[m]


def main(out, folder=None):
    D = {k: fetch(k, folder) for k in SETS}
    city = {}
    for r in D['mgr']:
        if current(r['StartDateAreaManagerId'], r['EndDateAreaManagerId']) or r['AreaManagerId'] not in city:
            city[r['AreaManagerId']] = r['AreaManagerDesc'].strip()
    desc = {(r['AreaManagerId'], r['AreaId']): r['AreaDesc'] for r in D['area']}
    name = {(r['AreaManagerId'], r['AreaId']): r['AreaName'] for r in D['name']}
    regs = {(r['AreaManagerId'], r['RegulationId']): r for r in D['reg'] if current(r['StartDateRegulation'], r['EndDateRegulation'])}
    frames = defaultdict(list)
    for t in D['tv']:
        if current(t['StartDateTimeFrame'], t['EndDateTimeFrame']) and t['ClaimRightPossible'] != 'N':
            frames[(t['AreaManagerId'], t['RegulationId'])].append(t)
    parts = defaultdict(list)
    for p in D['fare']:
        if current(str(p['StartDateFarePart']), str(p['EndDateFarePart'])):
            parts[(p['AreaManagerId'], p['FareCalculationCode'])].append(p)

    # Per gebied de regelingen die nu gelden
    paid_reg, permit_reg, garage_reg = {}, {}, {}
    for r in D['areg']:
        if not current(r['StartDateAreaRegulation'], r['EndDateAreaRegulation']):
            continue
        key = (r['AreaManagerId'], r['AreaId'])
        reg = regs.get((r['AreaManagerId'], r['RegulationId']))
        if not reg:
            continue
        if r['UsageId'] == 'BETAALDP' and reg['RegulationType'] != 'A':
            # Meer basisregelingen: die met de meeste betaalde tijdvakken
            n = sum(1 for t in frames[(r['AreaManagerId'], r['RegulationId'])] if t['FareCalculationCode'])
            if n and (key not in paid_reg or n > paid_reg[key][1]):
                paid_reg[key] = (r['RegulationId'], n)
        elif r['UsageId'] == 'VERGUNP':
            permit_reg[key] = r['RegulationId']
        elif r['UsageId'] in ('GARAGEP', 'TERREINP'):
            n = sum(1 for t in frames[(r['AreaManagerId'], r['RegulationId'])] if t['FareCalculationCode'])
            if n and (key not in garage_reg or n > garage_reg[key][1]):
                garage_reg[key] = (r['RegulationId'], n)
    # Een vergunning geldt meestal per gebied. Alleen als de regeling zelf een gebied noemt
    # (Utrecht: "Vergunningen gebied 1") geldt ze voor alle gebieden met die regeling. Een regeling
    # als "Vergunning" of "Vergunninghouders ma-zo 00-24" zegt alleen iets over de tijden.
    def by_reg(m, reg_id):
        return bool(re.search(r'\bgebied\s*\d', regs[(m, reg_id)]['RegulationDesc'], re.I))

    special = defaultdict(dict)
    horizon = (TODAY + timedelta(days=21)).strftime('%Y%m%d')
    for s in D['special']:
        d = s['DateSpecialDay'][:8]
        if NOW <= d <= horizon:
            special[s['AreaManagerId']][d] = s['NameSpecialDay'].strip()

    # Overkoepelende gebieden ("Heel Amsterdam", "Overkoepelend voor Noord 3") liggen over de
    # gewone heen; daarin zou een vergunning overal lijken te gelden. Weg ermee. Andere overlap
    # (een straat die bij twee buurten hoort) lost de app op door het kleinste gebied te kiezen.
    umbrella = {key for key in permit_reg if UMBRELLA.search(name.get(key) or desc.get(key) or '')}

    def week_of(m, reg_id, street=False):
        """De betaalde tijdvakken per dag en de tarieven van een regeling, of None. Op straat is meer
        dan € 15 per uur een fout in de data (Delft: € 32,73 per uur na 5 gratis minuten); dan tonen we
        alleen dat er betaald wordt."""
        fares, idx, week = [], {}, defaultdict(list)
        for t in frames[(m, reg_id)]:
            code = t['FareCalculationCode']
            if not code:
                continue
            if code not in idx:
                f = fare_of(parts[(m, code)])
                if f is None:
                    continue
                idx[code] = len(fares)
                fares.append(f)
            s, e = int(num(t['StartTimeTimeFrame'])), int(num(t['EndTimeTimeFrame']))
            week[t['DayTimeFrame'].strip()].append([s // 100 * 60 + s % 100, e // 100 * 60 + e % 100, idx[code]])
        if not fares or not any(d in week for d in DAYS):
            return None
        if street:
            fares = [{'h': 0, 'zn': 'Betaald', 'lv': 3, 'bad': 1} if not f.get('b') and max([f['h']] + [r for _, r in f.get('s', [])]) > 1500 else f
                     for f in fares]
        for v in week.values():
            v.sort()
        out = {'w': week, 'f': fares}
        x = num(regs[(m, reg_id)]['MaximumDayCharge'])
        if x:
            out['x'] = round(x * 100)
        return out

    tiles = defaultdict(lambda: {'a': [], 'v': [], 'g': [], 's': {}})
    n_paid = n_permit = 0
    for g in D['geo']:
        if not current(g['StartDateArea'], g['EndDateArea']):
            continue
        key = (g['AreaManagerId'], g['AreaId'])
        if key not in paid_reg and (key not in permit_reg or key in umbrella):
            continue
        rs = rings(g['GeoDataAsText'])
        if not rs:
            continue
        m, aid = key
        nm = clean_name(name.get(key) or desc.get(key) or aid)
        items = []
        if key in paid_reg:
            tariff = week_of(m, paid_reg[key][0], street=True)
            if tariff:
                items.append(('a', {'m': int(m), 'id': aid, 'n': nm, 'g': city.get(m, ''), 'r': rs, **tariff}))
                n_paid += 1
        if key in permit_reg and key not in umbrella:
            reg_id = permit_reg[key]
            shared = by_reg(m, reg_id)
            pname = clean_name(regs[(m, reg_id)]['RegulationDesc']) if shared else nm
            items.append(('v', {'m': int(m), 'id': aid, 'k': f'{m}:R:{reg_id}' if shared else f'{m}:A:{aid}',
                                'n': pname, 'g': city.get(m, ''), 'r': rs}))
            n_permit += 1
        place(tiles, items, rs, m, special)

    # Garages en parkeerterreinen met een plek op de kaart (GEO Parkeer Garages), met het tarief erbij
    n_garage = 0
    for g in fetch_json('https://opendata.rdw.nl/resource/t5pc-eb34.json?$limit=50000'):
        loc = g.get('location') or {}
        try:
            lat, lon = float(loc['latitude']), float(loc['longitude'])
        except (KeyError, TypeError, ValueError):
            continue
        if not current(g.get('startdataarea'), g.get('enddataarea')):
            continue
        m, aid = g['areamanagerid'], g['areaid']
        item = {'m': int(m), 'id': aid, 'n': clean_name(g.get('areadesc') or name.get((m, aid)) or aid), 'g': city.get(m, ''), 'p': [lon, lat]}
        if (m, aid) in garage_reg:
            item.update(week_of(m, garage_reg[(m, aid)][0]) or {})
        put_point(tiles, item, special)
        n_garage += 1

    # Buitenland: per stad wat de open data geeft (tools/parking_abroad.py)
    abroad, abroad_special = parking_abroad.collect(TODAY, simplify)
    special.update(abroad_special)
    for kind, item in abroad:
        if kind == 'g':
            put_point(tiles, item, special)
            n_garage += 1
            continue
        if not item.get('u'):
            place(tiles, [(kind, item)], item['r'], item['m'], special)
            continue
        # Straatdelen (Barcelona): elk vak krijgt alleen de delen die erin beginnen, als gehele
        # getallen in 1/100.000 graad vanaf de hoek van het vak, en het tweede punt als verschil
        per = defaultdict(list)
        for lon1, lat1, lon2, lat2 in item['sg']:
            row, col = math.floor(lat1 / GRID), math.floor(lon1 / GRID)
            x, y = round((lon1 - col * GRID) * 1e5), round((lat1 - row * GRID) * 1e5)
            per[(row, col)].append([x, y, round((lon2 - col * GRID) * 1e5) - x, round((lat2 - row * GRID) * 1e5) - y])
        for (row, col), segs in per.items():
            for r2 in (row - 1, row, row + 1):  # een adres net over de rand van het vak
                for c2 in (col - 1, col, col + 1):
                    near = segs if (r2, c2) == (row, col) else [sg for sg in segs if edge(sg, r2 - row, c2 - col)]
                    if near:
                        tiles[(r2, c2)][kind].append({**{k: v for k, v in item.items() if k != 'sg'}, 'sg': near, 'o': [col * GRID, row * GRID]})
                        if item['m'] in special:
                            tiles[(r2, c2)]['s'][item['m']] = special[item['m']]
    for (row, col), t in tiles.items():
        path = f'{out}/p/{row}_{col}.json'
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(t, f, ensure_ascii=False, separators=(',', ':'))
    with open(f'{out}/meta.json', 'w') as f:
        json.dump({'t': int(time.time()), 'paid': n_paid, 'permit': n_permit, 'garages': n_garage, 'tiles': len(tiles)}, f)
    print(f'{n_paid} betaalde gebieden, {n_permit} vergunninggebieden, {n_garage} garages, {len(tiles)} vakken')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'parking-out', sys.argv[2] if len(sys.argv) > 2 else None)
