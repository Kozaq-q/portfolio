import { mountWall, PHONE, croppedRatio, applyCrop, shotRect, shotRatio, tileRect, coverRect } from './wall.js?v=105';
import { FONTS } from './shell.js?v=105';

const doc = document.documentElement;
const ROOT = doc.dataset.root || '';
const PAGE = doc.dataset.page || 'home';
const SLUG = doc.dataset.slug || '';
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
const HOME = ROOT || './';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// 'r2:…' = a file in the video storage (Cloudflare R2), served from settings.mediaBase
let MEDIA = '';
const src = (p) => (!p ? '' : /^(https?:|blob:|data:)/.test(p) ? p : p.startsWith('r2:') ? MEDIA + p.slice(3) : ROOT + p);
const projectUrl = (slug) => `${ROOT}work/${slug}/`;
// hidden projects stay in content but are left out of the index and the homepage
const listed = (site) => site.projects.filter((p) => !p.hidden);
const kind = (p) => [p.type, p.year].filter(Boolean).join(', ');
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const trim = (node, m) => { const r = shotRect(m); if (r) applyCrop(node, r, 1); return node; }; // the crop chosen in the project
const posterOf = (m) => (m ? src(m.type === 'video' ? m.poster : m.src) : '');

/* ---------- embeds ---------- */
export function embedUrl(link, autoplay = true) {
  if (!link) return '';
  const a = autoplay ? 1 : 0;
  let m = link.match(/vimeo\.com\/(?:video\/)?(\d+)(?:\/([a-z0-9]+))?/i);
  if (m) {
    const hash = m[2] || new URL(link, location.href).searchParams.get('h');
    return `https://player.vimeo.com/video/${m[1]}?autoplay=${a}&dnt=1${hash ? `&h=${hash}` : ''}`;
  }
  m = link.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))([\w-]{11})/);
  if (m) return `https://www.youtube-nocookie.com/embed/${m[1]}?autoplay=${a}&rel=0`;
  return link;
}

export const canEmbed = (link) => /^https:\/\/(player\.vimeo\.com|www\.youtube-nocookie\.com)\//.test(embedUrl(link));
const webLink = (link) => (/^https?:\/\//i.test(link) ? link : `https://${String(link).replace(/^[a-z]+:|^\/+/i, '')}`);

/* ---------- media: stills first, clips once they have loaded ----------
   Every frame shows its still while the page fetches its clip in the background. Only a clip that
   is here in full gets played, so it can't stutter; it starts from the very moment the still was
   taken, and the picture simply comes to life. (Browsers' own buffering is no use for this: a
   paused clip stops loading, a playing one forgets its beginning.) Only when the connection is
   hopeless does the page stop fetching clips and stay with the stills. */
const LANES = [2, 4];         // clips fetched side by side: at first, and at most once they do well
const CHECK = 9000;           // ms between looks at how fast a clip is arriving
const TOO_LONG = 90;          // s: a clip that would need longer than this steps aside…
const TOO_LONG_AGAIN = 240;   // …and gets a second, longer chance after the others
const STRIKES = 4;            // clips given up in a row before the page settles for stills
const STILLS_FOR = 10 * 60e3; // then it stays that way for this long, also on the next pages
const KEEP = 300e6;           // bytes of clips kept at hand; beyond it the ones scrolled away go

const wanted = new Set();    // clips on or near the screen, in the order they appeared
const loading = new Map();   // clip → its request
const here = new Map();      // clip → { url, size }: fetched in full, oldest first
let strikes = 0;
let lanes = LANES[0];
let stills = (() => {
  // Data Saver or a 2G phone. Chrome's finer guesses ("3g") are often wrong, so everyone else is
  // judged by how the clips really arrive
  const c = navigator.connection;
  if (c && (c.saveData || /2g/.test(c.effectiveType || ''))) return true;
  try { return Date.now() - Number(sessionStorage.getItem('stills') || 0) < STILLS_FOR; } catch { return false; }
})();

const tries = (v) => Number(v.dataset.tries || 0);
const cancel = (v) => { const r = loading.get(v); loading.delete(v); clearInterval(r?.timer); r?.abort(); };
const waiting = new Map();   // clip → those waiting for it (the enlarged view)
const tell = (v) => { (waiting.get(v) || []).forEach((r) => r()); waiting.delete(v); };
// fetches a clip once, for the page and the enlarged view alike; resolves when it is here (or won't be)
const fetched = (v) => {
  if (here.has(v) || stills || tries(v) > 1) return Promise.resolve();
  return new Promise((r) => {
    waiting.set(v, [...(waiting.get(v) || []), r]);
    if (!loading.has(v)) start(v); // asked for right now: no queueing
  });
};
let viewing = null;          // the enlarged view is open: its clips, the shown one first
function giveUp(v) {
  cancel(v);
  tell(v);
  v.dataset.tries = tries(v) + 1;
  lanes = 1;
  if (++strikes >= STRIKES && !stills) {
    stills = true;
    try { sessionStorage.setItem('stills', Date.now()); } catch {}
    [...loading.keys()].forEach(cancel);
  }
  next();
}
function start(v) {
  const r = new XMLHttpRequest();
  let got = 0, total = 0, before = 0, looks = 0;
  r.open('GET', v.dataset.src);
  r.responseType = 'blob';
  r.onprogress = (e) => { got = e.loaded; total = e.total; };
  r.onload = () => {
    const file = r.response; // keep it: cancel() also empties the request
    if (r.status >= 400 || !file?.size) return giveUp(v);
    cancel(v);
    here.set(v, { url: URL.createObjectURL(file), size: file.size });
    strikes = 0;
    lanes = Math.min(LANES[1], lanes + 1);
    tidy();
    tell(v);
    if (wanted.has(v)) play(v);
    next();
  };
  r.onerror = () => giveUp(v);
  r.timer = setInterval(() => {
    const speed = (got - before) / (CHECK / 1000);
    before = got;
    // nobody sees the wait, so be patient; the first look is too early to tell
    if (document.hidden || !looks++) return;
    if (!speed || !total || (total - got) / speed > (tries(v) ? TOO_LONG_AGAIN : TOO_LONG)) giveUp(v);
  }, CHECK);
  loading.set(v, r);
  r.send();
}
// lightest clips first, so the page comes to life soon and heavy ones don't hold up the rest
const sizes = new Map();     // clip → bytes, a promise at first
const weigh = (v) => {
  if (sizes.has(v)) return;
  sizes.set(v, fetch(v.dataset.src, { method: 'HEAD' })
    .then((r) => Number(r.headers.get('content-length')) || 20e6, () => 20e6)
    .then((n) => { sizes.set(v, n); next(); }));
};
let soon = 0;
function next() {
  if (stills) return;
  (viewing || wanted).forEach(weigh);
  clearTimeout(soon);
  soon = setTimeout(() => {
    if (pending.size || (covered && !viewing)) return; // stills first; the last one to arrive calls next() again
    const queue = [...(viewing || wanted)].filter((v) => !loading.has(v) && !here.has(v) && tries(v) < 2 && sizes.get(v) > 0);
    const lead = (v) => (v.closest('.hero') ? 0 : 1); // on a project page the opening clip comes first
    if (!viewing) queue.sort((a, b) => tries(a) - tries(b) || lead(a) - lead(b) || sizes.get(a) - sizes.get(b));
    queue.slice(0, Math.max(0, lanes - loading.size)).forEach(start);
  }, 150);
}
// don't fill a phone's memory: let go of the oldest clips that were scrolled away
function tidy() {
  let sum = 0;
  for (const c of here.values()) sum += c.size;
  for (const [v, c] of [...here]) {
    if (sum <= KEEP) return;
    if (wanted.has(v) || viewing?.includes(v)) continue;
    v.classList.remove('live');
    v.removeAttribute('src'); v.load();
    URL.revokeObjectURL(c.url);
    here.delete(v);
    sum -= c.size;
  }
}
function play(v) {
  // fetching is quiet, but opening a clip wakes the video decoder: not while the stills are sharpening
  if (!v.hasAttribute('src')) { // one at a time: several at once cost frames
    if (v.dataset.inline) return;
    v.dataset.inline = '1';
    opening = Promise.all([opening, calmDown]).then(() => wait(220)).then(() => { delete v.dataset.inline; if (wanted.has(v) && here.has(v)) openClip(v); });
    return;
  }
  openClip(v);
}
let opening = Promise.resolve();
function openClip(v) {
  // if playing isn't allowed (e.g. Low Power Mode) the still simply stays
  const go = () => conduct();
  if (v.hasAttribute('src')) return go();
  v.addEventListener('loadedmetadata', () => { v.currentTime = stillAt(v); }, { once: true });
  v.addEventListener('seeked', go, { once: true });
  v.src = here.get(v).url;
  v.load();
}
const stillAt = (v) => Math.min(0.5, (v.duration || 1) / 3); // Studio takes the still at this moment
const framed = (v) => Promise.race([ // a picture has really been drawn
  new Promise((r) => (v.requestVideoFrameCallback ? v.requestVideoFrameCallback(r) : v.addEventListener('timeupdate', r, { once: true }))), wait(500)]);
/* The handover from still to clip must not show. Browsers also give films slightly different colours
   than photos. So the clip stands on the very frame of the still while it fades in, motionless,
   and only then starts to move. */
const MELT = 600; // ms, same as clip-in in site.css
async function standOnStill(v, at = stillAt(v)) {
  v.pause();
  const back = new Promise((r) => v.addEventListener('seeked', r, { once: true }));
  const drawn = framed(v);
  v.currentTime = at;
  await Promise.race([Promise.all([back, drawn]), wait(700)]);
}
async function introduce(v) {
  v.dataset.intro = '1';
  try {
    await v.play(); // phones draw nothing before a clip was told to play once
    await framed(v);
    await standOnStill(v);
    if (here.has(v)) v.classList.add('live');
    await wait(MELT);
  } catch (e) { if (e.name === 'NotAllowedError') v.dataset.refused = '1'; } // e.g. Low Power Mode: the still stays
  delete v.dataset.intro;
  conduct();
}
// near the screen: fetch it and get it ready
function want(v, on) {
  if (on) {
    wanted.add(v);
    if (here.has(v)) play(v); else next();
    return;
  }
  wanted.delete(v);
  v.pause();
  next();
}
const io = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const e of entries) want(e.target, e.isIntersecting);
}, { rootMargin: '40% 0px' }) : null;

