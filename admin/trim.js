// "Shorten": keeps only a part of a clip. Always made from the original file, which stays in the
// storage. When the part begins at a key frame the picture is copied as it is, without encoding.
import { read, encode, cutPart } from './slim.js?v=105';

const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const mb = (n) => { const x = n / 1048576; return `${x < 10 ? x.toFixed(1) : Math.round(x)} MB`; };
const sec = (t) => `${t.toFixed(2)} s`;
const MIN = 0.5; // s: nothing shorter than this

// length, frame rate and the moments where the clip can be cut without encoding
async function inspect(blob) {
  const { M, input, track } = await read(blob);
  const sink = new M.EncodedPacketSink(track), keys = [];
  for (let p = await sink.getFirstKeyPacket({ metadataOnly: true }); p; p = await sink.getNextKeyPacket(p, { metadataOnly: true })) keys.push(p.timestamp);
  const { averagePacketRate } = await track.computePacketStats(120);
  return { duration: await track.computeDuration(), fps: averagePacketRate || 25, keys };
}

/* title, poster, ratio, fetchBlob  as in slim.js
   trim    [start, end] in seconds of the original, when it is shortened already
   setting { keep, side } of the lighter version in use, if any: the new cut gets the same
   fresh   the clip has not been published yet
   onUse   async (blob, trim); blob is null for the original as it is, trim is null for the whole
           length. `original` is handed over too, to take the still from */
