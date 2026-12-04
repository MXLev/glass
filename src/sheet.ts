import type { Vec3 } from "./math.ts";
import type { Simulation } from "./simulation.ts";

export type LayerView = "all" | "front" | "rear" | "film";
type Span = [number, number, number, number]; // Float offsets: surfaces from/to, lines from/to.

export interface SheetGeometry {
  surfaces: Float32Array<ArrayBuffer>;
  lines: Float32Array<ArrayBuffer>;
  selected?: Exclude<LayerView, "all">;
  layers?: Record<Exclude<LayerView, "all">, Span>;
}

export function selectLayer(geometry: SheetGeometry, layer: LayerView): SheetGeometry {
  if (!geometry.layers || layer === "all") return geometry;
  const [a, b, c, d] = geometry.layers[layer];
  return { selected: layer, surfaces: geometry.surfaces.subarray(a, b), lines: geometry.lines.subarray(c, d) };
}

function vector(): Vec3 { return [0, 0, 0]; }
function triangle(): [Vec3, Vec3, Vec3] { return [vector(), vector(), vector()]; }

function perpendicular(n: Vec3, a: Vec3, b: Vec3, c: Vec3): void {
  const x = b[0] - a[0], y = b[1] - a[1], z = b[2] - a[2];
  const u = c[0] - a[0], v = c[1] - a[1], w = c[2] - a[2];
  n[0] = y * w - z * v; n[1] = z * u - x * w; n[2] = x * v - y * u;
}
function unit(n: Vec3): void {
  const inverse = 1 / (Math.hypot(n[0], n[1], n[2]) || 1);
  n[0] *= inverse; n[1] *= inverse; n[2] *= inverse;
}
function offset(out: Vec3, p: Vec3, n: Vec3, thickness: number): void {
  out[0] = p[0] + n[0] * thickness;
  out[1] = p[1] + n[1] * thickness;
  out[2] = p[2] + n[2] * thickness;
}

// Corners of a flexural node share a physical position. A split creates
// a new topology and hence a new scratchpad. Never reuse transferred outputs.
const scratch = new WeakMap<Simulation["topology"], { corner: Int32Array; pos: Vec3[]; normal: Vec3[] }>();
function workspace(sim: Simulation) {
  const t = sim.topology;
  let cache = scratch.get(t);
  if (!cache) {
    const n = t.nodeMass.length, corner = new Int32Array(n);
    for (let c = 0; c < t.cornerNode.length; c++) corner[t.cornerNode[c]] = c;
    cache = { corner, pos: Array.from({ length: n }, vector), normal: Array.from({ length: n }, vector) };
    scratch.set(t, cache);
  }
  return cache;
}

