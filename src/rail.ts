import { STANDARD_GRAVITY } from "./config.ts";
import type { Mesh, Topology } from "./mesh.ts";
import type { Vec3 } from "./math.ts";

interface Rail { axis: 0 | 1; origin: number }
interface Pivot extends Rail { node: number; radius: number; span: number; sin: number; cos: number }

// A piece carried by one straight rail can rotate about that rail. The plate's
// transverse coordinate becomes arc length. An affine tilt is then an exact
// finite rigid rotation, while differences in slope still load the internal hinges.
export class RailMotion {
  private readonly pivots = new Map<number, Pivot>();
  private ordered: Pivot[] = [];
  get active(): boolean { return this.pivots.size > 0; }

  static bind(mesh: Mesh, top: Topology, u: Float64Array, v: Float64Array, previous: RailMotion, old: Topology): RailMotion {
    const motion = new RailMotion();
    if (mesh.ply) return motion;
    const supports = new Map<number, Rail | null>();
    for (const edge of mesh.edges) {
      if (!edge.supported) continue;
      const component = top.faceComponent[edge.faces[0]];
      const a = mesh.points[mesh.cornerVertex[edge.left[0]]], b = mesh.points[mesh.cornerVertex[edge.left[1]]];
      const axis = a.x === b.x ? 0 : 1, origin = axis === 0 ? a.x : a.y;
      const other = supports.get(component);
      if (other === undefined) supports.set(component, { axis, origin });
      else if (other && (axis !== other.axis || origin !== other.origin)) supports.set(component, null);
    }
    for (const [corner, node] of top.cornerNode.entries()) {
      const rail = supports.get(top.faceComponent[Math.floor(corner / 3)]);
      if (!rail || top.pinned[node] || motion.pivots.has(node)) continue;
      const p = mesh.points[mesh.cornerVertex[corner]], span = (rail.axis === 0 ? p.x : p.y) - rail.origin;
      if (!span) continue;
      const inherited = previous.pivots.get(old.cornerNode[corner]);
      if (inherited) { motion.pivots.set(node, { ...inherited, node }); continue; }
      const radius = Math.sign(span) * Math.hypot(span, u[node]);
      const angle = Math.atan(u[node] / span), cos = Math.cos(angle);
      motion.pivots.set(node, { ...rail, node, span, radius, sin: Math.sin(angle), cos });
      u[node] = radius * angle;
      v[node] *= cos; // project the incoming velocity on the allowed tangent
    }
    motion.ordered = Array.from(motion.pivots.values());
    return motion;
  }

  update(u: Float64Array): void {
    for (const p of this.ordered) {
      const angle = u[p.node] / p.radius;
      p.sin = Math.sin(angle); p.cos = Math.cos(angle);
    }
  }
  z(i: number, u: number): number { const p = this.pivots.get(i); return p ? p.radius * p.sin : u; }
  normal(i: number): number { return this.pivots.get(i)?.cos ?? 1; }
  position(i: number, point: Vec3): Vec3 {
    const p = this.pivots.get(i);
    if (p) { point[p.axis] += p.radius * p.cos - p.span; point[2] = p.radius * p.sin; }
    return point;
  }
  velocity(i: number, v: number): Vec3 {
    const result: Vec3 = [0, 0, v], p = this.pivots.get(i);
    if (p) { result[p.axis] = -p.sin * v; result[2] = p.cos * v; }
    return result;
  }
  addGravity(force: Float64Array, mass: Float64Array): void {
    for (const p of this.ordered) if (p.axis === 1) force[p.node] += mass[p.node] * STANDARD_GRAVITY * p.sin;
  }
  potential(mass: Float64Array): number {
    let energy = 0;
    for (const p of this.ordered) if (p.axis === 1) energy += mass[p.node] * STANDARD_GRAVITY * (p.radius * p.cos - p.span);
    return energy;
  }
  reaction(force: Float64Array, vz: Float64Array, mass: Float64Array): number {
    let value = 0;
    for (const p of this.ordered) value += (p.cos - 1) * force[p.node] - mass[p.node] * p.sin * vz[p.node] ** 2 / p.radius;
    return value;
  }
}
