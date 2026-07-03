import * as THREE from 'three';
import { SVGLoader } from './vendor/SVGLoader.js';
import { mergeGeometries } from './vendor/BufferGeometryUtils.js';
import * as opentype from './vendor/opentype.module.js';
import { skeletonize, tracePaths, smoothResample } from './trace.js';

// ---------------------------------------------------------------------------
// The dream: ඹ is not a flat character — the flat character is the front-on
// projection of a pen line that travels through depth. The stroke starts at
// z=0 and sinks steadily deeper as it is written, so where it crosses itself
// on paper it actually passes over and under in space.
//
// The piece opens flat, indistinguishable from the printed letter. Then it
// begins to turn, and as it turns the z-dimension grows in: the loops
// progressively acquire depth.
//
// Keys: R replay the reveal · T totem of all five prenasalized consonants ·
//       E the solid extruded letter, for comparison.
// ---------------------------------------------------------------------------

const FONT_URL = './fonts/NotoSerifSinhala-Regular.ttf';
const GLYPH = 'ඹ';
const TOTEM_GLYPHS = ['ඟ', 'ඦ', 'ඬ', 'ඳ', 'ඹ']; // the prenasalized family
const FIELD_LEFT = ['ඉ', 'උ', 'එ', 'ඔ', 'ළ'];   // vowels and a curl
const FIELD_RIGHT = ['ම', 'ය', 'ස', 'හ', 'ෆ'];

const DEPTH_RATIO = 0.9;   // total z travel of the pen, as a fraction of glyph height

// looping gesture: flat stillness -> 90° turn (to the right; depth arrives on
// the first turn only) -> hold edge-on -> swing back to center -> pause ->
// again. Depth stays; face-on it merely *looks* flat.
const STILL = 1.2, TURN_OUT = 4.0, HOLD = 1.2, TURN_BACK = 4.0, PAUSE = 1.6;
const MAX_TURN = THREE.MathUtils.degToRad(100); // a little past edge-on
const FADE = 0.8; // fade out at a stage's end, in at the next one's start
const STAGE_DEPTH = [1, 1.5, 2]; // the pen digs deeper at every stage

// --- renderer / scene / camera ---------------------------------------------

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0xffffff);

// orthographic: the flatness of the letter is an artifact of projection, so
// the projection must be honest — face-on, any depth collapses exactly to
// the printed character
const VIEW_H = 20;
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 300);
camera.position.set(0, 0, 44);
function setFrustum() {
  const a = window.innerWidth / window.innerHeight;
  camera.left = -VIEW_H * a / 2;
  camera.right = VIEW_H * a / 2;
  camera.top = VIEW_H / 2;
  camera.bottom = -VIEW_H / 2;
  camera.updateProjectionMatrix();
}
setFrustum();

const material = new THREE.MeshStandardMaterial({
  color: 0x101010,
  roughness: 0.62,
  metalness: 0.04,
  side: THREE.DoubleSide,
});

const keyLight = new THREE.DirectionalLight(0xffffff, 2.4);
keyLight.position.set(6, 8, 10);
scene.add(keyLight);

const rimLight = new THREE.DirectionalLight(0xffffff, 1.6);
rimLight.position.set(-8, -3, -6);
scene.add(rimLight);

scene.add(new THREE.AmbientLight(0xffffff, 0.25));

// --- the pen line: outline -> raster -> skeleton -> ordered stroke ----------

function rasterizeGlyph(font, char, size = 340, pad = 16) {
  const glyph = font.charToGlyph(char);
  const bb = glyph.getPath(0, 0, 1000).getBoundingBox();
  const scale = size / Math.max(bb.x2 - bb.x1, bb.y2 - bb.y1);
  const W = Math.ceil((bb.x2 - bb.x1) * scale) + 2 * pad;
  const H = Math.ceil((bb.y2 - bb.y1) * scale) + 2 * pad;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  glyph.getPath(pad - bb.x1 * scale, pad - bb.y1 * scale, 1000 * scale).draw(ctx);
  const alpha = ctx.getImageData(0, 0, W, H).data;
  const grid = new Uint8Array(W * H);
  let area = 0;
  for (let i = 0; i < W * H; i++) {
    if (alpha[i * 4 + 3] > 128) { grid[i] = 1; area++; }
  }
  return { grid, W, H, pad, area };
}

