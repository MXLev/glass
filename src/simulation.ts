import { plateKernel, type PlateKernel } from "./plate-kernel.ts";
import {
  AIR_DAMPING, CONTACT_STIFFNESS, DECK_Y, PANE_CENTER_Y, RAMP_TIME, STANDARD_GRAVITY,
  TICK, parseConfig, frontSurfaceZ, sphereLaunchZ, type Config,
} from "./config.ts";
import { makeMesh, partition, type Mesh, type Topology } from "./mesh.ts";
import type { Vec3 } from "./math.ts";
import { advanceBody, bodyPoint, kineticRigid, makeRigidBody, type MassPoint, type RigidBody } from "./rigid.ts";
import { Interlayer } from "./interlayer.ts";
import { Tempering } from "./tempering.ts";
import { RailMotion } from "./rail.ts";
import { AnnealedTips } from "./annealed-tips.ts";

const STEP_SAFETY = 0.82; // Dimensionless h sqrt(λ bound) for velocity Verlet.
// 2 asin(ωh/2)/(ωh) − 1 < 1% at ωh ≤ 0.48, including short-wave modes on the unstructured mesh.
const DISPERSIVE_STEP = 0.48;

export interface SimulationOptions {
  jitter?: number;
  damping?: number;
  fracture?: boolean;
  refinement?: number;
}

export interface CrackEvent {
  time: number;
  brokenEdges: number;
  detached: number;
}

export interface Snapshot {
  time: number;
  tick: number;
  sphereZ: number;
  sphereVz: number;
  aimX: number;
  aimY: number;
  faces: number;
  nodes: number;
  broken: number;
  crackLength: number;
  components: number;
  detached: number;
  mass: number;
  peakStress: number;
  currentStress: number;
  deflection: number;
  contactForce: number;
  framePeakForce: number;
  framePeakStress: number;
  peakForce: number;
  elasticEnergy: number;
  impactorEnergy: number;
  glassKinetic: number;
  gravityEnergy: number;
  fractureWork: number;
  removedElasticEnergy: number;
  contactEnergy: number;
  minimumStep: number;
  frontBroken: number;
  rearBroken: number;
  frontExtensions: number;
  rearExtensions: number;
  retained: number;
  filmMass: number;
  filmKinetic: number;
  filmDeflection: number;
  rearDeflection: number;
  interlayerEnergy: number;
  interlayerDissipation: number;
  interlayerOpening: number;
  filmTears: number;
  residualEnergy: number;
  releasedEnergy: number;
}

function isZero(value: number): boolean { return value === 0; }

function isInTriangle(x: number, y: number, a: { x: number; y: number }, b: typeof a, c: typeof a): boolean {
  const line = (p: typeof a, q: typeof a) => (q.x - p.x) * (y - p.y) - (q.y - p.y) * (x - p.x);
  return line(a, b) >= -1e-12 && line(b, c) >= -1e-12 && line(c, a) >= -1e-12;
}

export class Simulation {
  readonly config: Config;
  readonly mesh: Mesh;
  readonly film?: Interlayer;
  readonly tempering?: Tempering;
  readonly annealedTips?: AnnealedTips;
  readonly broken: Uint8Array;
  readonly stress: Float64Array;
  readonly events: CrackEvent[] = [];
  readonly rigidBodies: RigidBody[] = [];
  readonly bodyByFace: (RigidBody | undefined)[];
  readonly localByCorner: (Vec3 | undefined)[];
  topology: Topology;
  z: Float64Array;
  vz: Float64Array;
  ticks = 0;
  started = false;
  sphereZ: number;
  sphereVz = 0;
  supportImpulse = 0;
  private readonly kernel?: PlateKernel;
  private mobileNodes = new Int32Array();
  private fixedNodes = new Int32Array();
  private fixedFilmNodes = new Int32Array();
  private readonly options: SimulationOptions;
  private sphereRearmed = false;
  private waitingForFrontClearance = false;
  private rail = new RailMotion();
  private zForce: Float64Array;
  private inverseMass: Float64Array;
  private readonly damping: number;
  private readonly fracture: boolean;
  private readonly refinement: number;
  private readonly activeEdges: Int32Array;
  private readonly edgeNodes: Int32Array;
  private activeCount = 0;
  private readonly candidates: Int32Array;
  private candidateCount = 0;
  private aimFace = -1;
  private readonly weightByFace: Float64Array;
  private contactNodes: number[] = [];
  private contactWeights: number[] = [];
  private sphereForce = 0;
  private reaction = 0;
  private loadForce = 0;
  private framePeakForce = 0;
  private framePeakStress = 0;
  private peakForce = 0;
  private currentStress = 0;
  private peakStress = 0;
  private minimumStep = Infinity;
  private maxStep = TICK;
  private brokenCount = 0;
  private rearBroken = 0;
  private frontExtensions = 0;
  private rearExtensions = 0;
  private readonly frontSurface: number;
  private crackLength = 0;
  private fractureWork = 0;
  private removedEnergy = 0;
  private contactEnergy = 0;
  private elasticEnergy = 0;

