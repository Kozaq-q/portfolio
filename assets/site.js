import { mountWall, PHONE, cropRect, croppedRatio, applyCrop } from './wall.js?v=58';
import { FONTS } from './shell.js?v=58';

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
function giveUp(v) {
  cancel(v);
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
  wanted.forEach(weigh);
  clearTimeout(soon);
  soon = setTimeout(() => {
    if (pending.size) return; // stills first; the last one to arrive calls next() again
    const queue = [...wanted].filter((v) => !loading.has(v) && !here.has(v) && tries(v) < 2 && sizes.get(v) > 0);
    queue.sort((a, b) => tries(a) - tries(b) || sizes.get(a) - sizes.get(b));
    queue.slice(0, Math.max(0, lanes - loading.size)).forEach(start);
  }, 150);
}
// don't fill a phone's memory: let go of the oldest clips that were scrolled away
function tidy() {
  let sum = 0;
  for (const c of here.values()) sum += c.size;
  for (const [v, c] of [...here]) {
    if (sum <= KEEP) return;
    if (wanted.has(v)) continue;
    v.classList.remove('live');
    v.removeAttribute('src'); v.load();
    URL.revokeObjectURL(c.url);
    here.delete(v);
    sum -= c.size;
  }
}
function play(v) {
  // if playing isn't allowed (e.g. Low Power Mode) the still simply stays
  const go = () => { if (wanted.has(v)) v.play().catch(() => {}); };
  if (v.hasAttribute('src')) return go();
  // start from the moment of the still (Studio takes it half a second in)
  v.addEventListener('loadedmetadata', () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 3); }, { once: true });
  v.addEventListener('seeked', go, { once: true });
  // step in front of the still only when a picture has really been drawn
  const live = () => { if (here.has(v)) v.classList.add('live'); };
  v.addEventListener('timeupdate', function moving() {
    if (v.paused || v.seeking || v.readyState < 3) return;
    v.removeEventListener('timeupdate', moving);
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(live); else live();
  });
  v.src = here.get(v).url;
  v.load();
}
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

/* ---------- stills: the ones on screen load first, before any clip, and try again if they fail */
let TINY = {};
const pending = new Set(); // stills on their way
const near = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { near.unobserve(e.target); e.target.fetchNow(); }
}, { rootMargin: '100% 0px' }) : null;
function still(img, url) {
  let failed = 0;
  const settle = () => { pending.delete(img); if (!pending.size) next(); };
  img.fetchPriority = 'high';
  img.onload = () => {
    img.classList.add('ready'); settle();
    // once the still has faded in, the soft layer under it is only a burden for the graphics
    setTimeout(() => { const f = img.parentNode; f?.classList.remove('soft'); f?.querySelectorAll('.tiny').forEach((t) => t.remove()); }, 1800);
  };
  img.onerror = () => {
    if (++failed > 4) return settle();
    setTimeout(() => { img.src = `${url}${url.includes('?') ? '&' : '?'}again=${failed}`; }, 700 * failed);
  };
  img.fetchNow = () => { pending.add(img); setTimeout(settle, 8000); img.src = url; };
  if (near) near.observe(img); else img.fetchNow();
}

function frame(m, { observe = true } = {}) {
  const f = document.createElement('div');
  f.className = 'frame';
  // the still is always there; a video plays on top of it. If the video layer ends a hair short of
  // the frame (iPhones), the same picture shows through instead of a line of background
  if (TINY[m.id]) { // a thumbnail of a few pixels that came with the page: never an empty tile
    for (const name of ['tiny under', 'tiny']) {
      const t = new Image();
      t.className = name; t.alt = ''; t.src = TINY[m.id];
      f.append(t);
    }
    f.classList.add('soft');
  }
  const img = new Image();
  img.alt = '';
  if (posterOf(m)) { f.append(img); still(img, posterOf(m)); }
  if (m.type === 'video' && !REDUCED) {
    const v = document.createElement('video');
    v.muted = true; v.loop = true; v.playsInline = true;
    v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
    v.preload = 'none';
    v.dataset.src = src(m.src);
    if (observe && io) io.observe(v);
    f.append(v);
  }
  return f;
}
const playIn = (f, on) => {
  const v = f.querySelector('video');
  if (!v) return;
  want(v, on);
  // a preview someone asked for doesn't queue behind the clips on the page
  if (on && !stills && !here.has(v) && !loading.has(v) && tries(v) < 2) start(v);
};