// Order the pen-lift strokes so each new stroke starts near where the last
// one ended (reversing a stroke when that helps) — keeps z nearly continuous
// across lifts.
function orderStrokes(paths) {
  if (paths.length <= 1) return paths;
  const rest = paths.slice(1);
  const ordered = [paths[0]];
  let end = ordered[0][ordered[0].length - 1];
  while (rest.length) {
    let bi = 0, bd = Infinity, brev = false;
    rest.forEach((p, i) => {
      const d0 = Math.hypot(p[0].x - end.x, p[0].y - end.y);
      const d1 = Math.hypot(p[p.length - 1].x - end.x, p[p.length - 1].y - end.y);
      if (Math.min(d0, d1) < bd) { bd = Math.min(d0, d1); bi = i; brev = d1 < d0; }
    });
    const next = rest.splice(bi, 1)[0];
    if (brev) next.reverse();
    ordered.push(next);
    end = next[next.length - 1];
  }
  return ordered;
}

// Sweep a flat ribbon along a stroke: full stroke width in the letter plane,
// a sliver of ink-thickness in z. The width direction is kept in the xy
// plane (perpendicular to the tangent's xy projection), so face-on the
// ribbon is exactly the drawn stroke.
function ribbonGeometry(pts, halfW, halfT) {
  const n = pts.length;
  const W = [], N = [];
  let prevW = new THREE.Vector3(1, 0, 0);
  let prevT = new THREE.Vector3(1, 0, 0);
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    let T = new THREE.Vector3().subVectors(b, a);
    // at a retrace turnaround the neighbours coincide — keep the last heading
    if (T.lengthSq() < 1e-9) T = prevT.clone(); else T.normalize();
    prevT = T;
    let w = new THREE.Vector3(-T.y, T.x, 0);
    if (w.lengthSq() < 1e-6) w = prevW.clone();
    w.normalize();
    if (w.dot(prevW) < 0) w.negate(); // keep the ribbon from flipping over
    prevW = w;
    W.push(w);
    N.push(new THREE.Vector3().crossVectors(T, w).normalize());
  }
  const corner = (i, sw, sn) => [
    pts[i].x + W[i].x * halfW * sw + N[i].x * halfT * sn,
    pts[i].y + W[i].y * halfW * sw + N[i].y * halfT * sn,
    pts[i].z + W[i].z * halfW * sw + N[i].z * halfT * sn,
  ];
  const pos = [], idx = [];
  // four independent strips (front, back, two edges) so edges stay sharp
  const strips = [
    [[1, 1], [-1, 1]],   // front (+N)
    [[-1, -1], [1, -1]], // back  (-N)
    [[1, -1], [1, 1]],   // +W edge
    [[-1, 1], [-1, -1]], // -W edge
  ];
  for (const [[sw0, sn0], [sw1, sn1]] of strips) {
    const base = pos.length / 3;
    for (let i = 0; i < n; i++) {
      pos.push(...corner(i, sw0, sn0), ...corner(i, sw1, sn1));
    }
    for (let i = 0; i < n - 1; i++) {
      const k = base + i * 2;
      idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
    }
  }
  // end caps
  for (const i of [0, n - 1]) {
    const base = pos.length / 3;
    pos.push(...corner(i, 1, 1), ...corner(i, -1, 1), ...corner(i, -1, -1), ...corner(i, 1, -1));
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

// Where a stroke end butts against other ink — another stroke, or a distant
// part of the same line — extend it a little along its own tangent so the
// ribbons overlap instead of leaving a hairline gap in the flat view.
// Free-standing letter terminals are left as drawn.
function weldEnds(paths, touchDist, step) {
  for (const p of paths) {
    for (const atStart of [true, false]) {
      const eIdx = atStart ? 0 : p.length - 1;
      const e = p[eIdx];
      const near = paths.some((q) => q.some((pt, i) => {
        // along the same line, ignore the end's own neighbourhood
        if (q === p && Math.abs(i - eIdx) * step < touchDist * 2.5) return false;
        return Math.hypot(pt.x - e.x, pt.y - e.y) < touchDist;
      }));
      if (!near) continue;
      const nb = atStart ? p[1] : p[p.length - 2];
      const len = Math.hypot(e.x - nb.x, e.y - nb.y) || 1;
      const ext = {
        x: e.x + ((e.x - nb.x) / len) * touchDist * 0.8,
        y: e.y + ((e.y - nb.y) / len) * touchDist * 0.8,
      };
      if (atStart) p.unshift(ext); else p.push(ext);
    }
  }
  return paths;
}

// A glyph as a written line: ribbons along the traced stroke, with the pen's
// z-position stored per point. setDepth(d) rebuilds the ribbons with z scaled
// by d in [0,1] — d=0 is the flat printed character.
class StrokeGlyph {
  constructor(font, char, targetHeight) {
    const { grid, W, H, pad, area } = rasterizeGlyph(font, char);
    const skel = skeletonize(grid, W, H);
    const skelLen = skel.reduce((a, b) => a + b, 0);
    const penWidthPx = area / (skelLen || 1);
    // the tracer retraces over its own ink at missed branches, so each
    // connected piece of the glyph arrives as one continuous stroke
    const traced = weldEnds(
      orderStrokes(tracePaths(skel, W, H, { spur: 9, minLen: 30 }))
        .map((p) => smoothResample(p, { step: 3 })),
      penWidthPx, 3,
    );

    const ws = targetHeight / (H - 2 * pad); // world units per raster px
    const depth = targetHeight * DEPTH_RATIO;

    // cumulative pen travel across all strokes -> z per point
    let totalLen = 0;
    const lens = traced.map((p) => {
      let l = 0;
      for (let i = 1; i < p.length; i++) l += Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y);
      totalLen += l;
      return l;
    });
    let cum = 0;
    this.strokes = traced.map((p, si) => {
      const pts = [];
      let local = 0;
      for (let i = 0; i < p.length; i++) {
        if (i > 0) local += Math.hypot(p[i].x - p[i - 1].x, p[i].y - p[i - 1].y);
        pts.push(new THREE.Vector3(
          (p[i].x - W / 2) * ws,
          (H / 2 - p[i].y) * ws,
          ((cum + local) / totalLen - 0.5) * depth
        ));
      }
      cum += lens[si];
      return pts;
    });

    const penWidth = (area / (totalLen || 1)) * ws;
    this.halfW = THREE.MathUtils.clamp(penWidth / 2, 0.1, 0.7);
    this.halfT = this.halfW * 0.25; // flat: a sliver of ink-thickness

    this.group = new THREE.Group();
    this.meshes = this.strokes.map(() => {
      const mesh = new THREE.Mesh(undefined, material);
      this.group.add(mesh);
      return mesh;
    });
    this.d = -1;
    this.setDepth(1);
  }

  setDepth(d) {
    if (Math.abs(d - this.d) < 1e-4) return;
    this.d = d;
    this.strokes.forEach((pts, i) => {
      const scaled = pts.map((p) => new THREE.Vector3(p.x, p.y, p.z * d));
      if (this.meshes[i].geometry) this.meshes[i].geometry.dispose();
      this.meshes[i].geometry = ribbonGeometry(scaled, this.halfW, this.halfT);
    });
  }
}

