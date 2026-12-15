// Breed fact video, papercut style (9:16, 1080x1920). One pop-up page with one station per voice line along a cobbled
// lane; the camera glides from station to station and each station folds up as the camera arrives. The breed (four
// poses) and one prop per fact line are images made by an image model on a flat cream backdrop: they are cut out here
// and stood up as laminated paper cutouts. Everything else (ground, plants, signs, bunting, light, lens) is paper built
// with the papercraft kit. Captions are paper labels over the canvas (captured with the page).
//
// The render worker serves this folder with ./recipe.json and the images, then calls window.__papercraft.restart() and
// step(1 / fps) per frame. Seeded: the same recipe always gives the same video.
//
// PAPER SPEC: warm day, cream page (#d9cba9), muted sage greens, accents French blue #3d5a9e / poppy #c4452f /
// gold #dba23a; template light and lens, camera 45 deg down at 29-40 units; 1080x1920 at 30 fps; safe box x 120-888,
// y 288-1248 (captions at the top of it, the subject just below them).
import * as P2 from 'papercraft/lib/paperkit-2d.js';
import { imageCard } from 'papercraft/lib/paperkit-3d.js';
import { polarCameraPos } from 'papercraft/lib/paper-motion.js';
import { renderScoreOffline } from 'papercraft/lib/paper-music.js';
import { createHarness } from './harness.js';

const recipe = await (await fetch('./recipe.json')).json();
// IDEA: an idea video: paper scenes and framed photos (credit printed on the frame) instead of a pet
const IDEA = recipe.species === 'IDEA';
const C = {
  ground: '#d9cba9', wash: '#cdbb93', washB: '#c9c19a', lane: '#f1e4c6', cobble: '#d8c6a0', cream: '#f3e2c4',
  blue: '#3d5a9e', red: '#c4452f', gold: '#dba23a', sage: '#8e9c62', sageD: '#6f7f4c', wood: '#9a6a40', woodD: '#6e4a2c', ink: '#2c1d12', white: '#f6eedd', navy: '#2b3a66',
};
const D = P2.draw2;
const LINES = recipe.lines;
const SHOTS = LINES.map((line) => [line.startMs / 1000, line.durationMs / 1000]);
const END = recipe.durationMs / 1000;
// a deterministic number stream from the recipe's seed: the same breed always gets the same page
let seed = 1; for (const ch of String(recipe.seed ?? recipe.breed)) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
const rnd = P2.rng(seed % 100000 + 1), between = (a, b) => a + rnd() * (b - a);

// stations: zig-zag up the page, one per line
const ST = LINES.map((_, i) => ({ x: (i % 2 ? -3 : 4) + between(-1, 1), z: 4 - i * 26, azim: i % 2 ? [0.16, 0.02] : [-0.14, 0.05], dist: [37 - (i === 0 ? 1 : 0), 31] }));
const laneCtrl = [[-4, 28], ...ST.flatMap((s, i) => [[s.x - 7, s.z + 6], [s.x - 7.5 + (i % 2 ? 3 : -2), s.z - 12]]), [-5, ST.at(-1).z - 24]];
const lane = P2.pathLine(laneCtrl);
const H = createHarness({
  ground: C.ground, bounds: { x0: -46, x1: 46, z0: ST.at(-1).z - 30, z1: 32 }, autoOpen: false, roam: true,
  view: { pitch: 46, dist: 30, target: [ST[0].x, 1.8, ST[0].z] }, subject: [ST[0].x, ST[0].z], light: { leak: '#9a5a2c' },
});

