// "Make lighter": re-encodes a clip in this browser (nothing is sent anywhere), shows the original
// and the lighter version side by side, and hands the result back only when you accept it.
const LIB = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';
let lib = null;

// intensity → longest side and the data rate for a full-HD, 25 fps picture (bits per second)
export const LEVELS = [
  { name: 'Very gentle', side: 1920, rate: 14e6 },
  { name: 'Gentle', side: 1920, rate: 9e6 },
  { name: 'Medium', side: 1920, rate: 5.5e6 },
  { name: 'Strong', side: 1600, rate: 3.2e6 },
  { name: 'Very strong', side: 1280, rate: 1.8e6 },
];

const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const mb = (n) => { const x = n / 1048576; return `${x < 10 ? x.toFixed(1) : Math.round(x)} MB`; };
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

// what a level means for this clip: frame size and data rate
function plan(level, info) {
  const L = LEVELS[level];
  const k = Math.min(1, L.side / Math.max(info.width, info.height));
  const width = even(info.width * k), height = even(info.height * k);
  const area = (width * height) / (L.side * L.side * 9 / 16);
  const speed = Math.min(2, Math.max(0.8, (info.fps || 25) / 25));
  return { width, height, bitrate: Math.round(L.rate * area * speed) };
}

async function read(blob) {
  lib ||= import(LIB).catch((e) => { lib = null; throw new Error('Could not load the video tool. Check your internet connection and try again.'); });
  const M = await lib;
  const input = new M.Input({ formats: M.ALL_FORMATS, source: new M.BlobSource(blob) });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error('No picture found in this file.');
  return { M, input, track };
}

