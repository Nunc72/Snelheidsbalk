#!/usr/bin/env python3
"""Treinstations in Europa klaarzetten voor de kaart, met per stad een voorrang.

Bron: Trainline stations (open data, ODbL), alleen stations met een UIC-code die je bij een
spoorvervoerder kunt boeken en die Trainline zelf als bestemming voorstelt. Zo vallen
stadsvervoer (RER, Transilien), nachtbussen, busstations en balies weg, zonder lijst per stad.
Stations met hetzelfde eerste woord dicht bij elkaar horen bij één stad.

  stations.json  [[naam, lat, lon, rang, land, groot], ...]
  rang 0: hoofdstation van een stad (Utrecht Centraal), al uitgezoomd te zien
  rang 1: het enige station van een plaats (Bunnik)
  rang 2: de andere stations in een stad (Utrecht Zuilen), pas dichterbij
  rang 3: een van de grote kopstations van een stad uit TERMINI (Parijs), met erachter de voorrang
  groot 1: een station waar veel treinen stoppen: minstens drie lijnen, of een lijn voor de lange afstand
  (intercity, hogesnelheid, internationaal, nacht). Uit de treinlijnen van OpenStreetMap (ODbL), via Overpass.
  Zo staan Girona en Figueres bij Olot in de lijst, en niet alleen de haltes van één regionale lijn.
  (Bij Parijs staat de voorrang op plek 5 en schuift groot door naar plek 6.)

Gebruik: python3 tools/stations.py [stations.json]
"""
import csv
import io
import json
import math
import re
import sys
import os
import time
import urllib.parse
import urllib.request

SOURCE = 'https://raw.githubusercontent.com/trainline-eu/stations/master/stations.csv'


MAIN = re.compile(r'\b(Centraal|Central|Centrale|Centrala|Centralna|Hbf|Hauptbahnhof|Hlavní nádraží|Hlavná stanica|Główny|Termini)\b', re.I)


# Steden met meerdere grote kopstations en geen Centraal/Hbf: die krijgen rang 3, worden allemaal
# getoond (ook vlak naast elkaar) en de volgorde hier is de voorrang voor de namen.
# De data zegt dit niet betrouwbaar (Trainline wijst er maar één aan), dus een korte lijst.
TERMINI = {'Paris': ['Paris Gare du Nord', 'Paris Gare de Lyon', 'Paris Montparnasse', 'Paris St-Lazare',
                     'Paris Gare de l’Est', 'Paris Austerlitz', 'Paris Bercy Bourgogne-Pays d’Auvergne']}
# Vervoerders die alleen bussen boeken; daar telt een station niet als treinstation
BUS = {'busbud', 'distribusion', 'flixbus'}


def km(a, b):
    dy = (a[1] - b[1]) * 111
    dx = (a[2] - b[2]) * 111 * math.cos(math.radians(a[1]))
    return math.hypot(dx, dy)


# Treinlijnen uit OpenStreetMap, per strook van Europa (de hele lijst in één keer is te groot)
OVERPASS = ['https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']
STRIPS = ['34,-11,46,5', '34,5,46,20', '34,20,46,45', '46,-11,52,5', '46,5,52,15', '46,15,52,45',
          '52,-11,58,5', '52,5,58,15', '52,15,58,45', '58,-11,71,45']
QUERY = '[out:json][timeout:600];rel[route=train]({});out body;node(r);out skel;'
LONG = re.compile(r'high_speed|long_distance|international|national|night|intercity', re.I)
STOP = re.compile(r'^(stop|platform)(_entry_only|_exit_only)?$|^$')


def overpass(cache, query):
    if os.path.exists(cache):
        return json.load(open(cache))
    for attempt in range(8):
        for url in OVERPASS:
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({'data': query}).encode(),
                                             headers={'User-Agent': 'Verlocidad (github.com/Nunc72/Snelheidsbalk)'})
                data = json.loads(urllib.request.urlopen(req, timeout=900).read())
                json.dump(data, open(cache, 'w'))
                return data
            except Exception as e:
                print(f'  {url}: {str(e)[:80]}', file=sys.stderr)
        time.sleep(min(300, 15 * 2 ** attempt))
    sys.exit('Overpass gaf geen antwoord')


