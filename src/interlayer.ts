import type { PlateKernel } from "./plate-kernel.ts";
import { DECK_Y, PANE_CENTER_Y, STANDARD_GRAVITY, type Config } from "./config.ts";
import type { Mesh, Topology } from "./mesh.ts";
import { FilmTears } from "./film-tear.ts";
import type { Vec3 } from "./math.ts";
import { bodyPoint } from "./rigid.ts";

export const PVB_DENSITY = 1070; // kg/m³
// Effective transverse Kelvin–Voigt attachment, not measured PVB shear data.
export const BOND_MODULUS = 1e6; // Pa
export const BOND_VISCOSITY = 2; // Pa·s
const MEMBRANE_MODULUS = 3e6; // Pa, effective axial tangent.

export class Interlayer {
  mass: Float64Array;
  z: Float64Array;
  vz: Float64Array;
  force: Float64Array;
  pinned: Uint8Array;
  readonly totalMass: number;
  flexibleMass: number;
  gravityEnergy: number;
  stiffnessBound: number;
  readonly dampingBound: number;
  readonly tears?: FilmTears;
  private inverse: Float64Array;
  private endA: Int32Array;
  private endB: Int32Array;
  private length: Float64Array;
  private axial: Float64Array;
  private readonly stiffnessPerArea: number;
  private readonly viscosityPerArea: number;
  private vertex = new Int32Array();
  private glassNode?: Int32Array;
  private bondK = new Float64Array();
  private bondC = new Float64Array();
  retained = 0;
  energy = 0;
  dissipationRate = 0;
  dissipated = 0;
  maxOpening = 0;
  private readonly config: Config;
  private readonly mesh: Mesh;

  constructor(config: Config, mesh: Mesh) {
    this.config = config;
    this.mesh = mesh;
    const ply = mesh.ply!;
    const vertices = mesh.points.length;
    this.mass = new Float64Array(vertices);
    this.z = new Float64Array(vertices);
    this.vz = new Float64Array(vertices);
    this.force = new Float64Array(vertices);
    this.pinned = new Uint8Array(vertices);
    const areaDensity = PVB_DENSITY * config.filmThickness;
    for (let f = 0; f < ply.faces; f++) {
      const face = mesh.faces[f];
      for (const v of face.vertices) this.mass[v] += areaDensity * face.area / 3;
    }
    this.totalMass = this.mass.reduce((a, b) => a + b, 0);
    this.flexibleMass = this.totalMass;
    this.gravityEnergy = this.mass.reduce((sum, m, v) => sum + m * STANDARD_GRAVITY * (PANE_CENTER_Y + mesh.points[v].y - DECK_Y), 0);
    this.endA = new Int32Array(ply.edges);
    this.endB = new Int32Array(ply.edges);
    this.length = new Float64Array(ply.edges);
    this.axial = new Float64Array(ply.edges);
    const axialRows = new Float64Array(vertices);
    for (let e = 0; e < ply.edges; e++) {
      const edge = mesh.edges[e], [left, right] = edge.left;
      const a = mesh.cornerVertex[left], b = mesh.cornerVertex[right];
      this.endA[e] = a;
      this.endB[e] = b;
      this.length[e] = edge.length;
      const area = edge.faces.reduce((sum, f) => f < 0 ? sum : sum + mesh.faces[f].area / 3, 0);
      const k = MEMBRANE_MODULUS * config.filmThickness * area / edge.length ** 2;
      this.axial[e] = k;
      axialRows[a] += 2 * k;
      axialRows[b] += 2 * k;
      if (edge.supported) this.pinned[a] = this.pinned[b] = 1;
    }
    this.inverse = this.mass.map((m, i) => this.pinned[i] ? 0 : 1 / m);
    this.stiffnessPerArea = 2 * BOND_MODULUS / config.filmThickness;
    this.viscosityPerArea = 2 * BOND_VISCOSITY / config.filmThickness;
    const massFactor = Math.max(4 / areaDensity, 2 / (config.density * Math.min(config.thickness, config.rearThickness)));
    this.stiffnessBound = this.stiffnessPerArea * massFactor + axialRows.reduce((max, k, i) => Math.max(max, k * this.inverse[i]), 0);
    this.dampingBound = this.viscosityPerArea * massFactor;
    if (config.filmFailure === "tearable") {
      this.tears = new FilmTears(mesh, areaDensity);
      this.applyTopology(mesh.cornerVertex);
    }
  }

