# Squish: private PDF compressor

Squish is a static web app that compresses PDFs entirely in your browser. Your files are never uploaded. The only network requests load open-source libraries from jsDelivr.

## Features

- **Presets:** Light, Balanced, Strong, Extreme.
- **Fine control:** image DPI, JPEG quality, downsampling method and threshold, black & white image DPI, Ghostscript base profile, PDF version, grayscale, chroma subsampling, lossless images, font subsetting.
- **Target size:** enter a size limit (for example 2 MB). Squish binary-searches resolution and quality for the best-looking file that fits. If you allow it, Squish falls back to flattening pages when optimizing alone can't reach the size.
- **Before/after comparison:** page-by-page view, zoomable, with synced scrolling.
- Works in Chrome and Safari, in light and dark mode, on desktop and mobile.

## How it works

| Engine | Library | What it does |
| --- | --- | --- |
| Optimize (default) | [Ghostscript](https://ghostscript.com/) compiled to WebAssembly ([`@jspawn/ghostscript-wasm`](https://www.npmjs.com/package/@jspawn/ghostscript-wasm)), in a Web Worker | Rewrites the PDF with `pdfwrite`: downsamples and re-encodes images, subsets fonts, removes duplicate images. Text and vector graphics stay sharp and selectable. |
| Rasterize | [pdf.js](https://mozilla.github.io/pdf.js/) + [pdf-lib](https://pdf-lib.js.org/) | Renders each page to a JPEG and rebuilds the PDF. Gives the smallest files for scans, but text is no longer selectable. |

The Ghostscript engine is about 16 MB. The browser downloads it once, on first use, and caches it afterwards.

## Project layout

```
index.html          markup
css/style.css       styles (light/dark)
js/app.js           UI, presets, target-size search, preview
js/engines.js       Ghostscript args builder, worker wrapper, rasterizer
js/gs-worker.js     Web Worker that runs Ghostscript (WASM)
.nojekyll           tells GitHub Pages to serve files as-is
```

There is no build step.

## Run locally

Module scripts and workers need http(s), so opening the file directly won't work. Serve the folder instead:

```sh
python3 -m http.server 8000
# then open http://localhost:8000
```

## Deploy to GitHub Pages

1. Push this folder to a GitHub repository.
2. Go to **Settings → Pages → Build and deployment**, choose **Deploy from a branch**, then select your branch and `/ (root)`.
3. The site goes live at `https://<user>.github.io/<repo>/`.

## License note

Ghostscript is licensed under AGPL-3.0. Squish loads it unmodified from a public CDN. If you publish this site, keep its source public (a public GitHub repo does this), or review the AGPL terms for your situation.
