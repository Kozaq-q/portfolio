// "Make lighter": re-encodes a clip in this browser (nothing is sent anywhere), shows the original
// and the lighter version side by side, and hands the result back only when you accept it.
const LIB = 'https://cdn.jsdelivr.net/npm/mediabunny@1.66.8/dist/bundles/mediabunny.min.mjs';
let lib = null;

// how much of the file to keep, in % of the original; quick picks next to the slider
const PICKS = [[85, 'Barely'], [70, 'Gentle'], [50, 'Half'], [30, 'Light'], [15, 'Very light']];
const SIDES = [[0, 'Original'], [1600, '1600 px'], [1280, '1280 px']]; // longest side of the picture
export const DEFAULT = { keep: 70, side: 0 };

const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const mb = (n) => { const x = n / 1048576; return `${x < 10 ? x.toFixed(1) : Math.round(x)} MB`; };
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

const frameSize = (side, info) => {
  const k = side ? Math.min(1, side / Math.max(info.width, info.height)) : 1;
  return { width: even(info.width * k), height: even(info.height * k) };
};

export async function read(blob) {
  lib ||= import(LIB).catch((e) => { lib = null; throw new Error('Could not load the video tool. Check your internet connection and try again.'); });
  const M = await lib;
  const input = new M.Input({ formats: M.ALL_FORMATS, source: new M.BlobSource(blob) });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error('No picture found in this file.');
  return { M, input, track };
}

// Encoders tend to leave part of the room unused, which costs quality for nothing. So the clip is
// encoded again with a corrected data rate until the file really is as big as you allowed.
// trim: [start, end] in seconds, to encode only that part.
export async function encode(blob, { keep, side, trim }, onProgress, job) {
  const { M, input, track } = await read(blob);
  if (!(await track.canDecode())) throw new Error("This browser can't read the clip's format. Try Chrome or Safari, or export the clip as H.264.");
  const { width, height } = frameSize(side, { width: track.displayWidth, height: track.displayHeight });
  const full = await input.computeDuration(), duration = trim ? trim[1] - trim[0] : full;
  const want = (blob.size * (duration / full) * keep) / 100;
  let rate = Math.round((want * 8) / duration), best = null, last = 0;
  if (!(await M.canEncodeVideo('avc', { width, height, bitrate: rate }))) throw new Error("This browser can't make H.264 video. Open Studio in Chrome or Safari.");
  for (let pass = 1; pass <= 5; pass++) {
    const target = new M.BufferTarget();
    const conv = await M.Conversion.init({
      input: (await read(blob)).input,
      output: new M.Output({ format: new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target }),
      video: { codec: 'avc', width, height, fit: 'fill', bitrate: rate, keyFrameInterval: 5, forceTranscode: true },
      ...(trim ? { trim: { start: trim[0], end: trim[1] } } : {}),
      audio: { discard: true }, // clips play without sound on the site
      showWarnings: false,
    });
    if (!conv.isValid) throw new Error("This clip can't be converted in this browser.");
    conv.onProgress = (x) => onProgress(x, pass);
    job.cancel = () => conv.cancel();
    if (job.stopped) { await conv.cancel(); return null; }
    await conv.execute();
    if (job.stopped) return null;
    const out = new Blob([target.buffer], { type: 'video/mp4' }), size = out.size;
    // the best one is the biggest that stays within the limit
    if (!best || (size <= want * 1.03 ? best.size > want * 1.03 || size > best.size : size < best.size)) best = out;
    if (size > want * 0.95 && size <= want * 1.03) break;
    if (pass > 1 && rate > last.rate && size < last.size * 1.02) break; // it has all it can use
    last = { rate, size };
    rate = Math.round(rate * Math.min(4, Math.max(0.4, (want * 0.99) / size)));
  }
  return best;
}