const live = (v) => v.classList.contains('live');

/* Playing is a second matter. Every device can decode only so many clips at once; one too many and
   ALL of them stutter. So only clips really on screen play, and the page keeps count of dropped
   frames: when a device can't keep up, the least visible clip pauses on its frame, until it can. */
const seen = new Map();      // clip → how much of the screen it takes (0 = not on screen)
let most = Infinity;         // clips this device can play at once, as found out so far
let calm = 0, trouble = 0, patience = 15; // patience: calm checks (2 s each) before trying one more
try { most = Number(sessionStorage.getItem('most')) || Infinity; } catch {}
const stage = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const e of entries) {
    const share = (e.intersectionRect.width * e.intersectionRect.height) / Math.max(1, innerWidth * innerHeight);
    seen.set(e.target, e.intersectionRatio >= 0.15 || share >= 0.15 ? share : 0);
  }
  conduct();
}, { threshold: [0, 0.15, 0.3, 0.5, 0.75, 1] }) : null;
// (not while its tile is still fading in from the soft picture: that is work enough for the graphics)
const canPlay = (v) => !covered && here.has(v) && v.readyState > 1 && !v.parentNode?.classList.contains('soft') && seen.get(v) > 0;
let covered = false; // Projects or Contact is open on top of the page: its clips rest
const cover = (on, drop = on) => {
  covered = on;
  conduct();
  if (drop) [...loading.keys()].forEach(cancel); // the whole connection for what is on top; the rest resumes later
  if (!on) next();
};
// phones that refuse to play by themselves allow it after a touch
addEventListener('pointerup', () => { let n = 0; for (const v of here.keys()) if (v.dataset.refused) { delete v.dataset.refused; n++; } if (n) conduct(); });
let cue = 0;
function conduct() {
  const all = [...here.keys()].filter((v) => canPlay(v) && !v.dataset.refused).sort((a, b) => (seen.get(b) || 0) - (seen.get(a) || 0));
  const now = new Set(all.slice(0, most));
  for (const v of here.keys()) if (!now.has(v) && !v.paused && !v.dataset.intro) v.pause();
  // start them one after another, the biggest first: starting all at once makes each of them stumble
  const first = all.find((v) => now.has(v) && v.paused && !v.dataset.intro);
  clearTimeout(cue);
  if (!first) return;
  if (!live(first)) introduce(first);
  else first.play().catch((e) => { if (e.name === 'NotAllowedError') first.dataset.refused = '1'; });
  cue = setTimeout(conduct, 180);
}
const before = new WeakMap();
setInterval(() => {
  if (document.hidden) return;
  let late = 0, playing = 0;
  for (const v of here.keys()) {
    const q = v.getVideoPlaybackQuality?.(), old = before.get(v), at = performance.now();
    before.set(v, v.paused ? null : { total: q?.totalVideoFrames || 0, dropped: q?.droppedVideoFrames || 0, time: v.currentTime, at });
    if (v.paused || !old) continue;
    playing++;
    const total = (q?.totalVideoFrames || 0) - old.total, lost = (q?.droppedVideoFrames || 0) - old.dropped;
    // the second sign, for browsers that don't count: the clip advances slower than the clock
    const moved = v.currentTime - old.time, pace = moved > 0 ? moved / ((at - old.at) / 1000) : 1; // < 0: it looped
    if ((total >= 10 && lost / total > 0.12) || pace < 0.8) late++;
  }
  // one clip hiccuping is chance; a good part of them at once is a device out of breath
  if (late && late >= playing / 3) { calm = 0; trouble++; } else { trouble = 0; calm++; }
  if (trouble >= 2 && playing > 1) { most = playing - 1; trouble = 0; patience = Math.min(240, patience * 2); save(); conduct(); }
  else if (calm >= patience && most < Infinity) { most++; calm = 0; save(); conduct(); }
}, 2000);
const save = () => { try { sessionStorage.setItem('most', most); } catch {} };

/* ---------- the soft picture shown until the still arrives ----------
   Blur and grain are painted into one canvas, off screen, and only the finished picture is shown.
   (As layers of CSS they appeared one after another, and kept the graphics busy.) */
