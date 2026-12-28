// Studio — content editor for the portfolio.
// Edits content/site.json and media in the GitHub repository through the GitHub API.
// Nothing is stored on a server: the access token lives only in this browser (localStorage).
import { allShells, FONTS, V as STUDIO_V } from '../assets/shell.js?v=107';
import { openSlim } from './slim.js?v=107';
import { openTrim } from './trim.js?v=107';
import { packGrid, packCanvas, packMirror, renderGrid, REF, SHAPES, PRESETS, sizePct, croppedRatio, applyCrop, shotRect, shotRatio, tileRect, coverRect, within, outOf } from '../assets/wall.js?v=107';

const CFG_KEY = 'studio.cfg';
const R2_KEY = 'studio.r2'; // video storage keys (Cloudflare R2) — kept only in this browser
const API = 'https://api.github.com';

const S = {
  cfg: load(CFG_KEY) || {},
  offline: false,
  site: null,        // working copy
  baseJson: '',      // last published JSON (for change detection)
  baseSlugs: [],     // slugs at last publish (to remove stale pages)
  files: new Map(),  // path -> { blob, url, uploaded }
  removed: new Set(),// media paths to delete on publish
  sizes: new Map(),  // path -> bytes (or a promise)
  before: new Map(), // clip id -> path of its original, for clips made lighter or shorter before their first publish
  newStill: new Set(), // clips whose still changed: their tiny preview is made again
  tab: 'projects',
  current: null,     // slug being edited
  busy: false,
  homeView: 'desktop',
  homeWall: null,
  homeSel: null,
  drafts: { desktop: [], phone: [] }, // saved homepage layouts (content/drafts.json)
  openDraft: {},       // view → id of the draft it was opened from or saved as
  showHidden: true,    // hidden tiles stay visible (and marked) in the homepage editor
};