  constructor(raw: Config, options: SimulationOptions = {}) {
    this.config = parseConfig(raw);
    this.options = { ...options };
    this.damping = options.damping ?? AIR_DAMPING;
    this.fracture = options.fracture ?? true;
    this.refinement = options.refinement ?? 1;
    if (!Number.isInteger(this.refinement) || this.refinement < 1 || this.refinement > 16) {
      throw new Error("Некорректный коэффициент временного уточнения.");
    }
    this.mesh = makeMesh(this.config, options.jitter);
    if (this.config.material === "laminated") this.film = new Interlayer(this.config, this.mesh);
    if (this.film && this.config.plyTreatment !== "both") this.annealedTips = new AnnealedTips(this.mesh, this.config);
    if (this.config.material === "tempered" || (this.film && this.config.plyTreatment !== "none")) this.tempering = new Tempering(this.config, this.mesh);
    this.frontSurface = frontSurfaceZ(this.config);
    const { faces, edges } = this.mesh;
    this.kernel = plateKernel(this.mesh, this.config.filmFailure === "tearable");
    this.broken = new Uint8Array(edges.length);
    this.stress = this.kernel?.stress ?? new Float64Array(edges.length);
    this.bodyByFace = new Array(faces.length);
    this.localByCorner = new Array(this.mesh.cornerVertex.length);
    this.activeEdges = new Int32Array(edges.length);
    this.edgeNodes = new Int32Array(4 * edges.length);
    this.candidates = this.kernel?.candidates ?? new Int32Array(edges.length);
    this.topology = partition(this.mesh, this.broken);
    this.z = new Float64Array(this.topology.nodeMass.length);
    this.vz = new Float64Array(this.z.length);
    this.zForce = this.kernel?.force.subarray(0, this.z.length) ?? new Float64Array(this.z.length);
    this.inverseMass = new Float64Array(this.z.length);

    this.sphereZ = sphereLaunchZ(this.config);
    this.weightByFace = new Float64Array(faces.length);
    this.setFootprint();
    this.rebuildCaches();
  }

  private setFootprint(): void {
    const { aimX, aimY, radius } = this.config, { faces, points } = this.mesh;
    this.aimFace = faces.findIndex(({ vertices: [i, j, k] }) => isInTriangle(aimX, aimY, points[i], points[j], points[k]));
    if (this.aimFace < 0) throw new Error("Точка воздействия не найдена в сетке.");
    const sigma = Math.max(0.55 * radius, 0.50 * this.config.width / this.config.columns);
    for (let index = 0; index < (this.mesh.ply?.faces ?? faces.length); index++) {
      const face = faces[index];
      const [a, b, c] = face.vertices.map(i => points[i]);
      const x = (a.x + b.x + c.x) / 3, y = (a.y + b.y + c.y) / 3;
      const r2 = (x - aimX) ** 2 + (y - aimY) ** 2;
      this.weightByFace[index] = r2 <= 9 * sigma ** 2 ? face.area * Math.exp(-r2 / (2 * sigma ** 2)) : 0;
    }
  }

  aimSphere(aimX: number, aimY: number): void {
    if (this.started || this.config.load !== "impact") throw new Error("Для нового прицела верните сферу на старт.");
    const next = parseConfig({ ...this.config, aimX, aimY });
    this.config.aimX = next.aimX; this.config.aimY = next.aimY;
    this.setFootprint();
    this.rebuildCaches();
  }

  get time(): number { return this.ticks * TICK; }
  get stabilityStep(): number { return this.maxStep; }
  contactSurfaceZ(): number | null {
    if (!this.contactNodes.length) return null;
    return this.frontSurface + this.contactDeflection();
  }

