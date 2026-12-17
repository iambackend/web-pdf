import { GsEngine, rasterize, loadPdfjs, CancelledError } from './engines.js';

/* ------------------------------------------------------------ presets --- */

const BASE = {
  engine: 'gs',
  method: 'Bicubic',
  threshold: 1.5,
  compat: '1.5',
  grayscale: false,
  chroma: true,
  lossless: false,
  subsetFonts: true,
};

const PRESETS = {
  light: {
    name: 'Light', desc: 'Near-original quality. Good for print.', level: 1,
    settings: { profile: 'printer', dpi: 220, quality: 85, monoDpi: 400 },
  },
  balanced: {
    name: 'Balanced', desc: 'Good for email and sharing.', level: 2, recommended: true,
    settings: { profile: 'ebook', dpi: 150, quality: 72, monoDpi: 300 },
  },
  strong: {
    name: 'Strong', desc: 'Much smaller. Fine for reading on screen.', level: 3,
    settings: { profile: 'screen', dpi: 110, quality: 55, monoDpi: 250 },
  },
  extreme: {
    name: 'Extreme', desc: 'Smallest size. Images will look rough.', level: 4,
    settings: { profile: 'screen', dpi: 72, quality: 35, monoDpi: 200, threshold: 1.0 },
  },
};

/** Settings for a target-size search step. t=0 is best quality, t=1 smallest. */
function levelSettings(engine, t, base) {
  if (engine === 'raster') {
    return { ...base, engine, dpi: Math.round(200 * Math.pow(50 / 200, t)), quality: Math.round(85 - 60 * t) };
  }
  return {
    ...base,
    engine,
    dpi: Math.round(250 * Math.pow(40 / 250, t)),
    quality: Math.round(88 - 68 * t),
    monoDpi: Math.round(400 * Math.pow(150 / 400, t)),
    threshold: 1.0,
    lossless: false,
  };
}

/* -------------------------------------------------------------- state --- */

const state = {
  file: null,
  bytes: null,
  pages: 0,
  mode: 'preset',
  preset: 'balanced',
  settings: { ...BASE, ...PRESETS.balanced.settings },
  customized: false,
  busy: false,
  token: null,
  result: null,      // { bytes, url, settings }
  origDoc: null,     // pdf.js documents for preview
  outDoc: null,
  page: 1,
  zoom: 1,
};

let gs = null;
function getGs() {
  if (!gs) {
    gs = new GsEngine();
    gs.onEvent((m) => {
      if (m.type === 'engine-progress' && state.busy && !gs.engineReady) {
        setProgress('Loading compression engine…',
          `${fmt(m.loaded)} of ${fmt(m.total)}. Only needed on the first visit.`,
          m.loaded / m.total);
      }
    });
  }
  return gs;
}

/* ---------------------------------------------------------------- dom --- */

const $ = (id) => document.getElementById(id);
const el = {
  dropzone: $('dropzone'), fileInput: $('file-input'), hero: $('hero'), workspace: $('workspace'),
  thumb: $('thumb'), fileName: $('file-name'), fileSize: $('file-size'), filePages: $('file-pages'),
  changeFile: $('change-file'), presets: $('presets'),
  modePreset: $('mode-preset'), modeTarget: $('mode-target'),
  targetValue: $('target-value'), targetUnit: $('target-unit'), targetChips: $('target-chips'),
  allowRaster: $('allow-raster'), advanced: $('advanced'), customBadge: $('custom-badge'),
  engineSeg: $('engine-seg'), resetAdv: $('reset-adv'), targetAutoNote: $('target-auto-note'),
  compressBtn: $('compress-btn'),
  progressCard: $('progress-card'), progressTitle: $('progress-title'), progressSub: $('progress-sub'),
  barFill: $('bar-fill'), cancelBtn: $('cancel-btn'),
  errorCard: $('error-card'), errorText: $('error-text'),
  resultCard: $('result-card'), savingRing: $('saving-ring'), ringFg: $('ring-fg'), savingPct: $('saving-pct'),
  sizeOld: $('size-old'), sizeNew: $('size-new'), resultNote: $('result-note'),
  downloadBtn: $('download-btn'), againBtn: $('again-btn'),
  attempts: $('attempts'), attemptsList: $('attempts-list'),
  previewCard: $('preview-card'), prevPage: $('prev-page'), nextPage: $('next-page'),
  pageIndicator: $('page-indicator'), zoomSeg: $('zoom-seg'),
  paneA: $('pane-a'), paneB: $('pane-b'), canvasA: $('canvas-a'), canvasB: $('canvas-b'),
};