function cell(m, p, linked = true, opt = {}) {
  const el = document.createElement(linked ? 'a' : 'div');
  el.className = 'cell';
  if (linked) {
    // photo-journal tiles open the journal at that very photo
    el.href = projectUrl(p.slug) + (p.journal ? `#${m.id}` : '');
    el.setAttribute('aria-label', p.title);
  }
  const f = frame(m);
  // crop chosen in Studio (homepage only): show just that part of the shot
  const rect = cropRect(opt, m.ratio || 16 / 9);
  if (rect) for (const media of f.children) applyCrop(media, rect);
  el.append(f);
  if (linked) el.append(h(`<span class="label"><span>${esc(p.title)}</span></span>`));
  // no size = automatic (desktop treats it as M; phones pick full width or half by shape)
  return { el, ratio: croppedRatio(rect, m.ratio || 16 / 9), size: opt.s || '', w: opt.w, br: !!opt.br, pos: opt.pos };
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
        <li><a href="${projectUrl(p.slug)}" data-i="${i}">${esc(p.title)}<small>${esc(kind(p))}</small></a></li>`).join('')}
      </ol>
      <div class="preview"></div>
    </div>`);
  const preview = index.querySelector('.preview');
  const previews = listed(site).map((p) => {
    const m = p.cover ? coverOf(p) : p.media.find((x) => x.type === 'video') || p.media[0];
    if (!m) return null;
    const f = frame(m, { observe: false });
    f.style.aspectRatio = m.ratio;
    f.style.width = `min(100%, calc(var(--pv) * ${m.ratio}))`;
    preview.append(f);
    return f;
  });
  let shown = null;
  const show = (f) => {
    if (shown && shown !== f) { shown.classList.remove('on'); playIn(shown, false); }
    if (f) { f.classList.add('on'); playIn(f, true); }
    shown = f;
  };
  index.querySelectorAll('li a').forEach((a) => a.addEventListener('mouseenter', () => show(previews[+a.dataset.i])));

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
    if (!open && shown) { shown.classList.remove('on'); playIn(shown, false); shown = null; }
    if (open === 'index') show(previews.find(Boolean)); // start with the first project (phones never hover)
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
  const crew = (p.crew || []).filter((c) => c.role || c.name);

  if (first) {
    const hero = h('<section class="hero"></section>');
    const f = frame(first);
    f.style.aspectRatio = first.ratio || 16 / 9;
    // a little smaller than the screen, on the page background, so the title below peeks in
    f.style.width = `min(100%, calc((${CSS.supports('height', '100svh') ? '100svh' : '100vh'} - var(--hero-gap)) * ${first.ratio || 16 / 9}))`;
    hero.append(f);
    main.append(hero);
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
    const btn = h(`<button class="film facade" aria-label="Watch ${esc(p.title)}">
        ${first ? `<img src="${esc(posterOf(first))}" alt="" class="ready">` : ''}
        <span class="play">Watch here</span></button>`);
    btn.onclick = () => btn.replaceWith(h(`<div class="film"><iframe src="${esc(embedUrl(p.film))}" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe></div>`));
    main.append(btn);
  }

  if (rest.length) {
    const w = document.createElement('div');
    w.className = 'wall';
    main.append(w);
    mountWall(w, rest.map((m) => cell(m, p, false)));
  }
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
  mountWall(w, p.media.map((m) => { const c = cell(m, p, false); c.el.id = m.id; return c; }));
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
  doc.dataset.theme = site.settings.theme || 'light';
  TINY = await Promise.race([tiny, new Promise((r) => setTimeout(r, 1200, {}))]);
  MEDIA = (site.settings.mediaBase || '').replace(/\/*$/, '/');
  const app = document.getElementById('app');
  const mainEl = document.createElement('main');
  app.replaceChildren(...chrome(site), mainEl);
  (PAGE === 'project' ? project : home)(site, mainEl);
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
