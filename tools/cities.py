#!/usr/bin/env python3
"""De belangrijkste steden per land, voor de uitgezoomde kaart.

De kaarttegels zeggen niet bij welk land een stad hoort en hebben ver uitgezoomd maar een paar steden (op de kaart van
Zuid-Amerika bijna geen hoofdsteden, van Brazilië geen Recife). Bron: GeoNames (CC-BY). Per land de hoofdstad en de grootste
steden, met de zoom waarop het land ongeveer op een telefoon past. Steden vlak bij een grotere stad vallen weg.

  cities.json  GeoJSON; zoom = vanaf wanneer tonen, capital = 1 voor een hoofdstad, sort = volgorde (kleinst wint)

Gebruik: python3 tools/cities.py
"""
import io
import json
import math
import urllib.request
import zipfile
from collections import defaultdict

UA = {'User-Agent': 'Verlocidad (github.com/Nunc72/Snelheidsbalk)'}
CITIES = 'https://download.geonames.org/export/dump/cities15000.zip'
WIDTH, HEIGHT = 300, 420  # het vrije stuk kaart op een kleine telefoon
BIG = 4  # past een land al onder deze zoom in beeld, dan is er plek voor meer steden
APART = 18  # zoveel pixels moeten twee steden van een land minstens uit elkaar liggen

# GeoNames geeft bijna altijd de Engelse naam, net als de kaart zelf; behalve bij deze
NAMES = {'Köln': 'Cologne', 'Frankfurt am Main': 'Frankfurt', 'Gent': 'Ghent', 'Århus': 'Aarhus', 'Sevilla': 'Seville', 'Thessaloníki': 'Thessaloniki',
         'Pátra': 'Patras', 'Lárisa': 'Larissa', 'Irákleion': 'Heraklion', 'Pilsen': 'Plzeň', 'Fes': 'Fez', 'Marrakesh': 'Marrakech'}


def pixel(lat, lon):
    """Plek op de wereldkaart van zoom 0 (512 pixels breed)"""
    s = math.sin(math.radians(lat))
    return (lon + 180) / 360 * 512, (0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)) * 512


def span(v):
    """Van waar tot waar de steden liggen, zonder de uitschieters (Hawaï, de Canarische Eilanden)"""
    v = sorted(v)
    k = int(len(v) * 0.08)
    return max(v[-1 - k] - v[k], 0.5)


def main():
    raw = urllib.request.urlopen(urllib.request.Request(CITIES, headers=UA), timeout=120).read()
    lands = defaultdict(list)
    for line in zipfile.ZipFile(io.BytesIO(raw)).read('cities15000.txt').decode('utf-8').splitlines():
        r = line.split('\t')
        if r[7] in ('PPLX', 'PPLH', 'PPLQ', 'PPLW'):
            continue
        name, lat, lon, pop = NAMES.get(r[1], r[1]), float(r[4]), float(r[5]), int(r[14] or 0)
        lands[r[8]].append({'name': name, 'lat': lat, 'lon': lon, 'pop': pop, 'capital': r[7] == 'PPLC', 'xy': pixel(lat, lon)})
    out = []
    for land, cities in sorted(lands.items()):
        zoom = math.log2(min(WIDTH / span([c['xy'][0] for c in cities]), HEIGHT / span([c['xy'][1] for c in cities])))
        cities.sort(key=lambda c: (not c['capital'], -c['pop']))
        chosen = []
        for c in cities:
            if len(chosen) >= (11 if zoom < BIG else 5):
                break
            if not c['capital'] and (c['pop'] < 100000 or any(math.dist(c['xy'], d['xy']) * 2 ** max(2, zoom) < APART for d in chosen)):
                continue
            chosen.append(c)
        for c in chosen:
            out.append({'type': 'Feature', 'geometry': {'type': 'Point', 'coordinates': [round(c['lon'], 3), round(c['lat'], 3)]},
                        'properties': {'name': c['name'], 'land': land, 'zoom': round(max(2, min(6, zoom - 0.65)), 2),
                                       'sort': -c['pop'], **({'capital': 1} if c['capital'] else {})}})
    with open('cities.json', 'w') as f:
        json.dump({'type': 'FeatureCollection', 'features': out}, f, ensure_ascii=False, separators=(',', ':'))
    print(len(out), 'steden in', len(lands), 'landen')


if __name__ == '__main__':
    main()