/* ---------- helpers ---------- */
function load(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }
function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };
const slugify = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/g, 'l').replace(/Ł/g, 'L')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
const HOME_SEAM = 0; // gap between homepage frames — same as --home-seam in site.css
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
// paths: 'media/…' live in the GitHub repo, 'r2:media/…' in the video storage (Cloudflare R2)
const mediaBase = () => (S.site?.settings.mediaBase || '').replace(/\/*$/, '/');
const mediaUrl = (p) => (!p ? '' : S.files.get(p)?.url || (/^https?:/.test(p) ? p : p.startsWith('r2:') ? mediaBase() + p.slice(3) : '../' + p));
const project = () => S.site.projects.find((p) => p.slug === S.current);
const dirty = () => JSON.stringify(S.site) !== S.baseJson || [...S.files.values()].some((f) => !f.uploaded) || S.removed.size > 0;
const mb = (n) => (n / 1048576).toFixed(1) + ' MB';

function toast(msg, ms = 3200) {
  const t = h(`<div class="toast">${esc(msg)}</div>`);
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}

/* ---------- GitHub API ---------- */
async function gh(path, opts = {}) {
  const { owner, repo } = S.cfg;
  const res = await fetch(`${API}/repos/${owner}/${repo}${path}`, {
    cache: 'no-store', // GitHub lets browsers keep answers for a minute: too old right after a save
    ...opts,
    headers: {
      Authorization: `Bearer ${S.cfg.token}`,
      Accept: opts.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch {}
    const err = new Error(`GitHub: ${msg} (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return opts.raw ? res.text() : res.status === 204 ? null : res.json();
}

const b64 = (blob) => new Promise((ok, bad) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1]);
  r.onerror = bad;
  r.readAsDataURL(blob);
});

async function connect() {
  const info = await fetch(`${API}/repos/${S.cfg.owner}/${S.cfg.repo}`, {
    headers: { Authorization: `Bearer ${S.cfg.token}`, Accept: 'application/vnd.github+json' },
  });
  if (info.status === 404) throw new Error('Repository not found — check the owner/name, or the token has no access to it.');
  if (info.status === 401) throw new Error('The token was rejected. Create a new one and paste it again.');
  const repo = await info.json();
  if (repo.permissions && !repo.permissions.push) throw new Error('This token can read but not write. Give it “Contents: Read and write”.');
  S.cfg.branch = S.cfg.branch || repo.default_branch;
  const [text] = await Promise.all([
    gh(`/contents/content/site.json?ref=${encodeURIComponent(S.cfg.branch)}`, { raw: true }),
    readDrafts().then(({ all }) => { S.drafts = all; }),
  ]);
  return JSON.parse(text);
}

/* ---------- drafts of the homepage layout ----------
   Kept in their own file, so saving one never publishes anything. A draft remembers the tiles of
   one view and which files existed then: whatever came later is marked as new when you open it. */
const tidyDrafts = (d) => ({ desktop: d?.desktop || [], phone: d?.phone || [] });
async function readDrafts() {
  try {
    const f = await gh(`/contents/content/drafts.json?ref=${encodeURIComponent(S.cfg.branch)}`);
    const text = new TextDecoder().decode(Uint8Array.from(atob(f.content.replace(/\s/g, '')), (c) => c.charCodeAt(0)));
    return { sha: f.sha, all: tidyDrafts(JSON.parse(text)) };
  } catch (e) { if (e.status === 404) return { all: tidyDrafts({}) }; throw e; }
}
// change(drafts) is applied to the newest saved file, so drafts from another computer stay
async function saveDrafts(change) {
  if (S.offline) { change(S.drafts); return; }
  const { sha, all } = await readDrafts();
  change(all);
  const content = await b64(new Blob([JSON.stringify(all, null, 1) + '\n']));
  await gh('/contents/content/drafts.json', { method: 'PUT', body: JSON.stringify({ message: 'Save layout draft (Studio)', content, branch: S.cfg.branch, ...(sha ? { sha } : {}) }) });
  S.drafts = all;
}
const mediaIds = (site) => site.projects.flatMap((p) => (p.media || []).map((m) => m.id));
const homeOf = (id) => S.site.projects.find((p) => p.media.some((m) => m.id === id)); // the project a file is in

async function publish() {
  if (S.offline) return toast('Preview mode — connect to GitHub to publish.');
  if (S.busy || !dirty()) return;
  S.busy = true; status('Preparing…');
  try {
    const { branch } = S.cfg;
    const ref = await gh(`/git/ref/heads/${branch}`);
    const head = await gh(`/git/commits/${ref.object.sha}`);
    const tree = [];

    // media still referenced by the site
    const used = new Set();
    for (const p of S.site.projects) for (const m of p.media) { used.add(m.src); if (m.poster) used.add(m.poster); }
    if (S.site.settings.portrait?.src) used.add(S.site.settings.portrait.src);
    const uploads = [...S.files.entries()].filter(([path, f]) => !f.uploaded && used.has(path));
    let i = 0;
    for (const [path, f] of uploads) {
      const label = `Uploading ${++i}/${uploads.length} — ${mb(f.blob.size)}`;
      status(label);
      if (path.startsWith('r2:')) { await r2Put(path.slice(3), f.blob, (x) => status(`${label} · ${Math.round(x * 100)}%`)); continue; }
      const blob = await gh('/git/blobs', { method: 'POST', body: JSON.stringify({ content: await b64(f.blob), encoding: 'base64' }) });
      tree.push({ path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const r2Gone = [];
    for (const path of S.removed) {
      if (used.has(path) || S.files.has(path)) continue;
      if (path.startsWith('r2:')) r2Gone.push(path.slice(3));
      else tree.push({ path, mode: '100644', type: 'blob', sha: null });
    }

    // content + generated pages
    S.site.home = S.site.home.filter((t) => S.site.projects.find((x) => x.slug === t.p)?.media.some((x) => x.id === t.m));
    syncPhone();
    tree.push({ path: 'content/site.json', mode: '100644', type: 'blob', content: JSON.stringify(S.site, null, 2) + '\n' });
    try {
      let old = {};
      try { old = JSON.parse(await gh(`/contents/content/tiny.json?ref=${ref.object.sha}`, { raw: true })); } catch {}
      const file = await tinyFile(old);
      if (file) tree.push({ path: 'content/tiny.json', mode: '100644', type: 'blob', content: file });
    } catch (e) { console.warn('Tiny previews skipped', e); }
    // build the pages with the page template that is in the repository right now, not the copy this
    // Studio tab loaded earlier — otherwise an open, older Studio would roll the site back to old code
    let shells = allShells, liveV = STUDIO_V;
    try {
      const code = await gh(`/contents/assets/shell.js?ref=${ref.object.sha}`, { raw: true });
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const mod = await import(url);
      URL.revokeObjectURL(url);
      if (mod.allShells) { shells = mod.allShells; liveV = mod.V; }
    } catch (e) { console.warn('Using built-in page template', e); }
    for (const [path, html] of Object.entries(shells(S.site))) tree.push({ path, mode: '100644', type: 'blob', content: html });
    const slugs = S.site.projects.map((p) => p.slug);
    for (const s of S.baseSlugs) if (!slugs.includes(s)) tree.push({ path: `work/${s}/index.html`, mode: '100644', type: 'blob', sha: null });

    status('Saving…');
    const newTree = await gh('/git/trees', { method: 'POST', body: JSON.stringify({ base_tree: head.tree.sha, tree }) });
    const commit = await gh('/git/commits', { method: 'POST', body: JSON.stringify({ message: 'Update site content (Studio)', tree: newTree.sha, parents: [head.sha] }) });
    await gh(`/git/refs/heads/${branch}`, { method: 'PATCH', body: JSON.stringify({ sha: commit.sha }) });

    for (const [, f] of uploads) f.uploaded = true;
    for (const [path, f] of S.files) if (!used.has(path)) { URL.revokeObjectURL(f.url); S.files.delete(path); }
    S.removed.clear();
    S.newStill.clear();
    for (const key of r2Gone) r2Delete(key).catch((e) => console.warn('R2 delete', key, e));
    S.baseJson = JSON.stringify(S.site);
    S.baseSlugs = slugs;
    S.busy = false;
    status();
    if (liveV !== STUDIO_V) toast('Published. Studio has been updated since you opened it — reload this page to get the new version.', 9000);
    else toast('Published. The live site updates in about a minute.', 5000);
  } catch (e) {
    S.busy = false; status();
    if (e.status === 409 || e.status === 422) toast('The repository changed in the meantime. Reload Studio and try again.', 7000);
    else toast(e.message, 7000);
    console.error(e);
  }
}

/* ---------- video storage: Cloudflare R2 (S3-compatible) ---------- */
const r2Conf = () => { const c = load(R2_KEY); return c?.account && c.bucket && c.accessKeyId && c.secretAccessKey ? c : null; };
const r2Ready = () => !!(r2Conf() && S.site?.settings.mediaBase);
let awsLib = null;
async function r2Client() {
  const c = r2Conf();
  if (!c) throw new Error('Video storage is not set up — see Settings.');
  awsLib ||= import('https://cdn.jsdelivr.net/npm/aws4fetch@1.0.20/dist/aws4fetch.esm.mjs');
  const { AwsClient } = await awsLib;
  return { c, aws: new AwsClient({ accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, service: 's3', region: 'auto' }) };
}
const r2Url = (c, key) => `https://${c.account}.r2.cloudflarestorage.com/${encodeURIComponent(c.bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;
const r2Type = (key) => ({ mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', txt: 'text/plain' })[key.split('.').pop().toLowerCase()] || 'application/octet-stream';

// PUT with upload progress (XMLHttpRequest), signed with the R2 keys
async function r2Put(key, blob, onProgress) {
  const { c, aws } = await r2Client();
  const type = r2Type(key);
  const req = await aws.sign(r2Url(c, key), { method: 'PUT', headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' } });
  await new Promise((ok, bad) => {
    const x = new XMLHttpRequest();
    x.open('PUT', req.url);
    req.headers.forEach((v, k) => { if (k !== 'host' && k !== 'content-length') x.setRequestHeader(k, v); });
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    x.onload = () => (x.status < 300 ? ok() : bad(new Error(`Video storage refused the upload (${x.status}). Check the keys and bucket name in Settings.`)));
    x.onerror = () => bad(new Error('Video storage could not be reached. Check the CORS policy on the bucket (see the setup guide).'));
    x.send(blob);
  });
}
async function r2Delete(key) {
  const { c, aws } = await r2Client();
  const res = await aws.fetch(r2Url(c, key), { method: 'DELETE' });
  if (!res.ok && res.status !== 404) throw new Error(`R2 delete ${res.status}`);
}
// upload a tiny file, read it back through the public URL, delete it
async function r2Test() {
  const key = `studio-test-${uid()}.txt`;
  try { await r2Put(key, new Blob(['ok'], { type: 'text/plain' })); }
  catch (e) { throw new Error(e.message.includes('CORS') ? 'Could not reach the bucket. Check the Account ID and the CORS policy.' : e.message); }
  let pub;
  try { pub = await fetch(mediaBase() + key, { cache: 'no-store' }); } catch { pub = null; }
  await r2Delete(key).catch(() => {});
  if (!pub || !pub.ok) throw new Error('Upload works, but the public URL does not serve files. Check “Public bucket URL” and that public access is on.');
}

/* ---------- media processing ---------- */
async function canvasBlob(canvas) {
  const webp = await new Promise((r) => canvas.toBlob(r, 'image/webp', 0.86));
  if (webp && webp.type === 'image/webp') return { blob: webp, ext: 'webp' };
  return { blob: await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.88)), ext: 'jpg' };
}

function drawScaled(source, w, h, max) {
  const k = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c;
}

// iPhone photos (HEIC/HEIF): Safari reads them natively; other browsers get a decoder, loaded only when needed
const isHeic = (f) => /image\/hei[cf]/i.test(f.type) || /\.hei[cf]$/i.test(f.name);
const isImage = (f) => f.type.startsWith('image/') || isHeic(f);
let heicLib = null;
const loadHeic = () => heicLib ||= new Promise((ok, bad) => {
  const s = document.createElement('script');
  s.src = 'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js';
  s.onload = () => ok(window.heic2any);
  s.onerror = () => { heicLib = null; bad(new Error('Could not load the HEIC reader. Check your connection, or export the photo as JPEG.')); };
  document.head.append(s);
});
async function bitmapOf(file) {
  try { return await createImageBitmap(file); } catch (e) {
    if (!isHeic(file)) throw new Error(`This browser can't read “${file.name}”. Export it as JPEG or PNG.`);
  }
  const heic2any = await loadHeic();
  let out = await heic2any({ blob: file, toType: 'image/jpeg', quality: 0.95 });
  if (Array.isArray(out)) out = out[0];
  return createImageBitmap(out);
}

async function processImage(file) {
  const bmp = await bitmapOf(file);
  const out = await canvasBlob(drawScaled(bmp, bmp.width, bmp.height, 2400));
  return { ...out, ratio: bmp.width / bmp.height };
}

function processVideo(file) {
  return new Promise((ok, bad) => {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.src = URL.createObjectURL(file);
    v.onerror = () => bad(new Error(`This browser can't read “${file.name}”. Export it as MP4 (H.264).`));
    v.onloadedmetadata = () => { v.currentTime = Math.min(0.5, (v.duration || 1) / 3); };
    v.onseeked = async () => {
      const poster = await canvasBlob(drawScaled(v, v.videoWidth, v.videoHeight, 1920));
      URL.revokeObjectURL(v.src);
      ok({ ratio: v.videoWidth / v.videoHeight, poster, duration: v.duration });
    };
  });
}

function addFile(path, blob) {
  const url = URL.createObjectURL(blob);
  S.files.set(path, { blob, url, uploaded: false });
  return path;
}

async function addMedia(p, fileList) {
  const files = [...fileList];
  let heavy = 0;
  for (const [n, file] of files.entries()) {
    status(`Processing ${n + 1}/${files.length}…`);
    const base = `media/${p.slug}/${uid()}-${slugify(file.name.replace(/\.[^.]+$/, '')).slice(0, 40)}`;
    try {
      if (isImage(file)) {
        const img = await processImage(file);
        const id = uid();
        p.media.push({ id, type: 'image', src: addFile(`${base}.${img.ext}`, img.blob), ratio: +img.ratio.toFixed(4) });
        if (p.journal) { S.site.home.push({ p: p.slug, m: id }); S.site.homePhone?.push({ p: p.slug, m: id }); }
      } else if (file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(file.name)) {
        const big = r2Ready();
        const max = big ? 2048 : 95;
        if (file.size > max * 1048576) {
          toast(big ? `“${file.name}” is ${mb(file.size)} — the limit is 2 GB.`
            : `“${file.name}” is ${mb(file.size)} — the limit is 95 MB. Connect video storage in Settings to upload bigger files.`, 8000);
          continue;
        }
        const vid = await processVideo(file);
        const ext = (file.name.match(/\.([a-z0-9]+)$/i)?.[1] || 'mp4').toLowerCase();
        p.media.push({
          id: uid(), type: 'video',
          src: addFile(`${big ? 'r2:' : ''}${base}.${ext}`, file),
          poster: addFile(`${base}-poster.${vid.poster.ext}`, vid.poster.blob),
          ratio: +vid.ratio.toFixed(4),
        });
        if (file.size > HEAVY) heavy++;
      } else toast(`Skipped “${file.name}” — not an image or video.`);
    } catch (e) { toast(e.message, 6000); console.error(e); }
  }
  status();
  render();
  if (heavy) toast(`${heavy === 1 ? 'This clip is' : `${heavy} clips are`} heavy and would load slowly. “Make lighter” under a clip shrinks it — compare before you publish.`, 9000);
}

function forgetMedia(m) {
  const first = S.before.get(m.id); // the original of a lighter version goes too
  S.before.delete(m.id);
  for (const path of new Set([m.src, m.poster, m.orig, first].filter(Boolean))) {
    const f = S.files.get(path);
    if (f && !f.uploaded) { URL.revokeObjectURL(f.url); S.files.delete(path); } else S.removed.add(path);
  }
}

/* ---------- tiny previews: a few pixels of every shot, sent along with the page ---------- */
async function tinyOf(m) {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.src = mediaUrl(m.type === 'video' ? m.poster : m.src);
  await img.decode();
  const c = document.createElement('canvas');
  c.width = 64; c.height = Math.max(1, Math.round((64 * img.naturalHeight) / img.naturalWidth));
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, 0, 0, c.width, c.height);
  const webp = c.toDataURL('image/webp', 0.5);
  return webp.startsWith('data:image/webp') ? slimWebp(webp) : c.toDataURL('image/jpeg', 0.5);
}
// browsers wrap a small WebP in a colour profile bigger than the picture itself: keep the picture
function slimWebp(url) {
  const b = Uint8Array.from(atob(url.split(',')[1]), (ch) => ch.charCodeAt(0)), v = new DataView(b.buffer);
  for (let i = 12; i + 8 <= b.length;) {
    const id = String.fromCharCode(...b.subarray(i, i + 4)), n = v.getUint32(i + 4, true), end = i + 8 + n + (n & 1);
    if (id === 'VP8 ') {
      const out = new Uint8Array(12 + end - i);
      out.set(b.subarray(0, 12)); out.set(b.subarray(i, end), 12);
      new DataView(out.buffer).setUint32(4, out.length - 8, true);
      return `data:image/webp;base64,${btoa(String.fromCharCode(...out))}`;
    }
    i = end;
  }
  return url;
}
// adds what is missing, drops what is gone; returns the new file, or null when nothing changed
async function tinyFile(old) {
  const all = S.site.projects.flatMap((p) => p.media), next = {};
  for (const m of all) {
    try { next[m.id] = (!S.newStill.has(m.id) && old[m.id]) || await tinyOf(m); } catch (e) { console.warn('No tiny preview for', m.id, e); }
  }
  return JSON.stringify(next) === JSON.stringify(old) ? null : JSON.stringify(next, null, 0).replaceAll('","', '",\n"') + '\n';
}

/* ---------- lighter clips ---------- */
const HEAVY = 10 * 1048576;
function sizeOf(path) {
  const f = S.files.get(path);
  if (f) return Promise.resolve(f.blob.size);
  if (!S.sizes.has(path)) S.sizes.set(path, fetch(mediaUrl(path), { method: 'HEAD' }).then((r) => (r.ok ? Number(r.headers.get('content-length')) || 0 : 0), () => 0));
  return S.sizes.get(path);
}
function fetchBlob(path) {
  const f = S.files.get(path);
  return (onProgress, job) => (f ? Promise.resolve(f.blob) : new Promise((ok, bad) => {
    const x = new XMLHttpRequest();
    x.open('GET', mediaUrl(path));
    x.responseType = 'blob';
    x.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    x.onload = () => (x.status < 300 && x.response?.size ? ok(x.response) : bad(new Error(`The original could not be downloaded (${x.status}).`)));
    x.onerror = () => bad(new Error('The original could not be downloaded. Check your internet connection.'));
    job.cancel = () => x.abort();
    x.send();
  }));
}
// the file a clip had before it was made lighter (its own file, if it never was)
const originalOf = (m) => m.orig || (S.files.has(S.before.get(m.id)) && S.before.get(m.id)) || m.src;
function dropVersion(path) {
  const f = S.files.get(path);
  if (f) { URL.revokeObjectURL(f.url); S.files.delete(path); }
  if (!f || f.uploaded) S.removed.add(path); // already in the storage: goes with the next publish
}
const isMade = (m) => originalOf(m) !== m.src;       // lighter, shorter or both
const lightOf = (m) => (isMade(m) ? m.light : undefined);
const trimOf = (m) => (isMade(m) ? m.trim : undefined);
const nameOf = (path) => path.split('/').pop().replace(/^[a-z0-9]+-/, '').replace(/\.[^.]+$/, '');
// Puts a file made from the original in place of the clip; without a blob the original comes back.
// The original stays in the storage, so this can always be taken back.
function useVersion(p, m, blob, { light, trim }) {
  const orig = originalOf(m), made = isMade(m);
  if (made) dropVersion(m.src);
  if (blob) {
    if (!made) { if (S.files.has(orig) && !S.files.get(orig).uploaded) S.before.set(m.id, orig); else m.orig = orig; }
    const name = nameOf(orig).replace(/-(light|short)$/, '').slice(0, 40);
    m.src = addFile(`${orig.startsWith('r2:') ? 'r2:' : ''}media/${p.slug}/${uid()}-${name}-${light ? 'light' : 'short'}.mp4`, blob);
  } else { m.src = orig; delete m.orig; S.before.delete(m.id); }
  if (light) m.light = light; else delete m.light;
  if (trim) m.trim = trim; else delete m.trim;
}
const again = () => { const y = scrollY; render(); scrollTo(0, y); };
function makeLighter(p, m) {
  const orig = originalOf(m), trim = trimOf(m), light = lightOf(m);
  openSlim({
    title: `${p.title} — ${nameOf(orig)}`, poster: mediaUrl(m.poster), ratio: m.ratio, size: sizeOf(orig), fetchBlob: fetchBlob(orig), inUse: !!light,
    setting: light, trim,
    onUse: (blob, setting) => {
      useVersion(p, m, blob, { light: setting, trim });
      again();
      toast('The lighter version is in place. Publish to put it on the site.', 5000);
    },
    onRestore: (blob) => {
      useVersion(p, m, blob, { trim });
      again();
      toast('Back to the original quality.', 4000);
    },
  });
}
function shorten(p, m) {
  const orig = originalOf(m), light = lightOf(m), f = S.files.get(orig);
  openTrim({
    title: `${p.title} — ${nameOf(orig)}`, poster: mediaUrl(m.poster), ratio: m.ratio, fetchBlob: fetchBlob(orig),
    trim: trimOf(m), setting: light, fresh: !!f && !f.uploaded,
    onUse: async (blob, trim, original) => {
      // the still is always taken from the clip as it will play, so the clip starts right from it
      const { poster } = await processVideo(blob || original);
      const old = m.poster;
      useVersion(p, m, blob, { light, trim });
      m.poster = addFile(`media/${p.slug}/${uid()}-${nameOf(orig).slice(0, 40)}-poster.${poster.ext}`, poster.blob);
      if (old) dropVersion(old);
      S.newStill.add(m.id);
      again();
      toast(trim ? 'The clip is shorter. Publish to put it on the site.' : 'The clip has its whole length again. Publish to put it on the site.', 5000);
    },
  });
}

/* ---------- cropping ---------- */
const cropParts = (img) => `${img}
        <div class="win">${['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map((k) => `<i data-h="${k}" class="hd ${k}"></i>`).join('')}</div>`;
const shapeButtons = (ratio) => SHAPES.map(([key, l]) => `<button data-r="${key}"><i style="aspect-ratio:${key || ratio}"></i>${key ? l : 'Whole frame'}</button>`).join('');

// crop editor: the whole picture with the part that is shown. Drag the edges or corners to crop
// freely, drag inside to move the crop, double-click for the whole frame again.
// onChange gets [x, y, w, h] in fractions of the picture, or null for the whole frame.
function cropEditor(root, { ratio: mr, rect, onChange, onDone = () => {} }) {
  const box = $('.frameedit', root), win = $('.win', box), hint = $('.fehint', root), label = $('[data-cropval]', root);
  const MIN = 0.08, clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const isFull = (r) => r[0] < 0.002 && r[1] < 0.002 && r[2] > 0.998 && r[3] > 0.998;
  const place = () => {
    win.style.cssText = `left:${rect[0] * 100}%;top:${rect[1] * 100}%;width:${rect[2] * 100}%;height:${rect[3] * 100}%`;
    const full = isFull(rect);
    box.classList.toggle('full', full);
    const r = croppedRatio(full ? null : rect, mr);
    label.textContent = full ? 'whole frame' : `${r >= 1 ? r.toFixed(2) + ' : 1' : '1 : ' + (1 / r).toFixed(2)}`;
    root.querySelectorAll('[data-r]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.r ? !full && Math.abs(+b.dataset.r - r) / r < 0.015 : full));
  };
  const commit = (r) => { rect = r; place(); onChange(isFull(r) ? null : r); };
  place();
  hint.textContent = 'Drag the edges or corners to crop, drag inside to move it. Double-click shows the whole frame.';
  box.onpointerdown = (ev) => {
    if (ev.button) return;
    ev.preventDefault();
    try { box.setPointerCapture(ev.pointerId); } catch {}
    const b = box.getBoundingClientRect();
    const h = ev.target.dataset?.h || (ev.target === win ? 'move' : 'jump');
    const [x0, y0, w0, h0] = rect, px0 = ev.clientX, py0 = ev.clientY;
    box.classList.add('moving');
    const onMove = (e) => {
      const dx = (e.clientX - px0) / b.width, dy = (e.clientY - py0) / b.height;
      let [x, y, w, hh] = [x0, y0, w0, h0];
      if (h === 'move' || h === 'jump') {
        const cx = h === 'jump' ? (e.clientX - b.left) / b.width - w / 2 : x0 + dx;
        const cy = h === 'jump' ? (e.clientY - b.top) / b.height - hh / 2 : y0 + dy;
        x = clamp(cx, 0, 1 - w); y = clamp(cy, 0, 1 - hh);
      } else {
        if (h.includes('e')) w = clamp(w0 + dx, MIN, 1 - x0);
        if (h.includes('w')) { x = clamp(x0 + dx, 0, x0 + w0 - MIN); w = x0 + w0 - x; }
        if (h.includes('s')) hh = clamp(h0 + dy, MIN, 1 - y0);
        if (h.includes('n')) { y = clamp(y0 + dy, 0, y0 + h0 - MIN); hh = y0 + h0 - y; }
      }
      commit([x, y, w, hh]);
    };
    if (h === 'jump') onMove(ev);
    box.onpointermove = onMove;
    box.onpointerup = box.onpointercancel = () => { box.onpointermove = null; box.classList.remove('moving'); onDone(); };
  };
  box.ondblclick = () => { commit([0, 0, 1, 1]); onDone(); };
  // quick shapes: the largest crop of that shape around the current centre
  root.querySelectorAll('[data-r]').forEach((btn) => (btn.onclick = () => {
    const R = +btn.dataset.r;
    if (!R) { commit([0, 0, 1, 1]); onDone(); return; }
    const f = R / mr; // crop width / crop height, in fractions of the picture
    const w = f < 1 ? f : 1, hh = f < 1 ? 1 : 1 / f;
    commit([clamp(rect[0] + rect[2] / 2 - w / 2, 0, 1 - w), clamp(rect[1] + rect[3] / 2 - hh / 2, 0, 1 - hh), w, hh]); onDone();
  }));
}

// crop of a shot in its project: holds everywhere on the site
function openCrop(p, m) {
  const ratio = m.ratio || 16 / 9, clip = m.type === 'video';
  let rect = shotRect(m);
  const el = h(`
    <dialog class="slim cropper" aria-label="Crop the shot">
      <header><h2>Crop</h2><span class="mute">${esc(p.title)}</span><span class="val" data-cropval></span><button class="btn quiet" data-close aria-label="Close">×</button></header>
      <div class="frameedit" style="aspect-ratio:${ratio};width:min(100%, calc(56vh * ${ratio}))">
        ${cropParts(`<img src="${esc(mediaUrl(clip ? m.poster : m.src))}" alt="" draggable="false">${clip ? '<video muted loop playsinline preload="none" hidden></video>' : ''}`)}</div>
      <p class="hint fehint"></p>
      <div class="shapes">${shapeButtons(ratio)}</div>
      <p class="hint">This crop holds everywhere: on the project page, enlarged, in the Projects list and on the homepage. The file itself is not cut, so you can change this at any time. A crop made in the Homepage tab stays there only.</p>
      <footer>${clip ? '<button class="btn" data-play>Play the clip</button>' : ''}<span class="spacer"></span><button class="btn" data-close>Cancel</button><button class="btn primary" data-use>Use this crop</button></footer>
    </dialog>`);
  cropEditor(el, { ratio, rect: rect || [0, 0, 1, 1], onChange: (r) => { rect = r; } });
  const v = $('video', el), play = $('[data-play]', el);
  if (play) play.onclick = async () => { // to see whether the crop holds for the whole movement
    if (!v.paused) { v.pause(); play.textContent = 'Play the clip'; return; }
    v.src ||= mediaUrl(m.src);
    play.textContent = 'Pause';
    try { await v.play(); v.hidden = false; } catch { if (el.isConnected && v.error) { play.textContent = 'Play the clip'; toast('The clip could not be played.'); } }
  };
  const close = () => { if (v) { v.pause(); v.removeAttribute('src'); v.load(); } el.close(); el.remove(); };
  el.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  el.querySelectorAll('[data-close]').forEach((b) => (b.onclick = close));
  $('[data-use]', el).onclick = () => {
    const was = JSON.stringify(m.crop);
    if (rect) m.crop = rect.map((x) => +x.toFixed(4)); else delete m.crop;
    close();
    if (JSON.stringify(m.crop) === was) return;
    const y = scrollY;
    render(); scrollTo(0, y);
    toast(m.crop ? 'Cropped. Publish to put it on the site.' : 'Back to the whole frame. Publish to put it on the site.', 4000);
  };
  document.body.append(el);
  el.showModal();
}

/* ---------- UI ---------- */
function status(text) {
  const el = $('.status');
  if (!el) return;
  const btn = $('[data-publish]');
  if (text) { el.textContent = text; el.className = 'status'; if (btn) btn.disabled = true; return; }
  const d = dirty();
  el.textContent = S.offline ? 'Preview mode — not connected' : d ? 'Unpublished changes' : 'Everything is published';
  el.className = 'status ' + (S.offline ? '' : d ? 'warn' : 'ok');
  if (btn) btn.disabled = S.offline || !d || S.busy;
}

function move(arr, i, d) { const j = i + d; if (j < 0 || j >= arr.length) return; [arr[i], arr[j]] = [arr[j], arr[i]]; }
const updown = (i, n) => `<span class="updown"><button data-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">↑</button><button data-down="${i}" ${i === n - 1 ? 'disabled' : ''} aria-label="Move down">↓</button></span>`;

function render() {
  if (S.homeWall) { S.homeWall.stop(); S.homeWall = null; }
  const app = $('#app');
  app.replaceChildren(h(`
    <div>
      <header class="top">
        <b>Studio</b>
        <nav class="tabs" role="tablist">
          ${[['projects', 'Projects'], ['home', 'Homepage'], ['settings', 'Settings']].map(([k, l]) =>
            `<button role="tab" data-tab="${k}" aria-selected="${S.tab === k}">${l}</button>`).join('')}
        </nav>
        <span class="spacer"></span>
        <span class="status"></span>
        <a class="btn quiet" href="../" target="_blank">View site ↗</a>
        <button class="btn primary" data-publish>Publish</button>
      </header>
      <div class="wrap"></div>
    </div>`));
  app.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => { S.tab = b.dataset.tab; render(); }));
  $('[data-publish]').onclick = publish;
  const wrap = $('.wrap');
  ({ projects: viewProjects, home: viewHome, settings: viewSettings })[S.tab](wrap);
  status();
}

/* bind inputs with data-k="path.to.field" to an object without re-rendering */
function bind(root, obj, after) {
  root.querySelectorAll('[data-k]').forEach((el) => {
    const k = el.dataset.k;
    el.value = obj[k] ?? '';
    el.addEventListener('input', () => {
      obj[k] = el.type === 'number' ? (el.value === '' ? '' : +el.value) : el.value;
      after?.(k, el);
      status();
    });
  });
}

function viewProjects(wrap) {
  const ps = S.site.projects;
  if (!S.current || !project()) S.current = ps[0]?.slug || null;
  const el = h(`
    <div class="split">
      <div>
        <ul class="list">${ps.map((p, i) => `
          <li class="${p.hidden ? 'is-hidden' : ''}"><button class="pick" data-pick="${esc(p.slug)}" aria-current="${p.slug === S.current}">${esc(p.title || 'Untitled')}<small>${esc(p.year)}</small>${p.hidden ? '<em>hidden</em>' : ''}</button>${updown(i, ps.length)}</li>`).join('')}
        </ul>
        <p><button class="btn" data-add>+ New project</button>${ps.some((p) => p.journal) ? '' : ' <button class="btn quiet" data-journal>+ Photo journal</button>'}</p>
        <p class="hint">The order here is the order of the index on the site.</p>
      </div>
      <div class="editor"></div>
    </div>`);
  el.querySelectorAll('[data-pick]').forEach((b) => (b.onclick = () => { S.current = b.dataset.pick; render(); }));
  el.querySelectorAll('[data-up]').forEach((b) => (b.onclick = () => { move(ps, +b.dataset.up, -1); render(); }));
  el.querySelectorAll('[data-down]').forEach((b) => (b.onclick = () => { move(ps, +b.dataset.down, 1); render(); }));
  $('[data-add]', el).onclick = () => {
    let slug = 'new-project', n = 2;
    while (ps.some((p) => p.slug === slug)) slug = `new-project-${n++}`;
    ps.unshift({ slug, title: 'New project', type: 'Short film', year: new Date().getFullYear(), crew: [{ role: 'Director', name: '' }, { role: 'Director of photography', name: S.site.settings.name }], description: '', festivals: [], film: '', media: [] });
    S.current = slug;
    render();
  };
  const jb = $('[data-journal]', el);
  if (jb) jb.onclick = () => {
    let slug = 'photo-journal', n = 2;
    while (ps.some((p) => p.slug === slug)) slug = `photo-journal-${n++}`;
    ps.push({ slug, journal: true, title: 'Photo journal', type: 'Photographs', year: '', crew: [], description: '', festivals: [], film: '', media: [] });
    S.current = slug;
    render();
  };
  wrap.append(el);
  if (S.current) editor($('.editor', el), project());
  else $('.editor', el).append(h('<p class="empty">No projects yet.</p>'));
}

function editor(box, p) {
  const el = h(`
    <div class="form">
      <h2>${esc(p.title || 'Untitled')}</h2>
      <label class="hidecheck ${p.hidden ? 'on' : ''}"><input type="checkbox" data-hide ${p.hidden ? 'checked' : ''}>
        <span><b>Hidden</b> — not shown on the site<small>Leaves the homepage and the Projects list. Nothing is deleted: untick to bring it back. The page still opens for anyone who has its direct link.</small></span></label>
      ${p.journal ? `<p class="hint">Photos that belong to no film. Tick “Homepage” to weave a photo into the homepage — clicking it there opens this journal at that photo.</p>
      <label><span>Title</span><input data-k="title"></label>` : `<div class="row">
        <label><span>Title</span><input data-k="title"></label>
        <label><span>Type (small print on the page)</span><input data-k="type" list="types"></label>
        <label><span>Year</span><input data-k="year" type="number" min="1950" max="2100"></label>
      </div>
      `}
      <datalist id="types">${['Short film', 'Feature film', 'Documentary', 'Music video', 'Commercial', 'Fashion film'].map((t) => `<option value="${t}">`).join('')}</datalist>
      <label><span>Address of the page</span><input data-slug value="${esc(p.slug)}"><p class="hint">yoursite.com/work/<b>${esc(p.slug)}</b>/ — changes when you leave the field.</p></label>

      <label><span>Description (optional)</span><textarea data-k="description" rows="4"></textarea></label>
      ${p.journal ? '' : `<div>
        <h3>Crew</h3>
        <div class="crew">${p.crew.map((c, i) => `
          <div class="line"><input data-crew="${i}" data-f="role" value="${esc(c.role)}" placeholder="Role"><input data-crew="${i}" data-f="name" value="${esc(c.name)}" placeholder="Name"><button class="btn quiet" data-rmcrew="${i}" aria-label="Remove">×</button></div>`).join('')}
        </div>
        <p><button class="btn quiet" data-addcrew>+ Add person</button></p>
      </div>

      <label><span>Festivals &amp; awards — one per line (optional)</span><textarea data-fest rows="4">${esc((p.festivals || []).join('\n'))}</textarea></label>
      <label><span>Full film or trailer — Vimeo or YouTube link (optional)</span><input data-k="film" placeholder="https://vimeo.com/123456789"><p class="hint" data-filmhint></p></label>
      `}

      <div>
        <h3>${p.journal ? 'Photos — Cover is the one shown in the Projects list' : 'Shots &amp; stills — the one marked Cover opens the project page'}</h3>
        <div class="media">
          ${p.media.map((m, i) => mediaCard(p, m, i)).join('')}
          <label class="drop"><input type="file" accept="image/*,.heic,.heif,video/mp4,video/webm,video/quicktime" multiple hidden>Add photos or clips<br>click or drop files</label>
        </div>
        <p class="hint"><span data-total></span>Clips: MP4 (H.264), 5–10 s. Light clips (under 10 MB) start much sooner, especially on phones — use “Make lighter” to shrink one and compare it with the original. Photos are resized automatically. “Hide” takes a file off the whole site but keeps it here; × deletes it.</p>
      </div>

      <p><button class="btn danger" data-del>Delete project</button></p>
    </div>`);

  bind(el, p, (k) => { if (k === 'title') { $('h2', el).textContent = p.title || 'Untitled'; const b = $(`[data-pick="${CSS.escape(p.slug)}"]`); if (b) b.firstChild.textContent = p.title || 'Untitled'; } });

  const film = $('[data-k=film]', el);
  if (film) {
    const check = () => {
      const v = film.value.trim(), hint = $('[data-filmhint]', el);
      const plays = /vimeo\.com\/(?:video\/)?\d+/i.test(v) || /(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/))[\w-]{11}/i.test(v);
      hint.textContent = !v ? '' : plays ? 'Plays right on the page.'
        : /vimeo\.com/i.test(v) ? 'This short Vimeo address has no film number, so it will open in a new tab. To play on the page, open the film on Vimeo and copy the address from the browser bar: vimeo.com/123456789.'
          : 'This site can’t play inside your page, so “Watch here” will open it in a new tab.';
    };
    film.addEventListener('input', check); check();
  }

  $('[data-hide]', el).onchange = (e) => { if (e.target.checked) p.hidden = true; else delete p.hidden; render(); };

  const slugIn = $('[data-slug]', el);
  slugIn.onchange = () => {
    const next = slugify(slugIn.value);
    if (next === p.slug) return (slugIn.value = p.slug);
    if (S.site.projects.some((x) => x.slug === next)) { toast('Another project already uses this address.'); slugIn.value = p.slug; return; }
    [...S.site.home, ...(S.site.homePhone || [])].forEach((t) => { if (t.p === p.slug) t.p = next; });
    p.slug = next; S.current = next; render();
  };

  el.querySelectorAll('[data-crew]').forEach((inp) => inp.addEventListener('input', () => { p.crew[+inp.dataset.crew][inp.dataset.f] = inp.value; status(); }));
  el.querySelectorAll('[data-rmcrew]').forEach((b) => (b.onclick = () => { p.crew.splice(+b.dataset.rmcrew, 1); render(); }));
  if (!p.journal) $('[data-addcrew]', el).onclick = () => { p.crew.push({ role: '', name: '' }); render(); };
  $('[data-fest]', el)?.addEventListener('input', (e) => { p.festivals = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean); status(); });

  el.querySelectorAll('[data-mleft],[data-mright]').forEach((b) => (b.onclick = () => { move(p.media, +(b.dataset.mleft ?? b.dataset.mright), b.dataset.mleft != null ? -1 : 1); render(); }));
  el.querySelectorAll('[data-mrm]').forEach((b) => (b.onclick = () => {
    const m = p.media[+b.dataset.mrm];
    if (!confirm(`Delete this file for good? It can’t be brought back after you publish.${m.hidden ? '' : ' To only take it off the site, use “Hide”.'}`)) return;
    p.media.splice(+b.dataset.mrm, 1);
    if (p.cover === m.id) delete p.cover;
    S.site.home = S.site.home.filter((t) => !(t.p === p.slug && t.m === m.id));
    forgetMedia(m); render();
  }));
  el.querySelectorAll('[data-mhide]').forEach((b) => (b.onclick = () => {
    const m = p.media.find((x) => x.id === b.dataset.mhide);
    if (!m) return;
    if (m.hidden) delete m.hidden; else m.hidden = true;
    again();
    toast(m.hidden ? 'Hidden. It leaves the whole site when you publish, and stays here.' : 'Shown again, in its old places. Publish to put it on the site.', 4000);
  }));
  // the cards show each shot as it is cropped
  el.querySelectorAll('.thumb[data-of]').forEach((th) => {
    const m = p.media.find((x) => x.id === th.dataset.of);
    if (shotRect(m)) applyCrop(th.firstElementChild, coverRect(shotRect(m), m.ratio || 16 / 9, 1.6));
  });
  el.querySelectorAll('[data-crop]').forEach((b) => (b.onclick = () => { const m = p.media.find((x) => x.id === b.dataset.crop); if (m) openCrop(p, m); }));
  el.querySelectorAll('[data-shorten]').forEach((b) => (b.onclick = () => { const m = p.media.find((x) => x.id === b.dataset.shorten); if (m) shorten(p, m); }));
  el.querySelectorAll('[data-lighter]').forEach((b) => (b.onclick = () => { const m = p.media.find((x) => x.id === b.dataset.lighter); if (m) makeLighter(p, m); }));
  Promise.all([...el.querySelectorAll('[data-weight]')].map(async (w) => {
    const n = await sizeOf(w.dataset.weight);
    w.textContent = n ? mb(n) : 'size unknown';
    w.classList.toggle('heavy', n > HEAVY);
    return n;
  })).then((all) => { const sum = all.reduce((a, n) => a + n, 0); if (sum) $('[data-total]', el).textContent = `All clips of this project: ${mb(sum)}. `; });
  el.querySelectorAll('[data-cover]').forEach((c) => (c.onchange = () => { if (c.checked) { p.cover = c.dataset.cover; render(); } }));
  el.querySelectorAll('[data-onhome]').forEach((c) => (c.onchange = () => {
    const id = c.dataset.onhome;
    if (c.checked) { S.site.home.push({ p: p.slug, m: id }); S.site.homePhone?.push({ p: p.slug, m: id }); }
    else {
      const rest = (t) => !(t.p === p.slug && t.m === id);
      S.site.home = S.site.home.filter(rest);
      if (S.site.homePhone) S.site.homePhone = S.site.homePhone.filter(rest);
    }
    status();
  }));

  const drop = $('.drop', el), input = $('input[type=file]', drop);
  input.onchange = () => addMedia(p, input.files);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); addMedia(p, e.dataTransfer.files); };

  $('[data-del]', el).onclick = () => {
    if (!confirm(`Delete “${p.title}” with all its shots? (It disappears from the site when you publish.)`)) return;
    p.media.forEach(forgetMedia);
    S.site.home = S.site.home.filter((t) => t.p !== p.slug);
    S.site.projects = S.site.projects.filter((x) => x !== p);
    S.current = null; render();
  };
  box.append(el);
}

// what the site leaves out of the homepage: hidden projects and hidden files (their tiles keep their place)
const offSite = (t) => { const p = S.site.projects.find((x) => x.slug === t.p); return !!(p?.hidden || p?.media.find((x) => x.id === t.m)?.hidden); };

function mediaCard(p, m, i) {
  const onHome = [...S.site.home, ...(S.site.homePhone || [])].some((t) => t.p === p.slug && t.m === m.id);
  const isNew = S.files.has(m.src) && !S.files.get(m.src).uploaded;
  const shown = p.media.filter((x) => !x.hidden);
  const isCover = (shown.find((x) => x.id === p.cover) || shown[0]) === m;
  const thumb = m.type === 'video'
    ? `<video src="${esc(mediaUrl(m.src))}" poster="${esc(mediaUrl(m.poster))}" muted loop playsinline preload="none" onmouseenter="this.play()" onmouseleave="this.pause()"></video>`
    : `<img src="${esc(mediaUrl(m.src))}" alt="" loading="lazy">`;
  return `
    <div class="m ${m.hidden ? 'is-hidden' : ''}">
      <div class="thumb" data-of="${esc(m.id)}">${thumb}<span class="badge">${isCover ? 'Cover · ' : ''}${m.type === 'video' ? 'Clip' : 'Still'}${m.hidden ? ' · Hidden' : ''}</span>${isNew ? '<span class="badge new">new</span>' : ''}</div>
      <div class="bar">
        <span class="opts">
        <label><input type="checkbox" data-onhome="${esc(m.id)}" ${onHome ? 'checked' : ''} ${m.hidden ? 'disabled' : ''}> Homepage</label>
        <label title="This shot opens the project page and stands for it in the Projects list"><input type="radio" name="cover-${esc(p.slug)}" data-cover="${esc(m.id)}" ${isCover ? 'checked' : ''} ${m.hidden ? 'disabled' : ''}> Cover</label>
        </span><span class="acts">
        <button class="btn quiet" data-mhide="${esc(m.id)}" title="${m.hidden ? 'Put it back on the site, in the same places' : 'Take it off the whole site but keep it here'}">${m.hidden ? 'Show' : 'Hide'}</button>
        <button class="btn quiet" data-crop="${esc(m.id)}" title="Crop this shot everywhere on the site">${m.crop ? 'Cropped' : 'Crop'}</button>
        <button class="btn quiet" data-mleft="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move earlier">←</button>
        <button class="btn quiet" data-mright="${i}" ${i === p.media.length - 1 ? 'disabled' : ''} aria-label="Move later">→</button>
        <button class="btn quiet" data-mrm="${i}" aria-label="Remove">×</button></span>
      </div>
      ${m.type === 'video' ? `<div class="lighter"><span class="weight" data-weight="${esc(m.src)}">…</span><button class="btn quiet" data-shorten="${esc(m.id)}" title="Keep only a part of this clip">${trimOf(m) ? 'Shortened' : 'Shorten'}</button><button class="btn quiet" data-lighter="${esc(m.id)}">${lightOf(m) ? 'Lighter' : 'Make lighter'}</button></div>` : ''}
    </div>`;
}

// the phone has its own list; it only lets go of files that no longer exist
function syncPhone() {
  if (!S.site.homePhone) return;
  S.site.homePhone = S.site.homePhone.filter((t) => S.site.projects.find((x) => x.slug === t.p)?.media.some((x) => x.id === t.m));
}

// next frame, or a short timer if frames are paused (background tab)
const soon = (fn) => { let done = false; const run = () => { if (!done) { done = true; fn(); } }; requestAnimationFrame(run); setTimeout(run, 40); };

function viewHome(wrap) {
  wrap.classList.add('wide');
  const home = S.site.home = S.site.home.filter((t) => S.site.projects.find((x) => x.slug === t.p)?.media.some((x) => x.id === t.m));
  syncPhone();
  const st = S.site.settings;
  const phone = S.homeView === 'phone';
  const own = !!S.site.homePhone;
  // what this view edits: the desktop list, the phone's own list, or (phone without its own list) a read-only copy
  const list = phone && own ? S.site.homePhone : home;
  const editable = !phone || own;
  const view = phone ? 'phone' : 'desktop';
  const draft = S.drafts[view].find((d) => d.id === S.openDraft[view]);
  const known = new Set(draft ? draft.known : mediaIds(JSON.parse(S.baseJson))); // files this layout was made with
  const isNew = (t) => !known.has(t.m);
  const seen = (t) => S.showHidden || !offSite(t);
  const hiddenTiles = list.filter(offSite).length, newTiles = list.filter((t) => isNew(t) && !offSite(t)).length;
  const sized = true; // a phone without its own layout mirrors the desktop one, sizes and all
  const el = h(`
    <div>
      <h2>Homepage</h2>
      <p class="hint" style="margin-bottom:18px">A smaller copy of your front page, in its real proportions. Drag tiles to reorder them. Click a tile to set its size and shape.
        Add or remove shots with the “Homepage” checkbox inside each project.</p>
      <div class="hometools">
        <span class="seg" role="group" aria-label="Preview">
          <button data-view="desktop" aria-pressed="${!phone}">Desktop</button><button data-view="phone" aria-pressed="${phone}">Phone</button>
        </span>
        ${phone ? '' : `<label class="canvastoggle" title="Put tiles exactly where you want them"><input type="checkbox" data-canvas ${S.site.homeCanvas ? 'checked' : ''}> Free canvas</label>`}
        <button class="btn" data-shuffle ${list.length < 2 || !editable || (S.site.homeCanvas && !phone) ? 'disabled' : ''}>Shuffle</button>
        <button class="btn" data-undo ${S.homeUndo?.length ? '' : 'disabled'} title="Undo the last change (⌘Z / Ctrl+Z)">Undo</button>
        ${phone ? (own
          ? '<span class="pill">Own phone layout</span><button class="btn quiet" data-unown>Follow desktop again</button>'
          : '<button class="btn" data-own>Make a separate phone layout</button>') : ''}
        <span class="hint" data-scale style="margin:0 0 0 auto"></span>
      </div>
      <div class="drafts" data-drafts></div>
      ${hiddenTiles || newTiles ? `<div class="marks">
        ${newTiles ? `<span><i class="flag new">New</i> ${newTiles} ${newTiles === 1 ? 'file' : 'files'} added ${draft ? `after “${esc(draft.name)}” was saved` : 'since the last publish'}</span>` : ''}
        ${hiddenTiles ? `<span><i class="flag hid">Hidden</i> ${hiddenTiles} ${hiddenTiles === 1 ? 'tile is' : 'tiles are'} not on the site${S.showHidden ? '. There the others close the gap' : ''}</span>
        <label><input type="checkbox" data-showhidden ${S.showHidden ? 'checked' : ''}> Show hidden tiles here</label>` : ''}
      </div>` : ''}
      ${home.length ? `
      <div class="homecols">
        <div class="stage">
          <div class="screen ${phone ? 'phone' : ''} ${st.theme === 'dark' ? 'dark' : ''}">
            <div class="sbar"><span>${esc(st.name)}${st.role ? `<small>${esc(st.role)}</small>` : ''}</span><span>Projects<i></i>Contact</span></div>
            <div class="hw"></div>
            <div class="fold"><span>end of the first screen</span></div>
            <div class="sfoot"><span>${esc(st.description || st.role)}</span></div>
          </div>
        </div>
        <aside class="insp"></aside>
      </div>` : '<p class="empty">No tiles yet — tick “Homepage” on a few shots in your projects.</p>'}
    </div>`);
  wrap.append(el);
  el.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => { S.homeView = b.dataset.view; render(); }));
  // free canvas on/off. Turning it on pins every tile exactly where the automatic layout has it now.
  const cv = $('[data-canvas]', el);
  if (cv) cv.onchange = () => {
    if (cv.checked) {
      const items = home.filter((t) => !offSite(t)).map((t) => {
        const p = S.site.projects.find((x) => x.slug === t.p), m = p.media.find((x) => x.id === t.m);
        return { t, ratio: croppedRatio(tileRect(t, m), m.ratio || 16 / 9), size: t.s || '', w: t.w, br: t.br };
      });
      if (!items.every((c) => c.t.pos)) {
        const U = REF.W + REF.seam;
        for (const b of packGrid(items, REF).boxes) {
          b.item.t.pos = [+(b.x / U).toFixed(5), +(b.y / U).toFixed(5)];
          b.item.t.w = +(((b.w + REF.seam) / U) * 100).toFixed(3);
          delete b.item.t.s;
        }
      }
      S.site.homeCanvas = true;
      toast('Free canvas is on: drag tiles anywhere. Nothing moved yet.', 5000);
    } else {
      // back to the automatic layout, in the order the canvas reads (top to bottom, left to right)
      const key = (t) => (t.pos ? t.pos[1] * 1e4 + t.pos[0] : Infinity);
      home.sort((a, b) => key(a) - key(b));
      delete S.site.homeCanvas;
    }
    render();
  };
  $('[data-shuffle]', el).onclick = () => { for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } update(); };
  const makeOwn = () => { S.site.homePhone = home.map((t) => ({ p: t.p, m: t.m, ...(t.r ? { r: t.r } : {}), ...(t.fx != null ? { fx: t.fx, fy: t.fy } : {}), ...(t.crop ? { crop: [...t.crop] } : {}) })); S.homeSel = null; render(); toast('The phone now has its own order and sizes.'); };
  const ownBtn = $('[data-own]', el); if (ownBtn) ownBtn.onclick = makeOwn;
  const unown = $('[data-unown]', el);
  if (unown) unown.onclick = () => { if (!confirm('Drop the phone layout? Phones will show the desktop layout again, scaled down.')) return; delete S.site.homePhone; S.homeSel = null; render(); };
  const sh = $('[data-showhidden]', el);
  if (sh) sh.onchange = () => { S.showHidden = sh.checked; render(); };
  const snap = () => JSON.stringify({ home: S.site.home, phone: S.site.homePhone ?? null, canvas: !!S.site.homeCanvas, open: S.openDraft });
  let before = null; // the homepage as it was when the current action began, for Undo
  draftBar($('[data-drafts]', el));
  if (!home.length) return;

  const screen = $('.screen', el), hw = $('.hw', el), insp = $('.insp', el), fold = $('.fold', el), sbar = $('.sbar', el), sfoot = $('.sfoot', el);
  if (!list.includes(S.homeSel) || !seen(S.homeSel)) S.homeSel = null;

  // one tile element per homepage entry, reused across layouts so moves can animate
  const tiles = new Map();
  const tileFor = (t) => {
    if (tiles.has(t)) return tiles.get(t);
    const p = S.site.projects.find((x) => x.slug === t.p);
    const m = p.media.find((x) => x.id === t.m);
    const node = h(`<div class="ht" tabindex="0">
        <img src="${esc(mediaUrl(m.type === 'video' ? m.poster : m.src))}" alt="" draggable="false">
        ${offSite(t) ? `<span class="flag hid">${p.hidden ? 'Project hidden' : 'Hidden'}</span>` : isNew(t) ? '<span class="flag new">New</span>' : ''}
        <span class="tt"></span></div>`);
    node.classList.toggle('is-off', offSite(t));
    node.classList.toggle('is-new', isNew(t) && !offSite(t));
    const c = {
      el: node, t, p, m,
      get ratio() { return croppedRatio(tileRect(t, m), m.ratio || 16 / 9); },
      get size() { return sized ? t.s || '' : ''; },
      get w() { return sized ? t.w : undefined; },
      get pos() { return list === home ? t.pos : undefined; },
      get br() { return sized && !!t.br; },
    };
    dragable(c);
    tiles.set(t, c);
    return c;
  };

  let k = 1, vp;
  const canvasOn = () => !!S.site.homeCanvas && list === home;
  let lastGrid = null, lastU = 1;
  const lay = (fixed = null) => {
    vp = phone ? { vw: 390, vh: 844 } : { vw: Math.max(1024, innerWidth), vh: Math.max(560, innerHeight) };
    const seam = HOME_SEAM;
    k = screen.clientWidth / vp.vw;
    const cells = list.filter(seen).map(tileFor);
    cells.forEach((c, i) => {
      c.el.classList.toggle('sel', c.t === S.homeSel);
      applyCrop($('img', c.el), tileRect(c.t, c.m));
      $('.tt', c.el).textContent = `${i + 1}  ${c.p.title}`;
    });
    hw.style.padding = hw.style.gap = `${seam * k}px`;
    const opts = { W: vp.vw - seam * 2, seam, ...vp };
    lastU = opts.W + seam;
    lastGrid = phone && !own ? packMirror(cells, opts, !!S.site.homeCanvas)
      : canvasOn() && !phone ? packCanvas(cells, opts, fixed) : packGrid(cells, opts);
    renderGrid(hw, lastGrid, seam, k);
    // the header, footer and the fold, scaled like the page
    const pad = (phone ? 16 : 32) * k;
    sbar.style.cssText = `padding:${(phone ? 16 : 22) * k}px ${pad}px;font-size:${(phone ? 14 : 15) * k}px`;
    sfoot.style.cssText = `padding:${22 * k}px ${pad}px;font-size:${13 * k}px`;
    fold.style.top = `${vp.vh * k}px`;
    fold.hidden = hw.offsetHeight < vp.vh * k;
    $('[data-scale]', el).textContent = `Screen ${vp.vw} × ${vp.vh} shown at ${Math.round(k * 100)}%`;
    measure();
  };

  // where every tile sits in the finished layout (page coordinates) — used to find the drop spot,
  // so tiles that are still sliding into place never confuse the drag
  let slots = new Map();
  const measure = () => {
    slots = new Map([...tiles.values()].map((c) => {
      const r = c.el.getBoundingClientRect();
      return [c.el, { l: r.left + scrollX, t: r.top + scrollY, w: r.width, h: r.height }];
    }));
  };
  // animate tiles from where they are now to where they land
  const flip = (fn) => {
    const before = new Map([...tiles.values()].map((c) => [c.el, c.el.getBoundingClientRect()]));
    for (const c of tiles.values()) c.el.getAnimations().forEach((x) => x.cancel());
    fn();
    for (const c of tiles.values()) {
      const a = before.get(c.el), b = c.el.getBoundingClientRect();
      if (!a || !a.width || !b.width || c.el.classList.contains('lifted')) continue;
      const dx = a.left - b.left, dy = a.top - b.top, sx = a.width / b.width, sy = a.height / b.height;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < .01 && Math.abs(sy - 1) < .01) continue;
      c.el.animate([{ transformOrigin: '0 0', transform: `translate(${dx}px,${dy}px) scale(${sx},${sy})` }, { transformOrigin: '0 0', transform: 'none' }],
        { duration: 220, easing: 'cubic-bezier(.2,.7,.2,1)' });
    }
  };
  const update = () => { flip(lay); inspector(); status(); };
  const moveTo = (t, to, quiet = false) => {
    const from = list.indexOf(t);
    to = Math.max(0, Math.min(list.length - 1, to));
    if (from === to) return;
    list.splice(from, 1); list.splice(to, 0, t);
    if (quiet) { flip(lay); status(); } else update();
  };

  // free canvas: the tile follows the pointer, snaps to page edges and neighbours, and tiles it
  // lands on are pushed down. Release to keep it there.
  function canvasDrag(c, e) {
    const node = c.el;
    try { node.setPointerCapture(e.pointerId); } catch {}
    const seam = HOME_SEAM, W = lastU - seam;
    const hr = hw.getBoundingClientRect();
    const toV = (ev) => [(ev.clientX - hr.left) / k - seam, (ev.clientY - hr.top) / k - seam];
    const me = lastGrid.boxes.find((b) => b.item === c);
    const others = lastGrid.boxes.filter((b) => b !== me).map((b) => ({ ...b }));
    const base = new Map(list.map((t) => [t, t.pos ? [...t.pos] : null]));
    const [sx, sy] = toV(e), x0 = me.x, y0 = me.y, w = me.w, h = me.h;
    let moved = false, ev = null, busy = false;
    const SNAP = 14;
    const snap = (v, cands) => { let best = v, d = SNAP; for (const q of cands) if (Math.abs(q - v) < d) { d = Math.abs(q - v); best = q; } return best; };
    const step = () => {
      busy = false;
      if (!ev) return;
      const [vx, vy] = toV(ev);
      let x = x0 + vx - sx, y = y0 + vy - sy;
      x = snap(x, [0, W - w, ...others.flatMap((b) => [b.x, b.x + b.w + seam, b.x + b.w - w, b.x - seam - w])]);
      y = snap(y, [0, ...others.flatMap((b) => [b.y, b.y + b.h + seam, b.y + b.h - h, b.y - seam - h])]);
      x = Math.min(W - w, Math.max(0, x)); y = Math.max(0, y);
      list.forEach((t) => { if (base.get(t)) t.pos = [...base.get(t)]; });
      c.t.pos = [x / lastU, y / lastU];
      lay(c);
    };
    const onMove = (e2) => {
      if (!moved && Math.hypot(e2.clientX - e.clientX, e2.clientY - e.clientY) < 5) return;
      if (!moved) { moved = true; node.classList.add('freedrag'); document.body.classList.add('dragging'); }
      ev = e2;
      if (!busy) { busy = true; soon(step); }
    };
    const onUp = () => {
      node.removeEventListener('pointermove', onMove);
      node.removeEventListener('pointerup', onUp);
      node.removeEventListener('pointercancel', onUp);
      ev = null;
      node.classList.remove('freedrag'); document.body.classList.remove('dragging');
      if (moved) {
        // keep the result: the dropped tile takes the spot it was let go on, the others make room
        // around it; everyone's settled place becomes their saved place
        lay(c);
        for (const b of lastGrid.boxes) if (b.item.t && list.includes(b.item.t)) b.item.t.pos = [+(b.x / lastU).toFixed(5), +(b.y / lastU).toFixed(5)];
        status();
      }
      S.homeSel = c.t;
      lay();
      // the tidied result (after everything rose into place) is what gets saved
      if (moved) for (const b of lastGrid.boxes) if (b.item.t && list.includes(b.item.t)) b.item.t.pos = [+(b.x / lastU).toFixed(5), +(b.y / lastU).toFixed(5)];
      inspector();
    };
    node.addEventListener('pointermove', onMove);
    node.addEventListener('pointerup', onUp);
    node.addEventListener('pointercancel', onUp);
  }

  // drag with the mouse or a finger; the other tiles make room as you go
  function dragable(c) {
    const node = c.el;
    node.onpointerdown = (e) => {
      if (e.button !== 0) return;
      if (!editable) { S.homeSel = c.t; lay(); inspector(); return; }
      if (canvasOn() && !phone) { canvasDrag(c, e); return; }
      const r0 = node.getBoundingClientRect();
      const off = { x: e.clientX - r0.left, y: e.clientY - r0.top };
      let ghost = null, last = '', raf = 0, ev = null, calmUntil = 0;
      try { node.setPointerCapture(e.pointerId); } catch {}
      const tick = () => {
        raf = 0;
        if (!ev || !ghost) return;
        if (ev.clientY < 70) scrollBy(0, -14); else if (ev.clientY > innerHeight - 70) scrollBy(0, 14);
        if (performance.now() < calmUntil) return;
        const px = ev.clientX + scrollX, py = ev.clientY + scrollY;
        let over = null;
        for (const [el, b] of slots) if (el !== node && px >= b.l && px < b.l + b.w && py >= b.t && py < b.t + b.h) { over = el; break; }
        if (!over) return;
        const target = [...tiles.values()].find((x) => x.el === over);
        const b = slots.get(over);
        const after = px > b.l + b.w / 2;
        const key = `${list.indexOf(target.t)}${after}`;
        if (key === last) return;
        last = key;
        let to = list.indexOf(target.t) + (after ? 1 : 0);
        if (list.indexOf(c.t) < to) to -= 1;
        if (to === list.indexOf(c.t)) return;
        moveTo(c.t, to, true);
        calmUntil = performance.now() + 160; // let the tiles settle before the next move
      };
      const onMove = (e2) => {
        ev = e2;
        if (!ghost) {
          if (Math.hypot(e2.clientX - e.clientX, e2.clientY - e.clientY) < 6) return;
          const r = node.getBoundingClientRect();
          const w = Math.min(r.width, 240), hgt = w * r.height / r.width;
          off.x *= w / r.width; off.y *= w / r.width;
          ghost = node.cloneNode(true);
          ghost.className = 'ht ghost';
          ghost.style.cssText = `width:${w}px;height:${hgt}px`;
          document.body.append(ghost);
          node.classList.add('lifted');
          document.body.classList.add('dragging');
          measure();
        }
        ghost.style.transform = `translate3d(${e2.clientX - off.x}px, ${e2.clientY - off.y}px, 0) rotate(-1.5deg)`;
        if (!raf) { raf = 1; soon(tick); }
      };
      const onUp = () => {
        node.removeEventListener('pointermove', onMove);
        node.removeEventListener('pointerup', onUp);
        node.removeEventListener('pointercancel', onUp);
        ev = null;
        if (ghost) {
          const g = ghost.getBoundingClientRect();
          node.classList.remove('lifted');
          document.body.classList.remove('dragging');
          const b = node.getBoundingClientRect();
          node.animate([{ transformOrigin: '0 0', transform: `translate(${g.left - b.left}px,${g.top - b.top}px) scale(${g.width / b.width})` }, { transformOrigin: '0 0', transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,.7,.2,1)' });
          ghost.remove();
        }
        S.homeSel = c.t;
        lay(); inspector();
      };
      node.addEventListener('pointermove', onMove);
      node.addEventListener('pointerup', onUp);
      node.addEventListener('pointercancel', onUp);
    };
    node.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); S.homeSel = c.t; lay(); inspector(); }
    };
  }

  /* drafts: named layouts of this view. Opening one replaces only this view's layout. */
  function layoutNow() {
    return JSON.stringify([list, phone ? 0 : !!S.site.homeCanvas]);
  }
  function layoutOf(d) { return JSON.stringify([d.tiles, phone ? 0 : !!d.canvas]); }
  // the part of the bar that depends on whether the layout was changed since
  function draftNow() {
    const changed = draft && layoutNow() !== layoutOf(draft);
    const n = h(`<span data-draftnow>
      ${draft ? `${changed ? `<button class="btn" data-dupdate>Save changes to “${esc(draft.name)}”</button>` : ''}
      <button class="btn quiet" data-drename>Rename</button><button class="btn quiet danger" data-ddelete>Delete draft</button>` : ''}
      <button class="btn" data-dsave ${editable ? '' : 'disabled title="The phone follows the desktop. Make a separate phone layout first."'}>${draft ? 'Save as a new draft' : 'Save as draft'}</button></span>`);
    const busy = async (text, change, then) => {
      if (S.busy || S.savingDraft) return toast('One moment, still saving.');
      S.savingDraft = true;
      n.querySelectorAll('button').forEach((b) => (b.disabled = true));
      try { await saveDrafts(change); then?.(); toast(S.offline ? `${text} Preview mode: it is gone when you close this page.` : text, text.length > 60 ? 9000 : 4000); }
      catch (e) { console.error(e); toast(`The draft could not be saved. ${e.message}`, 7000); }
      finally { S.savingDraft = false; if (el.isConnected) again(); }
    };
    const content = () => ({ at: new Date().toISOString(), tiles: JSON.parse(JSON.stringify(list)), ...(!phone && S.site.homeCanvas ? { canvas: true } : {}), known: mediaIds(S.site) });
    // files wait on this computer until they are published; a draft only remembers where they go
    const waiting = () => (list.some((t) => { const m = homeOf(t.m)?.media.find((x) => x.id === t.m), f = m && S.files.get(m.src); return f && !f.uploaded; }) ? ' It has files that are not published yet: publish them, or they will be missing next time.' : '');
    const on = (k, fn) => { const b = $(`[data-${k}]`, n); if (b) b.onclick = fn; };
    on('dsave', () => {
      let k = S.drafts[view].length + 1;
      while (S.drafts[view].some((d) => d.name === `Draft ${k}`)) k++;
      const name = prompt(`Name of this ${view} draft:`, `Draft ${k}`)?.trim();
      if (!name) return;
      const d = { id: uid(), name: name.slice(0, 60), ...content() };
      busy('Draft saved. The site has not changed.' + waiting(), (all) => all[view].push(d), () => { S.openDraft = { ...S.openDraft, [view]: d.id }; });
    });
    on('dupdate', () => { const c = content(); busy('Draft updated. The site has not changed.' + waiting(), (all) => { const d = all[view].find((x) => x.id === draft.id); if (d) { delete d.canvas; Object.assign(d, c); } else all[view].push({ ...draft, ...c }); }); });
    on('drename', () => {
      const name = prompt('New name:', draft.name)?.trim();
      if (name && name !== draft.name) busy('Renamed.', (all) => { const d = all[view].find((x) => x.id === draft.id); if (d) d.name = name.slice(0, 60); });
    });
    on('ddelete', () => {
      if (!confirm(`Delete the draft “${draft.name}”? The layout you see now stays as it is.`)) return;
      busy('Draft deleted.', (all) => { all[view] = all[view].filter((x) => x.id !== draft.id); }, () => { S.openDraft = { ...S.openDraft, [view]: null }; });
    });
    return n;
  }
  function draftBar(box) {
    const day = (d) => new Date(d.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const about = (d) => {
      const was = new Set(d.known), off = d.tiles.filter((t) => { const p = homeOf(t.m); return p && offSite({ p: p.slug, m: t.m }); }).length;
      const add = S.site.projects.filter((p) => !p.hidden).flatMap((p) => p.media).filter((m) => !m.hidden && !was.has(m.id)).length;
      return [day(d), off ? `${off} hidden` : '', add ? `${add} new` : ''].filter(Boolean).join(' · ');
    };
    box.replaceChildren(h(`<b>${phone ? 'Phone' : 'Desktop'} drafts</b>`),
      h('<button class="dr" data-live title="The layout visitors see now">On the site<small>published</small></button>'),
      ...S.drafts[view].map((d) => h(`<button class="dr" data-draft="${esc(d.id)}" aria-pressed="${d === draft}" title="Open this draft here. Visitors see it only after you publish.">${esc(d.name)}<small>${esc(about(d))}</small></button>`)),
      draftNow());
    $('[data-live]', box).onclick = () => {
      const site = JSON.parse(S.baseJson);
      openLayout({ name: 'The published layout', tiles: phone ? site.homePhone : site.home || [], canvas: site.homeCanvas, known: mediaIds(site) });
    };
    box.querySelectorAll('[data-draft]').forEach((b) => (b.onclick = () => openLayout(S.drafts[view].find((d) => d.id === b.dataset.draft))));
  }
  function openLayout(d) {
    // one step for Undo, with everything as it was
    (S.homeUndo ||= []).push(snap()); before = null;
    if (S.homeUndo.length > 50) S.homeUndo.shift();
    let gone = 0, added = 0;
    if (!d.tiles) delete S.site.homePhone; // the published phone follows the desktop
    else {
      const tiles = JSON.parse(JSON.stringify(d.tiles)).filter((t) => { const p = homeOf(t.m); if (p) t.p = p.slug; else gone++; return p; });
      // what was put on the homepage after this layout was saved comes along, below everything
      const was = new Set(d.known);
      for (const t of list) if (!was.has(t.m) && !tiles.some((x) => x.m === t.m)) { tiles.push({ p: t.p, m: t.m, ...(t.crop ? { crop: [...t.crop] } : {}) }); added++; }
      if (phone) S.site.homePhone = tiles;
      else { S.site.home = tiles; if (d.canvas) S.site.homeCanvas = true; else delete S.site.homeCanvas; }
    }
    S.openDraft = { ...S.openDraft, [view]: d.id || null };
    S.homeSel = null;
    again();
    toast([`“${d.name}” is open. Visitors see it only after you publish; Undo brings back what was here.`,
      added ? `${added} newer ${added === 1 ? 'tile was' : 'tiles were'} added at the end.` : '', gone ? `${gone} ${gone === 1 ? 'tile was' : 'tiles were'} left out: deleted since.` : ''].filter(Boolean).join(' '), 7000);
  }

  // the tile's own crop: works inside the part of the shot that its project shows
  function framing(t, c) {
    cropEditor(insp, {
      ratio: shotRatio(c.m),
      rect: within(tileRect(t, c.m) || [0, 0, 1, 1], shotRect(c.m)),
      onChange: (r) => {
        if (r) t.crop = outOf(r, shotRect(c.m)).map((v) => +v.toFixed(4)); else delete t.crop;
        delete t.r; delete t.fx; delete t.fy;
        soon(lay);
      },
      onDone: () => status(),
    });
  }

  function inspector() {
    const t = S.homeSel;
    if (!editable) {
      insp.innerHTML = `<p style="margin:0">Phones show your desktop layout, scaled down to the phone’s width — same places and sizes, just smaller.</p>
        <p class="hint">Prefer bigger shots on phones? Make a separate phone layout and arrange it just for phones. The desktop stays as it is.</p>
        <p><button class="btn primary" data-own2>Make a separate phone layout</button></p>`;
      $('[data-own2]', insp).onclick = makeOwn;
      return;
    }
    const hiddenOnPhone = phone ? home.filter((x) => !offSite(x) && !list.some((y) => y.p === x.p && y.m === x.m)) : [];
    const tray = hiddenOnPhone.length ? `<h3>Not shown on phones</h3><div class="tray">${hiddenOnPhone.map((x, n) => {
      const p = S.site.projects.find((q) => q.slug === x.p), m = p.media.find((q) => q.id === x.m);
      return `<button data-addph="${n}" title="Show “${esc(p.title)}” on phones"><img src="${esc(mediaUrl(m.type === 'video' ? m.poster : m.src))}" alt=""><span>+</span></button>`;
    }).join('')}</div>` : '';
    // files that came after this layout was made and are not in it yet
    const extra = S.site.projects.flatMap((p) => p.media.map((m) => ({ p: p.slug, m: m.id }))).filter((x) => isNew(x) && !offSite(x) && !list.some((y) => y.m === x.m) && !hiddenOnPhone.some((y) => y.m === x.m));
    const extraTray = extra.length ? `<h3>New in your projects, not in this layout</h3><div class="tray fresh">${extra.map((x, n) => {
      const p = S.site.projects.find((q) => q.slug === x.p), m = p.media.find((q) => q.id === x.m);
      return `<button data-addnew="${n}" title="Add “${esc(p.title)}” to this layout"><img src="${esc(mediaUrl(m.type === 'video' ? m.poster : m.src))}" alt=""><i class="flag new">New</i><span>+</span></button>`;
    }).join('')}</div>` : '';
    const bindTray = () => { bindOld(); insp.querySelectorAll('[data-addnew]').forEach((b) => (b.onclick = () => {
      const n = { ...extra[+b.dataset.addnew] };
      list.push(n); S.homeSel = n; update();
    })); };
    const bindOld = () => insp.querySelectorAll('[data-addph]').forEach((b) => (b.onclick = () => {
      const x = hiddenOnPhone[+b.dataset.addph];
      const n = { p: x.p, m: x.m, ...(x.r ? { r: x.r } : {}) };
      list.push(n); S.homeSel = n; update();
    }));
    if (!t) {
      insp.innerHTML = `<p class="hint" style="margin:0">Click a tile to change its size and shape.</p>
        <p class="hint">Drag tiles to put them in order — the others make room as you move.</p>
        <p class="hint">Make any shot bigger or smaller — it keeps its proportions; it is cropped only if you choose a shape. Shots drop, in order, into the highest place they fit, so rows break around big shots.${phone ? ' Shots you hide here stay on the desktop.' : ''}</p>${extraTray}${tray}`;
      bindTray();
      return;
    }
    const c = tiles.get(t), i = list.indexOf(t);
    insp.innerHTML = `
      <div class="frameedit" style="aspect-ratio:${shotRatio(c.m)};width:min(100%, ${Math.round(190 * shotRatio(c.m))}px)">
        ${cropParts(`<img src="${esc(mediaUrl(c.m.type === 'video' ? c.m.poster : c.m.src))}" alt="" draggable="false">`)}</div>
      <p class="hint fehint"></p>
      <p class="ititle"><b>${esc(c.p.title)}</b><span>${i + 1} of ${list.length}${c.m.type === 'video' ? ' · clip' : ' · still'}</span></p>
      ${offSite(t) ? `<p class="note hid"><b>${c.p.hidden ? 'This project is hidden' : 'This file is hidden'}</b>: not on the site. The tile keeps its place for when you show it again.${c.p.hidden ? '' : ' <button class="btn quiet" data-unhide>Show it again</button>'}</p>` : isNew(t) ? `<p class="note new"><b>New</b>: added ${draft ? `after the draft “${esc(draft.name)}” was saved` : 'since the last publish'}.</p>` : ''}
      <h3>${phone ? 'Size on phones' : 'Size'} <span class="szval" data-szval></span></h3>
      <input type="range" class="szrange" data-sz min="10" max="100" step="1">
      <div class="seg full sizes">${PRESETS.map(([key, l]) => `<button data-p="${key}" title="${key ? `${l} of the page width` : 'Automatic, by the shot’s shape'}">${l}</button>`).join('')}</div>
      <p class="hint" style="margin-top:6px">Bigger or smaller, the shot keeps its proportions — it is cut only where you crop it.</p>
      <h3>Crop <span class="szval" data-cropval></span></h3>
      <p class="hint" style="margin:0 0 8px">Free crop in the picture at the top, or a quick shape:</p>
      <div class="shapes">${shapeButtons(shotRatio(c.m))}</div>
      <p class="hint" style="margin:8px 0 0">Only on the homepage. To crop a shot everywhere, use “Crop” in its project.</p>
      <label class="check"><input type="checkbox" data-br ${t.br ? 'checked' : ''}> Start below everything above</label>
      <h3>${canvasOn() && !phone ? 'Order on phones' : 'Position'}</h3>
      <div class="seg full"><button data-mv="first" title="Move to the start">First</button><button data-mv="-1" title="Earlier (← key)">←</button><button data-mv="1" title="Later (→ key)">→</button><button data-mv="last" title="Move to the end">Last</button></div>
      <p style="margin-top:22px;display:flex;justify-content:space-between">
        <button class="btn quiet" data-desel>Done</button>
        <button class="btn quiet danger" data-rm>${phone ? 'Hide on phones' : 'Remove from homepage'}</button></p>${extraTray}${tray}`;
    bindTray();
    applyCrop($('.frameedit img', insp), shotRect(c.m));
    framing(t, c);
    // size: a slider (any value) and presets; the tile follows live while you drag
    const range = $('[data-sz]', insp), val = $('[data-szval]', insp);
    const showSize = () => {
      const pct = Math.round(sizePct({ ratio: c.ratio, size: t.s || '', w: t.w }, phone));
      range.value = pct;
      val.textContent = `${pct}% of the width${t.w || t.s ? '' : ' · auto'}`;
      insp.querySelectorAll('[data-p]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.p ? Math.abs(+b.dataset.p - (t.w || -1)) < 0.5 : !t.w && !t.s));
    };
    showSize();
    range.oninput = () => { t.w = +range.value; delete t.s; lay(); showSize(); };
    range.onchange = () => { status(); framing(t, c); };
    insp.querySelectorAll('[data-p]').forEach((b) => (b.onclick = () => { delete t.s; if (b.dataset.p) t.w = +b.dataset.p; else delete t.w; update(); }));
    $('[data-br]', insp).onchange = (e) => { if (e.target.checked) t.br = true; else delete t.br; update(); };
    insp.querySelectorAll('[data-mv]').forEach((b) => (b.onclick = () => {
      const v = b.dataset.mv;
      moveTo(t, v === 'first' ? 0 : v === 'last' ? list.length - 1 : list.indexOf(t) + +v);
    }));
    const un = $('[data-unhide]', insp);
    if (un) un.onclick = () => { delete c.m.hidden; again(); toast('Shown again. Publish to put it on the site.', 4000); };
    $('[data-desel]', insp).onclick = () => { S.homeSel = null; lay(); inspector(); };
    $('[data-rm]', insp).onclick = () => {
      list.splice(list.indexOf(t), 1); tiles.get(t)?.el.remove(); tiles.delete(t); S.homeSel = null;
      if (!phone && S.site.homePhone) S.site.homePhone = S.site.homePhone.filter((x) => !(x.p === t.p && x.m === t.m));
      if (!list.length) render(); else update();
    };
  }

  lay();
  inspector();

  // undo: remember the homepage as it was before each action (drag, size, shape, remove…)
  const undoBtn = $('[data-undo]', el);
  const begin = () => { before = snap(); };
  const end = () => {
    if (before == null) return;
    const now = snap();
    if (now !== before) { (S.homeUndo ||= []).push(before); if (S.homeUndo.length > 50) S.homeUndo.shift(); undoBtn.disabled = false; $('[data-draftnow]', el)?.replaceWith(draftNow()); }
    before = null;
  };
  const later = () => setTimeout(end, 0);
  for (const down of ['pointerdown', 'keydown']) el.addEventListener(down, (e) => { if (!e.target.closest('[data-undo]') && before == null) begin(); }, true);
  addEventListener('pointerup', later, true); addEventListener('keyup', later, true);
  el.addEventListener('change', () => setTimeout(end, 0), true);
  const undo = () => {
    const last = S.homeUndo?.pop();
    if (!last) return;
    const o = JSON.parse(last);
    S.site.home = o.home;
    if (o.phone) S.site.homePhone = o.phone; else delete S.site.homePhone;
    if (o.canvas) S.site.homeCanvas = true; else delete S.site.homeCanvas;
    S.openDraft = o.open || {};
    S.homeSel = null; before = null;
    render(); toast('Undone.', 1500);
  };
  undoBtn.onclick = undo;

  S.homeKeys = (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName)) { e.preventDefault(); undo(); return; }
    if (!S.homeSel || /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) return;
    if (editable && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); moveTo(S.homeSel, list.indexOf(S.homeSel) + (e.key === 'ArrowLeft' ? -1 : 1)); }
    if (e.key === 'Escape') { S.homeSel = null; lay(); inspector(); }
  };
  addEventListener('keydown', S.homeKeys);
  const ro = new ResizeObserver(() => soon(lay));
  ro.observe(screen);
  S.homeWall = { stop: () => { ro.disconnect(); removeEventListener('keydown', S.homeKeys); removeEventListener('pointerup', later, true); removeEventListener('keyup', later, true); } };
}

