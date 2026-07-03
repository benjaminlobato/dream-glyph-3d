// Stroke-centerline extraction: binary raster of a glyph -> ordered pen paths.
//
// The font only knows the glyph's outline; the dream needs the path the pen
// travels. So: thin the filled raster to a 1px skeleton (Zhang-Suen), prune
// the little spurs thinning leaves at stroke ends, then walk the skeleton
// edge-by-edge, always preferring to continue straight through junctions —
// which is what a writing hand does, and what makes loops read as one
// continuous line rather than branches.

const NB = [
  [0, -1], [1, -1], [1, 0], [1, 1],
  [0, 1], [-1, 1], [-1, 0], [-1, -1],
]; // P2..P9 order (N, NE, E, SE, S, SW, W, NW)

export function skeletonize(grid, W, H) {
  const g = Uint8Array.from(grid);
  const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H) ? 0 : g[y * W + x];
  let changed = true;
  while (changed) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      const kill = [];
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        if (!g[y * W + x]) continue;
        const p = NB.map(([dx, dy]) => at(x + dx, y + dy));
        const B = p.reduce((a, b) => a + b, 0);
        if (B < 2 || B > 6) continue;
        let A = 0;
        for (let i = 0; i < 8; i++) if (!p[i] && p[(i + 1) % 8]) A++;
        if (A !== 1) continue;
        const [P2, , P4, , P6, , P8] = [p[0], p[1], p[2], p[3], p[4], p[5], p[6]];
        if (pass === 0 ? (P2 * P4 * P6 === 0 && P4 * P6 * P8 === 0)
                       : (P2 * P4 * P8 === 0 && P2 * P6 * P8 === 0)) {
          kill.push(y * W + x);
        }
      }
      if (kill.length) changed = true;
      for (const i of kill) g[i] = 0;
    }
  }
  return g;
}

function neighbors(g, W, H, x, y) {
  const out = [];
  for (const [dx, dy] of NB) {
    const nx = x + dx, ny = y + dy;
    if (nx >= 0 && ny >= 0 && nx < W && ny < H && g[ny * W + nx]) out.push([nx, ny]);
  }
  return out;
}

// Remove skeleton spurs: dead-end twigs shorter than `spur` px that hang off
// a junction. Real stroke ends are longer than that.
function pruneSpurs(g, W, H, spur) {
  for (let iter = 0; iter < 6; iter++) {
    let changed = false;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (!g[y * W + x] || neighbors(g, W, H, x, y).length !== 1) continue;
      const path = [[x, y]];
      let prev = null, cur = [x, y];
      while (path.length <= spur) {
        const nbs = neighbors(g, W, H, cur[0], cur[1])
          .filter(([nx, ny]) => !prev || nx !== prev[0] || ny !== prev[1]);
        if (nbs.length !== 1) {
          if (nbs.length > 1) { // reached a junction: the twig is a spur
            for (const [px, py] of path) g[py * W + px] = 0;
            changed = true;
          }
          break;
        }
        prev = cur; cur = nbs[0]; path.push(cur);
      }
    }
    if (!changed) break;
  }
}

