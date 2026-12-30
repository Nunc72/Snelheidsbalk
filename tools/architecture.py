#!/usr/bin/env python3
"""Gebouwen met een architect of bouwstijl, wereldwijd, uit Wikidata (CC0), voor de tab Architectuur.

  python3 tools/architecture.py halen CACHE     haalt alles op in stukken (rustig: een vraag per ruim een minuut) en bewaart elk stuk
  python3 tools/architecture.py maken CACHE UIT  maakt de bestanden voor de branch arch-data

Uit: v1/<lat>_<lon>.json (vakken van een halve graad, in halve graden naar beneden afgerond), v1/index.json (welke er zijn) en v1/namen-<taal>.json (stijlen en soorten).
Draaien met de hand, een paar keer per jaar is genoeg. Gebouwen met een plek op de kaart, en met een foto of een architect.
"""
import csv, io, json, math, os, re, sys, time, collections, urllib.error, urllib.parse, urllib.request

LANGS = ['nl', 'en', 'de', 'fr', 'es', 'it', 'pt']
SLICE = 20000
WAIT = 65
URL = 'https://query.wikidata.org/sparql'


def ask(cache, name, query):
    path = os.path.join(cache, name + '.csv')
    if not os.path.exists(path):
        for turn in range(8):
            t = time.time()
            try:
                req = urllib.request.Request(URL, data=urllib.parse.urlencode({'query': query}).encode(),
                                             headers={'User-Agent': 'Verlocidad-data/1.0', 'Accept': 'text/csv'})
                data = urllib.request.urlopen(req, timeout=90).read().decode()
                # Een afgebroken antwoord eindigt met een foutmelding in plaats van een regel
                if 'java.util.concurrent' in data[-4000:]:
                    raise OSError('tijd op')
                open(path + '.tmp', 'w').write(data)
                os.rename(path + '.tmp', path)
                print(name, len(data), round(time.time() - t, 1), 's', flush=True)
                time.sleep(WAIT)
                break
            except (OSError, urllib.error.HTTPError) as e:
                print(name, 'poging', turn + 1, e, flush=True)
                time.sleep(WAIT * (turn + 1.5))
        else:
            raise SystemExit(name + ' lukt niet')
    return list(csv.DictReader(io.StringIO(open(path).read())))


def slices(cache):
    for prop in ('P84', 'P149'):
        n = int(ask(cache, f'{prop}-aantal', f'SELECT (COUNT(*) AS ?n) WHERE {{ ?i wdt:{prop} ?x }}')[0]['n'])
        for k in range(math.ceil(n / SLICE)):
            yield prop, k, (f'SERVICE bd:slice {{ ?i wdt:{prop} ?x . bd:serviceParam bd:slice.offset {k * SLICE} . '
                            f'bd:serviceParam bd:slice.limit {SLICE} }} ')


LANG_IN = ', '.join(f'"{g}"' for g in LANGS + ['mul', 'ca'])
# Hier mag je meestal naar binnen: musea, gebedshuizen, theaters, bioscopen, bibliotheken, stations, warenhuizen en markthallen
OPEN = 'Q33506 Q1370598 Q24354 Q1060829 Q153562 Q41253 Q7075 Q55488 Q216107 Q11315 Q1339195 Q1007870'.split()
# Wijken, plaatsen, eilanden en straten: alleen als het ook een bouwwerk (BUILT) is
NOT = 'Q486972 Q123705 Q23442 Q34442'.split()
BUILT = ['Q811979']
# Woonhuizen: daar telt het bouwjaar, niet de opening als museum
HOME = ['Q3947']
# Stations en stadions zijn vaak bekend om iets anders dan het gebouw
STATION, STADIUM = ['Q55488'], ['Q483110']
# Staat er niet meer, of is alleen een plan
GONE = ['Q19860854', 'Q811683']