  private contactDeflection(): number {
    let position = 0;
    if (!this.rail.active) {
      for (let i = 0; i < this.contactNodes.length; i++) position += this.contactWeights[i] * this.z[this.contactNodes[i]];
      return position;
    }
    for (let i = 0; i < this.contactNodes.length; i++) {
      const node = this.contactNodes[i];
      position += this.contactWeights[i] * this.rail.z(node, this.z[node]);
    }
    return position;
  }

  start(): void {
    if (this.started) return;
    if (this.ticks !== 0 && !this.sphereRearmed) throw new Error("Сбросьте образец перед новым экспериментом.");
    this.started = true;
    if (this.config.load === "impact") this.sphereVz = -this.config.speed;
    if (this.sphereRearmed) {
      // Preserve the material forces cached at the last Verlet half-step.
      this.evaluateLoad(this.time);
      this.updateReaction();
      this.sphereRearmed = false;
    } else {
      this.evaluate(this.time, false);
    }
  }

  resetSphere(): void {
    if (this.config.load !== "impact") throw new Error("Сфера доступна только при ударе.");
    if (this.loadForce !== 0) {
      this.distributeLoad(-this.loadForce);
      this.loadForce = 0;
      this.updateReaction();
    }
    this.sphereForce = this.loadForce = this.contactEnergy = this.framePeakForce = 0;
    this.sphereZ = sphereLaunchZ(this.config);
    this.sphereVz = 0;
    this.started = false;
    this.sphereRearmed = true;
    this.waitingForFrontClearance = false;
  }

  withRestoredGlass(): Simulation {
    const fresh = new Simulation(this.config, this.options);
    fresh.ticks = this.ticks;
    fresh.started = this.started;
    fresh.sphereRearmed = this.sphereRearmed;
    fresh.sphereZ = this.sphereZ;
    fresh.sphereVz = this.sphereVz;
    // Inserting a new pane around or in front of a passing sphere supplies no contact impulse.
    fresh.waitingForFrontClearance = this.config.load === "impact" && this.sphereZ < fresh.frontSurface + this.config.radius;
    fresh.evaluate(fresh.time, false);
    return fresh;
  }

  initializeDeflection(field: (x: number, y: number) => number): void {
    if (this.started || this.ticks) throw new Error("Начальное смещение задаётся до первого шага.");
    const { cornerNode, pinned } = this.topology;
    for (const [corner, vertex] of this.mesh.cornerVertex.entries()) {
      const node = cornerNode[corner], { x, y } = this.mesh.points[vertex];
      this.z[node] = pinned[node] ? 0 : field(x, y);
    }
    if (this.z.some(value => !Number.isFinite(value))) throw new Error("Начальный прогиб должен быть конечным.");
    if (this.film) {
      for (let c = 0; c < 3 * this.mesh.ply!.faces; c++) {
        const i = this.film.nodeAt(c), p = this.mesh.points[this.mesh.cornerVertex[c]];
        this.film.z[i] = this.film.pinned[i] ? 0 : field(p.x, p.y);
      }
    }
    this.evaluate(0, false);
  }