async function encode(blob, level, onProgress, job) {
  const { M, input, track } = await read(blob);
  const { averagePacketRate: fps } = await track.computePacketStats(120);
  const p = plan(level, { width: track.displayWidth, height: track.displayHeight, fps });
  if (!(await track.canDecode())) throw new Error("This browser can't read the clip's format. Try Chrome or Safari, or export the clip as H.264.");
  if (!(await M.canEncodeVideo('avc', p))) throw new Error("This browser can't make H.264 video. Open Studio in Chrome or Safari.");
  const target = new M.BufferTarget();
  const output = new M.Output({ format: new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const conv = await M.Conversion.init({
    input, output,
    video: { codec: 'avc', width: p.width, height: p.height, fit: 'fill', bitrate: p.bitrate, keyFrameInterval: 2, forceTranscode: true },
    audio: { discard: true }, // clips play without sound on the site
    showWarnings: false,
  });
  if (!conv.isValid) throw new Error("This clip can't be converted in this browser.");
  conv.onProgress = onProgress;
  job.cancel = () => conv.cancel();
  if (job.stopped) { await conv.cancel(); return null; }
  await conv.execute();
  return new Blob([target.buffer], { type: 'video/mp4' });
}

/* title     what to call the clip
   url       the original, for showing it at once
   size      bytes of the original (or a promise)
   fetchBlob (onProgress) → the original file
   inUse     bytes of the lighter version already in use, if any
   onUse     (blob, level) the lighter version was accepted
   onRestore go back to the original (only when inUse) */
export function openSlim({ title, url, size, fetchBlob, inUse, level = 2, onUse, onRestore }) {
  const el = h(`
    <dialog class="slim" aria-label="Make the clip lighter">
      <header><h2>Make lighter</h2><span class="mute">${esc(title)}</span><button class="btn quiet" data-close aria-label="Close">×</button></header>
      <div class="cmp" data-cmp>
        <div class="pic"><video data-a muted loop playsinline crossorigin="anonymous" src="${esc(url)}"></video><video data-b muted loop playsinline hidden></video></div>
        <i class="cut" hidden></i>
        <span class="tag l">Original</span><span class="tag r" hidden>Lighter</span>
        <div class="busy" hidden><p></p><progress max="1" value="0"></progress><button class="btn" data-stop>Cancel</button></div>
      </div>
      <div class="play">
        <button class="btn" data-pp>Pause</button>
        <button class="btn" data-step="-1" title="One frame back">‹</button><button class="btn" data-step="1" title="One frame forward">›</button>
        <input type="range" data-time min="0" max="1" step="0.001" value="0" aria-label="Position in the clip">
        <span class="seg" role="group" aria-label="Zoom">${[1, 2, 4].map((z) => `<button data-zoom="${z}" aria-pressed="${z === 1}">${z === 1 ? 'Fit' : z + '×'}</button>`).join('')}</span>
      </div>
      <p class="hint" data-tip>Choose how strong, then make a preview.</p>
      <div class="set">
        <label><span>How strong: <b data-name></b></span><input type="range" data-level min="0" max="${LEVELS.length - 1}" step="1" value="${level}"><small><i>better picture</i><i>smaller file</i></small></label>
        <dl><div><dt>Original</dt><dd data-now>…</dd></div><div><dt data-afterlabel>After, up to</dt><dd data-after>…</dd></div><div><dt>Saves</dt><dd data-saves>…</dd></div></dl>
      </div>
      <p class="err" data-err hidden></p>
      <footer>
        ${inUse ? `<button class="btn" data-restore>Go back to the original</button>` : ''}
        <span class="spacer"></span>
        <button class="btn" data-close>${inUse ? 'Close' : 'Keep the original'}</button>
        <button class="btn" data-make>Make preview</button>
        <button class="btn primary" data-use disabled>Use the lighter version</button>
      </footer>
    </dialog>`);
  const $ = (s) => el.querySelector(s);
  const A = $('[data-a]'), B = $('[data-b]'), cmp = $('[data-cmp]'), busy = $('.busy'), time = $('[data-time]');
  const made = new Map(); // level → { blob, url }
  let blob = null, bytes = 0, job = null, cut = 0.5, zoom = 1, at = [50, 50], playing = true, closed = false, fps = 25;

  const levelNow = () => Number($('[data-level]').value);
  function numbers() {
    const l = levelNow(), done = made.get(l);
    $('[data-name]').textContent = LEVELS[l].name;
    $('[data-now]').textContent = bytes ? mb(bytes) : '…';
    const after = done ? done.blob.size
      : A.videoWidth && A.duration ? (plan(l, { width: A.videoWidth, height: A.videoHeight, fps }).bitrate * A.duration) / 8 : 0;
    $('[data-afterlabel]').textContent = done ? 'After' : 'After, up to';
    $('[data-after]').textContent = after ? (done ? '' : '~') + mb(after) : '…';
    const save = after && bytes ? 1 - after / bytes : null;
    $('[data-saves]').textContent = save == null ? '…' : save > 0.03 ? `${Math.round(save * 100)}%` : 'nothing';
    $('[data-make]').disabled = !!job || !!done;
    $('[data-make]').textContent = done ? 'Preview ready' : 'Make preview';
    $('[data-use]').disabled = !!job || !done || done.blob.size >= bytes;
    $('[data-level]').disabled = !!job;
    $('[data-tip]').textContent = done
      ? 'Left of the line: the original. Right: the lighter version. Drag the line; pause and zoom in to look at grain, skin and dark areas.'
      : save != null && save <= 0.03 ? "This clip is already about this light — choose a stronger setting, or leave it as it is."
        : 'Choose how strong, then make a preview. Nothing changes on the site until you accept it and publish.';
    showB(done);
  }
  function showB(done) {
    for (const x of [B, $('.cut'), $('.tag.r')]) x.hidden = !done;
    if (done && B.dataset.src !== done.url) {
      B.dataset.src = done.url; B.src = done.url;
      B.onloadeddata = () => { B.currentTime = A.currentTime; if (playing) B.play().catch(() => {}); };
    }
    if (!done) B.pause();
    draw();
  }
  function draw() {
    // the line sits at a place in the window; with zoom the picture under it moves
    const t = `scale(${zoom})`, o = `${at[0]}% ${at[1]}%`;
    for (const v of [A, B]) { v.style.transform = t; v.style.transformOrigin = o; }
    const edge = (at[0] / 100) * (1 - 1 / zoom) + cut / zoom; // window position → position in the picture
    B.style.clipPath = `inset(0 0 0 ${edge * 100}%)`;
    $('.cut').style.left = `${cut * 100}%`;
  }
  const toggle = (on) => {
    playing = on;
    $('[data-pp]').textContent = on ? 'Pause' : 'Play';
    if (on) { A.play().catch(() => {}); if (!B.hidden) B.play().catch(() => {}); } else { A.pause(); B.pause(); B.currentTime = A.currentTime; }
  };
  const jump = (t) => { t = Math.min(Math.max(0, t), (A.duration || 1) - 0.01); A.currentTime = t; if (!B.hidden) B.currentTime = t; };
  let raf = 0;
  const tick = () => {
    if (closed) return;
    if (playing && !B.hidden && !A.seeking && !B.seeking) {
      const d = Math.abs(A.currentTime - B.currentTime);
      if (d > 0.06 && d < (A.duration || 1) - 0.3) B.currentTime = A.currentTime;
    }
    if (document.activeElement !== time || playing) time.value = A.duration ? A.currentTime / A.duration : 0;
    raf = requestAnimationFrame(tick);
  };
  const fail = (e) => { const p = $('[data-err]'); p.hidden = !e; p.textContent = e ? e.message || String(e) : ''; };
  const wait = (text, x) => { busy.hidden = text == null; if (text != null) { $('.busy p').textContent = text; $('.busy progress').value = x || 0; } };

  async function make() {
    const l = levelNow(), mine = (job = { stopped: false });
    fail(); numbers();
    try {
      if (!blob) {
        wait('Getting the original…');
        const got = await fetchBlob((x) => { if (job === mine) wait(`Getting the original… ${Math.round(x * 100)}%`, x); }, mine);
        if (mine.stopped) return;
        blob = got; bytes = got.size;
      }
      wait('Making the lighter version…');
      const out = await encode(blob, l, (x) => { if (job === mine) wait(`Making the lighter version… ${Math.round(x * 100)}%`, x); }, mine);
      if (mine.stopped || !out) return;
      made.set(l, { blob: out, url: URL.createObjectURL(out) });
    } catch (e) {
      if (!mine.stopped) { console.error(e); fail(e); }
    } finally {
      if (job === mine) { job = null; wait(null); if (!closed) numbers(); }
    }
  }
  const stop = () => { const j = job; if (!j) return; j.stopped = true; job = null; j.cancel?.(); wait(null); numbers(); };
  function close() {
    if (closed) return;
    stop(); closed = true;
    cancelAnimationFrame(raf);
    for (const v of [A, B]) { v.pause(); v.removeAttribute('src'); v.load(); }
    for (const m of made.values()) URL.revokeObjectURL(m.url);
    el.close(); el.remove();
  }

  el.querySelectorAll('[data-close]').forEach((b) => (b.onclick = close));
  el.addEventListener('cancel', (e) => { e.preventDefault(); if (job) stop(); else close(); });
  $('[data-make]').onclick = make;
  $('[data-stop]').onclick = stop;
  // once the original is here a new preview takes a moment, so it follows the slider by itself
  let later = 0;
  $('[data-level]').oninput = () => {
    fail(); numbers();
    clearTimeout(later);
    if (blob) later = setTimeout(() => { if (!closed && !job && !made.has(levelNow())) make(); }, 350);
  };
  $('[data-use]').onclick = () => { const d = made.get(levelNow()); if (!d) return; const l = levelNow(); close(); onUse(d.blob, l); };
  if (inUse) $('[data-restore]').onclick = () => { close(); onRestore(); };
  $('[data-pp]').onclick = () => toggle(!playing);
  el.querySelectorAll('[data-step]').forEach((b) => (b.onclick = () => { toggle(false); jump(A.currentTime + Number(b.dataset.step) / fps); }));
  time.oninput = () => { if (playing) toggle(false); jump(time.value * (A.duration || 0)); };
  el.querySelectorAll('[data-zoom]').forEach((b) => (b.onclick = () => {
    zoom = Number(b.dataset.zoom);
    el.querySelectorAll('[data-zoom]').forEach((x) => x.setAttribute('aria-pressed', x === b));
    draw();
  }));
  // press and drag moves the line; just moving over a zoomed picture looks around in it
  let drag = false;
  const place = (e) => { const r = cmp.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height].map((x) => Math.min(1, Math.max(0, x))); };
  cmp.onpointerdown = (e) => { if (e.target.closest('button') || B.hidden) return; drag = true; try { cmp.setPointerCapture(e.pointerId); } catch {} [cut] = place(e); draw(); };
  cmp.onpointermove = (e) => { const [x, y] = place(e); if (drag) cut = x; else if (zoom > 1) at = [x * 100, y * 100]; else return; draw(); };
  cmp.onpointerup = cmp.onpointercancel = () => { drag = false; };

  A.onloadedmetadata = () => { cmp.style.aspectRatio = `${A.videoWidth} / ${A.videoHeight}`; cmp.style.setProperty('--r', A.videoWidth / A.videoHeight); numbers(); };
  A.onerror = () => { if (!closed) fail(new Error("The original can't be shown in this browser.")); };
  Promise.resolve(size).then((n) => { if (!closed && !bytes) { bytes = n || 0; numbers(); } });
  document.body.append(el);
  el.showModal();
  numbers(); toggle(true); tick();
}