// The chosen part in the quality of the file: copied as it is when it begins at a key frame,
// otherwise encoded at the same data rate.
export async function cutPart(blob, trim, onProgress, job) {
  const { M, input, track } = await read(blob);
  const key = await new M.EncodedPacketSink(track).getKeyPacket(trim[0] + 0.001, { metadataOnly: true });
  if (!key || Math.abs(key.timestamp - trim[0]) > 0.002) return encode(blob, { keep: 100, side: 0, trim }, onProgress, job);
  const target = new M.BufferTarget();
  const conv = await M.Conversion.init({
    input, output: new M.Output({ format: new M.Mp4OutputFormat({ fastStart: 'in-memory' }), target }),
    trim: { start: key.timestamp, end: trim[1] }, audio: { discard: true }, showWarnings: false,
  });
  if (!conv.isValid) throw new Error("This clip can't be cut in this browser.");
  conv.onProgress = (x) => onProgress(x, 1);
  job.cancel = () => conv.cancel();
  if (job.stopped) { await conv.cancel(); return null; }
  await conv.execute();
  return job.stopped ? null : new Blob([target.buffer], { type: 'video/mp4' });
}

/* title     what to call the clip
   poster    its still, shown until the original has been fetched; ratio = its proportions
   size      bytes of the original (or a promise)
   fetchBlob (onProgress) → the original file
   inUse     bytes of the lighter version already in use, if any
   setting   { keep, side } to begin with
   trim      [start, end] when the clip is shortened: only that part is shown, measured and made
   onUse     (blob, setting) the lighter version was accepted
   onRestore (blob) go back to the original (only when inUse); blob: its part, for a shortened clip */