// --- the solid extruded letter (kept for comparison, key E) -----------------

function glyphToShapes(font, char) {
  const path = font.charToGlyph(char).getPath(0, 0, 72);
  const sp = new THREE.ShapePath();
  for (const c of path.commands) {
    switch (c.type) {
      case 'M': sp.moveTo(c.x, -c.y); break;
      case 'L': sp.lineTo(c.x, -c.y); break;
      case 'Q': sp.quadraticCurveTo(c.x1, -c.y1, c.x, -c.y); break;
      case 'C': sp.bezierCurveTo(c.x1, -c.y1, c.x2, -c.y2, c.x, -c.y); break;
      case 'Z': if (sp.currentPath) sp.currentPath.closePath(); break;
    }
  }
  return SVGLoader.createShapes(sp);
}

function buildExtruded(font, char, targetHeight) {
  // the variable font keeps stroke-join overlaps: extrude each solid with a
  // hair of z-stagger so coplanar faces don't z-fight, then merge
  const parts = glyphToShapes(font, char).map((shape, i) => {
    const g = new THREE.ExtrudeGeometry(shape, {
      depth: 7, curveSegments: 16,
      bevelEnabled: true, bevelThickness: 1.1, bevelSize: 0.8, bevelSegments: 4,
    });
    g.translate(0, 0, i * 0.06);
    return g;
  });
  const geo = mergeGeometries(parts);
  parts.forEach((g) => g.dispose());
  geo.center();
  const mesh = new THREE.Mesh(geo, material);
  geo.computeBoundingBox();
  const h = geo.boundingBox.max.y - geo.boundingBox.min.y;
  mesh.scale.setScalar(targetHeight / h);
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}

