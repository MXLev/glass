import type { Config } from "./config.ts";
import type { Mesh } from "./mesh.ts";

interface Direction {
  edge: number;
  kinkFactor: number;
  earliest: number;
}

// Through-crack fronts in the annealed plies. Vertex IDs here include the ply.
export class AnnealedTips {
  readonly propagated: Uint8Array;
  readonly openedAt: Float64Array;
  private readonly mesh: Mesh;
  private readonly incident: number[][];
  private readonly boundary: Uint8Array;
  private readonly degree: Uint8Array;
  private readonly pending: Uint8Array;
  private readonly tips = new Map<number, Direction[]>();
  private active?: { incident: number[]; directions: Direction[] }[];
  private readonly front: boolean;
  private readonly rear: boolean;
  private readonly waveSpeed: number;

  constructor(mesh: Mesh, config: Config) {
    this.mesh = mesh;
    this.front = config.plyTreatment === "none" || config.plyTreatment === "rear";
    this.rear = config.plyTreatment === "none" || config.plyTreatment === "front";
    const shearSpeed = Math.sqrt(config.young / (2 * (1 + config.poisson) * config.density));
    this.waveSpeed = shearSpeed * (.862 + 1.14 * config.poisson) / (1 + config.poisson);
    this.propagated = new Uint8Array(mesh.edges.length);
    this.openedAt = new Float64Array(mesh.edges.length).fill(-1);
    this.pending = new Uint8Array(mesh.edges.length);
    this.incident = Array.from({ length: 2 * mesh.points.length }, () => []);
    this.boundary = new Uint8Array(this.incident.length);
    this.degree = new Uint8Array(this.incident.length);
    for (const [i, edge] of mesh.edges.entries()) {
      if (!this.eligible(i)) continue;
      for (let k = 0; k < 2; k++) {
        const v = this.vertex(i, k);
        if (edge.faces[1] < 0) this.boundary[v] = 1;
        else this.incident[v].push(i);
      }
    }
  }

  private eligible(edge: number): boolean {
    return edge < this.mesh.ply!.edges ? this.front : this.rear;
  }

  private vertex(edge: number, end: number): number {
    const offset = edge < this.mesh.ply!.edges ? 0 : this.mesh.points.length;
    return this.mesh.cornerVertex[this.mesh.edges[edge].left[end]] + offset;
  }

  open(i: number, time: number): void {
    if (!this.eligible(i)) return;
    this.openedAt[i] = time;
    this.active = undefined;
    const { edges, points } = this.mesh, edge = edges[i];
    for (let k = 0; k < 2; k++) {
      const tip = this.vertex(i, k);
      if (++this.degree[tip] !== 1 || this.boundary[tip]) {
        this.tips.delete(tip);
        continue;
      }
      const p = points[tip % points.length], prev = points[this.vertex(i, 1 - k) % points.length];
      const directions: Direction[] = [];
      for (const next of this.incident[tip]) {
        if (next === i) continue;
        const far = this.vertex(next, 0) === tip ? this.vertex(next, 1) : this.vertex(next, 0);
        const q = points[far % points.length], length = edges[next].length;
        const cos = ((p.x - prev.x) * (q.x - p.x) + (p.y - prev.y) * (q.y - p.y)) / (edge.length * length);
        if (cos <= 0) continue;
        directions.push({ edge: next, kinkFactor: ((1 + Math.min(1, cos)) / 2) ** 2,
          earliest: time + (edge.length + length) / (2 * this.waveSpeed) });
      }
      this.tips.set(tip, directions);
    }
  }

  // At fixed displacement, removing a hinge releases precisely its stored bending energy.
  // Keep initiation candidates; spend a candidate's energy at most once per step.
  extend(time: number, stress: Float64Array, batch: Int32Array, count: number): number {
    for (let i = 0; i < count; i++) this.pending[batch[i]] = 1;
    const tips = this.active ??= Array.from(this.tips, ([tip, directions]) => ({ incident: this.incident[tip], directions }));
    for (let t = 0; t < tips.length; t++) {
      const { incident, directions } = tips[t];
      let blocked = false;
      for (let j = 0; j < incident.length; j++) if (this.pending[incident[j]]) { blocked = true; break; }
      if (blocked) continue;
      let best: Direction | undefined, bestRatio = 0;
      for (const d of directions) {
        if (time < d.earliest || this.openedAt[d.edge] >= 0) continue;
        const edge = this.mesh.edges[d.edge], angle = stress[d.edge] / edge.stressFactor;
        const ratio = .5 * edge.stiffness * angle ** 2 * d.kinkFactor / edge.fractureWork;
        if (ratio >= 1 && (!best || ratio > bestRatio || (ratio === bestRatio && d.kinkFactor > best.kinkFactor))) {
          best = d;
          bestRatio = ratio;
        }
      }
      if (best) {
        batch[count++] = best.edge;
        this.pending[best.edge] = 1;
        this.propagated[best.edge] = 1;
      }
    }
    for (let i = 0; i < count; i++) this.pending[batch[i]] = 0;
    return count;
  }
}