  nodeAt(corner: number): number { return this.tears?.topology.cornerNode[corner] ?? this.mesh.cornerVertex[corner]; }
  movingInBody(i: number): boolean { return !!this.tears && !!this.tears.bodies[this.tears.topology.nodeFace[i]]; }
  cornerPosition(corner: number, out: Vec3 = [0, 0, 0]): Vec3 {
    const body = this.tears?.bodies[Math.floor(corner / 3)];
    if (body) return bodyPoint(body, this.tears!.local[corner]!, out);
    const p = this.mesh.points[this.mesh.cornerVertex[corner]];
    out[0] = p.x; out[1] = p.y + PANE_CENTER_Y; out[2] = this.z[this.nodeAt(corner)];
    return out;
  }
  split(): boolean {
    if (!this.tears) return false;
    const old = this.tears.topology.cornerNode;
    if (!this.tears.split(this.z)) return false;
    this.applyTopology(old);
    return true;
  }

  private applyTopology(old: Int32Array): void {
    const tears = this.tears!, top = tears.topology, faces = tears.mesh.faces;
    this.mass = top.nodeMass; this.pinned = top.pinned;
    const z = new Float64Array(this.mass.length), vz = new Float64Array(z.length);
    for (const [c, n] of top.cornerNode.entries()) { z[n] = this.z[old[c]]; vz[n] = this.vz[old[c]]; }
    this.z = z; this.vz = vz; this.force = new Float64Array(z.length);
    this.inverse = this.mass.map((m, i) => this.pinned[i] ? 0 : 1 / m);
    const size = 3 * faces.length, rows = new Float64Array(z.length);
    this.endA = new Int32Array(size); this.endB = new Int32Array(size);
    this.axial = new Float64Array(size); this.length = new Float64Array(size);
    for (const [f, face] of faces.entries()) for (let k = 0; k < 3; k++) {
      const c = 3 * f + k, a = top.cornerNode[c], b = top.cornerNode[3 * f + (k + 1) % 3];
      this.endA[c] = a; this.endB[c] = b;
      const rest = this.length[c] = tears.mesh.edges[face.edges[k]].length;
      const stiffness = this.axial[c] = MEMBRANE_MODULUS * this.config.filmThickness * face.area / (3 * rest * rest);
      rows[a] += 2 * stiffness; rows[b] += 2 * stiffness;
    }
    const massFactor = this.dampingBound / this.viscosityPerArea;
    this.stiffnessBound = this.stiffnessPerArea * massFactor + rows.reduce((max, k, i) => Math.max(max, k * this.inverse[i]), 0);
  }

