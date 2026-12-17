// Compression engines. Everything runs locally in the browser.
//  - Ghostscript (WASM, in a Web Worker): rewrites the PDF, keeps text/vectors,
//    recompresses and downsamples images, subsets fonts.
//  - Rasterize (pdf.js + pdf-lib): renders each page to a JPEG. Smallest files
//    for scans, but text is no longer selectable.

export const PDFJS_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.min.mjs';
export const PDFJS_WORKER_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build/pdf.worker.min.mjs';
export const PDFLIB_URL = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';

export class CancelledError extends Error {
  constructor() { super('Cancelled'); this.name = 'CancelledError'; }
}

/* ---------------------------------------------------------------- libs --- */

let pdfjsPromise = null;
export function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDFJS_URL).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
      return lib;
    });
    pdfjsPromise.catch(() => { pdfjsPromise = null; });
  }
  return pdfjsPromise;
}

let pdfLibPromise = null;
function loadPdfLib() {
  if (!pdfLibPromise) {
    pdfLibPromise = new Promise((resolve, reject) => {
      if (window.PDFLib) return resolve(window.PDFLib);
      const s = document.createElement('script');
      s.src = PDFLIB_URL;
      s.onload = () => resolve(window.PDFLib);
      s.onerror = () => { pdfLibPromise = null; reject(new Error('Could not load pdf-lib')); };
      document.head.appendChild(s);
    });
  }
  return pdfLibPromise;
}

/* ------------------------------------------------------- ghostscript --- */

/** Map a 0–100 JPEG quality to a Distiller DCT QFactor (IJG scaling). */
export function qualityToQFactor(q) {
  q = Math.min(100, Math.max(1, q));
  const qf = q >= 50 ? (100 - q) / 50 : 50 / q;
  return Math.max(0.02, Math.round(qf * 1000) / 1000);
}

/** Build the Ghostscript command line from a settings object. */
export function buildGsArgs(o) {
  const a = [
    '-sDEVICE=pdfwrite', '-dNOPAUSE', '-dBATCH', '-dSAFER',
    `-dCompatibilityLevel=${o.compat}`,
  ];
  if (o.profile && o.profile !== 'default') a.push(`-dPDFSETTINGS=/${o.profile}`);
  a.push(
    '-dDetectDuplicateImages=true',
    '-dCompressFonts=true',
    '-dCompressPages=true',
    '-dEmbedAllFonts=true',
    `-dSubsetFonts=${!!o.subsetFonts}`,
  );

  const downsample = o.dpi > 0;
  for (const k of ['Color', 'Gray']) {
    a.push(
      `-dDownsample${k}Images=${downsample}`,
      `-d${k}ImageDownsampleType=/${o.method}`,
      `-d${k}ImageResolution=${Math.round(o.dpi || 300)}`,
      `-d${k}ImageDownsampleThreshold=${o.threshold}`,
      `-dEncode${k}Images=true`,
      `-dAutoFilter${k}Images=false`,
      `-d${k}ImageFilter=/${o.lossless ? 'FlateEncode' : 'DCTEncode'}`,
    );
  }
  a.push(
    `-dDownsampleMonoImages=${o.monoDpi > 0}`,
    '-dMonoImageDownsampleType=/Subsample',
    `-dMonoImageResolution=${Math.round(o.monoDpi || 300)}`,
    '-dMonoImageDownsampleThreshold=1.5',
  );
  if (!o.lossless) {
    // Re-encode existing JPEGs at our quality instead of copying them through.
    a.push('-dPassThroughJPEGImages=false', '-dPassThroughJPXImages=false');
  }
  if (o.grayscale) {
    a.push('-sColorConversionStrategy=Gray', '-dProcessColorModel=/DeviceGray');
  }
  a.push('-sOutputFile=/out.pdf');
  if (!o.lossless) {
    const qf = qualityToQFactor(o.quality);
    const s = o.chroma ? '[2 1 1 2]' : '[1 1 1 1]';
    a.push(
      '-c',
      `<< /ColorImageDict << /QFactor ${qf} /Blend 1 /HSamples ${s} /VSamples ${s} >> ` +
      `/GrayImageDict << /QFactor ${qf} /Blend 1 /HSamples [1 1 1 1] /VSamples [1 1 1 1] >> >> setdistillerparams`,
      '-f',
    );
  }
  a.push('/in.pdf');
  return a;
}

