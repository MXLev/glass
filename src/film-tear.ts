import { partition, partitionFaces, type Mesh, type Topology } from "./mesh.ts";
import type { RigidBody } from "./rigid.ts";
import type { Vec3 } from "./math.ts";

// Engineering elongation at break of the reference PVB film (see VALIDATION.md).
export const PVB_BREAK_STRAIN = 2.70;
const LIMIT_SLOPE = Math.sqrt((1 + PVB_BREAK_STRAIN) ** 2 - 1);

export class FilmTears {
  readonly mesh: Mesh;
  readonly broken: Uint8Array;
  readonly bodies: (RigidBody | undefined)[];
  readonly local: (Vec3 | undefined)[];
  topology: Topology;
  count = 0;
  private readonly gradient: Float64Array;
  private readonly minRange: number;

  constructor(layers: Mesh, areaDensity: number) {
    const ply = layers.ply!, faces = layers.faces.slice(0, ply.faces);
    this.mesh = { ...layers, ply: undefined, faces, edges: layers.edges.slice(0, ply.edges),
      cornerVertex: layers.cornerVertex.slice(0, 3 * ply.faces), totalMass: areaDensity * layers.area,
      cornerMass: Float64Array.from({ length: 3 * ply.faces }, (_, c) => areaDensity * faces[Math.floor(c / 3)].area / 3) };
    this.broken = new Uint8Array(ply.edges);
    this.bodies = new Array(ply.faces);
    this.local = new Array(3 * ply.faces);
    this.topology = partition(this.mesh, this.broken);
    this.gradient = new Float64Array(6 * ply.faces);
    let largest = 0;
    for (const [f, face] of faces.entries()) for (let k = 0; k < 3; k++) {
      const [a, b, c] = [k, (k + 1) % 3, (k + 2) % 3].map(j => layers.points[face.vertices[j]]);
      const edge = layers.edges[face.edges[k]], invH = edge.length / (2 * face.area);
      const s = ((b.x - a.x) * (c.x - a.x) + (b.y - a.y) * (c.y - a.y)) / edge.length ** 2;
      const i = 2 * (3 * f + k);
      this.gradient[i] = invH; this.gradient[i + 1] = s;
      largest = Math.max(largest, invH * (1 + Math.abs(s) + Math.abs(1 - s)) / 2);
    }
    this.minRange = LIMIT_SLOPE / largest;
  }

  split(z: Float64Array): boolean {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < z.length; i++) { lo = Math.min(lo, z[i]); hi = Math.max(hi, z[i]); }
    if (hi - lo < this.minRange) return false;
    const nodes = this.topology.cornerNode, before = this.count;
    for (let f = 0; f < this.mesh.faces.length; f++) {
      if (this.bodies[f]) continue;
      const edges = this.mesh.faces[f].edges, first = 3 * f;
      const za = z[nodes[first]], zb = z[nodes[first + 1]], zc = z[nodes[first + 2]];
      if (Math.max(za, zb, zc) - Math.min(za, zb, zc) < this.minRange) continue;
      for (let k = 0; k < 3; k++) {
        const e = edges[k];
        if (this.broken[e] || this.mesh.edges[e].faces[1] < 0) continue;
        const c = first + k, a = z[nodes[c]], b = z[nodes[first + (k + 1) % 3]], opposite = z[nodes[first + (k + 2) % 3]];
        const slope = (opposite - a - this.gradient[2 * c + 1] * (b - a)) * this.gradient[2 * c];
        if (Math.abs(slope) >= LIMIT_SLOPE) { this.broken[e] = 1; this.count++; }
      }
    }
    if (before === this.count) return false;
    this.topology = partition(this.mesh, this.broken);
    return true;
  }

  freePackages(glassBroken: Uint8Array): number[][] {
    if (!this.count) return [];
    const n = this.broken.length;
    // Every film face stays bonded to its matching glass faces. An adjacent
    // stack can be separated only where all three layers have a cut.
    const cut = this.broken.map((value, i) => value && glassBroken[i] && glassBroken[i + n]);
    return partitionFaces(this.mesh, cut).filter(c => !c.supported && !this.bodies[c.faces[0]]).map(c => c.faces);
  }
}