def fetch(cache):
    os.makedirs(cache, exist_ok=True)
    rows, labels = [], []
    for prop, k, part in slices(cache):
        for r in ask(cache, f'{prop}-{k}', 'SELECT ?i ?x ?c ?s ?f ?t ?o ?d ?e WHERE { ' + part +
                     '?i wdt:P625 ?c ; wdt:P18 ?f ; wikibase:sitelinks ?s . OPTIONAL { ?i wdt:P31 ?t } OPTIONAL { ?i wdt:P1619 ?o0 BIND(YEAR(?o0) AS ?o) } '
                     'OPTIONAL { ?i wdt:P571 ?d0 BIND(YEAR(?d0) AS ?d) } OPTIONAL { ?i wdt:P576 ?e } }'):
            rows.append((prop, r))
        labels += ask(cache, f'{prop}-{k}-namen', 'SELECT DISTINCT ?i ?l (LANG(?l) AS ?g) WHERE { ' + part +
                      f'?i wdt:P18 ?f ; rdfs:label ?l . FILTER(LANG(?l) IN ({LANG_IN})) }}')
    # Met een architect, maar zonder eigen foto
    bare = []
    for prop, k, part in slices(cache):
        if prop != 'P84':
            continue
        for r in ask(cache, f'kaal-{k}', 'SELECT ?i ?x ?c ?s ?t ?o ?d ?e WHERE { ' + part +
                     '?i wdt:P625 ?c ; wikibase:sitelinks ?s . FILTER NOT EXISTS { ?i wdt:P18 ?f } OPTIONAL { ?i wdt:P31 ?t } OPTIONAL { ?i wdt:P1619 ?o0 BIND(YEAR(?o0) AS ?o) } '
                     'OPTIONAL { ?i wdt:P571 ?d0 BIND(YEAR(?d0) AS ?d) } OPTIONAL { ?i wdt:P576 ?e } }'):
            bare.append((prop, {**r, 'f': ''}))
        labels += ask(cache, f'kaal-{k}-namen', 'SELECT DISTINCT ?i ?l (LANG(?l) AS ?g) WHERE { ' + part +
                      f'?i wdt:P625 ?c ; rdfs:label ?l . FILTER NOT EXISTS {{ ?i wdt:P18 ?f }} FILTER(LANG(?l) IN ({LANG_IN})) }}')
    # Wie er in zit (een museum, een bedrijf) heeft soms wel een foto
    users = ask(cache, 'gebruikers', 'SELECT ?i ?o ?c ?s ?f ?t WHERE { ?i wdt:P466 ?o ; wdt:P84 ?x ; wdt:P625 ?c0 . FILTER NOT EXISTS { ?i wdt:P18 ?g } '
                '?o wdt:P18 ?f ; wdt:P625 ?c ; wikibase:sitelinks ?s . OPTIONAL { ?o wdt:P31 ?t } }')
    arch = ask(cache, 'architecten', 'SELECT ?x (SAMPLE(?a) AS ?en) (SAMPLE(?b) AS ?mul) (SAMPLE(?c) AS ?nl) (MIN(YEAR(?d)) AS ?born) (MAX(YEAR(?e)) AS ?died) WHERE '
               '{ { SELECT DISTINCT ?x WHERE { ?i wdt:P84 ?x } } OPTIONAL { ?x rdfs:label ?a FILTER(LANG(?a) = "en") } OPTIONAL { ?x rdfs:label ?b FILTER(LANG(?b) = "mul") } '
               'OPTIONAL { ?x rdfs:label ?c FILTER(LANG(?c) = "nl") } OPTIONAL { ?x wdt:P569 ?d } OPTIONAL { ?x wdt:P570 ?e } } GROUP BY ?x')
    styles, kinds = [], sorted({r['x'].split('/')[-1] for prop, r in rows if prop == 'P149' and '/Q' in r['x']})
    for k in range(0, len(kinds), 800):
        styles += ask(cache, f'stijlen-{k}', 'SELECT ?x ?l (LANG(?l) AS ?g) ?y WHERE { VALUES ?x { ' + ' '.join('wd:' + t for t in kinds[k:k + 800]) +
                      f' }} ?x rdfs:label ?l FILTER(LANG(?l) IN ({LANG_IN})) OPTIONAL {{ ?x wdt:P571|wdt:P580 ?d BIND(YEAR(?d) AS ?y) }} }}')
    used = collections.Counter(r['t'].split('/')[-1] for _, r in rows if r['t'])
    names = []
    many = [t for t, n in used.most_common() if n >= 3]
    for k in range(0, len(many), 1500):
        names += ask(cache, f'soorten-{k}', 'SELECT ?x ?l (LANG(?l) AS ?g) WHERE { VALUES ?x { ' + ' '.join('wd:' + t for t in many[k:k + 1500]) +
                     f' }} ?x rdfs:label ?l FILTER(LANG(?l) IN ({LANG_IN})) }}')
    extra = sorted({r['t'].split('/')[-1] for _, r in bare if r['t']} - set(many))
    for k in range(0, len(extra), 1500):
        names += ask(cache, f'soorten-kaal-{k}', 'SELECT ?x ?l (LANG(?l) AS ?g) WHERE { VALUES ?x { ' + ' '.join('wd:' + t for t in extra[k:k + 1500]) +
                     f' }} ?x rdfs:label ?l FILTER(LANG(?l) IN ({LANG_IN})) }}')
    rows += bare
    sub = {}
    for name, tops in (('open', OPEN), ('niet', NOT), ('bouw', BUILT), ('huis', HOME), ('open', STATION), ('sport', STADIUM), ('weg', GONE)):
        got = set()
        for t in tops:
            got |= {r['x'].split('/')[-1] for r in ask(cache, f'{name}-{t}', f'SELECT DISTINCT ?x WHERE {{ ?x wdt:P279* wd:{t} }}')}
        sub['station' if tops is STATION else name] = got
    sub['namen'] = collections.defaultdict(set)
    for r in ask(cache, 'gebruikers-namen', 'SELECT DISTINCT ?o ?l WHERE { ?i wdt:P466 ?o ; wdt:P84 ?x . FILTER NOT EXISTS { ?i wdt:P18 ?g } '
                 f'?o wdt:P18 ?f ; rdfs:label ?l . FILTER(LANG(?l) IN ({LANG_IN})) }}'):
        sub['namen'][r['o'].split('/')[-1]].add(r['l'].lower())
    # Verzonnen personen (grapjes in Wikidata)
    sub['verzonnen'] = {r['x'].split('/')[-1] for r in ask(cache, 'verzonnen', 'SELECT DISTINCT ?x WHERE { VALUES ?t { wd:Q95074 wd:Q15632617 wd:Q3658341 wd:Q15773317 wd:Q15773347 } ?x wdt:P31 ?t . ?i wdt:P84 ?x }')}
    return rows, labels, arch, styles, names, sub, users