let specks = null;
// Film grain as a see-through layer of light and dark specks. It lies on top of the picture and stays
// there while the picture comes into focus. Strength follows the brightness under it (what the
// 'overlay' blend does), so blacks stay black, without making the browser blend it on every frame.
const GRAIN = 0.165;
function grainLayer(low, lw, lh, W, H) {
  if (!specks) {
    const n = noise(256, 256, 210, true).getContext('2d').getImageData(0, 0, 256, 256).data;
    specks = [255, 0].map((tone) => {
      const c = document.createElement('canvas'); c.width = c.height = 256;
      const x = c.getContext('2d'), d = x.createImageData(256, 256);
      for (let i = 0; i < n.length; i += 4) {
        const g = (n[i] / 255) * 2 - 1;
        d.data[i] = d.data[i + 1] = d.data[i + 2] = tone;
        d.data[i + 3] = 255 * GRAIN * Math.max(0, tone ? g : -g);
      }
      x.putImageData(d, 0, 0);
      return c;
    });
  }
  const layer = (tone, k) => {
    const m = document.createElement('canvas'); m.width = lw; m.height = lh;
    const mx = m.getContext('2d'), d = mx.createImageData(lw, lh);
    for (let i = 0; i < low.length; i += 4) {
      const b = Math.min(0.98, Math.max(0.02, (low[i] * 0.3 + low[i + 1] * 0.59 + low[i + 2] * 0.11) / 255));
      d.data[i + 3] = 255 * Math.min(1, tone ? b / (1 - b) : (1 - b) / b);
    }
    mx.putImageData(d, 0, 0);
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d');
    x.fillStyle = x.createPattern(specks[k], 'repeat');
    x.fillRect(0, 0, W, H);
    x.globalCompositeOperation = 'destination-in';
    x.imageSmoothingQuality = 'high';
    x.drawImage(m, 0, 0, W, H);
    return c;
  };
  const out = layer(255, 0);
  out.getContext('2d').globalCompositeOperation = 'source-over';
  out.getContext('2d').drawImage(layer(0, 1), 0, 0);
  out.className = 'grain';
  return out;
}
function noise(w, h, spread, fine) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d'), d = x.createImageData(w, h);
  const r = Float32Array.from({ length: w * h }, () => (Math.random() + Math.random() + Math.random() - 1.5) * spread);
  // fine: take away what a speck shares with its neighbours, so specks never gather into blotches
  const at = (px, py) => r[((py + h) % h) * w + ((px + w) % w)];
  for (let py = 0, i = 0; py < h; py++) for (let px = 0; px < w; px++, i += 4) {
    let n = at(px, py);
    if (fine) n -= 0.5 * ((at(px - 1, py) + at(px + 1, py) + at(px, py - 1) + at(px, py + 1)) / 5 + (at(px - 1, py - 1) + at(px + 1, py - 1) + at(px - 1, py + 1) + at(px + 1, py + 1)) / 20);
    d.data[i] = d.data[i + 1] = d.data[i + 2] = 128 + n; d.data[i + 3] = 255;
  }
  x.putImageData(d, 0, 0);
  return c;
}
function blur(d, w, h, sigma) { // gaussian, edges repeated so they don't darken
  const r = Math.ceil(sigma * 2.5), k = [];
  for (let i = -r; i <= r; i++) k.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
  const sum = k.reduce((a, b) => a + b), t = new Float32Array(d.length);
  const pass = (from, to, n, m, step, line) => {
    for (let l = 0; l < m; l++) for (let p = 0; p < n; p++) {
      let R = 0, G = 0, B = 0;
      for (let i = -r; i <= r; i++) {
        const q = p + i, at = (l * line + (q < 0 ? 0 : q >= n ? n - 1 : q) * step) * 4, f = k[i + r];
        R += from[at] * f; G += from[at + 1] * f; B += from[at + 2] * f;
      }
      const o = (l * line + p * step) * 4;
      to[o] = R / sum; to[o + 1] = G / sum; to[o + 2] = B / sum;
    }
  };
  pass(d, t, w, h, 1, w);
  pass(t, d, h, w, w, 1);
}
const soften = (img, tiny) => (img.softened ||= paintSoft(img, tiny)); // once per tile
async function paintSoft(img, tiny) {
  const f = img.parentNode, t = new Image();
  t.src = tiny;
  try { await t.decode(); } catch { return; }
  const box = f?.getBoundingClientRect();
  if (!box?.width || img.classList.contains('ready')) return; // the still was quicker
  const [cx, cy, cw, ch] = f.crop || [0, 0, 1, 1];
  // enlarge a little, blur there, then enlarge to the size of the tile
  const w = 128, h = Math.max(8, Math.round((w * box.height) / box.width));
  const a = document.createElement('canvas'); a.width = w; a.height = h;
  const x = a.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high';
  x.drawImage(t, cx * t.naturalWidth, cy * t.naturalHeight, cw * t.naturalWidth, ch * t.naturalHeight, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h);
  blur(d.data, w, h, 1.35);
  x.putImageData(d, 0, 0);
  const out = document.createElement('canvas'), dpr = Math.min(1.8, devicePixelRatio || 1); // a speck of grain is about half a CSS pixel, on every screen
  out.width = Math.round(Math.min(2600, box.width * dpr)); out.height = Math.round((out.width * box.height) / box.width);
  const o = out.getContext('2d');
  o.imageSmoothingQuality = 'high';
  o.drawImage(a, 0, 0, out.width, out.height);
  out.className = 'soft';
  const grain = grainLayer(d.data, w, h, out.width, out.height);
  if (img.classList.contains('ready')) return;
  // the still starts exactly as much out of focus as this picture, see site.css
  f.style.setProperty('--blur', `${(box.width * 0.0135).toFixed(1)}px`);
  f.prepend(out);
  img.after(grain);
}

/* ---------- stills: the ones on screen load first, before any clip, and try again if they fail */
let TINY = {};
const pending = new Set(); // stills on their way
const near = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { near.unobserve(e.target); e.target.fetchNow(); }
}, { rootMargin: '100% 0px' }) : null;

/* What a visitor sees is one calm sequence, and each step waits until the one before it is over:
   the page fades in with its soft pictures already painted → the stills on screen sharpen together
   → the clips come to life. */
const FADE = 1600;            // ms from soft to sharp, same as in site.css
const TOGETHER = 2500;        // ms the first stills wait for each other
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const nextFrame = () => Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), wait(120)]);
let open;                     // resolves when the page has faded in
const opened = new Promise((r) => { open = r; });
let first = null;             // stills of the first screen that are not here yet
let together;
const allFirst = new Promise((r) => { together = r; });

// tiles further down are painted when the first screen has settled, or as soon as someone scrolls
let settled;
let isSettled = false;
const calmDown = new Promise((r) => { settled = () => { isSettled = true; r(); }; });

