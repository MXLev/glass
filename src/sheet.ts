import { add, cross, normalize, scale, sub, type Vec3 } from "./math.ts";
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

export function sheet(sim: Simulation): SheetGeometry {
  const { mesh, topology, config } = sim;
  const surfaces: number[] = [], lines: number[] = [];
  let rearSurface = 0, rearLine = 0;
  const positions = Array.from(mesh.cornerVertex, (_, corner) => sim.cornerPosition(corner));
  const normals = Array.from({ length: topology.nodeMass.length }, (): Vec3 => [0, 0, 0]);
  for (let i = 0; i < mesh.faces.length; i++) {
    const k = 3 * i, a = positions[k], b = positions[k + 1], c = positions[k + 2];
    const faceNormal = cross(sub(b, a), sub(c, a));
    for (let j = k; j < k + 3; j++) {
      const node = topology.cornerNode[j];
      normals[node] = add(normals[node], faceNormal);
    }
  }
  for (let i = 0; i < normals.length; i++) normals[i] = normalize(normals[i]);
  const offset = (corner: number, direction: number): Vec3 => {
    const h = mesh.ply && corner >= 3 * mesh.ply.faces ? config.rearThickness : config.thickness;
    return add(positions[corner], scale(normals[topology.cornerNode[corner]], direction * h / 2));
  };
  for (const [id, face] of mesh.faces.entries()) {
    if (id === mesh.ply?.faces) { rearSurface = surfaces.length; rearLine = lines.length; }
    const base = 3 * id;
    const front = [offset(base, 1), offset(base + 1, 1), offset(base + 2, 1)];
    const back = [offset(base, -1), offset(base + 1, -1), offset(base + 2, -1)];
    const stress = Math.max(...face.edges.map(e => sim.broken[e] ? 0 : sim.stress[e])) / 1e6;
    const component = topology.faceComponent[id];
    const hue = (0.41 + component * 0.61803398875) % 1;
    for (const k of [0, 1, 2]) surfaces.push(...front[k], ...normals[topology.cornerNode[base + k]], stress, hue, 0);
    for (const k of [0, 2, 1]) surfaces.push(...back[k], ...scale(normals[topology.cornerNode[base + k]], -1), stress, hue, 0);
    for (let k = 0; k < 3; k++) {
      const e = face.edges[k], edge = mesh.edges[e], next = (k + 1) % 3;
      const broken = sim.broken[e];
      const border = edge.faces[1] < 0;
      if (broken || border) {
        const a = front[k], b = front[next], c = back[next], d = back[k];
        const wallNormal = normalize(cross(sub(d, a), sub(b, a)));
        for (const p of [a, d, c, a, c, b]) surfaces.push(...p, ...wallNormal, stress, hue, 1);
      }
      if (broken || edge.faces[0] === id) {
        const style = sim.bodyByFace[id] && (broken || border) ? 3 : broken ? 2 : border ? 1 : 0;
        lines.push(...front[k], style, ...front[next], style, ...back[k], style, ...back[next], style);
      }
    }
  }
  let layers: SheetGeometry["layers"];
  if (sim.film && mesh.ply) {
    const filmStart = surfaces.length, filmLine = lines.length, half = config.filmThickness / 2;
    const film = sim.film;
    for (let f = 0; f < mesh.ply.faces; f++) {
      const face = mesh.faces[f], p = [0, 1, 2].map(k => film.cornerPosition(3 * f + k));
      const n = normalize(cross(sub(p[1], p[0]), sub(p[2], p[0])));
      const top = p.map(point => add(point, scale(n, half))), bottom = p.map(point => add(point, scale(n, -half)));
      for (const i of [0, 1, 2]) surfaces.push(...top[i], ...n, 0, .48, 2);
      for (const i of [0, 2, 1]) surfaces.push(...bottom[i], ...scale(n, -1), 0, .48, 2);
      for (const [i, e] of face.edges.entries()) {
        const edge = mesh.edges[e], next = (i + 1) % 3;
        const torn = film.tears?.broken[e];
        if (!torn && edge.faces[0] !== f) continue;
        const border = edge.faces[1] < 0;
        const style = torn ? 2 : Number(border);
        lines.push(...top[i], style, ...top[next], style);
        if (border || torn) {
          const side = normalize(cross(sub(bottom[i], top[i]), sub(top[next], top[i])));
          for (const v of [top[i], bottom[i], bottom[next], top[i], bottom[next], top[next]]) surfaces.push(...v, ...side, 0, .48, 2);
        }
      }
    }
    layers = { front: [0, rearSurface, 0, rearLine], rear: [rearSurface, filmStart, rearLine, filmLine],
      film: [filmStart, surfaces.length, filmLine, lines.length] };
  }
  return { surfaces: Float32Array.from(surfaces), lines: Float32Array.from(lines), layers };
}