  private rebuildCaches(): void {
    const { cornerNode, nodeMass, pinned, faceComponent, components, nodeFace } = this.topology;
    const boundedRow = new Float64Array(nodeMass.length);
    this.inverseMass = nodeMass.map((m, id) => pinned[id] || this.bodyByFace[nodeFace[id]] || (!this.film && !components[faceComponent[nodeFace[id]]].supported) ? 0 : 1 / m);
    const mobile: number[] = [], fixed: number[] = [];
    for (let i = 0; i < nodeMass.length; i++) {
      if (this.inverseMass[i]) mobile.push(i);
      if (pinned[i]) fixed.push(i);
    }
    this.mobileNodes = Int32Array.from(mobile);
    this.fixedNodes = Int32Array.from(fixed);
    this.film?.rebind(this.topology);
    if (this.film) {
      const pinnedFilm: number[] = [];
      for (let i = 0; i < this.film.pinned.length; i++) if (this.film.pinned[i]) pinnedFilm.push(i);
      this.fixedFilmNodes = Int32Array.from(pinnedFilm);
      if (this.kernel) this.film.bindKernel(this.kernel);
    }
    let count = 0;
    for (let i = 0; i < this.mesh.edges.length; i++) {
      const edge = this.mesh.edges[i];
      if (edge.faces[1] < 0 || this.broken[i]) continue;
      if (this.bodyByFace[edge.faces[0]]) {
        this.stress[i] = 0;
        continue;
      }
      const offset = 4 * count;
      const a = edge.coefficients;
      const rowScale = edge.stiffness * (Math.abs(a[0]) + Math.abs(a[1]) + Math.abs(a[2]) + Math.abs(a[3]));
      for (let k = 0; k < 4; k++) {
        const node = cornerNode[k === 3 ? edge.right[2] : edge.left[k]];
        this.edgeNodes[offset + k] = node;
        boundedRow[node] += rowScale * Math.abs(edge.coefficients[k]) * this.inverseMass[node];
      }
      this.activeEdges[count++] = i;
    }
    this.activeCount = count;
    this.kernel?.bindHinges(this.mesh, this.activeEdges, this.edgeNodes, count, this.tempering);

    this.contactNodes = [];
    this.contactWeights = [];
    let contactBound = 0;
    if (!this.bodyByFace[this.aimFace]) {
      const weights = new Float64Array(nodeMass.length);
      let weight = 0;
      for (let f = 0; f < this.mesh.faces.length; f++) {
        const w = this.weightByFace[f];
        if (!w || this.bodyByFace[f]) continue;
        for (let k = 0; k < 3; k++) weights[cornerNode[3 * f + k]] += w / 3;
        weight += w;
      }
      for (let i = 0; i < weights.length; i++) {
        if (!weights[i]) continue;
        this.contactNodes.push(i);
        const normalized = weights[i] / weight;
        this.contactWeights.push(normalized);
        contactBound += normalized ** 2 * this.inverseMass[i];
      }
      contactBound = this.config.load === "impact" && weight > 0
        ? CONTACT_STIFFNESS * (contactBound + 1 / this.config.mass) : 0;
    }
    let shellBound = 0;
    for (const row of boundedRow) shellBound = Math.max(shellBound, row);
    const limit = shellBound + contactBound + (this.film?.stiffnessBound ?? 0);
    const safety = this.options.jitter === undefined ? DISPERSIVE_STEP : STEP_SAFETY;
    this.maxStep = limit > 0 ? Math.min(TICK, safety / Math.sqrt(limit)) : TICK;
    if (this.film) this.maxStep = Math.min(this.maxStep, 0.5 / this.film.dampingBound);
  }

  private bend(time: number, allowBreak: boolean): void {
    const force = this.zForce, u = this.z, nodes = this.edgeNodes;
    force.fill(0);
    this.candidateCount = 0;
    let stress = 0, elastic = 0;
    for (let i = 0; i < this.activeCount; i++) {
      const index = this.activeEdges[i], edge = this.mesh.edges[index], offset = 4 * i;
      const [a, b, c, d] = edge.coefficients;
      const n0 = nodes[offset], n1 = nodes[offset + 1], n2 = nodes[offset + 2], n3 = nodes[offset + 3];
      const angle = a * u[n0] + b * u[n1] + c * u[n2] + d * u[n3];
      const moment = edge.stiffness * angle;
      force[n0] -= moment * a;
      force[n1] -= moment * b;
      force[n2] -= moment * c;
      force[n3] -= moment * d;
      const surfaceStress = Math.abs(angle) * edge.stressFactor;
      const energy = 0.5 * moment * angle;
      this.stress[index] = surfaceStress;
      stress = Math.max(stress, surfaceStress);
      elastic += energy;
      if (allowBreak && (this.tempering ? this.tempering.canBreak(index, surfaceStress, energy, time)
        : surfaceStress >= edge.criticalStress && energy >= edge.fractureWork)) {
        this.candidates[this.candidateCount++] = index;
      }
    }
    this.currentStress = stress;
    this.elasticEnergy = elastic;
  }

  private evaluate(time: number, allowBreak: boolean): void {
    const kernel = this.kernel;
    if (kernel) {
      this.candidateCount = kernel.bend(this.z, this.activeCount, allowBreak, time, this.tempering?.compression ?? 0);
      this.currentStress = kernel.stats[0];
      this.elasticEnergy = kernel.stats[1];
    } else {
      this.bend(time, allowBreak);
    }
    if (allowBreak && this.annealedTips) {
      this.candidateCount = this.annealedTips.extend(time, this.stress, this.candidates, this.candidateCount);
    }
    this.framePeakStress = Math.max(this.framePeakStress, this.currentStress);
    this.peakStress = Math.max(this.peakStress, this.currentStress);
    this.film?.evaluate(this.z, this.vz, this.zForce, kernel);
    if (this.rail.active) {
      this.rail.update(this.z);
      this.rail.addGravity(this.zForce, this.topology.nodeMass);
    }
    this.evaluateLoad(time);
    this.updateReaction();
  }