async function arrive(main) {
  const within = (screens) => [...main.querySelectorAll('.frame.soft > img')].filter((i) => {
    const r = i.parentNode.getBoundingClientRect();
    return r.width && r.top < innerHeight * screens && r.bottom > 0;
  });
  const seenNow = within(1);
  first = new Set(seenNow);
  if (!first.size) { together(); opened.then(settled); }
  // (sharpen() calls settled() when the first stills are really done; this is only the safety net)
  Promise.all([allFirst, opened]).then(() => wait(FADE * 3)).then(settled);
  addEventListener('scroll', settled, { once: true, passive: true });
  await Promise.race([Promise.all(within(2.5).map((i) => soften(i, i.tiny))), wait(1500)]);
  await nextFrame();
  const shown = new Promise((r) => main.addEventListener('transitionend', (e) => { if (e.target === main) r(); }));
  main.classList.remove('arriving');
  await Promise.race([shown, wait(1500)]);
  await wait(250); // a moment to see the soft picture
  open();
  setTimeout(together, TOGETHER);
  await calmDown;
  await wait(1800); // let the clips start first
  // then the rest of the page, one tile at a time, so that no scroll is too fast for it
  for (const i of main.querySelectorAll('.frame.soft > img')) if (!i.softened) { await soften(i, i.tiny); await wait(30); }
}
async function sharpen(img) {
  const f = img.parentNode;
  // have the picture unpacked before it fades in, otherwise it jumps in halfway
  await Promise.race([img.decode().catch(() => {}), wait(3000)]);
  const mine = first?.has(img);
  if (mine) { first.delete(img); if (!first.size) together(); }
  await opened;
  if (mine) await allFirst;
  await nextFrame();
  const last = f?.classList.contains('soft') ? 'filter' : 'opacity';
  const done = new Promise((r) => img.addEventListener('transitionend', (e) => { if (e.propertyName === last) r(); }));
  img.classList.add('ready');
  await Promise.race([done, wait(FADE * 2)]); // really over, not just by the clock:
  for (let i = 0; i < 20 && f?.offsetWidth && getComputedStyle(img).opacity < 0.99; i++) await wait(300);
  await (clearing = clearing.then(() => wait(60)));
  f?.classList.remove('soft');
  f?.querySelectorAll('canvas').forEach((c) => c.remove());
  if (mine) wait(150).then(settled);
  conduct();
}
let clearing = Promise.resolve();
function still(img, url, tiny) {
  let failed = 0;
  const settle = () => { pending.delete(img); if (!pending.size) next(); };
  img.tiny = tiny;
  img.fetchPriority = 'high';
  img.onload = () => { settle(); sharpen(img); };
  img.onerror = () => {
    if (++failed > 4) {
      first?.delete(img); if (first && !first.size) together();
      img.parentNode?.classList.remove('soft'); conduct(); return settle();
    }
    setTimeout(() => { img.src = `${url}${url.includes('?') ? '&' : '?'}again=${failed}`; }, 700 * failed);
  };
  img.fetchNow = () => {
    pending.add(img); setTimeout(settle, 8000); img.src = url;
    if (tiny && !first?.has(img)) calmDown.then(() => soften(img, tiny));
  };
  if (near) near.observe(img); else img.fetchNow();
}

// rect: the part of the shot to show, as cropped in Studio
function frame(m, { observe = true, rect = shotRect(m) } = {}) {
  const f = document.createElement('div');
  f.className = 'frame';
  // the still is always there; a video plays on top of it. If the video layer ends a hair short of
  // the frame (iPhones), the same picture shows through instead of a line of background
  if (TINY[m.id]) f.classList.add('soft'); // painted by soften() when the tile comes near the screen
  const img = new Image();
  img.alt = '';
  if (posterOf(m)) { f.append(img); still(img, posterOf(m), TINY[m.id]); }
  if (m.type === 'video' && !REDUCED) {
    const v = document.createElement('video');
    v.muted = true; v.loop = true; v.playsInline = true;
    v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
    v.preload = 'none';
    v.dataset.src = src(m.src);
    if (observe && io) { io.observe(v); stage.observe(v); }
    f.append(v);
  }
  if (rect) for (const media of f.children) applyCrop(media, rect);
  f.crop = rect;
  return f;
}
function cell(m, p, linked = true, opt = {}) {
  const el = document.createElement(linked ? 'a' : 'div');
  el.className = 'cell';
  if (linked) {
    // photo-journal tiles open the journal at that very photo
    el.href = projectUrl(p.slug) + (p.journal ? `#${m.id}` : '');
    el.setAttribute('aria-label', p.title);
  }
  const rect = tileRect(opt, m); // the shot's own crop, and on the homepage the tile's
  const f = frame(m, { rect });
  el.append(f);
  if (linked) el.append(h(`<span class="label"><span>${esc(p.title)}</span></span>`));
  // no size = automatic (desktop treats it as M; phones pick full width or half by shape)
  return { el, ratio: croppedRatio(rect, m.ratio || 16 / 9), size: opt.s || '', w: opt.w, br: !!opt.br, pos: opt.pos };
}

/* ---------- Projects: one window that shows the clip of the project you point at ----------
   There is a single window. It glides from one project's proportions to the next while the new clip
   fades in over the old one, and both always fill it. A clip that is ready in time comes in directly.
   Only when it is late does its still stand in, and the clip then takes over from that very frame. */
function previewWindow(box, projects) {
  const MORPH = 700, PATIENCE = 420; // ms; MORPH as in .win in site.css
  const canHover = matchMedia('(hover: hover)').matches;
  const win = document.createElement('div');
  win.className = 'win';
  box.append(win);
  let current = null, z = 0, isOpen = false, timer = 0, settle = 0;

  const items = projects.map((p) => {
    const m = p.cover ? coverOf(p) : p.media.find((x) => x.type === 'video') || p.media[0];
    if (!m) return null;
    const layer = document.createElement('div'); // holds the clip and, if needed, its still
    win.append(layer);
    return { m, ratio: shotRatio(m), layer, clip: m.type === 'video' && !REDUCED, full: false };
  });
  // side by side with the list every shape covers about the same area, so wide and tall feel equally big
  const fit = (r) => {
    const W = box.clientWidth, H = box.clientHeight, area = W * Math.min(H, W / 1.85);
    const w = Math.min(W, H * r, innerWidth > PHONE ? Math.sqrt(area * r) : W);
    return [Math.round(w), Math.round(w / r)];
  };
  const size = (it) => { const [w, h] = fit(it.ratio); win.style.width = `${w}px`; win.style.height = `${h}px`; };
  const after = (ms) => new Promise((r) => setTimeout(r, ms, 'late'));

  const still = (it) => (it.still ||= new Promise((ok) => {
    const img = new Image();
    img.alt = '';
    img.onload = () => img.decode().catch(() => {}).then(() => ok(img));
    img.onerror = () => { it.still = null; ok(null); };
    trim(img, it.m);
    img.src = posterOf(it.m);
  }));
  const load = (it) => (it.loading ||= new Promise((ok) => {
    const v = it.video = document.createElement('video');
    v.muted = true; v.loop = true; v.playsInline = true; v.preload = 'auto';
    v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
    v.addEventListener('loadedmetadata', () => { v.currentTime = stillAt(v); }, { once: true });
    v.addEventListener('canplaythrough', () => ok(true), { once: true }); // enough of it to run without a stop
    v.addEventListener('error', () => { it.clip = false; ok(false); }, { once: true });
    v.src = src(it.m.src);
    it.layer.append(trim(v, it.m));
  }));
  // plays it; true once a picture is really on the screen
  const play = async (it) => {
    if (!await load(it) || current !== it || !isOpen) return false;
    const v = it.video;
    try { await v.play(); } catch (e) { if (e.name === 'NotAllowedError') it.clip = false; return false; } // Low Power Mode: the still
    await Promise.race([new Promise((r) => (v.requestVideoFrameCallback ? v.requestVideoFrameCallback(r) : v.addEventListener('timeupdate', r, { once: true }))), after(500)]);
    return true;
  };

  // brings the project's layer in and lets the window glide to its shape
  function enter(it) {
    const fresh = !win.classList.contains('on'); // nothing to glide from: take the shape at once, then appear
    if (fresh) { win.classList.add('still'); size(it); for (const o of items) if (o && o !== it) quiet(o); } else size(it);
    if (it.full && !fresh) { for (const o of items) if (o && o !== it) o.layer.classList.remove('on'); } // going back: uncover it
    else { it.layer.style.zIndex = ++z; it.layer.classList.add('on'); }
    if (fresh) { it.full = true; void win.offsetWidth; win.classList.remove('still'); win.classList.add('on'); }
    clearTimeout(settle);
    settle = setTimeout(() => { it.full = true; for (const o of items) if (o && o !== it) quiet(o); ahead(); }, MORPH);
  }
  async function show(it) {
    if (!it || it === current) return;
    current = it;
    const here = () => current === it && isOpen;
    const playing = it.clip && !stills ? play(it) : Promise.resolve(false);
    const first = await Promise.race([playing, after(PATIENCE)]);
    if (!here()) return;
    if (first === true) { it.video.classList.add('seen'); return enter(it); }
    const img = await still(it);
    if (!here()) return;
    if (img && !it.video?.classList.contains('seen')) it.layer.prepend(img);
    enter(it);
    const shown = performance.now();
    if (!await playing) return;
    await after(Math.max(0, MORPH + 150 - (performance.now() - shown))); // let the window arrive first
    if (!here()) return;
    const v = it.video; // it has been running behind the still: back to the still's frame, melt in, then move
    await standOnStill(v);
    if (!here()) return;
    v.classList.add('seen');
    await after(MELT);
    if (!here()) return;
    v.play().catch(() => {});
  }
  const quiet = (o) => { o.full = false; o.layer.classList.remove('on'); o.video?.pause(); };
  // with a mouse, the others get ready quietly: their stills, then their clips one by one
  const ahead = () => {
    if (!isOpen) return;
    items.forEach((o) => o && still(o));
    if (!canHover || stills) return; // phones fetch a clip only when it is asked for
    const at = items.indexOf(current), next = items.map((_, i) => items[(at + i) % items.length]).find((o) => o?.clip && !o.loading);
    if (next) load(next).then(ahead);
  };
  addEventListener('resize', () => { if (isOpen && current) { win.classList.add('still'); size(current); void win.offsetWidth; win.classList.remove('still'); } });
  return {
    show: (i, now) => { clearTimeout(timer); timer = setTimeout(() => isOpen && show(items[i]), now ? 0 : 90); }, // not for every name the mouse flies over
    open: () => { isOpen = true; show(items.find(Boolean)); }, // the first project (phones never hover)
    close: () => {
      isOpen = false; current = null;
      clearTimeout(timer); clearTimeout(settle);
      win.classList.remove('on');
      for (const o of items) if (o) quiet(o);
    },
  };
}