// --- assemble ----------------------------------------------------------------

const spinner = new THREE.Group();
scene.add(spinner);

const buf = await (await fetch(FONT_URL)).arrayBuffer();
const font = opentype.parse(buf);

const single = new StrokeGlyph(font, GLYPH, 11);
const extruded = buildExtruded(font, GLYPH, 11);

// a totem: letters fused into one column, each letter its own weave
function makeTotem(chars, height) {
  const stack = new THREE.Group();
  const glyphs = [];
  const perGlyph = 6.2;
  let y = 0;
  for (const char of chars) {
    const sg = new StrokeGlyph(font, char, perGlyph);
    glyphs.push(sg);
    sg.group.position.y = y;
    stack.add(sg.group);
    y += perGlyph * 0.86; // slight overlap fuses neighbours
  }
  const box = new THREE.Box3().setFromObject(stack);
  stack.position.y = -(box.max.y + box.min.y) / 2;
  const wrapper = new THREE.Group();
  wrapper.add(stack);
  wrapper.scale.setScalar(height / (box.max.y - box.min.y));
  return { wrapper, glyphs };
}

let totem = null, totemGlyphs = [];
function buildTotem() {
  if (totem) return;
  ({ wrapper: totem, glyphs: totemGlyphs } = makeTotem(TOTEM_GLYPHS, 16));
}

// the field: three totems of different letters. The center column is a clone
// of the main totem (setDepth swaps geometry on the source meshes, so the
// clone re-syncs by reference each frame); the flanks are their own letters.
let multi = null;
const fieldGlyphs = [];
const multiSync = []; // [sourceMesh, cloneMesh]
function buildMulti() {
  if (multi) return;
  buildTotem();
  multi = new THREE.Group();
  const center = totem.clone(true);
  center.scale.multiplyScalar(0.9); // center column stands taller
  const src = [], dst = [];
  totem.traverse((o) => { if (o.isMesh) src.push(o); });
  center.traverse((o) => { if (o.isMesh) dst.push(o); });
  dst.forEach((m, k) => multiSync.push([src[k], m]));
  multi.add(center);
  for (const [x, chars] of [[-7.2, FIELD_LEFT], [7.2, FIELD_RIGHT]]) {
    const t = makeTotem(chars, 16 * 0.76);
    t.wrapper.position.x = x;
    fieldGlyphs.push(...t.glyphs);
    multi.add(t.wrapper);
  }
}

// --- the sequence: single glyph -> totem -> field of totems, looped ---------

const STAGE_LEN = STILL + TURN_OUT + HOLD + TURN_BACK + PAUSE;
let pinned = new URLSearchParams(location.search).has('totem') ? 'totem' : null;
let current = null;
function show(obj) {
  if (current === obj) return;
  if (current) spinner.remove(current);
  spinner.add(obj);
  current = obj;
}
function subjectForStage(i) {
  if (i === 0) return single.group;
  if (i === 1) { buildTotem(); return totem; }
  buildMulti();
  return multi;
}