// Advanced inputs: id -> [settings key, type, output id, formatter]
const CONTROLS = [
  ['opt-dpi', 'dpi', 'num', 'out-dpi', (v) => `${v} dpi`],
  ['opt-quality', 'quality', 'num', 'out-quality', (v) => `${v}`],
  ['opt-method', 'method', 'str'],
  ['opt-threshold', 'threshold', 'num', 'out-threshold', (v) => `${Number(v).toFixed(2)}×`],
  ['opt-mono', 'monoDpi', 'num', 'out-mono', (v) => `${v} dpi`],
  ['opt-profile', 'profile', 'str'],
  ['opt-compat', 'compat', 'str'],
  ['opt-grayscale', 'grayscale', 'bool'],
  ['opt-chroma', 'chroma', 'bool'],
  ['opt-lossless', 'lossless', 'bool'],
  ['opt-subset', 'subsetFonts', 'bool'],
];

/* ------------------------------------------------------------ helpers --- */

function fmt(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1048576).toFixed(n < 104857600 ? 2 : 1)} MB`;
}

function show(node, on) { node.hidden = !on; }

function setProgress(title, sub, frac) {
  el.progressTitle.textContent = title;
  el.progressSub.textContent = sub || '';
  const bar = el.barFill.parentElement;
  if (frac == null) {
    bar.classList.add('indeterminate');
    el.barFill.style.width = '';
  } else {
    bar.classList.remove('indeterminate');
    el.barFill.style.width = `${Math.max(2, Math.min(100, frac * 100))}%`;
  }
}

function showError(msg) {
  el.errorText.textContent = msg;
  show(el.errorCard, true);
}

/* ------------------------------------------------------- file loading --- */

el.dropzone.addEventListener('click', () => el.fileInput.click());
el.dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.fileInput.click(); }
});
el.changeFile.addEventListener('click', () => el.fileInput.click());
el.fileInput.addEventListener('change', () => {
  const f = el.fileInput.files && el.fileInput.files[0];
  el.fileInput.value = '';
  if (f) openFile(f);
});

// Drag & drop anywhere on the page.
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth++; el.dropzone.classList.add('drag');
});
window.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) { dragDepth = 0; el.dropzone.classList.remove('drag'); }
});
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; el.dropzone.classList.remove('drag');
  const f = e.dataTransfer.files[0];
  if (f) openFile(f);
});
function hasFiles(e) {
  return e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
}

async function openFile(file) {
  if (state.busy) cancel();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
  if (!head.includes('%PDF')) {
    const msg = `"${file.name}" doesn't look like a PDF file.`;
    if (state.bytes) { showError(msg); return; }
    $('dz-error').textContent = msg;
    show($('dz-error'), true);
    return;
  }
  show($('dz-error'), false);
  getGs(); // start downloading the engine in the background

  state.file = file;
  state.bytes = bytes;
  state.pages = 0;
  clearResult();
  if (state.origDoc) { state.origDoc.destroy(); state.origDoc = null; }

  el.fileName.textContent = file.name;
  el.fileName.title = file.name;
  el.fileSize.textContent = fmt(bytes.length);
  el.filePages.textContent = 'reading…';
  show(el.hero, false);
  show(el.dropzone, false);
  show(el.workspace, true);
  show(el.errorCard, false);
  buildChips();

  try {
    const pdfjs = await loadPdfjs();
    const doc = await pdfjs.getDocument({ data: bytes.slice() }).promise;
    if (state.bytes !== bytes) { doc.destroy(); return; }
    state.origDoc = doc;
    state.pages = doc.numPages;
    el.filePages.textContent = `${doc.numPages} page${doc.numPages === 1 ? '' : 's'}`;
    renderThumb(doc);
  } catch (err) {
    el.filePages.textContent = err && err.name === 'PasswordException' ? 'password-protected' : 'preview unavailable';
  }
}