export function openTrim({ title, poster, ratio = 16 / 9, fetchBlob, trim, setting, fresh, onUse }) {
  const el = h(`
    <dialog class="slim trimmer" tabindex="-1" aria-label="Shorten the clip">
      <header><h2>Shorten</h2><span class="mute">${esc(title)}</span><button class="btn quiet" data-close aria-label="Close">×</button></header>
      <div class="cmp" style="aspect-ratio:${ratio};--r:${ratio}">
        <div class="pic">${poster ? `<img src="${esc(poster)}" alt="">` : ''}<video muted playsinline></video></div>
        <div class="busy"><p>Loading the clip…</p><progress max="1" value="0"></progress><button class="btn" data-stop hidden>Cancel</button></div>
      </div>
      <div class="strip" data-strip>
        <canvas width="1200" height="64"></canvas>
        <i class="off a"></i><i class="off b"></i><i class="head"></i>
        <button class="grip a" role="slider" aria-label="Start"></button><button class="grip b" role="slider" aria-label="End"></button>
      </div>
      <div class="play">
        <button class="btn" data-pp>Play</button>
        <button class="btn" data-step="-1" title="One frame back">‹</button><button class="btn" data-step="1" title="One frame forward">›</button>
        <span class="mute" data-at></span><span class="spacer"></span>
        <button class="btn" data-set="0">Start here</button><button class="btn" data-set="1">End here</button><button class="btn quiet" data-whole>Whole clip</button>
      </div>
      <dl><div><dt>Start</dt><dd data-a>…</dd></div><div><dt>End</dt><dd data-b>…</dd></div><div><dt>Length</dt><dd data-len>…</dd></div><div><dt>File, about</dt><dd data-size>…</dd></div></dl>
      <p class="hint"><span data-how></span> <button class="btn quiet" data-snap hidden></button></p>
      <p class="hint">Drag the two handles. Play repeats just the chosen part, the way it will loop on the site. ${fresh
        ? 'This clip is not published yet, so only the shorter version will be stored. To keep the whole clip too, publish first and shorten it afterwards.'
        : 'The whole clip stays in the storage, so you can change the length at any time.'}</p>
      <p class="err" data-err hidden></p>
      <footer><span class="spacer"></span><button class="btn" data-close>Cancel</button><button class="btn primary" data-use disabled>Use this length</button></footer>
    </dialog>`);
  const $ = (s) => el.querySelector(s);
  const v = $('video'), strip = $('[data-strip]'), busy = $('.busy'), grips = [$('.grip.a'), $('.grip.b')];
  let blob = null, info = null, url = '', part = null, job = null, loading = {}, closed = false;
  const light = setting || { keep: 100, side: 0 };

  const frame = () => 1 / info.fps;
  const whole = () => part[0] < frame() / 2 && part[1] > info.duration - frame() / 2;
  const keyNear = (t) => info.keys.reduce((a, k) => (Math.abs(k - t) < Math.abs(a - t) ? k : a), info.keys[0]);
  const lossless = () => light.keep >= 100 && !light.side && Math.abs(keyNear(part[0]) - part[0]) < frame() / 2;
  const same = () => (trim ? Math.abs(trim[0] - part[0]) < frame() / 2 && Math.abs(trim[1] - part[1]) < frame() / 2 : whole());
  const fail = (e) => { const p = $('[data-err]'); p.hidden = !e; p.textContent = e ? e.message || String(e) : ''; };
  const wait = (text, x = 0) => { busy.hidden = text == null; if (text != null) { $('.busy p').textContent = text; $('.busy progress').value = x; } };

  function draw() {
    const ready = !!info;
    for (const b of el.querySelectorAll('.play button, .grip')) b.disabled = !ready || !!job;
    $('[data-use]').disabled = !ready || !!job || same();
    if (!ready) return;
    const D = info.duration, [a, b] = part, pc = (t) => `${(t / D) * 100}%`;
    grips[0].style.left = pc(a); grips[1].style.left = pc(b);
    $('.off.a').style.width = pc(a); $('.off.b').style.left = pc(b);
    grips.forEach((g, i) => { g.setAttribute('aria-valuemin', 0); g.setAttribute('aria-valuemax', D.toFixed(2)); g.setAttribute('aria-valuenow', part[i].toFixed(2)); });
    $('[data-a]').textContent = sec(a); $('[data-b]').textContent = sec(b);
    $('[data-len]').textContent = sec(b - a);
    $('[data-size]').textContent = mb((blob.size * (b - a) / D) * (light.keep / 100));
    const snap = $('[data-snap]'), k = keyNear(a);
    $('[data-how]').textContent = whole() ? 'The whole clip.' : lossless() ? 'Cut without encoding: the picture stays exactly as in your file.'
      : setting ? 'Made from the original, with the same lightness as now.' : 'A cut at this frame needs the clip to be encoded again, at the same data rate as your file.';
    snap.hidden = whole() || lossless() || !!setting || part[1] - k < MIN;
    snap.textContent = `Start at ${sec(k)} instead: no encoding`;
  }
  const head = () => { if (info) { $('.head').style.left = `${(v.currentTime / info.duration) * 100}%`; $('[data-at]').textContent = sec(v.currentTime); } };
  const seek = (t) => { v.currentTime = Math.min(Math.max(0, t), info.duration - frame() / 2); };
  const toggle = (on) => {
    $('[data-pp]').textContent = on ? 'Pause' : 'Play';
    if (!on) return v.pause();
    if (v.currentTime < part[0] || v.currentTime > part[1] - frame() * 1.5) seek(part[0]);
    v.play().catch(() => {});
  };
  function set(i, t) { // whole frames only
    t = Math.round(t * info.fps) / info.fps;
    part[i] = i ? Math.min(info.duration, Math.max(part[0] + Math.min(MIN, info.duration), t)) : Math.max(0, Math.min(part[1] - Math.min(MIN, info.duration), t));
    if (!v.paused) toggle(false);
    seek(i ? part[1] - frame() / 2 : part[0] + frame() / 4); // the first or the last picture you keep
    fail(); draw();
  }
  const tick = () => {
    if (closed) return;
    if (info && !v.paused && !v.seeking && v.currentTime >= part[1] - frame() / 2) seek(part[0]);
    head();
    requestAnimationFrame(tick);
  };
  v.addEventListener('ended', () => { if ($('[data-pp]').textContent === 'Pause') { seek(part[0]); v.play().catch(() => {}); } });

  async function pictures() { // a row of small stills to find your way
    const c = $('.strip canvas'), x = c.getContext('2d'), s = document.createElement('video');
    s.muted = true; s.preload = 'auto'; s.src = url;
    await new Promise((r, bad) => { s.onloadeddata = r; s.onerror = bad; });
    const n = Math.max(4, Math.round(c.width / (c.height * (s.videoWidth / s.videoHeight)))), w = c.width / n;
    for (let i = 0; i < n && !closed; i++) {
      s.currentTime = ((i + 0.5) / n) * info.duration;
      await new Promise((r) => { s.onseeked = r; setTimeout(r, 1500); });
      const k = Math.max(w / s.videoWidth, c.height / s.videoHeight), W = s.videoWidth * k, H = s.videoHeight * k;
      x.save(); x.beginPath(); x.rect(i * w, 0, w, c.height); x.clip();
      x.drawImage(s, i * w + (w - W) / 2, (c.height - H) / 2, W, H); x.restore();
    }
    s.removeAttribute('src'); s.load();
  }
  async function open() {
    const b = await fetchBlob((x) => { if (!closed) wait(`Loading the clip… ${Math.round(x * 100)}%`, x); }, loading);
    if (closed) return;
    const i = await inspect(b);
    if (closed) return;
    blob = b; url = URL.createObjectURL(b); v.preload = 'auto'; v.src = url;
    await new Promise((r, bad) => { v.onloadeddata = r; v.onerror = () => bad(new Error("The clip can't be shown in this browser.")); });
    if (closed) return;
    info = i;
    part = trim ? [Math.max(0, trim[0]), Math.min(i.duration, trim[1])] : [0, i.duration];
    $('.pic img')?.remove();
    seek(part[0] + frame() / 4);
    wait(null); draw();
    pictures().catch(() => {});
  }
  async function use() {
    const mine = (job = { stopped: false });
    toggle(false); fail(); draw();
    const all = whole(), cutTo = all ? null : lossless() ? [keyNear(part[0]), part[1]] : [...part];
    const progress = (x, pass) => { if (job === mine) wait(`${pass > 1 ? `Refining the quality (${pass})` : 'Making the shorter clip'}… ${Math.round(x * 100)}%`, x); };
    $('[data-stop]').hidden = false;
    try {
      progress(0, 1);
      const out = all && !setting ? null : cutTo && light.keep >= 100 && !light.side ? await cutPart(blob, cutTo, progress, mine) : await encode(blob, { ...light, trim: cutTo }, progress, mine);
      if (mine.stopped || closed) return;
      wait('Taking the still…', 1); $('[data-stop]').hidden = true;
      await onUse(out, cutTo && cutTo.map((t) => +t.toFixed(4)), blob);
      job = null; close();
    } catch (e) { if (!mine.stopped) { console.error(e); fail(e); } }
    finally { if (job === mine || mine.stopped) { job = null; if (!closed) { wait(null); draw(); } } }
  }
  const stop = () => { if (!job) return; job.stopped = true; job.cancel?.(); job = null; wait(null); draw(); };
  function close() {
    if (closed) return;
    stop(); closed = true;
    if (!blob) loading.cancel?.();
    v.onerror = null; v.pause(); v.removeAttribute('src'); v.load();
    if (url) URL.revokeObjectURL(url);
    el.close(); el.remove();
  }

  // handles, and the strip itself to look around
  const timeAt = (e) => { const r = strip.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * info.duration; };
  strip.onpointerdown = (e) => {
    if (!info || job) return;
    e.preventDefault();
    const i = grips.indexOf(e.target), off = i < 0 ? 0 : part[i] - timeAt(e);
    try { strip.setPointerCapture(e.pointerId); } catch {}
    if (i >= 0) grips[i].focus({ preventScroll: true });
    const go = (ev) => { if (i < 0) { if (!v.paused) toggle(false); seek(timeAt(ev)); } else set(i, timeAt(ev) + off); };
    if (i < 0) go(e);
    strip.onpointermove = go;
    strip.onpointerup = strip.onpointercancel = () => { strip.onpointermove = null; };
  };
  grips.forEach((g, i) => (g.onkeydown = (e) => {
    const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (d && info) { e.preventDefault(); set(i, part[i] + d * (e.shiftKey ? 10 : 1) * frame()); }
  }));
  $('[data-pp]').onclick = () => toggle(v.paused);
  el.querySelectorAll('[data-step]').forEach((b) => (b.onclick = () => { toggle(false); seek(v.currentTime + b.dataset.step * frame()); }));
  // the picture on screen becomes the first / the last one
  el.querySelectorAll('[data-set]').forEach((b) => (b.onclick = () => { const i = +b.dataset.set, n = Math.floor(v.currentTime * info.fps + 0.01); set(i, (n + i) / info.fps); }));
  $('[data-whole]').onclick = () => { part = [0, info.duration]; draw(); };
  $('[data-snap]').onclick = () => { part[0] = keyNear(part[0]); toggle(false); seek(part[0] + frame() / 4); draw(); };
  $('[data-use]').onclick = use;
  $('[data-stop]').onclick = stop;
  el.querySelectorAll('[data-close]').forEach((b) => (b.onclick = close));
  el.addEventListener('cancel', (e) => { e.preventDefault(); if (job) stop(); else close(); });

  document.body.append(el);
  el.showModal(); el.focus();
  draw(); tick();
  open().catch((e) => { if (!closed) { wait(null); fail(e); } });
}