export function sheet(sim: Simulation): SheetGeometry {
  const { mesh, topology, config, film } = sim;
  const { corner, pos, normal } = workspace(sim), nodes = topology.cornerNode;
  let glassWalls = 0, filmWalls = 0, glassLines = mesh.edges.length, filmLines = mesh.ply?.edges ?? 0;
  for (let e = 0; e < mesh.edges.length; e++) {
    const boundary = mesh.edges[e].faces[1] < 0;
    if (boundary) glassWalls++;
    else if (sim.broken[e]) { glassWalls += 2; glassLines++; }
    if (mesh.ply && e < mesh.ply.edges) {
      if (boundary) filmWalls++;
      else if (film?.tears?.broken[e]) { filmWalls += 2; filmLines++; }
    }
  }
  const surfaces = new Float32Array(54 * (mesh.faces.length + glassWalls + (mesh.ply?.faces ?? 0) + filmWalls));
  const lines = new Float32Array(16 * glassLines + 8 * filmLines);
  let s = 0, l = 0, rearSurface = 0, rearLine = 0;
  function vertex(p: Vec3, n: Vec3, sign: number, stress: number, hue: number, kind: number): void {
    surfaces[s++] = p[0]; surfaces[s++] = p[1]; surfaces[s++] = p[2];
    surfaces[s++] = n[0] * sign; surfaces[s++] = n[1] * sign; surfaces[s++] = n[2] * sign;
    surfaces[s++] = stress; surfaces[s++] = hue; surfaces[s++] = kind;
  }
  function line(a: Vec3, b: Vec3, kind: number): void {
    lines[l++] = a[0]; lines[l++] = a[1]; lines[l++] = a[2]; lines[l++] = kind;
    lines[l++] = b[0]; lines[l++] = b[1]; lines[l++] = b[2]; lines[l++] = kind;
  }

  for (let i = 0; i < corner.length; i++) {
    sim.cornerPosition(corner[i], pos[i]);
    normal[i][0] = normal[i][1] = normal[i][2] = 0;
  }
  const n = vector(), side = vector(), front = triangle(), back = triangle(), filmPos = triangle();
  for (let c = 0; c < nodes.length; c += 3) {
    perpendicular(n, pos[nodes[c]], pos[nodes[c + 1]], pos[nodes[c + 2]]);
    for (let j = c; j < c + 3; j++) {
      const v = normal[nodes[j]];
      v[0] += n[0]; v[1] += n[1]; v[2] += n[2];
    }
  }
  for (const v of normal) unit(v);
  function wall(k: number, next: number, stress: number, hue: number, kind: number): void {
    const a = front[k], b = front[next], c = back[next], d = back[k];
    perpendicular(side, a, d, b); unit(side);
    vertex(a, side, 1, stress, hue, kind); vertex(d, side, 1, stress, hue, kind); vertex(c, side, 1, stress, hue, kind);
    vertex(a, side, 1, stress, hue, kind); vertex(c, side, 1, stress, hue, kind); vertex(b, side, 1, stress, hue, kind);
  }
  for (let id = 0; id < mesh.faces.length; id++) {
    if (id === mesh.ply?.faces) { rearSurface = s; rearLine = l; }
    const base = 3 * id, face = mesh.faces[id];
    const half = (mesh.ply && id >= mesh.ply.faces ? config.rearThickness : config.thickness) / 2;
    const hue = (0.41 + topology.faceComponent[id] * 0.61803398875) % 1;
    let stress = 0;
    for (let k = 0; k < 3; k++) {
      const node = nodes[base + k], e = face.edges[k];
      offset(front[k], pos[node], normal[node], half); offset(back[k], pos[node], normal[node], -half);
      if (!sim.broken[e]) stress = Math.max(stress, sim.stress[e]);
    }
    stress /= 1e6;
    for (let k = 0; k < 3; k++) vertex(front[k], normal[nodes[base + k]], 1, stress, hue, 0);
    for (let k = 0; k < 3; k++) {
      const j = (3 - k) % 3;
      vertex(back[j], normal[nodes[base + j]], -1, stress, hue, 0);
    }
    for (let k = 0; k < 3; k++) {
      const next = (k + 1) % 3, e = face.edges[k], edge = mesh.edges[e];
      const broken = sim.broken[e], border = edge.faces[1] < 0;
      if (broken || border) wall(k, next, stress, hue, 1);
      if (broken || edge.faces[0] === id) {
        const style = sim.bodyByFace[id] && (broken || border) ? 3 : broken ? 2 : border ? 1 : 0;
        line(front[k], front[next], style); line(back[k], back[next], style);
      }
    }
  }
  let layers: SheetGeometry["layers"];
  if (film && mesh.ply) {
    const filmStart = s, filmLine = l, half = config.filmThickness / 2;
    for (let f = 0; f < mesh.ply.faces; f++) {
      const face = mesh.faces[f];
      for (let k = 0; k < 3; k++) film.cornerPosition(3 * f + k, filmPos[k]);
      perpendicular(n, filmPos[0], filmPos[1], filmPos[2]); unit(n);
      for (let k = 0; k < 3; k++) {
        offset(front[k], filmPos[k], n, half); offset(back[k], filmPos[k], n, -half);
        vertex(front[k], n, 1, 0, .48, 2);
      }
      for (let k = 0; k < 3; k++) vertex(back[(3 - k) % 3], n, -1, 0, .48, 2);
      for (let k = 0; k < 3; k++) {
        const e = face.edges[k], edge = mesh.edges[e], next = (k + 1) % 3, torn = film.tears?.broken[e];
        if (!torn && edge.faces[0] !== f) continue;
        const border = edge.faces[1] < 0;
        line(front[k], front[next], torn ? 2 : Number(border));
        if (border || torn) wall(k, next, 0, .48, 2);
      }
    }
    layers = { front: [0, rearSurface, 0, rearLine], rear: [rearSurface, filmStart, rearLine, filmLine],
      film: [filmStart, s, filmLine, l] };
  }
  return { surfaces, lines, layers };
}