// ---- the printed ground: washes, the cobbled lane, a pale plaza at each station, grass and flowers in drifts -------
H.printGround(({ g, ppu, X, Z, rnd: r, washes, torn, bandOf, drifts }) => {
  washes([C.wash, C.wash, C.washB, '#d6c79f']);
  torn(bandOf(lane.pts, 2.3), C.lane);
  for (const [x, z] of lane.pts) for (let k = 0; k < 3; k++) {
    const cx = x + (r() - 0.5) * 3.4, cz = z + (r() - 0.5) * 0.8;
    g.fillStyle = P2.rgba(r() < 0.5 ? C.cobble : '#e4d4b0', 0.85); g.beginPath(); g.ellipse(X(cx), Z(cz), (0.3 + r() * 0.18) * ppu, (0.2 + r() * 0.1) * ppu, r(), 0, 7); g.fill();
  }
  for (const s of ST) torn(Array.from({ length: 36 }, (_, i) => { const a = i / 36 * Math.PI * 2, w = 1 + 0.06 * Math.sin(a * 3 + s.z); return [s.x + Math.cos(a) * 7.5 * w, s.z + Math.sin(a) * 5 * w]; }), '#eadab6');
  drifts((x, y) => {
    if (r() < 0.8) { g.strokeStyle = P2.rgba(r() < 0.5 ? '#7d8a52' : '#98a264', 0.7); g.lineWidth = 1.5; g.beginPath(); g.moveTo(x, y); g.lineTo(x + (r() - 0.5) * 3, y - 5 - r() * 4); g.stroke(); }
    else { g.fillStyle = [C.red, C.white, C.gold, C.blue][Math.floor(r() * 4)]; for (let q = 0; q < 5; q++) { const t = q / 5 * 6.283; g.beginPath(); g.arc(x + Math.cos(t) * 2, y + Math.sin(t) * 2, 1.5, 0, 7); g.fill(); } }
  });
});

