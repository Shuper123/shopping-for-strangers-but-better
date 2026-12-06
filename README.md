# Shopping for Strangers, but Better

A free web app for Spark Driver shoppers. It reads the screenshots of a Spark order, places every item on a map of the store and plans the shortest walk through the aisles.

**Open it:** https://shuper123.github.io/shopping-for-strangers-but-better/

On a phone, add it to the home screen (Safari: Share, Add to Home Screen; Chrome: menu, Install app). It works offline after the first visit.

## How it works

1. **Make a map of each store, once.** Take overlapping screenshots of the store map in the Walmart app (for a Sam's Club, the map in Spark's Find Item). The app lines them up, reads the aisle labels and walks you through marking doors, self-checkouts and which end of each shelf is section 1. Or open a map file another driver shared.
2. **Screenshot the order** in Spark's Shopping Preview: one long scrolling screenshot on Android, or several overlapping ones on iPhone.
3. **Follow the route.** Items are read for aisle, section, batch letter (A/B) and the Perishable tag. The route can keep cold items for last, start and end at any door, the pickup area or a self-checkout, and re-plan from wherever you are. If an item isn't where the map says, tap where you found it and the map remembers.

The Help tab in the app has step-by-step instructions with short videos.

## Privacy

There are no accounts, no servers and no tracking. Screenshots are read on the phone with Tesseract.js and never uploaded. Maps and orders are kept in the browser's storage (IndexedDB) until you share or delete them. The site is static files on GitHub Pages, which keeps standard server logs.

## Not affiliated

This is an independent tool made by a driver. It is not made, endorsed or supported by Walmart Inc. or the Spark Driver platform. Routes and aisle locations are suggestions and can be wrong. Use it while shopping, never while driving. Provided as is, without warranty of any kind.

## For developers

Plain HTML, CSS and JavaScript with no build step. Serve the folder over HTTP (the service worker only registers on HTTPS):

```
python3 -m http.server 8000
```

- `index.html`, `app.css`, `app.js`: the whole app
- `sw.js`, `manifest.webmanifest`, `icons/`: offline support and install
- `vendor/`: Tesseract.js and the English models (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md))
- `help/`: Help tab videos and drawings
- `sample/`: a made-up store and order for trying the app

Map files (`.json`) hold the map picture as a data URL plus the marks: aisle codes, doors, pickup area, checkouts, section-1 ends, display zones and saved item spots.

## Credits

Text reading uses [Tesseract.js](https://github.com/naptha/tesseract.js) and the Tesseract English models, under the Apache License 2.0. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