  private distributeLoad(load: number): void {
    if (!load) return;
    if (!this.rail.active) {
      for (let i = 0; i < this.contactNodes.length; i++) this.zForce[this.contactNodes[i]] -= load * this.contactWeights[i];
      return;
    }
    for (let i = 0; i < this.contactNodes.length; i++) {
      const node = this.contactNodes[i];
      this.zForce[node] -= load * this.contactWeights[i] * this.rail.normal(node);
    }
  }

  private evaluateLoad(time: number): void {
    this.sphereForce = 0;
    this.loadForce = 0;
    this.contactEnergy = 0;
    if (this.started && this.contactNodes.length) {
      if (this.config.load === "impact") {
        const position = this.contactDeflection();
        const overlap = this.frontSurface + this.config.radius + position - this.sphereZ;
        if (overlap <= 0) this.waitingForFrontClearance = false;
        if (overlap > 0 && !this.waitingForFrontClearance) {
          this.sphereForce = this.loadForce = CONTACT_STIFFNESS * overlap;
          this.contactEnergy = 0.5 * this.loadForce * overlap;
        }
      } else {
        this.loadForce = this.config.loadN * Math.min(1, time / RAMP_TIME);
      }
      this.distributeLoad(this.loadForce);
    }
    this.peakForce = Math.max(this.peakForce, this.loadForce);
    this.framePeakForce = Math.max(this.framePeakForce, this.loadForce);
  }

  private updateReaction(): void {
    const force = this.zForce;
    let reaction = 0;
    if (this.rail.active) {
      reaction = this.rail.reaction(force, this.vz, this.topology.nodeMass);
      if (this.loadForce) for (let i = 0; i < this.contactNodes.length; i++) {
        reaction += this.loadForce * this.contactWeights[i] * (1 - this.rail.normal(this.contactNodes[i]));
      }
    }
    for (let j = 0; j < this.fixedNodes.length; j++) reaction -= force[this.fixedNodes[j]];
    if (this.film) {
      for (let j = 0; j < this.fixedFilmNodes.length; j++) reaction -= this.film.force[this.fixedFilmNodes[j]];
    }
    this.reaction = reaction;
  }

  private applyCracks(time: number): void {
    const old = this.topology;
    for (let i = 0; i < this.candidateCount; i++) {
      const index = this.candidates[i], edge = this.mesh.edges[index];
      const angle = this.stress[index] / edge.stressFactor;
      this.broken[index] = 1;
      this.brokenCount++;
      if (this.mesh.ply && index >= this.mesh.ply.edges) this.rearBroken++;
      this.tempering?.open(index, time);
      this.annealedTips?.open(index, time);
      if (this.annealedTips?.propagated[index]) {
        if (index < this.mesh.ply!.edges) this.frontExtensions++;
        else this.rearExtensions++;
      }
      this.crackLength += edge.length;
      this.fractureWork += edge.fractureWork;
      this.removedEnergy += 0.5 * edge.stiffness * angle ** 2;
    }
    const next = partition(this.mesh, this.broken);
    const z = new Float64Array(next.nodeMass.length), vz = new Float64Array(z.length);
    let transferred = 0;
    for (let c = 0; c < next.cornerNode.length; c++) {
      const node = next.cornerNode[c];
      if (node !== transferred) continue;
      z[node] = this.z[old.cornerNode[c]];
      vz[node] = this.vz[old.cornerNode[c]];
      transferred++;
    }
    const previousRail = this.rail;
    this.topology = next;
    this.z = z;
    this.vz = vz;
    this.zForce = this.kernel?.force.subarray(0, z.length) ?? new Float64Array(z.length);
    if (this.film?.tears) {
      const offset = this.mesh.ply!.faces;
      for (const stack of this.film.tears.freePackages(this.broken)) {
        this.detach([...stack, ...stack.map(f => f + offset)], time, old, stack);
      }
    } else if (!this.film) {
      for (const component of next.components) {
        if (!component.supported && !this.bodyByFace[component.faces[0]]) this.detach(component.faces, time, old);
      }
    }
    this.rail = RailMotion.bind(this.mesh, next, z, vz, previousRail, old);
    this.events.push({ time, brokenEdges: this.brokenCount, detached: this.rigidBodies.length });
    this.rebuildCaches();
    this.evaluate(time, false);
  }