// ---- print helpers and the paper pieces ----------------------------------------------------------------------------
const text = (g, s, x, y, size, color) => { g.save(); g.translate(x, y); g.scale(0.01, -0.01); g.font = `700 ${size * 100}px Georgia, serif`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = color; g.fillText(s, 0, 0); g.restore(); };
const finish = (P) => { P.marks('dot', { color: '#2a1608', alpha: 0.1, size: 0.02, density: 0.4 }); P.innerShade('#3a2010', { alpha: 0.3, blurPx: 8 }); };
const groups = ST.map(() => []);
const put = (si, pts, paint, o) => { const h = H.popup(pts, paint, o); groups[si].push(h); return h; };
const bushPaint = (col) => (P) => { P.gradient(P2.shade(col, 0.12), P2.shade(col, -0.14)); P.felt(0.4); P.marks('leaf', { color: P2.shade(col, -0.28), alpha: 0.55, size: 0.14 }); P.marks('dab', { color: P2.shade(col, 0.3), alpha: 0.45, size: 0.08, density: 0.6 }); finish(P); };
const bush = (si, x, z, s = 1, col = C.sage) => { const w = between(3.4, 4.6) * s; return put(si, P2.roughen(P2.shape.mound(rnd, { w, h: w * 0.5, lobes: 7, depth: 0.2 }), rnd), bushPaint(col), { x, z, sway: 0.5 }); };
const flowers = (si, x, z, col) => put(si, P2.roughen(P2.shape.mound(rnd, { w: 3.6, h: 1.3, lobes: 9, depth: 0.28 }), rnd), (P) => {
  P.gradient('#8a9a5a', '#6a7a44'); P.felt(0.3);
  P.layer((g) => { for (let i = 0; i < 9; i++) { const fx = -1.5 + i * 0.37 + (rnd() - 0.5) * 0.1, fy = 0.6 + rnd() * 0.5; for (let q = 0; q < 5; q++) { const a = q / 5 * 6.283; g.beginPath(); g.arc(fx + Math.cos(a) * 0.11, fy + Math.sin(a) * 0.11, 0.09, 0, 7); g.fill(); } } }, col);
  finish(P);
}, { x, z, sway: 0.6 });
const tree = (si, x, z, s = 1, col = '#7f9a55') => put(si, P2.roughen(P2.shape.radial(rnd, { cx: 0, cy: 5.2 * s, rx: 2.4 * s, ry: 2.2 * s, lobes: 8, depth: 0.12, stalk: { w: 0.5 * s, base: 0 } }), rnd), (P) => {
  P.fill('#7a5232');
  P.layer((g) => { g.beginPath(); g.ellipse(0, 5.2 * s, 2.4 * s, 2.2 * s, 0, 0, 7); g.fill(); }, col);
  P.layer((g) => { for (let i = 0; i < 16; i++) { const a = i / 16 * 6.283, r = 1.1 * s + (i % 3) * 0.3 * s; g.beginPath(); g.ellipse(Math.cos(a) * r, 5.2 * s + Math.sin(a) * r * 0.9, 0.42 * s, 0.26 * s, a, 0, 7); g.fill(); } }, P2.shade(col, -0.2));
  P.layer((g) => { for (let i = 0; i < 7; i++) { g.beginPath(); g.arc((rnd() - 0.5) * 3 * s, 5.2 * s + (rnd() - 0.5) * 2.6 * s, 0.16 * s, 0, 7); g.fill(); } }, C.red, { depth: 0.6 });
  finish(P);
}, { x, z, cross: true, sway: 0.8 });
function sign(si, x, z, lines, { w = 4.6, h = 1.9, post = 1.4, board = C.blue, ink = C.white, size = 0.62, yaw = 0, scale = 1 } = {}) {
  const pts = P2.fromDrawing((g) => { D.rect(g, -w / 2, post, w, h, 0.18); D.rect(g, -w / 2 + 0.4, 0, 0.24, post + 0.2); D.rect(g, w / 2 - 0.64, 0, 0.24, post + 0.2); }, { w: w + 0.1, h: post + h + 0.05, name: 'sign' });
  return put(si, pts, (P) => {
    P.fill(C.wood); P.marks('hatch', { color: C.woodD, alpha: 0.35, size: 0.05, angle: 1.5 });
    P.layer((g) => D.rect(g, -w / 2, post, w, h, 0.18), board, { rim: 0.6 });
    P.layer((g) => { g.lineWidth = 0.08; g.strokeStyle = P2.rgba(ink, 0.7); g.beginPath(); g.roundRect(-w / 2 + 0.18, post + 0.18, w - 0.36, h - 0.36, 0.12); g.stroke(); }, ink, { shadow: 0, lip: 0 });
    P.draw((g) => lines.forEach((s, i) => text(g, s, 0, post + h / 2 + (lines.length - 1) * size * 0.62 - i * size * 1.24, size, ink)));
    finish(P);
  }, { x, z, yaw, scale });
}
function questionSign(si, x, z) {
  const pts = P2.fromDrawing((g) => { D.ell(g, 0, 3.4, 1.15, 1.15); D.rect(g, -0.12, 0, 0.24, 2.6); }, { w: 2.4, h: 4.6, name: 'question' });
  return put(si, pts, (P) => { P.fill(C.wood); P.layer((g) => D.ell(g, 0, 3.4, 1.15, 1.15), C.red, { rim: 0.6 }); P.layer((g) => D.ell(g, 0, 3.4, 0.92, 0.92), C.white); P.draw((g) => text(g, '?', 0, 3.3, 1.7, C.blue)); finish(P); }, { x, z, yaw: -0.2, sway: 0.3 });
}
function bunting(si, x, z, cols, { w = 7, h = 3.6 } = {}) {
  const sag = (u) => h - 0.15 - Math.sin(u * Math.PI) * 0.7, n = 7;
  const draw = (g, ink = (c) => c) => {
    g.fillStyle = ink(C.woodD); D.rect(g, -w / 2, 0, 0.2, h + 0.2); D.rect(g, w / 2 - 0.2, 0, 0.2, h + 0.2);
    g.fillStyle = ink('#e9dcc0'); for (let i = 0; i <= 120; i++) { const u = i / 120; D.ell(g, -w / 2 + 0.1 + u * (w - 0.2), sag(u), 0.12, 0.09); }
    for (let i = 0; i < n; i++) { const u = (i + 0.5) / n, fx = -w / 2 + u * w, fy = sag(u); g.fillStyle = ink(cols[i % cols.length]); D.poly(g, [[fx - 0.4, fy + 0.08], [fx + 0.4, fy + 0.08], [fx, fy - 0.95]]); }
  };
  return put(si, P2.fromDrawing((g) => draw(g), { w: w + 0.1, h: h + 0.3, name: 'bunting' }), (P) => { P.fill(C.woodD); P.parts((g, ink) => draw(g, ink)); finish(P); }, { x, z, sway: 0.4 });
}