async function renderThumb(doc) {
  try {
    const page = await doc.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = (88 / vp1.width);
    const vp = page.getViewport({ scale });
    const c = el.thumb;
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
  } catch (_) { /* ignore */ }
}

/* ------------------------------------------------------------ options --- */

function buildPresets() {
  el.presets.innerHTML = '';
  for (const [key, p] of Object.entries(PRESETS)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'preset';
    b.setAttribute('role', 'radio');
    b.dataset.preset = key;
    b.innerHTML = `
      <div class="preset-name">${p.name}${p.recommended ? '<span class="rec">Best</span>' : ''}</div>
      <div class="preset-desc">${p.desc}</div>
      <div class="preset-meter">${[1, 2, 3, 4].map((i) => `<i class="${i <= p.level ? 'on' : ''}"></i>`).join('')}</div>`;
    b.addEventListener('click', () => applyPreset(key));
    el.presets.appendChild(b);
  }
}

function applyPreset(key) {
  state.preset = key;
  const engine = state.settings.engine; // engine choice survives preset switches
  state.settings = { ...BASE, ...PRESETS[key].settings, engine };
  state.customized = false;
  syncUI();
}

function syncUI() {
  for (const b of el.presets.children) {
    const on = b.dataset.preset === state.preset;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  }
  for (const [id, key, type, outId, f] of CONTROLS) {
    const input = $(id);
    if (type === 'bool') input.checked = !!state.settings[key];
    else input.value = state.settings[key];
    if (outId) $(outId).textContent = f(input.value);
  }
  for (const b of el.engineSeg.children) b.classList.toggle('active', b.dataset.engine === state.settings.engine);
  el.advanced.classList.toggle('engine-raster', state.settings.engine === 'raster');
  show(el.customBadge, state.customized && state.mode === 'preset');

  const target = state.mode === 'target';
  show(el.targetAutoNote, target);
  for (const k of ['dpi', 'quality']) {
    document.querySelector(`.field[data-for="${k}"]`).classList.toggle('disabled', target);
  }
  // Quality slider is irrelevant for lossless Ghostscript output.
  if (!target && state.settings.engine === 'gs') {
    document.querySelector('.field[data-for="quality"]').classList.toggle('disabled', !!state.settings.lossless);
  }
  el.allowRaster.closest('.check').hidden = state.settings.engine === 'raster';
}

for (const [id, key, type, outId, f] of CONTROLS) {
  const input = $(id);
  const handler = () => {
    const v = type === 'bool' ? input.checked : type === 'num' ? Number(input.value) : input.value;
    state.settings[key] = v;
    state.customized = true;
    if (outId) $(outId).textContent = f(input.value);
    syncUI();
  };
  input.addEventListener('input', handler);
  input.addEventListener('change', handler);
}

el.engineSeg.addEventListener('click', (e) => {
  const b = e.target.closest('[data-engine]');
  if (!b) return;
  state.settings.engine = b.dataset.engine;
  syncUI();
});

el.resetAdv.addEventListener('click', () => applyPreset(state.preset));

for (const seg of document.querySelectorAll('.segmented[role="tablist"] .seg')) {
  seg.addEventListener('click', () => {
    state.mode = seg.dataset.mode;
    for (const s of seg.parentElement.children) {
      const on = s === seg;
      s.classList.toggle('active', on);
      s.setAttribute('aria-selected', String(on));
    }
    show(el.modePreset, state.mode === 'preset');
    show(el.modeTarget, state.mode === 'target');
    syncUI();
  });
}