  private detach(faces: number[], time: number, old: Topology, filmFaces: number[] = []): void {
    const byNode = new Map<number, number>();
    const samples: MassPoint[] = [];
    const { cornerNode, nodeMass } = this.topology;
    for (const face of faces) {
      for (let k = 0; k < 3; k++) {
        const corner = 3 * face + k, node = cornerNode[corner];
        if (byNode.has(node)) continue;
        const { x, y } = this.mesh.points[this.mesh.cornerVertex[corner]];
        byNode.set(node, samples.length);
        const former = old.cornerNode[corner];
        const ply = this.mesh.ply, offset = ply ? (face < ply.faces ? ply.frontZ : ply.rearZ) : 0;
        samples.push({ position: this.rail.position(former, [x, y + PANE_CENTER_Y, this.z[node] + offset]),
          velocity: this.rail.velocity(former, this.vz[node]), mass: nodeMass[node] });
      }
    }
    const filmNodes = new Map<number, number>(), film = this.film;
    for (const face of filmFaces) for (let k = 0; k < 3; k++) {
      const c = 3 * face + k, node = film!.nodeAt(c);
      if (filmNodes.has(node)) continue;
      filmNodes.set(node, samples.length);
      samples.push({ mass: film!.mass[node], position: film!.cornerPosition(c), velocity: [0, 0, film!.vz[node]] });
    }
    const body = makeRigidBody(samples, this.config.thickness, time);
    for (const face of filmFaces) {
      const tears = film!.tears!;
      tears.bodies[face] = body;
      for (let k = 0; k < 3; k++) {
        const c = 3 * face + k;
        tears.local[c] = body.localPoints[filmNodes.get(film!.nodeAt(c))!];
      }
    }
    for (const face of faces) {
      this.bodyByFace[face] = body;
      for (let k = 0; k < 3; k++) {
        const corner = 3 * face + k;
        this.localByCorner[corner] = body.localPoints[byNode.get(cornerNode[corner])!];
      }
    }
    this.rigidBodies.push(body);
  }

  step(count = 1): void {
    for (let n = 0; n < count; n++) {
      this.framePeakForce = this.loadForce;
      this.framePeakStress = this.currentStress;
      let elapsed = 0;
      let stable = this.maxStep;
      let dt = TICK / (Math.ceil(TICK / stable) * this.refinement);
      let damping = Math.exp(-this.damping * dt / 2);
      const end = (this.ticks + 1) * TICK;
      // An untouched pane has exactly zero internal forces. Keep the same
      // Verlet clock and free-flight additions up to the first contact substep.
      let atRest = !this.brokenCount && !this.peakStress && !this.peakForce && !this.reaction
        && (!this.started || this.config.load === "impact")
        && this.z.every(isZero) && this.vz.every(isZero) && this.zForce.every(isZero)
        && (!this.film || (!this.film.tears?.count && this.film.z.every(isZero)
          && this.film.vz.every(isZero) && this.film.force.every(isZero)))
        && (!this.tempering || !this.tempering.arrival.some(Number.isFinite));
      while (TICK - elapsed > 1e-13) {
        if (this.maxStep < stable || dt > TICK - elapsed + 1e-13) {
          stable = this.maxStep;
          const remaining = TICK - elapsed;
          dt = remaining / (Math.ceil(remaining / stable) * this.refinement);
          damping = Math.exp(-this.damping * dt / 2);
        }
        if (atRest) {
          const flying = this.started && this.config.load === "impact";
          const nextZ = flying ? this.sphereZ + dt * this.sphereVz : this.sphereZ;
          const clear = this.frontSurface + this.config.radius <= nextZ;
          if (!flying || clear || this.waitingForFrontClearance) {
            if (flying && clear) this.waitingForFrontClearance = false;
            this.sphereZ = nextZ;
            elapsed += dt;
            this.minimumStep = Math.min(this.minimumStep, dt);
            continue;
          }
          atRest = false;
        }
        const half = dt * 0.5, reactionBefore = this.reaction;
        const powerBefore = this.film?.dissipationRate ?? 0;
        const z = this.z, vz = this.vz, inverse = this.inverseMass;
        const mobile = this.mobileNodes;
        for (let j = 0; j < mobile.length; j++) {
          const i = mobile[j];
          vz[i] = damping * vz[i] + half * this.zForce[i] * inverse[i];
          z[i] += dt * vz[i];
        }
        this.film?.drift(dt, damping);
        if (this.started && this.config.load === "impact") {
          this.sphereVz += half * this.sphereForce / this.config.mass;
          this.sphereZ += dt * this.sphereVz;
        }
        elapsed += dt;
        this.minimumStep = Math.min(this.minimumStep, dt);
        const substepTime = TICK - elapsed <= 1e-13 ? end : this.time + elapsed;
        this.evaluate(substepTime, this.fracture);
        for (let j = 0; j < mobile.length; j++) {
          const i = mobile[j];
          vz[i] = damping * (vz[i] + half * this.zForce[i] * inverse[i]);
        }
        if (this.film) {
          this.film.finishKick(half, damping);
          this.film.dissipated += half * (powerBefore + this.film.dissipationRate);
        }
        if (this.started && this.config.load === "impact") this.sphereVz += half * this.sphereForce / this.config.mass;
        this.supportImpulse += half * (reactionBefore + this.reaction);
        const filmSplit = this.fracture && this.film?.tears && this.film.split();
        if (this.candidateCount || filmSplit) this.applyCracks(substepTime);
      }
      for (const body of this.rigidBodies) {
        const duration = end - Math.max(this.time, body.bornAt);
        if (duration > 0) advanceBody(body, duration);
      }
      this.ticks++;
      if (!this.finite()) throw new Error(`Нечисловое состояние решателя на шаге ${this.ticks}.`);
    }
  }