# Per halte (lat, lon): welke lijnen er stoppen (netwerk + nummer, heen en terug samen) en of er een lange-afstandslijn bij is
def train_stops():
    tmp = os.environ.get('TMPDIR', '/tmp')
    stops = {}
    for k, bbox in enumerate(STRIPS):
        data = overpass(os.path.join(tmp, f'stations-rail{k}.json'), QUERY.format(bbox))
        pos = {e['id']: (e['lat'], e['lon']) for e in data['elements'] if e['type'] == 'node'}
        for r in (e for e in data['elements'] if e['type'] == 'relation'):
            t = r.get('tags', {})
            service = t.get('service', '')
            if 'tourism' in service or 'touristic' in service:
                continue
            line = (t.get('network') or t.get('operator') or '', t.get('ref') or re.split(r'[:=→>-]', t.get('name', ''))[0].strip())
            long = bool(LONG.search(service + ' ' + t.get('network', '') + ' ' + t.get('name', '')[:30]))
            for m in r.get('members', []):
                if m['type'] == 'node' and m['ref'] in pos and STOP.match(m.get('role', '')):
                    s = stops.setdefault(pos[m['ref']], [set(), False])
                    s[0].add(line)
                    s[1] = s[1] or long
    return stops


def main(out):
    req = urllib.request.Request(SOURCE, headers={'User-Agent': 'Verlocidad (github.com/Nunc72/Snelheidsbalk)'})
    rows = list(csv.DictReader(io.StringIO(urllib.request.urlopen(req, timeout=120).read().decode('utf-8')), delimiter=';'))
    # Een 'stad' met eigen stations eronder (Paris, Lille) is geen station; een stad zonder
    # (Eindhoven Centraal staat er zo in) is gewoon het station zelf
    parents = {r['parent_station_id'] for r in rows if r['uic'] and r['parent_station_id']}
    rail = [k for k in rows[0] if k.endswith('_is_enabled') and k[:-len('_is_enabled')] not in BUS]
    seen, stations = set(), []
    for r in rows:
        if not r['uic'] or (r['is_city'] == 't' and r['id'] in parents) or not r['latitude'] or not r['longitude']:
            continue
        if r['is_suggestable'] != 't' or not any(r[k] == 't' for k in rail):
            continue
        lat, lon = round(float(r['latitude']), 4), round(float(r['longitude']), 4)
        # Hetzelfde station staat er soms dubbel in (per vervoerder)
        key = (r['name'], round(lat, 2), round(lon, 2))
        if key in seen:
            continue
        seen.add(key)
        stations.append([r['name'], lat, lon, r['is_main_station'] == 't', r['country']])
    # Per stad: stations met hetzelfde eerste woord, elk binnen 8 km van een ander (Utrecht Centraal, Utrecht Zuilen)
    groups = {}
    for s in stations:
        city = re.split(r'[\s\-–(/,]', s[0], 1)[0]
        for g in groups.setdefault(city, []):
            if any(km(m, s) < 8 for m in g):
                g.append(s)
                break
        else:
            groups[city].append([s])
    out_list = []
    for city, gs in groups.items():
        for g in gs:
            if len(g) == 1:
                out_list.append(g[0][:3] + [1, g[0][4]])
                continue
            # Het hoofdstation: zo aangemerkt, de kale plaatsnaam, of Centraal/Hbf in de naam
            main = next((s for s in g if s[3]), None) or next((s for s in g if s[0] == city), None) \
                or next((s for s in g if MAIN.search(s[0])), None)
            for s in g:
                if city in TERMINI:
                    order = TERMINI[city]
                    out_list.append(s[:3] + [3, s[4], order.index(s[0]) if s[0] in order else len(order)])
                    continue
                out_list.append(s[:3] + [0 if s is main else 2 if main else 1, s[4]])
    # Groot: alle lijnen van de haltes binnen 400 m bij elkaar (perrons, beide richtingen)
    grid = {}
    for (la, lo), v in train_stops().items():
        grid.setdefault((round(la * 50), round(lo * 50)), []).append((la, lo, v))
    for s in out_list:
        lines, long = set(), False
        cy, cx = round(s[1] * 50), round(s[2] * 50)
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for la, lo, (ls, lg) in grid.get((cy + dy, cx + dx), ()):
                    if km((None, la, lo), s) < 0.4:
                        lines |= ls
                        long = long or lg
        s.append(1 if long or len(lines) >= 3 else 0)
    out_list.sort(key=lambda s: s[3])
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(out_list, f, ensure_ascii=False, separators=(',', ':'))
    print(f'{len(out_list)} stations, {sum(s[3] == 0 for s in out_list)} hoofdstations')


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'stations.json')