function viewSettings(wrap) {
  const s = S.site.settings;
  const el = h(`
    <div class="form" style="max-width:680px">
      <h2>Settings</h2>
      <div class="row">
        <label><span>Name</span><input data-k="name"></label>
        <label><span>Role</span><input data-k="role"></label>
      </div>
      <div class="row">
        <label><span>Email</span><input data-k="email" type="email"></label>
        <label><span>Instagram (handle or link, optional)</span><input data-k="instagram" placeholder="@yourname"></label>
      </div>
      <label><span>Showreel — Vimeo or YouTube link (optional)</span><input data-k="showreel" placeholder="https://vimeo.com/…"></label>
      <label><span>Filmpolski — link to your page (optional)</span><input data-k="filmpolski" placeholder="https://filmpolski.pl/fp/index.php?osoba=…"></label>
      <h3>Contact page</h3>
      <div class="portraitbox">
        <div class="pthumb">${s.portrait?.src ? `<img src="${esc(mediaUrl(s.portrait.src))}" alt="">` : '<span>No photo</span>'}</div>
        <div class="form" style="gap:10px">
          <p style="margin:0"><button class="btn" data-pick>${s.portrait?.src ? 'Replace photo' : 'Add your photo'}</button>
            ${s.portrait?.src ? '<button class="btn quiet danger" data-norm>Remove</button>' : ''}</p>
          <p class="hint" style="margin:0">A portrait works best (vertical or square). JPEG, PNG or iPhone HEIC — it’s resized automatically.</p>
          <label><span>Photo credit (optional)</span><input data-k="portraitCredit" placeholder="Photographer’s name"></label>
          <input type="file" accept="image/*,.heic,.heif" data-file hidden>
        </div>
      </div>
      <label><span>Bio (empty line = new paragraph)</span><textarea data-k="bio" rows="6"></textarea></label>
      <label><span>Description for Google and link previews</span><input data-k="description"></label>
      <div class="row">
        <label><span>Site address (after the domain is connected)</span><input data-k="siteUrl" placeholder="https://yourname.com"></label>
        <label><span>Look</span><select data-k="theme"><option value="light">Light</option><option value="dark">Dark</option></select></label>
        <label><span>Typeface</span><select data-k="font">${Object.entries(FONTS).map(([k, f]) => `<option value="${k}">${esc(f.label)}</option>`).join('')}</select></label>
      </div>
      <label style="display:flex;gap:10px;align-items:flex-start"><input type="checkbox" data-hidden style="width:auto;margin-top:3px"${s.hidden !== false ? ' checked' : ''}>
        <span style="color:var(--fg);font-size:14px">Hide from Google and other search engines<br><small class="hint">Keep this on until the site is ready. The site still opens for anyone who has the link.</small></span></label>
      <h3>Video storage — Cloudflare R2</h3>
      <div class="r2box">
        <p class="hint" style="margin:0 0 12px">${r2Ready()
          ? '<b style="color:var(--ok)">Connected.</b> New clips upload here (up to 2 GB each); photos stay on GitHub.'
          : 'Optional. Without it, clips are stored on GitHub: up to 95 MB each and about 1 GB for the whole site.'}</p>
        <div class="row">
          <label><span>Account ID</span><input data-r2="account" autocomplete="off" spellcheck="false"></label>
          <label><span>Bucket name</span><input data-r2="bucket" autocomplete="off" spellcheck="false"></label>
        </div>
        <label><span>Public bucket URL (published with the site)</span><input data-k="mediaBase" placeholder="https://pub-….r2.dev" spellcheck="false"></label>
        <div class="row">
          <label><span>Access Key ID</span><input data-r2="accessKeyId" autocomplete="off" spellcheck="false"></label>
          <label><span>Secret Access Key</span><input data-r2="secretAccessKey" type="password" autocomplete="off"></label>
        </div>
        <p class="hint">The two keys are saved only in this browser, like your GitHub token. They are never published.</p>
        <p style="display:flex;gap:10px;align-items:center;margin-bottom:0"><button class="btn" data-r2test>Save and test</button>
          ${load(R2_KEY) ? '<button class="btn quiet danger" data-r2forget>Forget keys on this device</button>' : ''}<span class="hint" data-r2msg style="margin:0"></span></p>
      </div>
      <h3>Connection</h3>
      <p class="hint">${S.offline ? 'Preview mode — not connected to GitHub.' : `Connected to <b>${esc(S.cfg.owner)}/${esc(S.cfg.repo)}</b> (${esc(S.cfg.branch)}).`}</p>
      <p><button class="btn" data-out>${S.offline ? 'Connect to GitHub' : 'Sign out on this device'}</button></p>
    </div>`);
  bind(el, s);
  $('[data-hidden]', el).onchange = (e) => { s.hidden = e.target.checked; status(); };
  const file = $('[data-file]', el);
  $('[data-pick]', el).onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files[0];
    if (!f || !isImage(f)) return;
    status('Processing…');
    try {
      const img = await processImage(f);
      if (s.portrait?.src) forgetMedia(s.portrait);
      s.portrait = { src: addFile(`media/about/${uid()}-portrait.${img.ext}`, img.blob), ratio: +img.ratio.toFixed(4) };
    } catch (e) { toast(e.message, 6000); }
    render();
  };
  const r2c = load(R2_KEY) || {};
  el.querySelectorAll('[data-r2]').forEach((inp) => (inp.value = r2c[inp.dataset.r2] || ''));
  const r2msg = $('[data-r2msg]', el);
  $('[data-r2test]', el).onclick = async () => {
    const c = {};
    el.querySelectorAll('[data-r2]').forEach((inp) => (c[inp.dataset.r2] = inp.value.trim()));
    c.account = c.account.replace(/^https?:\/\//, '').replace(/\.r2\.cloudflarestorage\.com.*$/, '');
    s.mediaBase = (s.mediaBase || '').trim().replace(/\/+$/, '');
    if (!c.account || !c.bucket || !c.accessKeyId || !c.secretAccessKey || !s.mediaBase) { r2msg.textContent = 'Fill in all five fields.'; return; }
    save(R2_KEY, c);
    r2msg.textContent = 'Testing…';
    try {
      await r2Test();
      r2msg.textContent = '';
      toast('Video storage works. New clips will upload there. Publish to save the public URL.', 6000);
      render();
    } catch (e) { r2msg.textContent = e.message; r2msg.style.color = 'var(--warn)'; }
  };
  const forget = $('[data-r2forget]', el);
  if (forget) forget.onclick = () => { localStorage.removeItem(R2_KEY); render(); };
  const norm = $('[data-norm]', el);
  if (norm) norm.onclick = () => { forgetMedia(s.portrait); delete s.portrait; render(); };
  $('[data-out]', el).onclick = () => {
    if (dirty() && !confirm('You have unpublished changes. Leave anyway?')) return;
    delete S.cfg.token; save(CFG_KEY, S.cfg); location.reload();
  };
  wrap.append(el);
}