  finite(): boolean {
    return this.z.every(Number.isFinite) && this.vz.every(Number.isFinite) && Number.isFinite(this.sphereZ)
      && (!this.film || (this.film.z.every(Number.isFinite) && this.film.vz.every(Number.isFinite)
        && Number.isFinite(this.film.energy) && Number.isFinite(this.film.dissipated)))
      && (!this.tempering || Number.isFinite(this.tempering.released))
      && Number.isFinite(this.sphereVz) && this.rigidBodies.every(b =>
        b.position.every(Number.isFinite) && b.orientation.every(Number.isFinite)
        && b.velocity.every(Number.isFinite) && b.angularMomentum.every(Number.isFinite));
  }

  cornerPosition(corner: number, out: Vec3 = [0, 0, 0]): Vec3 {
    const body = this.bodyByFace[Math.floor(corner / 3)];
    if (body) return bodyPoint(body, this.localByCorner[corner]!, out);
    const { x, y } = this.mesh.points[this.mesh.cornerVertex[corner]];
    const ply = this.mesh.ply;
    const offset = ply ? (corner < 3 * ply.faces ? ply.frontZ : ply.rearZ) : 0;
    const node = this.topology.cornerNode[corner];
    out[0] = x; out[1] = y + PANE_CENTER_Y; out[2] = this.z[node] + offset;
    return this.rail.position(node, out);
  }

  normalMomentum(): number {
    let total = this.config.mass * this.sphereVz;
    if (this.film) {
      for (const [i, m] of this.film.mass.entries()) if (!this.film.movingInBody(i)) total += m * this.film.vz[i];
    }
    for (const body of this.rigidBodies) total += body.mass * body.velocity[2];
    for (const [i, mass] of this.topology.nodeMass.entries()) {
      if (this.inverseMass[i]) total += mass * this.vz[i] * this.rail.normal(i);
    }
    return total;
  }

