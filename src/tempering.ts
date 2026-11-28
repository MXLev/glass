import type { Config } from "./config.ts";
import type { Mesh } from "./mesh.ts";

// Reduced fracture-front model. The unrelaxed fraction stays stored in the pieces.
const RELEASE_FRACTION = 0.35;
const FRONT_SPEED = 1200; // m/s, an assumed effective speed on the hinge graph.

export function residualStress(z: number, thickness: number, compression: number): number {
  return 0.5 * compression * (1 - 3 * (2 * z / thickness) ** 2);
}

export class Tempering {
  readonly initialEnergy: number;
  readonly arrival: Float64Array;
  private readonly reserve: Float64Array;
  private readonly treated: Uint8Array;
  private readonly locked: number;
  private readonly incident: number[][];
  private readonly degree: Uint8Array;
  private readonly entry: Int32Array;
  private readonly opened: Uint8Array;
  readonly compression: number;
  private readonly mesh: Mesh;
  released = 0;

  constructor(config: Config, mesh: Mesh) {
    this.mesh = mesh;
    this.compression = config.surfaceCompression;
    const energyPerVolume = (1 - config.poisson) * this.compression ** 2 / (5 * config.young);
    const front = !mesh.ply || config.plyTreatment === "front" || config.plyTreatment === "both";
    const rear = !!mesh.ply && (config.plyTreatment === "rear" || config.plyTreatment === "both");
    this.initialEnergy = energyPerVolume * mesh.area * ((front ? config.thickness : 0) + (rear ? config.rearThickness : 0));
    this.locked = (1 - RELEASE_FRACTION) * this.initialEnergy;
    this.arrival = new Float64Array(mesh.edges.length).fill(Infinity);
    this.reserve = new Float64Array(mesh.edges.length);
    this.treated = new Uint8Array(mesh.edges.length);
    this.incident = Array.from({ length: mesh.points.length * (mesh.ply ? 2 : 1) }, () => []);
    this.degree = new Uint8Array(this.incident.length);
    this.entry = new Int32Array(mesh.edges.length).fill(-1);
    this.opened = new Uint8Array(mesh.edges.length);
    for (const [i, edge] of mesh.edges.entries()) {
      const backEdge = !!mesh.ply && i >= mesh.ply.edges;
      this.treated[i] = Number(backEdge ? rear : front);
      if (!this.treated[i]) continue;
      const energyPerArea = energyPerVolume * (backEdge ? config.rearThickness : config.thickness);
      if (edge.faces[1] >= 0) {
        const offset = backEdge ? mesh.points.length : 0;
        for (const c of edge.left.slice(0, 2)) this.incident[mesh.cornerVertex[c] + offset].push(i);
      }
      for (const face of edge.faces) {
        if (face >= 0) this.reserve[i] += RELEASE_FRACTION * energyPerArea * mesh.faces[face].area / 3;
      }
    }
  }

  canBreak(i: number, bendingStress: number, elastic: number, time: number): boolean {
    const edge = this.mesh.edges[i];
    if (!this.treated[i]) return bendingStress >= edge.criticalStress && elastic >= edge.fractureWork;
    if (elastic + this.reserve[i] < edge.fractureWork) return false;
    return bendingStress - this.compression >= edge.criticalStress || (Number.isFinite(this.arrival[i]) && time >= this.arrival[i]);
  }

  open(i: number, time: number): void {
    if (!this.treated[i] || this.opened[i]) return;
    this.opened[i] = 1;
    const reserve = this.reserve[i];
    this.released += reserve;
    this.reserve[i] = 0;
    const mesh = this.mesh, edge = mesh.edges[i], offset = mesh.ply && i >= mesh.ply.edges ? mesh.points.length : 0;
    const [a, b] = edge.left.map(c => mesh.cornerVertex[c]);
    const entry = time >= this.arrival[i] ? this.entry[i] : -1;
    for (const [tip, back] of [[a, b], [b, a]]) {
      const previous = this.degree[tip + offset]++;
      if (tip === entry || previous > 0) continue; // stop at an existing crack or a meeting front
      const p = mesh.points[tip], q = mesh.points[back];
      const dx = (p.x - q.x) / edge.length, dy = (p.y - q.y) / edge.length;
      const candidates = [];
      for (const next of this.incident[tip + offset]) {
        if (this.opened[next]) continue;
        const e = mesh.edges[next], v = mesh.cornerVertex[e.left[0]];
        const other = mesh.points[v === tip ? mesh.cornerVertex[e.left[1]] : v];
        const x = (other.x - p.x) / e.length, y = (other.y - p.y) / e.length, forward = dx * x + dy * y;
        if (forward <= 0) continue;
        // Mode-I kink energy release scales as cos^4(theta/2).
        const cost = e.fractureWork / ((1 + forward) * .5) ** 2;
        candidates.push({ next, cost, side: Math.sign(dx * y - dy * x) });
      }
      candidates.sort((u, v) => u.cost - v.cost || u.next - v.next);
      let budget = (reserve - edge.fractureWork) / (entry < 0 ? 2 : 1);
      const sides = new Set<number>();
      for (const { next, cost, side } of candidates) {
        if (cost > budget || sides.has(side) || sides.size === 2) continue;
        budget -= cost; sides.add(side);
        const arrival = time + .5 * (edge.length + mesh.edges[next].length) / FRONT_SPEED;
        if (arrival < this.arrival[next]) { this.arrival[next] = arrival; this.entry[next] = tip; }
      }
    }
  }

  remaining(): number {
    return this.reserve.reduce((sum, value) => sum + value, this.locked);
  }
}