// ---- the image-model pieces: cut out of their flat backdrop, then stood up as laminated paper cutouts ------------------
/** The backdrop (the corners' colour) flooded in from the border; a soft edge; trimmed to the piece. */
function cutOut(img) {
  const W = img.naturalWidth, Hh = img.naturalHeight, c = document.createElement('canvas'); c.width = W; c.height = Hh;
  const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0);
  const im = g.getImageData(0, 0, W, Hh), d = im.data;
  const corner = []; for (const [cx, cy] of [[0, 0], [W - 16, 0], [0, Hh - 16], [W - 16, Hh - 16]]) for (let y = cy; y < cy + 16; y++) for (let x = cx; x < cx + 16; x++) corner.push((y * W + x) * 4);
  const med = [0, 1, 2].map((k) => corner.map((p) => d[p + k]).sort((a, b) => a - b)[corner.length >> 1]);
  const dist = (p) => Math.hypot(d[p] - med[0], d[p + 1] - med[1], d[p + 2] - med[2]);
  const T0 = 22, T1 = 58, seen = new Uint8Array(W * Hh), stack = [];
  for (let x = 0; x < W; x++) stack.push(x, (Hh - 1) * W + x);
  for (let y = 0; y < Hh; y++) stack.push(y * W, y * W + W - 1);
  while (stack.length) {
    const i = stack.pop(); if (seen[i]) continue;
    const dd = dist(i * 4); if (dd >= T1) continue;
    seen[i] = 1; d[i * 4 + 3] = Math.round(255 * Math.max(0, (dd - T0) / (T1 - T0)));
    const x = i % W, y = (i - x) / W;
    if (x > 0) stack.push(i - 1); if (x < W - 1) stack.push(i + 1); if (y > 0) stack.push(i - W); if (y < Hh - 1) stack.push(i + W);
  }
  let x0 = W, y0 = Hh, x1 = 0, y1 = 0;
  for (let y = 0; y < Hh; y++) for (let x = 0; x < W; x++) if (d[(y * W + x) * 4 + 3] > 40) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  g.putImageData(im, 0, 0);
  if (x1 <= x0 || y1 <= y0) return c;
  const out = document.createElement('canvas'); out.width = x1 - x0 + 5; out.height = y1 - y0 + 3;
  out.getContext('2d').drawImage(c, x0 - 2, y0 - 2, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}
const CUT = {};
// a framed photo is shown whole, never cut out of a backdrop
await Promise.all(Object.entries(recipe.images).map(async ([key, file]) => { const im = new Image(); im.src = `./${file}`; await im.decode(); CUT[key] = key.startsWith('photo:') ? im : cutOut(im); }));
const rock = [];
function cutout(si, key, x, z, height, { yaw = 0, sway = 0, wiggle = false } = {}) {
  const art = CUT[key]; if (!art) return null;
  const n = imageCard(art, { height, paper: H.paper, rim: 0, back: 'kraft', maxPx: 1400 });
  const h = put(si, null, null, { node: n, x, z, yaw, height, sway }); h.card = n;
  if (wiggle) rock.push(h);
  return h;
}
const heightFor = (key, tall, wide) => { const a = CUT[key]; return a && a.width / a.height > 1.25 ? wide : tall; };

