/* Ghostscript (WebAssembly) worker.
 * Runs entirely in the browser. The only network access is downloading the
 * public Ghostscript build from jsDelivr (cached by the browser afterwards).
 *
 * Protocol (main -> worker):
 *   { type: 'init' }                         preload + compile the engine
 *   { type: 'load', pdf: ArrayBuffer }       store the input document
 *   { type: 'run', id, args: string[] }      run gs; input is /in.pdf, output /out.pdf
 * Worker -> main:
 *   { type: 'engine-progress', loaded, total }
 *   { type: 'ready' }
 *   { type: 'progress', id, page, total }
 *   { type: 'done', id, out: ArrayBuffer, log }
 *   { type: 'error', id, message, log }
 */
'use strict';

const GS_BASE = 'https://cdn.jsdelivr.net/npm/@jspawn/ghostscript-wasm@0.0.2/';

importScripts(GS_BASE + 'gs.js'); // defines global `Module` factory

let wasmModulePromise = null;
let inputPdf = null;

function compileEngine() {
  if (wasmModulePromise) return wasmModulePromise;
  wasmModulePromise = (async () => {
    const res = await fetch(GS_BASE + 'gs.wasm');
    if (!res.ok) throw new Error('Could not download the compression engine (HTTP ' + res.status + ')');
    const total = Number(res.headers.get('content-length')) || 16177271;
    let bytes;
    if (res.body && res.body.getReader) {
      const reader = res.body.getReader();
      const chunks = [];
      let loaded = 0;
      let lastPost = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        const now = Date.now();
        if (now - lastPost > 100) {
          lastPost = now;
          postMessage({ type: 'engine-progress', loaded, total });
        }
      }
      bytes = new Uint8Array(loaded);
      let off = 0;
      for (const c of chunks) { bytes.set(c, off); off += c.length; }
    } else {
      bytes = new Uint8Array(await res.arrayBuffer());
    }
    postMessage({ type: 'engine-progress', loaded: bytes.length, total: bytes.length });
    return WebAssembly.compile(bytes);
  })();
  wasmModulePromise.catch(() => { wasmModulePromise = null; });
  return wasmModulePromise;
}

async function runGs(id, args) {
  const wasmModule = await compileEngine();
  const log = [];
  let totalPages = 0;

  const onLine = (line) => {
    log.push(line);
    if (log.length > 400) log.shift();
    let m = /Processing pages \d+ through (\d+)/.exec(line);
    if (m) { totalPages = Number(m[1]); return; }
    m = /^Page (\d+)/.exec(line);
    if (m) postMessage({ type: 'progress', id, page: Number(m[1]), total: totalPages });
  };

  // A fresh instance per run: Emscripten's main() is not safely re-entrant.
  const gs = await Module({
    noInitialRun: true,
    print: onLine,
    printErr: onLine,
    instantiateWasm(imports, done) {
      WebAssembly.instantiate(wasmModule, imports).then((inst) => done(inst));
      return {};
    },
  });

  gs.FS.writeFile('/in.pdf', new Uint8Array(inputPdf));
  let rc;
  try {
    rc = gs.callMain(args);
  } catch (e) {
    throw Object.assign(new Error(String(e && e.message || e)), { log });
  }
  let out = null;
  try { out = gs.FS.readFile('/out.pdf'); } catch (_) { /* no output */ }
  if (rc !== 0 || !out || out.length === 0) {
    throw Object.assign(new Error(explain(log)), { log });
  }
  return { out, log };
}

function explain(log) {
  const text = log.join('\n');
  if (/password/i.test(text)) return 'This PDF is password-protected. Remove the password and try again.';
  if (/VMerror|out of memory/i.test(text)) return 'The browser ran out of memory while processing this file.';
  if (/Couldn't initialise file|not a PDF|Unrecoverable error/i.test(text)) return 'This file could not be read as a PDF (it may be damaged).';
  return 'Compression failed. ' + (log.filter((l) => /error/i.test(l)).slice(-2).join(' ') || '');
}

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      await compileEngine();
      postMessage({ type: 'ready' });
    } else if (msg.type === 'load') {
      inputPdf = msg.pdf;
    } else if (msg.type === 'run') {
      const { out, log } = await runGs(msg.id, msg.args);
      const buf = out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
      postMessage({ type: 'done', id: msg.id, out: buf, log }, [buf]);
    }
  } catch (err) {
    postMessage({ type: 'error', id: msg.id, message: err.message || String(err), log: err.log || [] });
  }
};