// Reduce the skeleton to a graph — nodes are endpoints and junction
// clusters, edges are the pixel chains between them — then walk it like a
// pen: straightest continuation through junctions, and when a dead end is
// reached while branches remain, retrace back over the drawn line (edge by
// edge) to the nearest missed branch and continue. Each connected piece of
// ink becomes ONE continuous stroke; retraces lie exactly on existing ink.
export function tracePaths(skeleton, W, H, { spur = 7, minLen = 10 } = {}) {
  const g = Uint8Array.from(skeleton);
  pruneSpurs(g, W, H, spur);

  const idx = (x, y) => y * W + x;
  const degAt = (x, y) => neighbors(g, W, H, x, y).length;

  // --- nodes: endpoints (deg 1) and junction clusters (adjacent deg>=3)
  const nodeId = new Int32Array(W * H).fill(-1);
  const nodes = []; // {edges: []}
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (!g[idx(x, y)] || nodeId[idx(x, y)] !== -1 || degAt(x, y) === 2) continue;
    const id = nodes.length;
    nodes.push({ edges: [] });
    const stack = [[x, y]];
    nodeId[idx(x, y)] = id;
    while (stack.length) {
      const [cx, cy] = stack.pop();
      for (const [nx, ny] of neighbors(g, W, H, cx, cy)) {
        if (nodeId[idx(nx, ny)] === -1 && degAt(nx, ny) !== 2) {
          nodeId[idx(nx, ny)] = id;
          stack.push([nx, ny]);
        }
      }
    }
  }

  // --- edges: chains of deg-2 pixels between nodes
  const used = new Uint8Array(W * H);
  const edges = []; // {a, b, pts, visited}
  const addEdge = (a, b, pts) => {
    if (a === b && pts.length < 5) return; // junction-cluster noise
    const e = { a, b, pts, visited: false };
    edges.push(e);
    nodes[a].edges.push(e);
    if (b !== a) nodes[b].edges.push(e);
  };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const ni = nodeId[idx(x, y)];
    if (ni === -1) continue;
    for (const [qx, qy] of neighbors(g, W, H, x, y)) {
      if (nodeId[idx(qx, qy)] !== -1 || used[idx(qx, qy)]) continue;
      const pts = [[x, y], [qx, qy]];
      used[idx(qx, qy)] = 1;
      let prev = [x, y], cur = [qx, qy];
      for (;;) {
        const nbs = neighbors(g, W, H, cur[0], cur[1])
          .filter(([ax, ay]) => !(ax === prev[0] && ay === prev[1]));
        const nodeEnd = nbs.find(([ax, ay]) => nodeId[idx(ax, ay)] !== -1);
        if (nodeEnd) {
          pts.push(nodeEnd);
          addEdge(ni, nodeId[idx(nodeEnd[0], nodeEnd[1])], pts);
          break;
        }
        const nxt = nbs.find(([ax, ay]) => !used[idx(ax, ay)]);
        if (!nxt) { addEdge(ni, ni, pts); break; }
        used[idx(nxt[0], nxt[1])] = 1;
        pts.push(nxt);
        prev = cur; cur = nxt;
      }
    }
  }
  // pure cycles (all deg-2, no node): make one pixel a node with a self-loop
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (!g[idx(x, y)] || used[idx(x, y)] || nodeId[idx(x, y)] !== -1) continue;
    if (degAt(x, y) < 2) { used[idx(x, y)] = 1; continue; }
    const id = nodes.length;
    nodes.push({ edges: [] });
    nodeId[idx(x, y)] = id;
    const pts = [[x, y]];
    used[idx(x, y)] = 1;
    let prev = [x, y];
    let cur = neighbors(g, W, H, x, y)[0];
    while (cur) {
      pts.push(cur);
      if (cur[0] === x && cur[1] === y) break;
      used[idx(cur[0], cur[1])] = 1;
      const nbs = neighbors(g, W, H, cur[0], cur[1]).filter(([ax, ay]) =>
        !(ax === prev[0] && ay === prev[1]) &&
        (!used[idx(ax, ay)] || (ax === x && ay === y)));
      prev = cur;
      cur = nbs.find(([ax, ay]) => !used[idx(ax, ay)]) || nbs[0];
    }
    addEdge(id, id, pts);
  }

  // --- walk the graph
  const orient = (e, from) => (e.a === from ? e.pts : [...e.pts].reverse());
  const paths = [];
  for (;;) {
    let startNode = -1;
    for (let i = 0; i < nodes.length; i++) {
      if (!nodes[i].edges.some((e) => !e.visited)) continue;
      if (nodes[i].edges.length === 1) { startNode = i; break; } // stroke end
      if (startNode === -1) startNode = i;
    }
    if (startNode === -1) break;

    const pen = [];
    const nodeSeq = [startNode];
    const edgeSeq = []; // {e, rev} as traversed; edgeSeq[i]: nodeSeq[i] -> nodeSeq[i+1]
    let cur = startNode;
    for (;;) {
      let cands = nodes[cur].edges.filter((e) => !e.visited);
      if (!cands.length) {
        // retrace over drawn ink to the nearest node with a missed branch
        let back = -1;
        for (let i = nodeSeq.length - 2; i >= 0; i--) {
          if (nodes[nodeSeq[i]].edges.some((e) => !e.visited)) { back = i; break; }
        }
        if (back === -1) break;
        for (let i = nodeSeq.length - 2; i >= back; i--) {
          const { e, rev } = edgeSeq[i];
          pen.push(...(rev ? e.pts : [...e.pts].reverse()));
          nodeSeq.push(nodeSeq[i]);
          edgeSeq.push({ e, rev: !rev });
        }
        cur = nodeSeq[nodeSeq.length - 1];
        cands = nodes[cur].edges.filter((e) => !e.visited);
      }
      let pick = cands[0];
      if (cands.length > 1 && pen.length >= 3) {
        const p0 = pen[pen.length - 3], p1 = pen[pen.length - 1];
        const din = [p1[0] - p0[0], p1[1] - p0[1]];
        let best = -Infinity;
        for (const e of cands) {
          const pts = orient(e, cur);
          const k = Math.min(3, pts.length - 1);
          const dx = pts[k][0] - pts[0][0], dy = pts[k][1] - pts[0][1];
          const n = Math.hypot(dx, dy) || 1;
          const dot = (dx * din[0] + dy * din[1]) / n;
          if (dot > best) { best = dot; pick = e; }
        }
      }
      pick.visited = true;
      pen.push(...orient(pick, cur));
      const nextNode = pick.a === cur ? pick.b : pick.a;
      nodeSeq.push(nextNode);
      edgeSeq.push({ e: pick, rev: pick.a !== cur });
      cur = nextNode;
    }
    if (pen.length >= minLen) paths.push(pen.map(([x, y]) => ({ x, y })));
  }
  paths.sort((a, b) => b.length - a.length); // main stroke first
  return paths;
}

// Smooth the pixel staircase and resample to evenly spaced points.
export function smoothResample(path, { passes = 3, window: win = 5, step = 2.5 } = {}) {
  let pts = path;
  const half = Math.floor(win / 2);
  for (let k = 0; k < passes; k++) {
    pts = pts.map((_, i) => {
      let sx = 0, sy = 0, n = 0;
      for (let j = Math.max(0, i - half); j <= Math.min(pts.length - 1, i + half); j++) {
        sx += pts[j].x; sy += pts[j].y; n++;
      }
      return { x: sx / n, y: sy / n };
    });
  }
  // cumulative arc length, then linear interpolation at even intervals
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
  }
  const total = cum[cum.length - 1];
  const n = Math.max(2, Math.round(total / step));
  const out = [];
  let seg = 1;
  for (let k = 0; k <= n; k++) {
    const s = (k / n) * total;
    while (seg < pts.length - 1 && cum[seg] < s) seg++;
    const t = (s - cum[seg - 1]) / Math.max(cum[seg] - cum[seg - 1], 1e-9);
    out.push({
      x: pts[seg - 1].x + (pts[seg].x - pts[seg - 1].x) * t,
      y: pts[seg - 1].y + (pts[seg].y - pts[seg - 1].y) * t,
    });
  }
  return out;
}
