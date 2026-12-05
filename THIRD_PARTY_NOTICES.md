# Third-party notices

Shopping for Strangers, but Better ships these third-party files in `vendor/`. They are used only to read text from screenshots, on the device.

## Tesseract.js 5.1.1

- Files: `vendor/tesseract.min.js`, `vendor/worker.min.js`
- Source: https://github.com/naptha/tesseract.js
- License: Apache License 2.0, full text in [licenses/Apache-2.0.txt](licenses/Apache-2.0.txt)
- Change: `vendor/worker.min.js` has one modification. When a language is passed in as an object, its `code` is used for the language name instead of its `data`, so the English models can be loaded from memory. Nothing else in the file was changed.

The minified worker bundles these smaller libraries, under their own licenses:

- buffer (Feross Aboukhadijeh), MIT
- ieee754 (Feross Aboukhadijeh), BSD-3-Clause
- regenerator-runtime (Facebook, Inc.), MIT
- zlib.js (imaya), MIT

## Tesseract.js-core 5.1.1

- Files: `vendor/tesseract-core-lstm.wasm.js`, `vendor/tesseract-core-simd-lstm.wasm.js` (unchanged)
- Source: https://github.com/naptha/tesseract.js-core
- License: Apache License 2.0. This is the Tesseract OCR engine compiled to WebAssembly; it includes Leptonica (BSD 2-clause style license, http://leptonica.org/about-the-license.html).

## Tesseract English models

- Files: `vendor/eng-best-int.js` (from tessdata_best, integer version) and `vendor/eng-fast.js` (from tessdata_fast). Each is the original `eng.traineddata`, gzipped and base64-encoded into a script so it can be cached with the app. The model data itself is unchanged.
- Source: https://github.com/tesseract-ocr/tessdata_best and https://github.com/tesseract-ocr/tessdata_fast
- License: Apache License 2.0

## Trademarks

Walmart and Spark Driver are trademarks of their owners. This project is not affiliated with, endorsed by or supported by Walmart Inc. or the Spark Driver platform.