function buildChips() {
  const size = state.bytes.length;
  el.targetChips.innerHTML = '';
  const add = (label, bytes) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip'; b.textContent = label;
    b.addEventListener('click', () => setTarget(bytes));
    el.targetChips.appendChild(b);
  };
  for (const pct of [25, 50, 75]) add(`−${pct}%`, size * (1 - pct / 100));
  for (const [label, b] of [['10 MB', 10485760], ['5 MB', 5242880], ['2 MB', 2097152], ['1 MB', 1048576], ['500 KB', 512000], ['200 KB', 204800]]) {
    if (b < size * 0.9) add(label, b);
  }
  setTarget(size / 2);
}

function setTarget(bytes) {
  if (bytes >= 1048576) {
    el.targetUnit.value = '1048576';
    el.targetValue.value = String(Math.round((bytes / 1048576) * 100) / 100);
  } else {
    el.targetUnit.value = '1024';
    el.targetValue.value = String(Math.max(1, Math.round(bytes / 1024)));
  }
}

function getTargetBytes() {
  return Number(el.targetValue.value) * Number(el.targetUnit.value);
}

/* ---------------------------------------------------------- compress --- */

el.compressBtn.addEventListener('click', compress);
el.cancelBtn.addEventListener('click', cancel);
el.againBtn.addEventListener('click', () => {
  el.advanced.open = true;
  el.compressBtn.scrollIntoView({ behavior: 'smooth', block: 'center' });
});

function cancel() {
  if (!state.busy) return;
  if (state.token) state.token.cancelled = true;
  if (gs) gs.cancel();
}

/** Run one compression with the given settings. Reports page progress. */
async function runOnce(settings, onPage) {
  if (settings.engine === 'raster') {
    return rasterize(state.bytes, settings, onPage, state.token);
  }
  const engine = getGs();
  if (!engine.engineReady) setProgress('Loading compression engine…', 'Only needed on the first visit.', null);
  await engine.ready();
  return engine.run(state.bytes, settings, onPage);
}

async function compress() {
  if (!state.bytes || state.busy) return;
  const targetMode = state.mode === 'target';
  const target = getTargetBytes();
  if (targetMode && !(target > 0)) {
    showError('Enter a valid target size.');
    return;
  }

  state.busy = true;
  state.token = { cancelled: false };
  clearResult();
  show(el.errorCard, false);
  show(el.progressCard, true);
  el.compressBtn.disabled = true;
  setProgress('Starting…', '', null);
  el.progressCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  const t0 = performance.now();
  try {
    let outcome;
    if (targetMode) {
      outcome = await compressToTarget(target);
    } else {
      const s = { ...state.settings };
      const bytes = await runOnce(s, (page, total) => {
        total = total || state.pages;
        setProgress('Compressing…', total ? `Page ${page} of ${total}` : `Page ${page}`, total ? page / total : null);
      });
      outcome = { bytes, settings: s };
    }
    outcome.seconds = (performance.now() - t0) / 1000;
    await showResult(outcome, targetMode ? target : null);
  } catch (err) {
    if (!(err instanceof CancelledError)) {
      console.error(err, err.log);
      showError(err.message || String(err));
    }
  } finally {
    state.busy = false;
    state.token = null;
    el.compressBtn.disabled = false;
    show(el.progressCard, false);
  }
}

