import type { Point } from "./mesh.ts";

type Triangle = [number, number, number];

// Place boundary nodes exactly on the rails. Farthest-candidate sampling fills
// the interior without imprinting preferred rows on the possible crack paths.
export function specimenTriangles(width: number, height: number, columns: number, random: () => number) {
  const h = width / columns, rows = Math.max(3, Math.round(height / h));
  const dx = width / columns, dy = height / rows;
  const points: Point[] = [];
  const bins = new Map<number, Point[]>();
  const stride = columns + 5;
  const bin = (x: number, y: number) => Math.floor(x / h) + stride * Math.floor(y / h);
  const insert = (x: number, y: number) => {
    const point = { x: x - width / 2, y: y - height / 2 };
    points.push(point);
    const key = bin(x, y), bucket = bins.get(key);
    if (bucket) bucket.push(point); else bins.set(key, [point]);
  };
  for (let i = 0; i <= columns; i++) {
    const x = i === columns ? width : i * dx;
    insert(x, 0); insert(x, height);
  }
  for (let j = 1; j < rows; j++) { insert(0, j * dy); insert(width, j * dy); }
  const count = Math.round(width * height / (Math.sqrt(3) * h * h / 2) + points.length / 2 + 1);
  const margin = Math.min(dx, dy) / 2;
  while (points.length < count) {
    let best = -1, bestX = 0, bestY = 0;
    for (let attempt = 0; attempt < 16; attempt++) {
      const x = margin + random() * (width - 2 * margin), y = margin + random() * (height - 2 * margin);
      const key = bin(x, y);
      let dist = 4 * h * h;
      for (let by = -2; by <= 2; by++) for (let bx = -2; bx <= 2; bx++) {
        const neighbours = bins.get(key + bx + by * stride);
        if (neighbours) for (const p of neighbours) dist = Math.min(dist, (x - width / 2 - p.x) ** 2 + (y - height / 2 - p.y) ** 2);
      }
      if (dist > best) { best = dist; bestX = x; bestY = y; }
    }
    insert(bestX, bestY);
  }
  return { points, faces: delaunay(points, Math.max(width, height)) };
}

function delaunay(points: Point[], extent: number): Triangle[] {
  const n = points.length, r = 32 * extent;
  const sites = [...points, { x: -r, y: -r }, { x: r, y: -r }, { x: 0, y: r }];
  function circle(a: number, b: number, c: number) {
    const p = sites[a], q = sites[b], s = sites[c];
    const u = q.x - p.x, v = q.y - p.y, w = s.x - p.x, t = s.y - p.y;
    const det = 2 * (u * t - v * w);
    if (Math.abs(det) < 1e-14 * extent * extent) return;
    const l = u * u + v * v, k = w * w + t * t;
    const cx = (t * l - v * k) / det, cy = (u * k - w * l) / det;
    return { face: [a, b, c] as Triangle, x: p.x + cx, y: p.y + cy, r2: cx * cx + cy * cy };
  }
  let open = [circle(n, n + 1, n + 2)!];
  const done: Triangle[] = [];
  for (const i of points.map((_, i) => i).sort((a, b) => points[a].x - points[b].x || points[a].y - points[b].y)) {
    const p = points[i], rim = new Map<number, [number, number]>(), keep: typeof open = [];
    for (const tri of open) {
      const x = p.x - tri.x, y = p.y - tri.y;
      if (x > 0 && x * x > tri.r2 + 1e-13) { done.push(tri.face); continue; }
      if (x * x + y * y > tri.r2 + 1e-13) { keep.push(tri); continue; }
      for (let j = 0; j < 3; j++) {
        const a = tri.face[j], b = tri.face[(j + 1) % 3], key = Math.min(a, b) * sites.length + Math.max(a, b);
        if (!rim.delete(key)) rim.set(key, [a, b]);
      }
    }
    for (const [a, b] of rim.values()) {
      const tri = circle(a, b, i);
      if (tri) keep.push(tri);
    }
    open = keep;
  }
  done.push(...open.map(tri => tri.face));
  return done.filter(face => face.every(vertex => vertex < n));
}