// ---- the stations: the hook asks, each fact line shows the breed and its prop, the ending waves goodbye ---------------
function ideaStation(s, i) {
  const line = LINES[i], last = i === LINES.length - 1, art = line.prop && CUT[line.prop];
  if (art && line.prop.startsWith('photo:')) {
    const w = art.naturalWidth || art.width, h = art.naturalHeight || art.height, height = Math.min(9.2, 9 * h / w);
    const n = imageCard(art, { height, paper: H.paper, rim: 0, back: 'kraft', maxPx: 1400 });
    put(i, null, null, { node: n, x: s.x - 0.3, z: s.z + 0.2, yaw: 0, height, sway: 0.05 });
  } else if (art) cutout(i, line.prop, s.x - 0.3, s.z + 0.2, heightFor(line.prop, 8.6, 6.4), { sway: 0.08 });
  if (i === 0 && /\?\s*$/.test(line.text)) questionSign(i, s.x + 6.2, s.z - 2.4);
  if (last) { questionSign(i, s.x - 2.6, s.z + 0.4); sign(i, s.x + 2.8, s.z - 1.4, ['FOLLOW', 'for more!'], { board: C.blue, w: 4.4, h: 2.4, size: 0.66, yaw: -0.2 }); }
}
ST.forEach((s, i) => {
  if (IDEA) ideaStation(s, i);
  const line = LINES[i], last = i === LINES.length - 1, pose = CUT[line.pose] ? line.pose : 'sit';
  if (!IDEA) {
    cutout(i, pose, s.x - (line.prop ? 1.6 : 0.4), s.z + 0.2, heightFor(pose, 5.6, 4.0), { wiggle: true });
    if (line.prop && CUT[line.prop]) cutout(i, line.prop, s.x + 2.9, s.z - 1.6, heightFor(line.prop, 4.6, 3.6), { yaw: -0.12, sway: 0.15 });
    else if (i === 0) questionSign(i, s.x + 3.4, s.z - 1.2);
    else if (last) sign(i, s.x + 2.8, s.z - 1.4, ['FOLLOW', 'for more!'], { board: C.blue, w: 4.4, h: 2.4, size: 0.66, yaw: -0.2 });
  }
  if (i === 0 || last) bunting(i, s.x, s.z - 5, last ? [C.gold, C.red, C.blue, C.white] : [C.blue, C.white, C.red], { w: last ? 9 : 7.5 });
  // dressing round the plaza and big near pieces the lens blurs along the bottom (the miniature read)
  bush(i, s.x - 5.6, s.z - 1.6, 0.9, i % 2 ? C.sageD : C.sage); flowers(i, s.x - 3.4, s.z + 2.2, [C.red, C.white, C.gold, C.blue][i % 4]);
  bush(i, s.x + 6.2, s.z - 3.2, 0.9); tree(i, s.x - 7.8, s.z - 7.5); tree(i, s.x + 7.4, s.z - 8.2, 0.9, '#9aa65a');
  bush(i, s.x - 6.5, s.z + 8.5, 1.3, C.sageD); flowers(i, s.x + 1.5, s.z + 10, [C.red, C.gold, C.white][i % 3]); bush(i, s.x + 7.5, s.z + 7.5, 1.2); tree(i, s.x - 11, s.z + 4, 0.9);
});
// fill along the lane between the stations, kept off the lane and the plazas
{
  const r = P2.rng(seed % 9973 + 5), free = (x, z) => lane.dist(x, z) > 3.2 && ST.every((s) => Math.hypot((x - s.x) / 9, (z - s.z) / 7) > 1);
  for (let z = 24; z > ST.at(-1).z - 24; z -= 2.4) for (const side of [-1, 1]) {
    const near = laneCtrl.reduce((a, c) => (Math.abs(c[1] - z) < Math.abs(a[1] - z) ? c : a)), x = near[0] + side * (6 + r() * 16);
    if (!free(x, z)) continue;
    const si = ST.reduce((b, s, k) => (Math.abs(s.z - z) < Math.abs(ST[b].z - z) ? k : b), 0), k = r();
    if (k < 0.35) bush(si, x, z, 0.8 + r() * 0.4, r() < 0.5 ? C.sage : C.sageD);
    else if (k < 0.55) tree(si, x, z, 0.8 + r() * 0.3, r() < 0.5 ? '#7f9a55' : '#9aa65a');
    else if (k < 0.75) flowers(si, x, z, [C.red, C.white, C.gold, C.blue][Math.floor(r() * 4)]);
  }
}

// ---- the film: the camera glides station to station; each station rises as the camera arrives ---------------------
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const GLIDE = 0.8;
const shotState = (i, t) => {
  const [s0] = SHOTS[i], s1 = i + 1 < SHOTS.length ? SHOTS[i + 1][0] : END, u = smooth(s0 - 0.4, s1 + 0.4, t), st = ST[i];
  return { tx: st.x, tz: st.z, azim: st.azim[0] + (st.azim[1] - st.azim[0]) * u, dist: st.dist[0] + (st.dist[1] - st.dist[0]) * u };
};
const cam = (t) => {
  let i = 0; while (i + 1 < SHOTS.length && t >= SHOTS[i + 1][0] - GLIDE / 2) i++;
  let c = shotState(i, t);
  if (i > 0) { const k = smooth(SHOTS[i][0] - GLIDE / 2, SHOTS[i][0] + GLIDE / 2, t); if (k < 1) { const p = shotState(i - 1, t); c = Object.fromEntries(Object.keys(c).map((key) => [key, p[key] + (c[key] - p[key]) * k])); } }
  return c;
};
H.setCameraController((t, dt, ctx) => {
  const c = cam(t), tgt = [c.tx, 2.2, c.tz - 5];
  ctx.target.set(...tgt);
  ctx.camera.position.set(...polarCameraPos({ target: tgt, azim: c.azim, pitchDeg: 45, dist: c.dist, time: t, drift: 0.1 }));
  ctx.camera.lookAt(ctx.target);
  ctx.setFocus(c.tx, 1.6, c.tz);
  ctx.fitShadow(ctx.lights, ctx.target);
});
groups.forEach((hs, i) => H.cue(i === 0 ? 0.15 : Math.max(0.2, SHOTS[i][0] - 0.75), () => hs.slice().sort((a, b) => b.z - a.z).forEach((h, k) => H.fold(h, true, Math.min(1.1, k * 0.05)))));
H.onStep((t) => rock.forEach((h, i) => { h.card.rotation.z = 0.035 * Math.sin(t * 3.2 + i * 1.7); }));   // a small happy wiggle on the base