  rebind(topology: Topology): void {
    if (this.tears) {
      const tears = this.tears, n = 3 * tears.mesh.faces.length;
      const pairs = new Map<number, { g: number; p: number; area: number }>();
      this.flexibleMass = 0;
      this.gravityEnergy = 0;
      for (let i = 0; i < this.mass.length; i++) {
        if (this.movingInBody(i)) this.inverse[i] = 0; else this.flexibleMass += this.mass[i];
      }
      for (const [c, g] of topology.cornerNode.entries()) {
        const fc = c % n, f = Math.floor(fc / 3);
        if (tears.bodies[f]) continue;
        const p = this.nodeAt(fc), key = g * this.mass.length + p, area = tears.mesh.faces[f].area / 3;
        const pair = pairs.get(key);
        if (pair) pair.area += area; else pairs.set(key, { g, p, area });
        if (c < n) this.gravityEnergy += tears.mesh.cornerMass[fc] * STANDARD_GRAVITY * (PANE_CENTER_Y + tears.mesh.points[tears.mesh.cornerVertex[fc]].y - DECK_Y);
      }
      this.glassNode = new Int32Array(pairs.size);
      this.vertex = new Int32Array(pairs.size);
      this.bondK = new Float64Array(pairs.size);
      this.bondC = new Float64Array(pairs.size);
      let i = 0;
      for (const bond of pairs.values()) {
        this.glassNode[i] = bond.g; this.vertex[i] = bond.p;
        this.bondK[i] = this.stiffnessPerArea * bond.area;
        this.bondC[i++] = this.viscosityPerArea * bond.area;
      }
      this.retained = topology.components.filter(c => !c.supported && !tears.bodies[c.faces[0] % tears.mesh.faces.length]).length;
      return;
    }
    if (this.vertex.length !== topology.nodeMass.length) {
      this.vertex = new Int32Array(topology.nodeMass.length);
      this.bondK = new Float64Array(this.vertex.length);
      this.bondC = new Float64Array(this.vertex.length);
    }
    for (let c = 0; c < topology.cornerNode.length; c++) this.vertex[topology.cornerNode[c]] = this.mesh.cornerVertex[c];
    for (let node = 0; node < topology.nodeMass.length; node++) {
      const mass = topology.nodeMass[node];
      const thickness = topology.nodeFace[node] < this.mesh.ply!.faces ? this.config.thickness : this.config.rearThickness;
      const area = mass / (this.config.density * thickness);
      this.bondK[node] = this.stiffnessPerArea * area;
      this.bondC[node] = this.viscosityPerArea * area;
    }
    this.retained = topology.components.reduce((n, c) => n + Number(!c.supported), 0);
  }

  bindKernel(kernel: PlateKernel): void {
    kernel.bindFilm(this.vertex, this.glassNode, this.bondK, this.bondC, this.endA, this.endB,
      this.length, this.axial, this.tears?.bodies);
    this.force = kernel.filmForce.subarray(0, this.z.length);
  }

  filmVertex(node: number): number { return this.vertex[node]; }

  evaluate(z: Float64Array, vz: Float64Array, force: Float64Array, kernel?: PlateKernel): void {
    if (kernel) {
      kernel.couple(vz, this.z, this.vz);
      this.energy = kernel.stats[2];
      this.dissipationRate = kernel.stats[3];
      this.maxOpening = kernel.stats[4];
      return;
    }
    this.force.fill(0);
    let energy = 0, power = 0, opening = 0;
    for (let i = 0; i < this.vertex.length; i++) {
      const g = this.glassNode ? this.glassNode[i] : i;
      const j = this.vertex[i], d = z[g] - this.z[j], v = vz[g] - this.vz[j];
      const f = this.bondK[i] * d + this.bondC[i] * v;
      force[g] -= f;
      this.force[j] += f;
      energy += .5 * this.bondK[i] * d * d;
      power += this.bondC[i] * v * v;
      opening = Math.max(opening, Math.abs(d));
    }
    for (let e = 0; e < this.length.length; e++) {
      if (this.tears?.bodies[Math.floor(e / 3)]) continue;
      const a = this.endA[e], b = this.endB[e], dz = this.z[b] - this.z[a], rest = this.length[e];
      const stretched = Math.sqrt(rest * rest + dz * dz);
      const extension = dz * dz / (stretched + rest);
      const f = this.axial[e] * extension * dz / stretched;
      this.force[a] += f;
      this.force[b] -= f;
      energy += .5 * this.axial[e] * extension * extension;
    }
    this.energy = energy;
    this.dissipationRate = power;
    this.maxOpening = opening;
  }

  drift(dt: number, damping: number): void {
    for (let i = 0; i < this.z.length; i++) {
      if (!this.inverse[i]) continue;
      this.vz[i] = damping * this.vz[i] + dt * .5 * this.force[i] * this.inverse[i];
      this.z[i] += dt * this.vz[i];
    }
  }

  finishKick(half: number, damping: number): void {
    for (let i = 0; i < this.vz.length; i++) {
      if (this.inverse[i]) this.vz[i] = damping * (this.vz[i] + half * this.force[i] * this.inverse[i]);
    }
  }
}
