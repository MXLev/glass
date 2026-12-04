import { binary } from "./plate-wasm.ts";
import type { Mesh } from "./mesh.ts";
import type { Tempering } from "./tempering.ts";

interface Kernels {
  hinges(rows: number, count: number, z: number, force: number, nodes: number, stress: number,
    candidates: number, stats: number, fracture: number, time: number, compression: number): number;
  interlayer(bonds: number, count: number, edges: number, edgeCount: number, z: number, vz: number,
    force: number, filmZ: number, filmV: number, filmForce: number, filmNodes: number, stats: number): void;
}

// Compile once per worker. The TypeScript implementation also runs when a
// browser policy disables WebAssembly compilation.
let compiled: WebAssembly.Module | null | undefined;
export function plateKernel(mesh: Mesh, tearable: boolean): PlateKernel | undefined {
  if (compiled === undefined) {
    try { compiled = new WebAssembly.Module(Uint8Array.from(atob(binary), ch => ch.charCodeAt(0))); }
    catch { compiled = null; }
  }
  return compiled ? new PlateKernel(mesh, tearable, compiled) : undefined;
}

export class PlateKernel {
  readonly force: Float64Array;
  readonly stress: Float64Array;
  readonly candidates: Int32Array;
  readonly stats: Float64Array;
  readonly filmForce: Float64Array;
  private readonly z: Float64Array;
  private readonly vz: Float64Array;
  private readonly filmZ: Float64Array;
  private readonly filmV: Float64Array;
  private readonly ints: Int32Array;
  private readonly doubles: Float64Array;
  private readonly hinges: number;
  private readonly bonds: number;
  private readonly membrane: number;
  private readonly fn: Kernels;
  private bondCount = 0;
  private membraneCount = 0;

  constructor(mesh: Mesh, tearable: boolean, module: WebAssembly.Module) {
    // At most one node per corner after all splits. No growing/detaching the
    // memory while a glass or film array is visible to the integrator.
    const corners = mesh.cornerVertex.length, edges = mesh.edges.length;
    const filmNodes = mesh.ply ? (tearable ? 3 * mesh.ply.faces : mesh.points.length) : 0;
    let used = 1024;
    const block = (bytes: number) => {
      const start = used;
      used += Math.ceil(bytes / 8) * 8;
      return start;
    };
    this.hinges = block(edges * 104);
    this.bonds = block(mesh.ply ? corners * 24 : 0);
    this.membrane = block(mesh.ply ? (tearable ? 3 * mesh.ply.faces : mesh.ply.edges) * 24 : 0);
    const pos = block(corners * 8), velocity = block(mesh.ply ? corners * 8 : 0), force = block(corners * 8);
    const stress = block(edges * 8), candidates = block(edges * 4), stats = block(5 * 8);
    const filmZ = block(filmNodes * 8), filmV = block(filmNodes * 8), filmForce = block(filmNodes * 8);
    const memory = new WebAssembly.Memory({ initial: Math.ceil(used / 65536) });
    this.fn = new WebAssembly.Instance(module, { env: { memory } }).exports as unknown as Kernels;
    const buf = memory.buffer;
    this.ints = new Int32Array(buf); this.doubles = new Float64Array(buf);
    this.z = new Float64Array(buf, pos, corners);
    this.vz = new Float64Array(buf, velocity, mesh.ply ? corners : 0);
    this.force = new Float64Array(buf, force, corners);
    this.stress = new Float64Array(buf, stress, edges);
    this.candidates = new Int32Array(buf, candidates, edges);
    this.stats = new Float64Array(buf, stats, 5);
    this.filmZ = new Float64Array(buf, filmZ, filmNodes);
    this.filmV = new Float64Array(buf, filmV, filmNodes);
    this.filmForce = new Float64Array(buf, filmForce, filmNodes);
  }

  bindHinges(mesh: Mesh, active: Int32Array, nodes: Int32Array, count: number, tempering?: Tempering): void {
    for (let i = 0; i < count; i++) {
      const row = this.hinges + 104 * i, d = row / 8, j = row / 4;
      const id = active[i], edge = mesh.edges[id];
      for (let k = 0; k < 4; k++) {
        this.ints[j + k] = nodes[4 * i + k];
        this.doubles[d + 2 + k] = edge.coefficients[k];
      }
      this.doubles[d + 6] = edge.stiffness; this.doubles[d + 7] = edge.stressFactor;
      this.doubles[d + 8] = edge.criticalStress; this.doubles[d + 9] = edge.fractureWork;
      this.doubles[d + 10] = tempering?.reserve[id] ?? 0;
      this.doubles[d + 11] = tempering?.arrival[id] ?? Infinity;
      this.ints[j + 24] = id; this.ints[j + 25] = tempering?.treated[id] ?? 0;
    }
  }

  bend(z: Float64Array, count: number, fracture: boolean, time: number, compression: number): number {
    this.z.set(z);
    return this.fn.hinges(this.hinges, count, this.z.byteOffset, this.force.byteOffset, z.length,
      this.stress.byteOffset, this.candidates.byteOffset, this.stats.byteOffset, Number(fracture), time, compression);
  }

  bindFilm(vertex: Int32Array, glass: Int32Array | undefined, k: Float64Array, viscosity: Float64Array,
    a: Int32Array, b: Int32Array, rest: Float64Array, axial: Float64Array, detached?: readonly unknown[]): void {
    this.bondCount = vertex.length;
    for (let i = 0; i < vertex.length; i++) {
      const row = this.bonds + 24 * i;
      this.ints[row / 4] = glass ? glass[i] : i; this.ints[row / 4 + 1] = vertex[i];
      this.doubles[row / 8 + 1] = k[i]; this.doubles[row / 8 + 2] = viscosity[i];
    }
    this.membraneCount = 0;
    for (let i = 0; i < rest.length; i++) {
      if (detached?.[Math.floor(i / 3)]) continue;
      const row = this.membrane + 24 * this.membraneCount++;
      this.ints[row / 4] = a[i]; this.ints[row / 4 + 1] = b[i];
      this.doubles[row / 8 + 1] = rest[i]; this.doubles[row / 8 + 2] = axial[i];
    }
  }

  couple(vz: Float64Array, filmZ: Float64Array, filmV: Float64Array): void {
    this.vz.set(vz); this.filmZ.set(filmZ); this.filmV.set(filmV);
    this.fn.interlayer(this.bonds, this.bondCount, this.membrane, this.membraneCount, this.z.byteOffset,
      this.vz.byteOffset, this.force.byteOffset, this.filmZ.byteOffset, this.filmV.byteOffset,
      this.filmForce.byteOffset, filmZ.length, this.stats.byteOffset);
  }
}