def make(got, out):
    rows, labels, archs, styles, names, sub, users = got
    q = lambda u: u.split('/')[-1]
    num = lambda v: int(v) if re.fullmatch(r'-?\d+', v or '') else None
    person = {}
    for r in archs:
        name = r['mul'] or r['en'] or r['nl']
        if name and q(r['x']) not in sub['verzonnen']:
            person[q(r['x'])] = (name, num(r['born']), num(r['died']))
    words, since = collections.defaultdict(dict), {}
    for r in styles + names:
        words[q(r['x'])][r['g']] = r['l']
        y = num(r.get('y'))
        if y is not None:
            since[q(r['x'])] = min(y, since.get(q(r['x']), 9999))
    item = {}
    for prop, r in rows:
        i = item.setdefault(q(r['i']), {'arch': [], 'style': [], 'type': [], 'open': set(), 'made': set(), 'gone': False, 'c': r['c'], 'f': r['f'], 's': int(r['s'])})
        for key, v in (('arch' if prop == 'P84' else 'style', r['x']), ('type', r['t'])):
            if v and q(v) not in i[key]:
                i[key].append(q(v))
        if num(r['o']): i['open'].add(num(r['o']))
        if num(r['d']): i['made'].add(num(r['d']))
        if r['e']: i['gone'] = True
    title = collections.defaultdict(dict)
    for r in labels:
        title[q(r['i'])][r['g']] = r['l']
    # De foto van wie er in zit, als die maar een gebouw heeft; staat die zelf al in de lijst, dan hoeft het gebouw er niet nog eens in
    homes = collections.defaultdict(set)
    for r in users:
        homes[q(r['o'])].add(q(r['i']))
    for r in users:
        i, o = item.get(q(r['i'])), q(r['o'])
        if not i or len(homes[o]) > 1:
            continue
        if o in item and item[o]['f']:
            i['gone'] = True
        elif i['f'] in ('', r['f']):
            i['f'], i['wiki'] = r['f'], o
            # Alleen net zo bekend als hij hetzelfde heet: een bijgebouw van het Rijksmuseum is het Rijksmuseum niet
            if any(l.lower() in n for l in title[q(r['i'])].values() for n in sub['namen'][o]):
                i['s'] = max(i['s'], int(r['s']))
            i['user'] = i.get('user', set()) | {q(r['t'])}

    era = collections.defaultdict(collections.Counter)
    cells, used, count = collections.defaultdict(list), set(), collections.Counter()
    for k, i in item.items():
        kinds = set(i['type'])
        m = re.match(r'Point\((-?[\d.]+) (-?[\d.]+)\)', i['c'])
        people = [person[a] for a in i['arch'] if a in person]
        if (i['gone'] or not m or kinds & sub['weg'] or (kinds & sub['niet'] and not kinds & sub['bouw'])
                or not (people or i['s'] > 1) or not title[k]):
            continue
        lon, lat = float(m[1]), float(m[2])
        # Het jaar moet kunnen bij de architect: niet voor zijn 15e, niet meer dan 30 jaar na zijn dood
        ok = lambda y: not people or any((b is None or y >= b + 15) and (d is None or y <= d + 30) for _, b, d in people)
        first, made = [y for y in sorted(i['open']) if ok(y)], [y for y in sorted(i['made']) if ok(y)]
        year = first[0] if first and not (made and kinds & sub['huis']) else made[-1 if people else len(made) // 2] if made else None
        # Modern (1) vanaf 1920, anders historisch (2); zonder jaar volgens het leven van de architect of het begin van de stijl
        if year:
            age = 1 if year >= 1920 else 2
        else:
            born, died = [b for _, b, _ in people if b], [d for _, _, d in people if d]
            start = [since[x] for x in i['style'] if x in since]
            age = (1 if born and min(born) >= 1890 else 2 if died and max(died) < 1920 and len(died) == len(people)
                   else 1 if start and min(start) >= 1915 else 2 if start and max(start) < 1890 else 0)
        if year:
            for x in i['style']:
                era[x][age] += 1
        # De naam die het vaakst voorkomt, met per taal alleen wat anders is
        l = title[k]
        base = l.get('mul') or collections.Counter(l.values()).most_common(1)[0][0]
        other = {g: l[g] for g in LANGS if g in l and l[g] != base}
        kind = [int(x[1:]) for x in i['type'] if x in words][:2]
        style = [int(x[1:]) for x in i['style'] if x in words][:2]
        used.update(kind + style)
        photo = urllib.parse.unquote(q(i['f'])) or 0
        cells[f'{math.floor(lat * 2)}_{math.floor(lon * 2)}'].append([round(lat, 5), round(lon, 5), base, other or 0, year or 0, ', '.join(dict.fromkeys(p[0] for p in people[:2])),
                                                                      style, kind, age or i['style'], int(bool((kinds | i.get('user', set())) & sub['open'])), photo, int(i.get('wiki', k)[1:]), i['s'],
                                                                      int(i['s'] >= (40 if kinds & sub['sport'] else 20 if kinds & sub['station'] else 4))])
    # Nog geen leeftijd: die van de stijl, als minstens 95% van de gebouwen in die stijl met een jaar (10 of meer) aan dezelfde kant ligt
    side = {x: a for x, c in era.items() for a in (1, 2) if c[1] + c[2] >= 10 and c[a] >= .95 * (c[1] + c[2])}
    for row in (r for l in cells.values() for r in l):
        if isinstance(row[8], list):
            ages = {side.get(x, 0) for x in row[8]}
            row[8] = ages.pop() if len(ages) == 1 else 0
        count[row[8]] += 1
    out = os.path.join(out, 'v1')
    os.makedirs(out, exist_ok=True)
    dump = lambda name, v: open(os.path.join(out, name + '.json'), 'w').write(json.dumps(v, ensure_ascii=False, separators=(',', ':')))
    for name, l in cells.items():
        dump(name, l)
    dump('index', sorted(cells))
    # Bijzonder: in vakken van twee graden, en de bekendste van de hele wereld in een bestand, voor waar weinig staat
    top = collections.defaultdict(list)
    for r in (r for l in cells.values() for r in l if r[13]):
        top[f'{math.floor(r[0] / 2)}_{math.floor(r[1] / 2)}'].append(r)
    for name, l in top.items():
        dump('top-' + name, l)
    dump('top-index', sorted(top))
    dump('top-wereld', [r for l in top.values() for r in l if r[12] >= 20])
    print(sum(map(len, top.values())), 'bijzonder')
    for g in LANGS:
        dump('namen-' + g, {n: w for n in sorted(used) for w in [words[f'Q{n}'].get(g) or words[f'Q{n}'].get('en') or words[f'Q{n}'].get('mul')] if w})
    print(sum(count.values()), 'gebouwen', dict(count), len(cells), 'vakken')


if __name__ == '__main__':
    if len(sys.argv) < 3 or sys.argv[1] not in ('halen', 'maken'):
        raise SystemExit(__doc__)
    got = fetch(sys.argv[2])
    if sys.argv[1] == 'maken':
        make(got, sys.argv[3])