// --- the reveal ---------------------------------------------------------------

const clock = new THREE.Clock();
let t0 = 0; // reveal start offset, reset by R

const smoothstep = (x) => {
  const t = THREE.MathUtils.clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

window.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (k === 't') { pinned = pinned === 'totem' ? null : 'totem'; t0 = clock.getElapsedTime(); }
  if (k === 'e') { pinned = pinned === 'extrude' ? null : 'extrude'; t0 = clock.getElapsedTime(); }
  if (k === 'r') { t0 = clock.getElapsedTime(); }
});

window.addEventListener('resize', () => {
  setFrustum();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// flat stillness, then looping: turn out to 90° (rightward) -> hold ->
// turn back to center -> pause -> again. Depth arrives on the first turn.
function pose(t) {
  if (t < STILL) return { ry: 0, d: 0, s: 0 };
  const u = t - STILL;
  const cycle = TURN_OUT + HOLD + TURN_BACK + PAUSE;
  const c = u % cycle;
  let s; // 0 = face-on, 1 = edge-on
  if (c < TURN_OUT) s = smoothstep(c / TURN_OUT);
  else if (c < TURN_OUT + HOLD) s = 1;
  else if (c < TURN_OUT + HOLD + TURN_BACK) s = 1 - smoothstep((c - TURN_OUT - HOLD) / TURN_BACK);
  else s = 0;
  const d = u < cycle ? smoothstep(Math.min(c / TURN_OUT, 1)) : 1;
  return { ry: -s * MAX_TURN, d, s };
}

// as the glyph turns, the camera drifts up and to the left, so the edge-on
// view is seen slightly from above; it settles back to dead-center with it
const CAM_R = 44, CAM_AZ = -0.30, CAM_EL = 0.34;
function placeCamera(s) {
  const az = CAM_AZ * s, el = CAM_EL * s;
  camera.position.set(
    CAM_R * Math.sin(az) * Math.cos(el),
    CAM_R * Math.sin(el),
    CAM_R * Math.cos(az) * Math.cos(el)
  );
  camera.lookAt(0, 0, 0);
}

function tick(t) {
  let obj, tt;
  if (pinned === 'extrude') { obj = extruded; tt = t; }
  else if (pinned === 'totem') { buildTotem(); obj = totem; tt = t; }
  else {
    obj = subjectForStage(Math.floor(t / STAGE_LEN) % 3);
    tt = t % STAGE_LEN;
  }
  show(obj);
  const { ry, d, s } = pose(tt);

  // fade out at the end of a stage, in at the start of the next; a pinned
  // subject fades in once and stays
  const fade = pinned
    ? smoothstep(tt / FADE)
    : smoothstep(tt / FADE) * (1 - smoothstep((tt - (STAGE_LEN - FADE)) / FADE));
  material.opacity = fade;
  material.transparent = fade < 1;

  if (obj === single.group) single.setDepth(d * STAGE_DEPTH[0]);
  else if (obj === totem || obj === multi) {
    const k = d * STAGE_DEPTH[obj === multi ? 2 : 1];
    totemGlyphs.forEach((g) => g.setDepth(k));
    if (obj === multi) {
      fieldGlyphs.forEach((g) => g.setDepth(k));
      for (const [a, b] of multiSync) b.geometry = a.geometry;
    }
  }

  spinner.rotation.y = ry;
  placeCamera(s);
  renderer.render(scene, camera);
}

// ?record: no free-running clock — the recorder script drives exact
// timestamps via window.__frame(t) and reads back the canvas
if (new URLSearchParams(location.search).has('record')) {
  buildMulti();
  window.__frame = (t) => {
    tick(t);
    return renderer.domElement.toDataURL('image/png');
  };
  tick(0);
  window.__ready = true;
} else {
  // build the heavier stages in the background so transitions are instant
  setTimeout(buildMulti, 300);
  renderer.setAnimationLoop(() => tick(clock.getElapsedTime() - t0));
}
