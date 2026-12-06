// Walk grid + path finding for a room. Same algorithm as the client (hallPath / hallNearest / hSeg),
// so a path the server sends is exactly the path the client would have walked.
import { readFileSync } from 'node:fs';

export type Pt = [number, number];

export class Grid {
  readonly T: number;
  readonly W: number;
  readonly H: number;
  private base: Uint8Array;   // walkable floor from the map
  private cells: Uint8Array;  // base minus furniture blockers

  constructor(file: string) {
    const m = JSON.parse(readFileSync(file, 'utf8')) as { T: number; GW: number; GH: number; rows: string[] };
    this.T = m.T; this.W = m.GW; this.H = m.GH;
    this.base = new Uint8Array(this.W * this.H);
    m.rows.forEach((row, y) => { for (let x = 0; x < row.length && x < this.W; x++) { const c = row[x]; if (c === '.' || c === 's') this.base[y * this.W + x] = 1; } });
    this.cells = this.base.slice();
  }

  /** furniture footprints: list of ellipses [cx, cy, rx, ry] in world pixels */
  setBlockers(ells: [number, number, number, number][]) {
    this.cells = this.base.slice();
    for (const [cx, cy, rx, ry] of ells) {
      for (let gy = Math.floor((cy - ry) / this.T); gy <= Math.floor((cy + ry) / this.T); gy++)
        for (let gx = Math.floor((cx - rx) / this.T); gx <= Math.floor((cx + rx) / this.T); gx++) {
          if (gx < 0 || gy < 0 || gx >= this.W || gy >= this.H) continue;
          const px = gx * this.T + this.T / 2, py = gy * this.T + this.T / 2;
          if (((px - cx) / rx) ** 2 + ((py - cy) / ry) ** 2 <= 1) this.cells[gy * this.W + gx] = 0;
        }
    }
  }

  w(gx: number, gy: number) { return gx >= 0 && gy >= 0 && gx < this.W && gy < this.H && this.cells[gy * this.W + gx] === 1; }
  wp(x: number, y: number) { return this.w(Math.floor(x / this.T), Math.floor(y / this.T)); }

  seg(x1: number, y1: number, x2: number, y2: number) {
    const L = Math.hypot(x2 - x1, y2 - y1), n = Math.max(1, Math.ceil(L / 2));   // every 2 px, same as the client
    for (let i = 0; i <= n; i++) if (!this.wp(x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n)) return false;
    return true;
  }

  nearest(x: number, y: number): Pt | null {
    if (this.wp(x, y)) return [x, y];
    const T = this.T, gx = Math.floor(x / T), gy = Math.floor(y / T);
    let best: Pt | null = null, bd = 1e9;
    for (let r = 1; r < 40 && !best; r++)
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r || !this.w(gx + dx, gy + dy)) continue;
        const cx = (gx + dx) * T + T / 2, cy = (gy + dy) * T + T / 2, d = Math.hypot(cx - x, cy - y);
        if (d < bd) { bd = d; best = [cx, cy]; }
      }
    return best;
  }

  /** A* over the cells, then pulled straight where the line stays on the floor. null = no way there */
  path(sx: number, sy: number, tx: number, ty: number): Pt[] | null {
    const T = this.T, W = this.W, N = W * this.H;
    if (!this.wp(sx, sy)) { const n = this.nearest(sx, sy); if (n) [sx, sy] = n; }
    if (!this.wp(tx, ty)) { const n = this.nearest(tx, ty); if (!n) return null; [tx, ty] = n; }
    const s: Pt = [Math.floor(sx / T), Math.floor(sy / T)], g: Pt = [Math.floor(tx / T), Math.floor(ty / T)];
    if (!this.w(g[0], g[1]) || !this.w(s[0], s[1])) return null;
    const gs = new Float32Array(N).fill(1e9), came = new Int32Array(N).fill(-1), closed = new Uint8Array(N), heap: [number, number][] = [];
    const push = (i: number, f: number) => { heap.push([f, i]); let k = heap.length - 1; while (k > 0) { const p = (k - 1) >> 1; if (heap[p][0] <= heap[k][0]) break; [heap[p], heap[k]] = [heap[k], heap[p]]; k = p; } };
    const pop = () => { const top = heap[0], last = heap.pop()!; if (heap.length) { heap[0] = last; let k = 0; for (;;) { const l = 2 * k + 1, r = l + 1; let m = k; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === k) break; [heap[m], heap[k]] = [heap[k], heap[m]]; k = m; } } return top; };
    const si = s[1] * W + s[0], gi = g[1] * W + g[0];
    const h = (x: number, y: number) => { const dx = Math.abs(x - g[0]), dy = Math.abs(y - g[1]); return Math.max(dx, dy) + 0.414 * Math.min(dx, dy); };
    gs[si] = 0; push(si, h(s[0], s[1])); let best = si, bh = h(s[0], s[1]);
    while (heap.length) {
      const [, i] = pop(); if (closed[i]) continue; closed[i] = 1; if (i === gi) break;
      const x = i % W, y = (i / W) | 0; { const hh = h(x, y); if (hh < bh) { bh = hh; best = i; } }
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        if (!dx && !dy) continue; const nx = x + dx, ny = y + dy; if (!this.w(nx, ny)) continue;
        if (dx && dy && (!this.w(x + dx, y) || !this.w(x, y + dy))) continue;
        const ni = ny * W + nx; if (closed[ni]) continue; const c = gs[i] + (dx && dy ? 1.414 : 1);
        if (c < gs[ni]) { gs[ni] = c; came[ni] = i; push(ni, c + h(nx, ny)); }
      }
    }
    let gi2 = gi;
    if (gi !== si && came[gi] < 0) { if (best === si) return []; gi2 = best; tx = (gi2 % W) * T + T / 2; ty = ((gi2 / W) | 0) * T + T / 2; }
    const pts: Pt[] = []; let c = gi2;
    while (c !== -1 && c !== si) { pts.push([(c % W) * T + T / 2, ((c / W) | 0) * T + T / 2]); c = came[c]; }
    pts.reverse(); if (pts.length) pts[pts.length - 1] = [tx, ty];
    const out: Pt[] = []; let cur: Pt = [sx, sy], k = 0;
    // straighten: walk forward and keep the farthest point in a straight line (looks a few points past a blocked one) — same as the client
    while (k < pts.length) { let far = k, miss = 0; for (let j = k + 1; j < pts.length && miss < 8; j++) { if (this.seg(cur[0], cur[1], pts[j][0], pts[j][1])) { far = j; miss = 0; } else miss++; } out.push(pts[far]); cur = pts[far]; k = far + 1; }
    return out;
  }
}
