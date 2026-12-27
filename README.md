# Verlocidad

Testapp (PWA) voor een navigatiescherm met een gekleurde snelheidsbalk bovenin.
De kleur geeft aan hoe hard je rijdt ten opzichte van de maximumsnelheid; rechts staat het verkeersbord.

- Kaart: MapLibre GL JS + OpenFreeMap (OpenStreetMap-data)
- Route, afslag-instructies en maximumsnelheid: Valhalla (valhalla1.openstreetmap.de)
- Zoeken: Photon (photon.komoot.io)

Live: https://nunc72.github.io/Snelheidsbalk/
Demo zonder GPS (rijdt zelf over de route): https://nunc72.github.io/Snelheidsbalk/?demo=1

Geen build-stap: index.html, style.css en app.js worden direct geserveerd.

Steden op de uitgezoomde kaart (`cities.json`) en de keuze van steden in `exonyms/`: [GeoNames](https://www.geonames.org) (CC BY 4.0).

Internationale wegen en spoorlijnen op de uitgezoomde kaart (`lines.json`): [Natural Earth](https://www.naturalearthdata.com) (publiek domein).

OV-planner (`ov.js`): reizen van [Transitous](https://transitous.org) ([bronnen](https://transitous.org/sources/)), een gratis dienst van vrijwilligers voor open en niet-commerciële apps. Contact over deze app: via [Issues](https://github.com/Nunc72/Snelheidsbalk/issues) op GitHub.

## Licentie

Copyright (C) 2026 Nunc72. De code is vrije software onder de GNU General Public License, versie 3 (zie `LICENSE`).
De stemopnames in `stem/` en de naam Verlocidad vallen daar niet onder. Kaart-, route- en plaatsgegevens houden de licentie van hun eigen bron (onder meer OpenStreetMap, ODbL).