/* ---------- enlarging a shot: a window over the project page ----------
   The shot grows out of its own place on the page, and a clip goes on from the moment it was at.
   There is one box; going to the next shot it glides to the new proportions while the pictures melt.
   list: [{ m, f }], the shots of the page in order, each with its frame. */
function enlargeable(list) {
  list.forEach(({ f }, i) => {
    f.classList.add('zoomable');
    f.tabIndex = 0;
    f.setAttribute('role', 'button');
    f.setAttribute('aria-label', `Enlarge shot ${i + 1} of ${list.length}`);
    f.addEventListener('click', () => openViewer(list, i));
    f.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openViewer(list, i); } });
  });
}
function openViewer(list, start) {
  const EASE = 'cubic-bezier(.4, 0, .15, 1)', GROW = REDUCED ? 1 : 480, SWAP = REDUCED ? 1 : 450; // ms, SWAP as in site.css
  const el = h(`<dialog class="viewer" tabindex="-1" aria-label="Enlarged shot">
      <div class="vbox"></div>
      <button class="vclose">Close</button>
      ${list.length > 1 ? '<button class="vprev" aria-label="Previous shot">←</button><button class="vnext" aria-label="Next shot">→</button><span class="vcount" aria-live="polite"></span>' : ''}
    </dialog>`);
  const box = el.querySelector('.vbox');
  let at = -1, closing = false, layer = null;

  const fit = (r) => {
    const phone = innerWidth <= PHONE, W = innerWidth - (phone ? 32 : 144), H = innerHeight - (phone ? 128 : 112);
    const w = Math.min(W, H * r);
    return [Math.round(w), Math.round(w / r)];
  };
  const sizeOf = (node, i) => { const [w, hh] = fit(shotRatio(list[i].m)); node.style.width = `${w}px`; node.style.height = `${hh}px`; };
  const size = () => sizeOf(box, at);
  const round = (i) => (i + list.length) % list.length;
  const tileClip = (i) => list[i].f.querySelector('video.live');

  // what the tile shows right now, as a picture to start from
  const left = new Map(); // shots seen in this window → { still, time } when they were left
  const snap = (v) => {
    const c = document.createElement('canvas'), k = Math.min(1, 1600 / v.videoWidth);
    c.width = v.videoWidth * k; c.height = v.videoHeight * k;
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    return { still: c, time: v.currentTime };
  };
  const leave = (i, node) => { const v = node?.querySelector('video.seen'); if (v && v.readyState > 1) left.set(i, snap(v)); node?.querySelector('video')?.pause(); };
  function picture(i) {
    if (left.has(i)) return left.get(i);
    const v = tileClip(i);
    if (v && v.readyState > 1) return snap(v);
    const img = new Image();
    img.alt = ''; img.src = posterOf(list[i].m);
    return { still: img, time: null };
  }
  async function clip(i, into, time) {
    const { m, f } = list[i], tile = f.querySelector('video');
    const mine = () => layer === into && !closing;
    if (tile) await fetched(tile); // once fetched it stays, for the page and for coming back here
    if (!mine()) return;
    const v = document.createElement('video');
    v.muted = true; v.loop = true; v.playsInline = true; v.preload = 'auto';
    v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
    const ready = new Promise((r) => v.addEventListener('canplay', r, { once: true }));
    v.src = here.get(tile)?.url || src(m.src); // could not be fetched in one piece: streamed
    into.append(trim(v, m));
    await ready;
    if (!mine()) return;
    try {
      await v.play();
      await framed(v);
      if (!mine()) return;
      await standOnStill(v, time ?? stillAt(v));
      if (!mine()) return;
      v.classList.add('seen');
      await wait(250);
      if (mine()) await v.play();
    } catch {} // not allowed to play: the still stays
  }
  function show(i, first) {
    const from = at;
    at = round(i);
    if (from >= 0) leave(from, layer);
    const old = layer, { still, time } = picture(at);
    layer = document.createElement('div');
    layer.append(trim(still, list[at].m));
    box.append(layer);
    size();
    if (first) layer.classList.add('on');
    else {
      const mine = layer;
      const go = () => { void mine.offsetWidth; mine.classList.add('on'); };
      if (still.decode) Promise.race([still.decode().catch(() => {}), wait(600)]).then(go); else go();
      setTimeout(() => { if (old) { old.querySelector('video')?.pause(); old.remove(); } }, SWAP + 650);
    }
    arrived(time);
  }
  function arrived(time) {
    // this clip first, then the ones beside it, so that swiping on finds them ready
    viewing = [0, 1, -1].map((d) => list[round(at + d)].f.querySelector('video')).filter((v, k, a) => v && a.indexOf(v) === k);
    next();
    if (list[at].m.type === 'video') clip(at, layer, time);
    const n = el.querySelector('.vcount');
    if (n) n.textContent = `${at + 1} / ${list.length}`;
    for (const d of [1, -1]) { const p = posterOf(list[round(at + d)].m); if (p) new Image().src = p; } // neighbours
  }
  /* Phones: like a strip of pictures. The shot moves with the finger and the next one comes right
     behind it; nothing fades or changes shape, so there is nothing to jump. */
  let side = null, finish = null; // the neighbour being pulled in; ends a running slide at once
  const place = (x) => {
    box.style.transform = x ? `translateX(${x}px)` : '';
    if (side) side.node.style.transform = `translateX(${x + side.d * innerWidth}px)`;
  };
  function neighbour(d) {
    if (side?.d === d) return;
    side?.node.remove();
    const i = round(at + d), { still, time } = picture(i), node = document.createElement('div'), pic = document.createElement('div');
    node.className = 'vbox vside';
    pic.className = 'on';
    pic.append(trim(still, list[i].m));
    node.append(pic);
    sizeOf(node, i);
    el.append(node);
    side = { d, i, node, pic, time };
  }
  function slide(from, go) { // go: on to the neighbour, otherwise back to the middle
    const s = side, to = go ? -s.d * innerWidth : 0;
    const opts = { duration: Math.max(160, Math.min(340, Math.abs(to - from) * 0.9)), easing: 'cubic-bezier(.2, .7, .3, 1)', fill: 'forwards' };
    const T = (x) => ({ transform: `translateX(${x}px)` });
    const runs = [box.animate([T(from), T(to)], opts)];
    if (s) runs.push(s.node.animate([T(from + s.d * innerWidth), T(to + s.d * innerWidth)], opts));
    finish = () => {
      finish = null;
      if (go) { // the neighbour's picture moves into the box, at the very same place: nothing changes to the eye
        box.classList.add('steady');
        leave(at, layer);
        for (const old of [...box.children]) old.remove();
        at = s.i;
        layer = s.pic;
        size();
        box.append(layer);
      }
      runs.forEach((r) => r.cancel());
      place(0);
      s?.node.remove();
      side = null;
      if (go) { void box.offsetWidth; box.classList.remove('steady'); arrived(s.time); }
    };
    runs[0].onfinish = () => finish?.();
  }
  const step = (d) => {
    if (list.length < 2 || closing) return;
    finish?.();
    if (innerWidth <= PHONE && !REDUCED) { neighbour(d); slide(0, true); } else show(at + d);
  };

  // from the tile's place to the middle, and back
  const move = (f, back) => {
    const held = box.style.transform || 'none';
    box.style.transform = '';
    const a = f.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (!a.width || a.bottom < 0 || a.top > innerHeight) return null;
    const from = { transform: `translate(${a.left + a.width / 2 - b.left - b.width / 2}px, ${a.top + a.height / 2 - b.top - b.height / 2}px) scale(${a.width / b.width})` };
    const to = { transform: held };
    return box.animate(back ? [to, from] : [from, to], { duration: back ? GROW * 0.8 : GROW, easing: EASE, fill: back ? 'forwards' : 'none' });
  };
  async function close(fromHistory) {
    if (closing) return;
    finish?.();
    closing = true;
    if (!fromHistory && history.state?.viewer) history.back();
    const v = layer?.querySelector('video.seen'), tile = tileClip(at);
    v?.pause();
    if (v && tile) tile.currentTime = v.currentTime; // the page goes on from here
    const f = list[at].f, r = f.getBoundingClientRect();
    if (r.top < 0 || r.bottom > innerHeight) f.scrollIntoView({ block: 'center' }); // the shot returns to its own place
    el.classList.remove('open');
    const run = move(f, true);
    if (!run) box.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 260, fill: 'forwards' });
    await Promise.race([run ? run.finished : wait(260), wait(700)]);
    removeEventListener('popstate', onBack);
    removeEventListener('resize', size);
    view?.removeEventListener('resize', onZoom);
    document.documentElement.classList.remove('viewing');
    el.close(); el.remove();
    history.scrollRestoration = 'auto';
    viewing = null;
    cover(false);
    f.focus({ preventScroll: true });
  }
  const onBack = () => close(true); // the phone's Back button closes the window, not the page

  el.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  el.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') step(1); if (e.key === 'ArrowLeft') step(-1); });
  el.querySelector('.vprev')?.addEventListener('click', (e) => { e.stopPropagation(); step(-1); });
  el.querySelector('.vnext')?.addEventListener('click', (e) => { e.stopPropagation(); step(1); });
  // fingers: sideways pulls the next shot in, up or down closes. Zoomed in with two fingers, a finger
  // only moves around the picture.
  let down = null, axis = '', swiped = false;
  const view = window.visualViewport, zoomed = () => (view?.scale || 1) > 1.05;
  const onZoom = () => el.classList.toggle('zoomed', zoomed());
  view?.addEventListener('resize', onZoom);
  const letGo = () => {
    if (!down) return;
    const x = axis === 'x' ? down.x : 0;
    if (axis === 'x' && side) slide(x, false);
    else if (axis === 'y') {
      box.animate([{ transform: box.style.transform || 'none' }, { transform: 'none' }], { duration: 260, easing: EASE });
      box.style.transform = '';
    }
    down = null; axis = '';
  };
  el.addEventListener('pointerdown', (e) => {
    swiped = false;
    if (!e.isPrimary) return letGo(); // a second finger: pinching, not swiping
    finish?.();
    down = e.pointerType === 'mouse' || zoomed() ? null : { x0: e.clientX, y0: e.clientY, x: 0, y: 0, t: e.timeStamp };
    axis = '';
  });
  el.addEventListener('pointermove', (e) => {
    if (!down || !e.isPrimary || closing) return;
    down.x = e.clientX - down.x0; down.y = e.clientY - down.y0;
    if (!axis && Math.hypot(down.x, down.y) > 8) axis = Math.abs(down.x) > Math.abs(down.y) ? (list.length > 1 ? 'x' : '-') : 'y';
    if (axis === 'x') { neighbour(down.x < 0 ? 1 : -1); place(down.x); }
    if (axis === 'y') box.style.transform = `translateY(${down.y}px)`;
  });
  el.addEventListener('pointerup', (e) => {
    if (!down || !e.isPrimary) return;
    const fast = Math.abs(down.x) / Math.max(1, e.timeStamp - down.t) > 0.35; // px per ms: a flick is enough
    swiped = !!axis;
    if (axis === 'x' && side && (Math.abs(down.x) > innerWidth * 0.28 || (fast && Math.abs(down.x) > 24))) { slide(down.x, true); down = null; axis = ''; }
    else if (axis === 'y' && Math.abs(down.y) > 80) { down = null; axis = ''; close(); }
    else letGo();
  });
  el.addEventListener('pointercancel', letGo);
  // a click beside the shot goes back to the project; on the shot itself it does nothing
  el.addEventListener('click', (e) => {
    if (!swiped && (!box.contains(e.target) || e.target.closest('.vclose'))) close();
    swiped = false;
  });

  document.body.append(el);
  document.documentElement.classList.add('viewing');
  cover(true, false); // the clips of the page rest, but what is being fetched goes on
  el.showModal();
  el.focus({ preventScroll: true }); // the window itself, not its first button
  history.scrollRestoration = 'manual'; // the page stays at the shot you closed
  history.pushState({ viewer: 1 }, '');
  addEventListener('popstate', onBack);
  addEventListener('resize', size);
  box.classList.add('steady');
  show(start, true);
  move(list[start].f);
  requestAnimationFrame(() => { el.classList.add('open'); box.classList.remove('steady'); });
}