export function openSlim({ title, poster, ratio = 16 / 9, size, fetchBlob, inUse, setting = DEFAULT, trim, onUse, onRestore }) {
  const el = h(`
    <dialog class="slim" aria-label="Make the clip lighter">
      <header><h2>Make lighter</h2><span class="mute">${esc(title)}</span><button class="btn quiet" data-close aria-label="Close">×</button></header>
      <div class="cmp" data-cmp>
        <div class="pic">${poster ? `<img src="${esc(poster)}" alt="">` : ''}<video data-a muted loop playsinline></video><video data-b muted loop playsinline hidden></video></div>
        <i class="cut" hidden></i>
        <span class="tag l" data-orig>Original</span><span class="tag r" hidden>Lighter</span>
        <div class="busy" hidden><p></p><progress max="1" value="0"></progress><button class="btn" data-stop>Cancel</button></div>
      </div>
      <div class="play">
        <button class="btn" data-pp>Pause</button>
        <button class="btn" data-step="-1" title="One frame back">‹</button><button class="btn" data-step="1" title="One frame forward">›</button>
        <input type="range" data-time min="0" max="1" step="0.001" value="0" aria-label="Position in the clip">
        <span class="seg" role="group" aria-label="Zoom">${[1, 2, 4].map((z) => `<button data-zoom="${z}" aria-pressed="${z === 1}">${z === 1 ? 'Fit' : z + '×'}</button>`).join('')}</span>
      </div>
      <p class="hint" data-tip>Choose how much of the file to keep, then make a preview.</p>
      <div class="set">
        <div>
          <label><span>Keep <b data-name></b> of the file</span><input type="range" data-keep min="5" max="95" step="1" value="${100 - setting.keep}"><small><i>best picture</i><i>smallest file</i></small></label>
          <div class="picks">${PICKS.map(([k, n]) => `<button class="btn quiet" data-pick-keep="${k}">${n} · ${k}%</button>`).join('')}</div>
          <div class="side">Picture size <span class="seg" role="group" aria-label="Picture size">${SIDES.map(([v, n]) => `<button data-side="${v}" aria-pressed="${v === setting.side}">${n}</button>`).join('')}</span></div>
        </div>
        <dl><div><dt>Original</dt><dd data-now>…</dd></div><div><dt data-afterlabel>After, about</dt><dd data-after>…</dd></div><div><dt>Saves</dt><dd data-saves>…</dd></div></dl>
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
  const made = new Map(); // setting → { blob, url }
  let blob = null, bytes = 0, job = null, cut = 0.5, zoom = 1, at = [50, 50], playing = true, closed = false, fps = 25, info = null;

  // a shortened clip: A plays its part of the original, B is only that part
  const off = trim ? trim[0] : 0, end = () => (trim ? Math.min(trim[1], A.duration || trim[1]) : A.duration || 1);
  const pos = () => A.currentTime - off;

  let side = setting.side;
  const now = () => ({ keep: 100 - Number($('[data-keep]').value), side });
  const key = () => `${now().keep}/${side}`;
  function numbers() {
    const { keep } = now(), done = made.get(key());
    $('[data-name]').textContent = `${keep}%`;
    $('[data-now]').textContent = bytes ? mb(bytes) : '…';
    const after = done ? done.blob.size : (bytes * keep) / 100;
    el.querySelectorAll('[data-pick-keep]').forEach((b) => b.classList.toggle('on', Number(b.dataset.pickKeep) === keep));
    $('[data-afterlabel]').textContent = done ? 'After' : 'After, about';
    $('[data-after]').textContent = after ? (done ? '' : '~') + mb(after) : '…';
    const save = after && bytes ? 1 - after / bytes : null;
    $('[data-saves]').textContent = save == null ? '…' : save > 0.01 ? `${Math.round(save * 100)}%` : 'nothing';
    for (const x of el.querySelectorAll('.play button, .play input')) x.disabled = !A.videoWidth;
    $('[data-make]').disabled = !!job || !!done;
    $('[data-make]').textContent = done ? 'Preview ready' : 'Make preview';
    $('[data-use]').disabled = !!job || !done || done.blob.size >= bytes;
    $('[data-tip]').textContent = done
      ? 'Left of the line: the original. Right: the lighter version. Drag the line; pause and zoom in to look at grain, skin and dark areas.'
      : 'Choose how much of the file to keep, then make a preview. Nothing changes on the site until you accept it and publish.';
    showB(done);
  }
  function showB(done) {
    for (const x of [B, $('.cut'), $('.tag.r')]) x.hidden = !done;
    if (done && B.dataset.src !== done.url) {
      B.dataset.src = done.url; B.src = done.url;
      B.classList.add('late'); // hidden until it stands on the same moment as the original
      B.onloadeddata = () => { B.currentTime = Math.max(0, pos()); if (playing) B.play().catch(() => {}); };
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
    if (on) { A.play().catch(() => {}); if (!B.hidden) B.play().catch(() => {}); } else { A.pause(); B.pause(); B.currentTime = Math.max(0, pos()); }
  };
  const jump = (t) => { t = Math.min(Math.max(0, t), end() - off - 0.01); A.currentTime = t + off; if (!B.hidden) B.currentTime = t; };
  let raf = 0;
  B.addEventListener('timeupdate', () => { if (Math.abs(pos() - B.currentTime) < 0.08) B.classList.remove('late'); });
  B.addEventListener('seeked', () => { if (!playing) B.classList.remove('late'); });
  const tick = () => {
    if (closed) return;
    if (trim && A.readyState > 1 && !A.seeking && (A.currentTime >= end() - 0.02 || pos() < -0.05)) { A.currentTime = off; if (!B.hidden) B.currentTime = 0; }
    // keep both on the same frame: a small lag is caught up by speed, a big one by a jump
    if (playing && !B.hidden && B.readyState > 1 && !A.seeking && !B.seeking) {
      const d = pos() - B.currentTime;
      if (Math.abs(d) > 0.35) { B.currentTime = Math.max(0, pos()) + 0.06; B.playbackRate = 1; }
      else B.playbackRate = Math.abs(d) < 0.012 ? 1 : 1 + Math.max(-0.4, Math.min(0.4, d * 4));
    }
    if (document.activeElement !== time || playing) time.value = A.duration ? pos() / (end() - off) : 0;
    raf = requestAnimationFrame(tick);
  };
  const fail = (e) => { const p = $('[data-err]'); p.hidden = !e; p.textContent = e ? e.message || String(e) : ''; };
  const wait = (text, x) => { busy.hidden = text == null; if (text != null) { $('.busy p').textContent = text; $('.busy progress').value = x || 0; } };

  // the original is fetched as soon as the window opens; the preview needs it anyway
  let getting = null, got = 0, urlA = '';
  const original = () => getting ||= (async () => {
    const mine = {};
    loadJob = mine;
    try {
      const b = await fetchBlob((x) => {
        got = x;
        if (closed) return;
        $('[data-orig]').textContent = `Loading the original… ${Math.round(x * 100)}%`;
        if (job && !blob) wait(`Loading the original… ${Math.round(x * 100)}%`, x);
      }, mine);
      if (closed) return null;
      blob = b; bytes = b.size;
      if (trim) { bytes *= (trim[1] - trim[0]) / await (await read(b)).input.computeDuration(); if (closed) return null; }
      urlA = URL.createObjectURL(b);
      A.preload = 'auto'; A.src = urlA; A.load();
      // length and size of the picture straight from the file, so the estimate needs no player
      read(b).then(async ({ input, track }) => {
        const { averagePacketRate } = await track.computePacketStats(120);
        info = { width: track.displayWidth, height: track.displayHeight, fps: averagePacketRate, duration: await input.computeDuration() };
        fps = averagePacketRate || fps;
        if (!closed) numbers();
      }).catch((e) => console.warn('Could not read the clip ahead', e));
      if (playing) A.play().catch(() => {});
      $('[data-orig]').textContent = 'Original';
      return b;
    } catch (e) { getting = null; if (!closed) $('[data-orig]').textContent = 'Original (still)'; throw e; }
  })();
  let loadJob = null;

  async function make() {
    const set = now(), k = key(), mine = (job = { stopped: false });
    fail(); numbers();
    try {
      if (!blob) {
        wait(`Loading the original… ${Math.round(got * 100)}%`, got);
        await original();
        if (mine.stopped || closed) return;
      }
      wait('Making the lighter version…');
      const out = await encode(blob, { ...set, trim }, (x, pass) => { if (job === mine) wait(`${pass > 1 ? `Refining the quality (${pass})` : 'Making the lighter version'}… ${Math.round(x * 100)}%`, x); }, mine);
      if (mine.stopped || !out) return;
      made.set(k, { blob: out, url: URL.createObjectURL(out) });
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
    if (!blob) loadJob?.cancel?.();
    if (urlA) URL.revokeObjectURL(urlA);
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
  const changed = () => {
    fail(); if (job && blob) stop(); numbers();
    clearTimeout(later);
    if (blob && made.size) later = setTimeout(() => { if (!closed && !job && !made.has(key())) make(); }, 500);
  };
  $('[data-keep]').oninput = changed;
  el.querySelectorAll('[data-pick-keep]').forEach((b) => (b.onclick = () => { $('[data-keep]').value = 100 - Number(b.dataset.pickKeep); changed(); }));
  el.querySelectorAll('[data-side]').forEach((b) => (b.onclick = () => {
    side = Number(b.dataset.side);
    el.querySelectorAll('[data-side]').forEach((x) => x.setAttribute('aria-pressed', x === b));
    changed();
  }));
  $('[data-use]').onclick = () => { const d = made.get(key()), set = now(); if (!d) return; close(); onUse(d.blob, set); };
  if (inUse) $('[data-restore]').onclick = async () => {
    if (!trim) { close(); onRestore(); return; }
    const mine = (job = { stopped: false }); // shortened: the same part again, in full quality
    fail(); numbers();
    try {
      wait('Loading the original…', got);
      await original();
      if (mine.stopped || closed) return;
      const out = await cutPart(blob, trim, (x) => { if (job === mine) wait(`Going back to full quality… ${Math.round(x * 100)}%`, x); }, mine);
      if (mine.stopped || !out) return;
      job = null; close(); onRestore(out);
    } catch (e) { if (!mine.stopped) { console.error(e); fail(e); } } finally { if (job === mine) { job = null; wait(null); if (!closed) numbers(); } }
  };
  $('[data-pp]').onclick = () => toggle(!playing);
  el.querySelectorAll('[data-step]').forEach((b) => (b.onclick = () => { toggle(false); jump(pos() + Number(b.dataset.step) / fps); }));
  time.oninput = () => { if (playing) toggle(false); jump(time.value * (end() - off)); };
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

  cmp.style.aspectRatio = String(ratio); cmp.style.setProperty('--r', ratio);
  A.onloadedmetadata = () => { cmp.style.aspectRatio = `${A.videoWidth} / ${A.videoHeight}`; cmp.style.setProperty('--r', A.videoWidth / A.videoHeight); numbers(); };
  A.addEventListener('timeupdate', () => { if (A.readyState > 1) $('.pic img')?.remove(); }); // the still has done its job
  A.onerror = () => { if (!closed && A.hasAttribute('src')) fail(new Error("The original can't be shown in this browser.")); };
  Promise.resolve(size).then((n) => { if (!closed && !bytes && !trim) { bytes = n || 0; numbers(); } });
  document.body.append(el);
  el.showModal();
  numbers(); toggle(true); tick();
  original().catch((e) => { if (!closed) fail(e); });
}