async function compressToTarget(target) {
  const MAX_STEPS = 6;
  const base = { ...state.settings };
  const engines = base.engine === 'raster' ? ['raster'] : el.allowRaster.checked ? ['gs', 'raster'] : ['gs'];
  const attempts = [];
  let best = null;      // highest quality result that fits
  let smallest = null;  // fallback when nothing fits

  const tryLevel = async (engine, t, stepNo, stepsTotal) => {
    const s = levelSettings(engine, t, base);
    const label = engine === 'raster' ? 'Flattening pages' : 'Optimizing';
    const bytes = await runOnce(s, (page, total) => {
      total = total || state.pages;
      const frac = total ? page / total : 0.5;
      setProgress(`${label}, attempt ${stepNo} of up to ${stepsTotal}`,
        `${s.dpi} dpi, quality ${s.quality}${total ? ` · page ${page} of ${total}` : ''}`,
        (stepNo - 1 + frac) / stepsTotal);
    });
    const a = { engine, t, settings: s, bytes, size: bytes.length, fits: bytes.length <= target };
    attempts.push(a);
    if (!smallest || a.size < smallest.size) smallest = a;
    return a;
  };

  for (const engine of engines) {
    let step = 1;
    // Most aggressive first: tells us whether the target is reachable at all.
    const hardest = await tryLevel(engine, 1, step++, MAX_STEPS);
    if (!hardest.fits) continue;
    best = hardest;
    let lo = 0, hi = 1;
    while (step <= MAX_STEPS) {
      const mid = (lo + hi) / 2;
      const a = await tryLevel(engine, mid, step++, MAX_STEPS);
      if (a.fits) {
        best = a; hi = mid;
        if (a.size >= target * 0.92) break; // close enough to the target
      } else {
        lo = mid;
      }
    }
    break;
  }

  const chosen = best || smallest;
  return { bytes: chosen.bytes, settings: chosen.settings, attempts, chosen, reached: !!best };
}

/* ------------------------------------------------------------ result --- */

function clearResult() {
  if (state.result) URL.revokeObjectURL(state.result.url);
  state.result = null;
  if (state.outDoc) { state.outDoc.destroy(); state.outDoc = null; }
  show(el.resultCard, false);
  show(el.previewCard, false);
}