// ---- captions: a paper label that slides in from the left with one overshoot and out to the right ------------------
const escape = (s) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
// an idea's title parts (e.g. a place and its city) and its years or big numbers are bold
const ideaWords = IDEA ? recipe.breed.split(',').map((part) => part.trim()).filter((part) => part.length > 1).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : [];
const breedPattern = IDEA ? new RegExp(`(${[...ideaWords, '\\b\\d{1,3}(?:,\\d{3})+\\b', '\\b\\d{4}s?\\b'].join('|')})`, 'g') : new RegExp(`(${recipe.breed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?|\\b\\d{3,4}s?\\b)`, 'gi');
const CAPTIONS = LINES.map((line) => escape(line.text).replace(breedPattern, '<b>$1</b>'));
const capEl = document.getElementById('cap');
let shown = -2;
const setCaption = (t) => {
  let i = -1; SHOTS.forEach(([s], k) => { if (t >= s - 0.15) i = k; });
  if (i !== shown) { capEl.innerHTML = i < 0 ? '' : `<div class="label${LINES[i].text.length > 70 ? ' long' : ''}">${CAPTIONS[i]}</div>`; shown = i; }
  const el = capEl.firstChild; if (!el) return;
  const s0 = SHOTS[i][0] - 0.15, s1 = i + 1 < SHOTS.length ? SHOTS[i + 1][0] - 0.15 : END + 1, a = t - s0, b = s1 - t;
  const inK = a < 0.5 ? 1 - Math.pow(1 - a / 0.5, 3) * Math.cos(a / 0.5 * 2.2) : 1, outK = b < 0.25 ? b / 0.25 : 1;
  el.style.transform = `translateX(${(1 - inK) * -1100 + (1 - outK) * 1100}px) rotate(${-1.2 + (1 - inK) * -6}deg)`;
};
H.onStep((t) => setCaption(t));
H.onRestart(() => { shown = -2; setCaption(0); });

// ---- music: a bright felt-piano tune composed here (no audio files), seeded per video: one of two progressions in
// one of three keys, a harp run as each spot rises and a bell at the goodbye. Used when the recipe has no music file.
if (recipe.pageMusic) {
  const pick = P2.rng(seed % 7919 + 11), key = [0, 2, -3][Math.floor(pick() * 3)], up = (m) => m + key;
  const F = { chord: [53, 57, 60, 65], bass: [[0, 41], [2, 48]], melody: [[0, 72], [1, 77], [1.5, 76], [2, 74], [3, 72]] };
  const C = { chord: [52, 55, 60, 64], bass: [[0, 36], [2, 43]], melody: [[0, 72], [1, 76], [2, 79], [3, 76]] };
  const Dm = { chord: [50, 57, 62, 65], bass: [[0, 38], [2, 45]], melody: [[0, 74], [1, 77], [1.5, 76], [2, 74], [3, 69]] };
  const Bb = { chord: [50, 58, 62, 65], bass: [[0, 34], [2, 41]], melody: [[0, 74], [1, 72], [2, 70], [3, 72], [3.5, 74]] };
  const bars = (pick() < 0.5 ? [F, C, Dm, Bb] : [F, Dm, Bb, C]).map((bar) => ({
    beats: 4, chordVel: 0.11, chord: bar.chord.map(up), bass: bar.bass.map(([b, m]) => [b, up(m), 0.2]), melody: bar.melody.map(([b, m]) => [b, up(m), 0.19]),
  }));
  const score = {
    bpm: 104, gain: 0.5, seed: seed % 997 + 3, startOffset: 0.15, fadeIn: 0.4, fadeOut: 1.4, bars,
    flourishes: SHOTS.slice(1).map(([t]) => ({ t: Math.max(0.2, t - 0.75), notes: [65, 69, 72, 77].map(up), step: 0.07, vel: 0.12 })),
    bells: [{ t: Math.max(0.5, END - 1.6), midi: up(77), vel: 0.1 }],
  };
  H.setMusicRenderer((seconds, sampleRate, from) => renderScoreOffline(score, seconds, { sampleRate, from }));
}
window.__film = { END, fps: recipe.fps ?? 30 };
H.start();