/* ---------- start ---------- */
// Looking around without a token shows hidden files and drafts, so it works only on this computer, for testing.
const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

async function localSite() {
  const r = await fetch('../content/site.json', { cache: 'no-cache' });
  S.drafts = await fetch('../content/drafts.json', { cache: 'no-cache' }).then((x) => (x.ok ? x.json() : {})).then(tidyDrafts, () => tidyDrafts({}));
  return r.json();
}

function start(site, offline) {
  S.site = site;
  site.home ||= []; site.projects ||= [];
  S.offline = offline;
  S.baseJson = JSON.stringify(site);
  S.baseSlugs = site.projects.map((p) => p.slug);
  render();
}

async function login(errorMsg) {
  let defaults = {};
  try { defaults = (await localSite()).settings?.repo || {}; } catch {}
  const c = { owner: S.cfg.owner || defaults.owner || '', repo: S.cfg.repo || defaults.name || '', branch: S.cfg.branch || defaults.branch || 'main' };
  const el = h(`
    <div class="login">
      <h1>Studio</h1>
      <p class="hint">Edit projects, shots and texts of your site. Changes go live when you press Publish.</p>
      <ol class="hint">
        <li>Open <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">GitHub → Fine-grained token</a>.</li>
        <li>Repository access: <b>Only select repositories</b> → your site repository.</li>
        <li>Permissions → Repository → <b>Contents: Read and write</b>. Generate and paste below.</li>
      </ol>
      <form class="form">
        <div class="row">
          <label><span>GitHub user</span><input name="owner" value="${esc(c.owner)}" required></label>
          <label><span>Repository</span><input name="repo" value="${esc(c.repo)}" required></label>
        </div>
        <label><span>Access token</span><input name="token" type="password" autocomplete="off" required></label>
        <p class="hint">The token stays in this browser only. Use “Sign out” in Settings on shared computers.</p>
        ${errorMsg ? `<p class="status warn">${esc(errorMsg)}</p>` : ''}
        <p style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn primary">Connect</button>${LOCAL ? '<button type="button" class="btn quiet" data-preview>Look around without connecting</button>' : ''}</p>
      </form>
    </div>`);
  $('form', el).onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    S.cfg = { owner: f.get('owner').trim(), repo: f.get('repo').trim(), branch: c.branch, token: f.get('token').trim() };
    try { const site = await connect(); save(CFG_KEY, S.cfg); start(site, false); }
    catch (err) { S.cfg.token = ''; login(err.message); }
  };
  if (LOCAL) $('[data-preview]', el).onclick = async () => start(await localSite(), true);
  $('#app').replaceChildren(el);
}

addEventListener('beforeunload', (e) => { if (S.site && !S.offline && dirty()) { e.preventDefault(); e.returnValue = ''; } });

(async () => {
  if (S.cfg.token) {
    try { start(await connect(), false); return; }
    catch (e) { return login(e.message); }
  }
  login();
})();