  snapshot(): Snapshot {
    let mass = 0, kinetic = 0, deflection = 0, gravity = 0, rearDeflection = 0;
    for (const body of this.rigidBodies) {
      mass += body.mass;
      kinetic += kineticRigid(body);
      gravity += STANDARD_GRAVITY * body.mass * (body.position[1] - DECK_Y);
    }
    for (let i = 0; i < this.topology.nodeMass.length; i++) {
      const m = this.topology.nodeMass[i];
      if (this.bodyByFace[this.topology.nodeFace[i]]) continue;
      mass += m;
      kinetic += 0.5 * m * this.vz[i] ** 2;
      deflection = Math.max(deflection, Math.abs(this.rail.z(i, this.z[i])));
      if (this.mesh.ply && this.topology.nodeFace[i] >= this.mesh.ply.faces) rearDeflection = Math.max(rearDeflection, Math.abs(this.z[i]));
    }
    for (let i = 0; i < this.mesh.cornerMass.length; i++) {
      const m = this.mesh.cornerMass[i];
      if (this.bodyByFace[Math.floor(i / 3)]) continue;
      gravity += STANDARD_GRAVITY * m * (this.mesh.points[this.mesh.cornerVertex[i]].y + PANE_CENTER_Y - DECK_Y);
    }
    const film = this.film;
    return {
      time: this.time, tick: this.ticks, faces: this.mesh.faces.length, nodes: this.z.length + (film?.z.length ?? 0),
      sphereZ: this.sphereZ, sphereVz: this.sphereVz,
      aimX: this.config.aimX, aimY: this.config.aimY,
      broken: this.brokenCount, crackLength: this.crackLength, components: this.topology.components.length,
      detached: this.rigidBodies.length, mass: mass + (film?.flexibleMass ?? 0), peakStress: this.peakStress, currentStress: this.currentStress,
      deflection, contactForce: this.loadForce, framePeakForce: this.framePeakForce,
      framePeakStress: this.framePeakStress, peakForce: this.peakForce,
      elasticEnergy: this.elasticEnergy, impactorEnergy: 0.5 * this.config.mass * this.sphereVz ** 2,
      glassKinetic: kinetic, gravityEnergy: gravity + this.rail.potential(this.topology.nodeMass) + (film?.gravityEnergy ?? 0), fractureWork: this.fractureWork, removedElasticEnergy: this.removedEnergy,
      contactEnergy: this.contactEnergy, minimumStep: Number.isFinite(this.minimumStep) ? this.minimumStep : 0,
      frontBroken: this.brokenCount - this.rearBroken, rearBroken: this.rearBroken, retained: film?.retained ?? 0,
      frontExtensions: this.frontExtensions, rearExtensions: this.rearExtensions,
      filmTears: film?.tears?.count ?? 0,
      filmMass: film?.totalMass ?? 0, filmKinetic: film?.mass.reduce((sum, m, i) => film.movingInBody(i) ? sum : sum + .5 * m * film.vz[i] ** 2, 0) ?? 0,
      rearDeflection, filmDeflection: film?.z.reduce((max, z) => Math.max(max, Math.abs(z)), 0) ?? 0,
      interlayerEnergy: film?.energy ?? 0, interlayerDissipation: film?.dissipated ?? 0, interlayerOpening: film?.maxOpening ?? 0,
      residualEnergy: this.tempering?.remaining() ?? 0, releasedEnergy: this.tempering?.released ?? 0,
    };
  }

  digest(): string {
    const bits = new DataView(new ArrayBuffer(8));
    let hash = 0x811c9dc5;
    const write = (value: number) => {
      bits.setFloat64(0, value, true);
      for (let k = 0; k < 8; k++) hash = Math.imul(hash ^ bits.getUint8(k), 0x01000193);
    };
    for (const value of [this.ticks, this.sphereZ, this.sphereVz, ...this.z, ...this.vz, ...this.broken]) write(value);
    if (this.sphereRearmed) write(-1);
    if (this.waitingForFrontClearance) write(-2);
    if (this.film) {
      for (const value of this.film.z) write(value);
      for (const value of this.film.vz) write(value);
      write(this.film.dissipated);
      if (this.film.tears) for (const value of this.film.tears.broken) write(value);
    }
    if (this.tempering) {
      for (const value of this.tempering.arrival) write(value);
      write(this.tempering.released);
    }
    if (this.annealedTips) {
      for (const value of this.annealedTips.openedAt) write(value);
      for (const value of this.annealedTips.propagated) write(value);
    }
    for (const body of this.rigidBodies) {
      for (const value of [...body.position, ...body.velocity, ...body.orientation, ...body.angularMomentum]) write(value);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }
}

export class PlaybackClock {
  private remaining = 0;
  take(wallSeconds: number, speed: number, budget = 8): number {
    this.remaining += Math.max(0, wallSeconds) * speed;
    const count = Math.min(budget, Math.floor((this.remaining + 1e-12) / TICK));
    this.remaining = Math.max(0, this.remaining - count * TICK);
    return count;
  }
  reset(): void { this.remaining = 0; }
}