export class GsEngine {
  constructor() {
    this.listeners = new Set();
    this.seq = 0;
    this.pending = new Map();
    this.loadedInput = null;
    this.engineReady = false;
    this._spawn();
  }

  _spawn() {
    this.worker = new Worker(new URL('./gs-worker.js', import.meta.url));
    this.worker.onmessage = (e) => this._onMessage(e.data);
    this.worker.onerror = (e) => {
      const err = new Error('Engine failed to start: ' + (e.message || 'network error'));
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
    this.readyPromise = new Promise((resolve, reject) => {
      this.pending.set('init', { resolve, reject });
    });
    this.readyPromise.then(() => { this.engineReady = true; }, () => {});
    this.worker.postMessage({ type: 'init', id: 'init' });
    this.loadedInput = null;
  }

  onEvent(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  _onMessage(m) {
    if (m.type === 'engine-progress') {
      for (const fn of this.listeners) fn(m);
      return;
    }
    if (m.type === 'ready') {
      const p = this.pending.get('init');
      if (p) { this.pending.delete('init'); p.resolve(); }
      return;
    }
    if (m.type === 'progress') {
      const p = this.pending.get(m.id);
      if (p && p.onProgress) p.onProgress(m.page, m.total);
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if (m.type === 'done') p.resolve(new Uint8Array(m.out));
    else p.reject(Object.assign(new Error(m.message), { log: m.log }));
  }

  ready() { return this.readyPromise; }

  async run(input, settings, onProgress) {
    await this.readyPromise;
    if (this.loadedInput !== input) {
      // Copy so the caller keeps its buffer.
      const copy = input.slice().buffer;
      this.worker.postMessage({ type: 'load', pdf: copy }, [copy]);
      this.loadedInput = input;
    }
    const id = ++this.seq;
    const args = buildGsArgs(settings);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ type: 'run', id, args });
    });
  }

  /** Hard-stop any running job (Ghostscript can't be interrupted otherwise). */
  cancel() {
    this.worker.terminate();
    for (const p of this.pending.values()) p.reject(new CancelledError());
    this.pending.clear();
    this.engineReady = false;
    this._spawn();
  }
}

/* --------------------------------------------------------- rasterize --- */

const MAX_PIXELS = 16_000_000; // stays under Safari's canvas area limit

export async function rasterize(input, o, onProgress, token) {
  const [pdfjs, PDFLib] = await Promise.all([loadPdfjs(), loadPdfLib()]);
  const doc = await pdfjs.getDocument({ data: input.slice() }).promise;
  const out = await PDFLib.PDFDocument.create();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: !!o.grayscale });
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      if (token && token.cancelled) throw new CancelledError();
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      let scale = o.dpi / 72;
      const px = base.width * base.height * scale * scale;
      if (px > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / px);
      const vp = page.getViewport({ scale });
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      if (o.grayscale) toGray(ctx, canvas.width, canvas.height);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', o.quality / 100));
      const jpg = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
      const p = out.addPage([base.width, base.height]);
      p.drawImage(jpg, { x: 0, y: 0, width: base.width, height: base.height });
      page.cleanup();
      if (onProgress) onProgress(i, doc.numPages);
    }
  } finally {
    canvas.width = canvas.height = 0;
    doc.destroy();
  }
  return out.save({ useObjectStreams: true });
}

function toGray(ctx, w, h) {
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const y = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    d[i] = d[i + 1] = d[i + 2] = y;
  }
  ctx.putImageData(img, 0, 0);
}