async function showResult(outcome, target) {
  const blob = new Blob([outcome.bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  state.result = { bytes: outcome.bytes, url, settings: outcome.settings };

  const oldSize = state.bytes.length;
  const newSize = outcome.bytes.length;
  const saved = 1 - newSize / oldSize;
  const pct = Math.max(0, Math.round(saved * 100));

  el.sizeOld.textContent = fmt(oldSize);
  el.sizeNew.textContent = fmt(newSize);
  el.savingPct.textContent = `${pct}%`;
  el.savingRing.classList.toggle('bad', saved <= 0.01);
  requestAnimationFrame(() => el.ringFg.setAttribute('stroke-dasharray', `${pct} 100`));

  const base = state.file.name.replace(/\.pdf$/i, '');
  el.downloadBtn.href = url;
  el.downloadBtn.download = `${base}-compressed.pdf`;

  const s = outcome.settings;
  const how = s.engine === 'raster'
    ? `Pages flattened to images at ${s.dpi} dpi, quality ${s.quality}. Text is no longer selectable.`
    : `Optimized: images at ${s.dpi} dpi${s.lossless ? ', lossless' : `, quality ${s.quality}`}${s.grayscale ? ', grayscale' : ''}.`;
  let note = `${how} Took ${outcome.seconds.toFixed(1)} s.`;
  let warn = false;
  if (saved <= 0.01) {
    note = 'This PDF is already well optimized, so these settings couldn\'t make it smaller. Keep your original, or try a stronger preset.';
    warn = true;
  } else if (target != null && !outcome.reached) {
    note = `Couldn't get under ${fmt(target)}. This is the smallest version possible${el.allowRaster.checked || s.engine === 'raster' ? '' : ' without flattening pages'}. ${how}`;
    warn = true;
  } else if (target != null) {
    note = `Fits the ${fmt(target)} target. ${note}`;
  }
  $('download-label').textContent = saved <= 0.01 ? 'Download anyway' : 'Download';
  el.resultNote.textContent = note;
  el.resultNote.classList.toggle('warn', warn);

  // Target search log
  if (outcome.attempts && outcome.attempts.length) {
    el.attemptsList.innerHTML = '';
    for (const a of outcome.attempts) {
      const li = document.createElement('li');
      li.textContent = `${a.engine === 'raster' ? 'Flatten' : 'Optimize'} · ${a.settings.dpi} dpi, q${a.settings.quality} → ${fmt(a.size)} ${a.fits ? '✓' : '✗'}`;
      if (a === outcome.chosen) li.className = 'best';
      el.attemptsList.appendChild(li);
    }
    show(el.attempts, true);
  } else {
    show(el.attempts, false);
  }

  show(el.resultCard, true);
  el.resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  // Preview
  try {
    const pdfjs = await loadPdfjs();
    state.outDoc = await pdfjs.getDocument({ data: outcome.bytes.slice() }).promise;
    if (state.origDoc) {
      state.page = Math.min(state.page, state.outDoc.numPages) || 1;
      show(el.previewCard, true);
      renderPreview();
    }
  } catch (err) {
    console.warn('Preview failed', err);
  }
}

/* ----------------------------------------------------------- preview --- */

const renderTasks = { a: null, b: null };

async function renderInto(doc, pageNo, canvas, pane, slot) {
  if (renderTasks[slot]) { renderTasks[slot].cancel(); renderTasks[slot] = null; }
  if (!doc || pageNo > doc.numPages) {
    canvas.width = canvas.height = 0;
    return;
  }
  const page = await doc.getPage(pageNo);
  const vp1 = page.getViewport({ scale: 1 });
  const cssWidth = Math.max(100, pane.clientWidth - 2) * state.zoom;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let scale = (cssWidth / vp1.width) * dpr;
  const px = vp1.width * vp1.height * scale * scale;
  if (px > 16e6) scale *= Math.sqrt(16e6 / px);
  const vp = page.getViewport({ scale });
  const off = document.createElement('canvas');
  off.width = Math.floor(vp.width);
  off.height = Math.floor(vp.height);
  const task = page.render({ canvasContext: off.getContext('2d'), viewport: vp, background: '#ffffff' });
  renderTasks[slot] = task;
  try {
    await task.promise;
  } catch (err) {
    if (err && err.name === 'RenderingCancelledException') return;
    throw err;
  }
  renderTasks[slot] = null;
  // Swap in the finished frame (avoids flashing a blank canvas).
  canvas.width = off.width;
  canvas.height = off.height;
  canvas.getContext('2d').drawImage(off, 0, 0);
  canvas.style.width = `${cssWidth}px`;
  off.width = off.height = 0;
}

function renderPreview() {
  const total = Math.max(state.origDoc ? state.origDoc.numPages : 0, state.outDoc ? state.outDoc.numPages : 0);
  el.pageIndicator.textContent = `${state.page} / ${total}`;
  el.prevPage.disabled = state.page <= 1;
  el.nextPage.disabled = state.page >= total;
  el.paneA.classList.toggle('fit', state.zoom === 1);
  el.paneB.classList.toggle('fit', state.zoom === 1);
  renderInto(state.origDoc, state.page, el.canvasA, el.paneA, 'a').catch(() => {});
  renderInto(state.outDoc, state.page, el.canvasB, el.paneB, 'b').catch(() => {});
}

el.prevPage.addEventListener('click', () => { if (state.page > 1) { state.page--; renderPreview(); } });
el.nextPage.addEventListener('click', () => { state.page++; renderPreview(); });
el.zoomSeg.addEventListener('click', (e) => {
  const b = e.target.closest('[data-zoom]');
  if (!b) return;
  state.zoom = Number(b.dataset.zoom);
  for (const s of el.zoomSeg.children) s.classList.toggle('active', s === b);
  renderPreview();
});

// Keep both panes scrolled to the same spot so details line up.
let syncing = false;
function syncScroll(from, to) {
  from.addEventListener('scroll', () => {
    if (syncing) return;
    syncing = true;
    const fx = from.scrollWidth - from.clientWidth;
    const fy = from.scrollHeight - from.clientHeight;
    to.scrollLeft = fx > 0 ? (from.scrollLeft / fx) * (to.scrollWidth - to.clientWidth) : 0;
    to.scrollTop = fy > 0 ? (from.scrollTop / fy) * (to.scrollHeight - to.clientHeight) : 0;
    requestAnimationFrame(() => { syncing = false; });
  }, { passive: true });
}
syncScroll(el.paneA, el.paneB);
syncScroll(el.paneB, el.paneA);

let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (!el.previewCard.hidden) renderPreview(); }, 200);
});

/* -------------------------------------------------------------- init --- */

buildPresets();
syncUI();