/* ---------- header + overlays ---------- */
function chrome(site) {
  const s = site.settings;
  const bar = h(`
    <header class="bar">
      <a class="name" href="${HOME}"><span>${esc(s.name)}</span>${s.role ? `<small>${esc(s.role)}</small>` : ''}</a>
      <nav>
        <button data-open="index">Projects</button>
        ${s.showreel ? '<button data-reel>Showreel</button>' : ''}
        <button data-open="info">Contact</button>
      </nav>
    </header>`);

  const index = h(`
    <div class="sheet index" hidden role="dialog" aria-label="Projects">
      <ol>${listed(site).map((p, i) => `
        <li style="--i:${i}"><a href="${projectUrl(p.slug)}" data-i="${i}">${esc(p.title)}<small>${esc(kind(p))}</small></a></li>`).join('')}
      </ol>
      <div class="preview"><a class="go">Open project →</a></div>
    </div>`);
  const win = previewWindow(index.querySelector('.preview'), listed(site));
  const names = [...index.querySelectorAll('li a')], ol = index.querySelector('ol');
  const goTo = index.querySelector('.go'); // for fingers: opens what the window shows
  const mark = (i) => { names.forEach((a, k) => a.classList.toggle('on', k === i)); if (names[i]) goTo.href = names[i].href; };
  const point = (i, now) => { mark(i); win.show(i, now); };
  names.forEach((a, i) => {
    a.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') point(i); });
    a.addEventListener('focus', () => { if (a.matches(':focus-visible')) point(i); });
  });
  // Fingers can't hover: touching a name, or sliding over the list, shows that project in the window.
  // The name that is already shown opens on a tap, and so does the window.
  let was = -1, byTouch = false;
  const under = (e) => names.indexOf(document.elementFromPoint(e.clientX, e.clientY)?.closest('.sheet.index li a'));
  ol.addEventListener('pointerdown', (e) => {
    byTouch = e.pointerType !== 'mouse';
    if (!byTouch) return;
    was = names.findIndex((a) => a.classList.contains('on'));
    const i = under(e);
    if (i >= 0) point(i, true);
  });
  ol.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse') return;
    const i = under(e);
    if (i >= 0 && !names[i].classList.contains('on')) { was = -1; point(i, true); }
  });
  ol.addEventListener('click', (e) => {
    const i = names.indexOf(e.target.closest('a'));
    if (byTouch && i >= 0 && i !== was) e.preventDefault(); // first tap: look; second: open
  });
  index.querySelector('.win').addEventListener('click', () => { const a = names.find((x) => x.classList.contains('on')); if (a) location.href = a.href; });

  const bio = (s.bio || '').split(/\n{2,}/).filter(Boolean).map((t) => `<p>${esc(t).replace(/\n/g, '<br>')}</p>`).join('');
  const fp = s.filmpolski ? (/^https?:/.test(s.filmpolski) ? s.filmpolski : `https://${s.filmpolski.replace(/^\/+/, '')}`) : '';
  const insta = s.instagram ? (s.instagram.startsWith('http') ? s.instagram : `https://instagram.com/${s.instagram.replace('@', '')}`) : '';
  const ph = s.portrait;
  const info = h(`
    <div class="sheet info" hidden role="dialog" aria-label="Contact">
      <div class="wrap${ph?.src ? '' : ' nophoto'}">
        ${ph?.src ? `<figure class="portrait" style="--r:${+ph.ratio || 0.8}">
          <div class="frame"><img src="${esc(src(ph.src))}" alt="${esc(s.name)}" loading="lazy" decoding="async" onload="this.classList.add('ready')"></div>
          ${s.portraitCredit ? `<figcaption>Photo: ${esc(s.portraitCredit)}</figcaption>` : ''}
        </figure>` : ''}
        <div class="text">
          <div class="bio">${bio}</div>
          <dl class="links">
            ${s.email ? `<dt>Email</dt><dd><a href="mailto:${esc(s.email)}">${esc(s.email)}</a></dd>` : ''}
            ${insta ? `<dt>Instagram</dt><dd><a href="${esc(insta)}" target="_blank" rel="noopener">${esc(insta.replace(/^https?:\/\/(www\.)?instagram\.com\//, '@').replace(/\/$/, ''))}</a></dd>` : ''}
            ${fp ? `<dt>Filmpolski</dt><dd><a href="${esc(fp)}" target="_blank" rel="noopener">filmpolski.pl</a></dd>` : ''}
            ${s.showreel ? '<dt>Showreel</dt><dd><a href="#" data-reel>Watch →</a></dd>' : ''}
          </dl>
        </div>
      </div>
    </div>`);

  const sheets = { index, info };
  const buttons = [...bar.querySelectorAll('[data-open]')];
  let open = null;
  const set = (name) => {
    open = open === name ? null : name;
    for (const [k, el] of Object.entries(sheets)) el.hidden = k !== open;
    buttons.forEach((b) => (b.textContent = b.dataset.open === open ? 'Close' : b.dataset.open === 'index' ? 'Projects' : 'Contact'));
    document.body.classList.toggle('locked', !!open);
    cover(!!open);
    if (open === 'index') { was = 0; mark(0); win.open(); } else win.close();
  };
  buttons.forEach((b) => (b.onclick = () => set(b.dataset.open)));
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && open) set(open); });
  if (/^#(info|contact)$/.test(location.hash)) set('info');
  if (/^#(projects|index)$/.test(location.hash)) set('index');

  for (const b of [...bar.querySelectorAll('[data-reel]'), ...info.querySelectorAll('[data-reel]')]) {
    b.addEventListener('click', (e) => { e.preventDefault(); openReel(s.showreel); });
  }
  // the role under the name is never wider than the name itself
  const fitRole = () => {
    const nm = bar.querySelector('.name span'), rl = bar.querySelector('.name small');
    if (!nm || !rl) return;
    rl.style.fontSize = '10px';
    const k = nm.getBoundingClientRect().width / Math.max(1, rl.getBoundingClientRect().width);
    rl.style.fontSize = `${Math.min(10, 10 * k * 0.99)}px`;
  };
  requestAnimationFrame(fitRole);
  document.fonts?.ready.then(fitRole);
  addEventListener('resize', fitRole);
  return [bar, index, info];
}

function openReel(link) {
  const el = h(`<div class="reel" role="dialog" aria-label="Showreel">
      <button class="close">Close</button>
      <div class="box"><iframe src="${esc(embedUrl(link))}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe></div>
    </div>`);
  const close = () => { el.remove(); removeEventListener('keydown', onKey); };
  const onKey = (e) => e.key === 'Escape' && close();
  el.querySelector('.close').onclick = close;
  el.onclick = (e) => e.target === el && close();
  addEventListener('keydown', onKey);
  document.body.append(el);
}

/* ---------- pages ---------- */
function home(site, main) {
  const cells = (list, sized) => (list || []).map(({ p, m, s, w, r, br, fx, fy, crop, pos }) => {
    const pr = site.projects.find((x) => x.slug === p && !x.hidden);
    const media = pr?.media.find((x) => x.id === m);
    return media ? cell(media, pr, true, sized ? { s, w, r, br, fx, fy, crop, pos } : { r, fx, fy, crop, pos }) : null;
  }).filter(Boolean);
  const desk = cells(site.home, true);
  // phones get their own order and sizes when set up in Studio, otherwise the desktop order with automatic sizes
  let phone = null;
  // phones: their own layout if you made one, otherwise the desktop layout scaled down
  const items = (vw) => {
    if (vw > PHONE) return desk;
    if (!phone) { phone = site.homePhone ? cells(site.homePhone, true) : cells(site.home, true); phone.mirror = !site.homePhone; }
    return phone;
  };
  const w = document.createElement('div');
  w.className = 'wall home';
  main.append(w);
  mountWall(w, items, { grid: true, canvas: !!site.homeCanvas });

  const s = site.settings;
  main.append(h(`
    <footer class="foot">
      <span class="line">${esc(s.description || s.role)}</span>
      <span class="contact small">
        ${s.email ? `<a href="mailto:${esc(s.email)}">${esc(s.email)}</a>` : ''}
        <span>© ${new Date().getFullYear()} ${esc(s.name)}</span>
      </span>
    </footer>`));
}

// the shot that stands for the project (chosen in Studio; otherwise the first one)
const coverOf = (p) => (p.media || []).find((m) => m.id === p.cover) || (p.media || [])[0];

function project(site, main) {
  const i = site.projects.findIndex((x) => x.slug === SLUG);
  const p = site.projects[i];
  if (!p) { main.append(h(`<p class="intro">Project not found.&nbsp;<a href="${HOME}">Back to the work</a></p>`)); return; }
  if (p.journal) return journal(p, main);
  const first = coverOf(p);
  const rest = (p.media || []).filter((m) => m !== first);
  const shots = []; // everything on this page that can be enlarged, in order
  const crew = (p.crew || []).filter((c) => c.role || c.name);

  if (first) {
    const hero = h('<section class="hero"></section>');
    const f = frame(first);
    f.style.aspectRatio = shotRatio(first);
    // a little smaller than the screen, on the page background, so the title below peeks in
    f.style.width = `min(100%, calc((${CSS.supports('height', '100svh') ? '100svh' : '100vh'} - var(--hero-gap)) * ${shotRatio(first)}))`;
    hero.append(f);
    main.append(hero);
    shots.push({ m: first, f });
  }

  main.append(h(`
    <section class="intro">
      <p class="kind small">${esc(kind(p))}</p>
      <h1>${esc(p.title)}</h1>
      <div class="about">
        ${(p.description || '').split(/\n{2,}/).filter(Boolean).map((t) => `<p>${esc(t)}</p>`).join('')}
        ${crew.length ? `<dl class="credits">${crew.map((c) => `<dt>${esc(c.role)}</dt><dd>${esc(c.name)}</dd>`).join('')}</dl>` : ''}
        ${p.festivals?.length ? `<ul class="festivals">${p.festivals.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
      </div>
    </section>`));

  if (p.film) {
    const still = first ? `<img src="${esc(posterOf(first))}" alt="" class="ready">` : '';
    const inner = `${still}<span class="play">Watch here</span>`;
    // Vimeo and YouTube play right here; other sites don't let themselves be shown inside a page
    // (it stays black), so they open in a new tab
    const here = canEmbed(p.film);
    const btn = h(here ? `<button class="film facade" aria-label="Watch ${esc(p.title)}">${inner}</button>`
      : `<a class="film facade" href="${esc(webLink(p.film))}" target="_blank" rel="noopener" aria-label="Watch ${esc(p.title)} (opens in a new tab)">${inner}</a>`);
    const fill = (el) => { const i = el.querySelector('img'); if (i && shotRect(first)) applyCrop(i, coverRect(shotRect(first), first.ratio || 16 / 9, 16 / 9)); return el; };
    fill(btn);
    if (here) btn.onclick = () => {
      const film = h(`<div class="film">${still}<iframe src="${esc(embedUrl(p.film))}" title="${esc(p.title)}" allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowfullscreen></iframe></div>`);
      // the still only fills the time until the player is there: players are see-through at first
      fill(film);
      film.querySelector('iframe').onload = () => film.querySelector('img')?.remove();
      btn.replaceWith(film);
    };
    main.append(btn);
  }

  if (rest.length) {
    const w = document.createElement('div');
    w.className = 'wall';
    main.append(w);
    const cells = rest.map((m) => cell(m, p, false));
    cells.forEach((c, k) => shots.push({ m: rest[k], f: c.el.querySelector('.frame') }));
    mountWall(w, cells);
  }
  enlargeable(shots);
}

// photo journal: photos that belong to no film; just the title and the photos
function journal(p, main) {
  main.append(h(`
    <section class="intro journal">
      <h1>${esc(p.title)}</h1>
      ${p.description ? `<div class="about">${p.description.split(/\n{2,}/).filter(Boolean).map((t) => `<p>${esc(t)}</p>`).join('')}</div>` : ''}
    </section>`));
  if (!p.media?.length) return;
  const w = document.createElement('div');
  w.className = 'wall';
  main.append(w);
  const cells = p.media.map((m) => { const c = cell(m, p, false); c.el.id = m.id; return c; });
  mountWall(w, cells);
  enlargeable(cells.map((c, k) => ({ m: p.media[k], f: c.el.querySelector('.frame') })));
  // opened from a homepage tile: bring that photo into view once the wall is laid out
  const id = decodeURIComponent(location.hash.slice(1));
  if (id) {
    const go = () => document.getElementById(id)?.scrollIntoView({ block: 'center' });
    setTimeout(go, 120); addEventListener('load', go, { once: true });
  }
}

async function main() {
  const tiny = fetch(`${ROOT}content/tiny.json`, { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  const res = await fetch(`${ROOT}content/site.json`, { cache: 'no-cache' });
  const site = await res.json();
  // files hidden in Studio are kept there, but the site knows nothing of them
  for (const p of site.projects) p.media = (p.media || []).filter((m) => !m.hidden);
  doc.dataset.theme = site.settings.theme || 'light';
  TINY = await Promise.race([tiny, new Promise((r) => setTimeout(r, 1200, {}))]);
  MEDIA = (site.settings.mediaBase || '').replace(/\/*$/, '/');
  const app = document.getElementById('app');
  const mainEl = document.createElement('main');
  mainEl.className = 'arriving';
  app.replaceChildren(...chrome(site), mainEl);
  (PAGE === 'project' ? project : home)(site, mainEl);
  arrive(mainEl);
}

/* try fonts without publishing: add ?font=garamond (or any key of FONTS) to the address */
function fontTry() {
  let f = new URLSearchParams(location.search).get('font');
  try { if (f) sessionStorage.setItem('fontTry', f); else f = sessionStorage.getItem('fontTry'); } catch {}
  if (!f || !FONTS[f]) return;
  const use = (k) => {
    if (!document.querySelector(`link[data-try="${k}"]`)) document.head.append(h(`<link rel="stylesheet" href="${FONTS[k].url}" data-try="${k}">`));
    doc.dataset.font = k;
    try { sessionStorage.setItem('fontTry', k); } catch {}
    bar.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.f === k));
  };
  const bar = h(`<div class="fonttry">${Object.keys(FONTS).map((k) => `<button data-f="${k}" title="${esc(FONTS[k].label)}">${esc(FONTS[k].label.split(' — ')[0])}</button>`).join('')}</div>`);
  bar.querySelectorAll('button').forEach((b) => (b.onclick = () => use(b.dataset.f)));
  document.body.append(bar);
  use(f);
}

/* try other gaps between the homepage frames without publishing: ?gap=12 (pixels) */
function gapTry() {
  const g = parseFloat(new URLSearchParams(location.search).get('gap'));
  if (g >= 0 && g <= 80) doc.style.setProperty('--home-seam', `${g}px`);
}

if (document.getElementById('app')) { gapTry(); main(); fontTry(); }
