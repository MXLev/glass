import { plateRigidity, type Config } from "./config.ts";
import { specimenTriangles } from "./triangulate.ts";

type Triple = [number, number, number];
type Quad = [number, number, number, number];

export interface Point {
  x: number;
  y: number;
}

export interface Face {
  vertices: Triple;
  edges: Triple;
  area: number;
}

export interface Edge {
  faces: [number, number];
  left: Triple;
  right: Triple;
  coefficients: Quad;
  length: number;
  stiffness: number;
  stressFactor: number;
  criticalStress: number;
  fractureWork: number;
  supported: boolean;
}

export interface Mesh {
  points: Point[];
  faces: Face[];
  edges: Edge[];
  cornerVertex: Int32Array;
  cornerMass: Float64Array;
  area: number;
  totalMass: number;
  ply?: { faces: number; edges: number; frontZ: number; rearZ: number };
}

export function randomSequence(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let value = Math.imul(state ^ (state >>> 16), 0x21f0aaad);
    value = Math.imul(value ^ (value >>> 15), 0x735a2d97);
    return ((value ^ (value >>> 15)) >>> 0) / 0x100000000;
  };
}

export function makeMesh(config: Config, jitter?: number): Mesh {
  const { width, height, columns, thickness, density, toughness, flaw, young, support } = config;
  const dx = width / columns;
  const rows = Math.max(4, Math.round(height / (dx * Math.sqrt(3) / 2)));
  const points: Point[] = [];
  const index: number[][] = [];
  const random = randomSequence(config.seed);
  if (jitter !== undefined) for (let r = 0; r <= rows; r++) {
    const staggered = r % 2 === 1;
    const count = columns + (staggered ? 2 : 1);
    const row: number[] = [];
    for (let c = 0; c < count; c++) {
      const rim = c === 0 || c === count - 1;
      const verticalRim = r === 0 || r === rows;
      const x = c === 0 ? -width / 2 : c === count - 1
        ? width / 2 : (c - (staggered ? 0.5 : 0)) * dx - width / 2;
      row.push(points.length);
      points.push({
        x: x + (rim || verticalRim ? 0 : (2 * random() - 1) * jitter * dx),
        y: r * height / rows - height / 2 + (rim || verticalRim ? 0 : (2 * random() - 1) * jitter * dx),
      });
    }
    index.push(row);
  }

  const faces: Face[] = [];
  function triangle(a: number, b: number, c: number): void {
    const p = points[a], q = points[b], r = points[c];
    const cross = (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    if (Math.abs(cross) < dx * dx * 0.04) throw new Error("Вырожденный элемент сетки.");
    faces.push({ vertices: cross > 0 ? [a, b, c] : [a, c, b], edges: [-1, -1, -1], area: Math.abs(cross) / 2 });
  }
  if (jitter === undefined) {
    const sample = specimenTriangles(width, height, columns, random);
    points.push(...sample.points);
    for (const [a, b, c] of sample.faces) triangle(a, b, c);
  } else for (let r = 0; r < rows; r++) {
    const flat = index[r + r % 2];
    const staggered = index[r + 1 - r % 2];
    for (let c = 0; c < columns; c++) triangle(flat[c], flat[c + 1], staggered[c + 1]);
    for (let c = 1; c < columns; c++) triangle(flat[c], staggered[c], staggered[c + 1]);
    triangle(flat[0], staggered[0], staggered[1]);
    triangle(flat[columns], staggered[columns], staggered[columns + 1]);
  }

  const cornerVertex = new Int32Array(3 * faces.length);
  const cornerMass = new Float64Array(cornerVertex.length);
  const edges: Edge[] = [];
  const lookup = new Map<number, number>();
  const rigidity = plateRigidity(config);
  const materialWork = toughness ** 2 / young; // Plane-stress Gc, J/m².
  let area = 0;
  for (const [f, face] of faces.entries()) {
    area += face.area;
    for (let k = 0; k < 3; k++) {
      const next = (k + 1) % 3, far = (k + 2) % 3;
      const a = face.vertices[k], b = face.vertices[next];
      cornerVertex[3 * f + k] = a;
      cornerMass[3 * f + k] = density * thickness * face.area / 3;
      const key = Math.min(a, b) * points.length + Math.max(a, b);
      const found = lookup.get(key);
      if (found === undefined) {
        face.edges[k] = edges.length;
        lookup.set(key, edges.length);
        const p = points[a], q = points[b];
        const vertical = p.x === q.x && Math.abs(p.x) === width / 2;
        const horizontal = Math.abs(p.y - q.y) < 1e-12 && Math.abs(Math.abs(p.y) - height / 2) < 1e-12;
        edges.push({
          faces: [f, -1], left: [3 * f + k, 3 * f + next, 3 * f + far], right: [-1, -1, -1],
          coefficients: [0, 0, 0, 0], length: Math.hypot(q.x - p.x, q.y - p.y),
          stiffness: 0, stressFactor: 0, criticalStress: Infinity, fractureWork: 0,
          supported: vertical || (support === "all" && horizontal),
        });
        continue;
      }
      const edge = edges[found];
      face.edges[k] = found;
      edge.faces[1] = f;
      edge.right = [3 * f + next, 3 * f + k, 3 * f + far];
      edge.supported = false;
      const p = points[cornerVertex[edge.left[0]]], q = points[cornerVertex[edge.left[1]]];
      const c = points[cornerVertex[edge.left[2]]], d = points[face.vertices[far]];
      const ex = (q.x - p.x) / edge.length, ey = (q.y - p.y) / edge.length;
      const sc = ((c.x - p.x) * ex + (c.y - p.y) * ey) / edge.length;
      const sd = ((d.x - p.x) * ex + (d.y - p.y) * ey) / edge.length;
      const hc = Math.abs((c.y - p.y) * ex - (c.x - p.x) * ey);
      const hd = Math.abs((d.y - p.y) * ex - (d.x - p.x) * ey);
      edge.coefficients = [-(1 - sc) / hc - (1 - sd) / hd, -sc / hc - sd / hd, 1 / hc, 1 / hd];
      edge.stiffness = 2 * rigidity * edge.length / (hc + hd);
      edge.stressFactor = 6 * edge.stiffness / (edge.length * thickness ** 2);
      edge.criticalStress = toughness / (1.12 * Math.sqrt(Math.PI * flaw * (0.65 + 0.7 * random())));
      edge.fractureWork = materialWork * edge.length * thickness;
    }
  }
  const mesh: Mesh = { points, faces, edges, cornerVertex, cornerMass, area, totalMass: area * density * thickness };
  if (config.material !== "laminated") return mesh;

  // Matching planar coordinates and separate corner/edge IDs for independent cracks in each ply.
  const rearDefects = randomSequence(config.seed ^ 0xa15394d7);
  const ratio = config.rearThickness / thickness;
  const rearCorner = (id: number) => id < 0 ? id : id + cornerVertex.length;
  const rearEdges = edges.map((edge): Edge => ({
    ...edge,
    faces: [edge.faces[0] + faces.length, edge.faces[1] < 0 ? -1 : edge.faces[1] + faces.length],
    left: edge.left.map(rearCorner) as Triple, right: edge.right.map(rearCorner) as Triple,
    stiffness: edge.stiffness * ratio ** 3, stressFactor: edge.stressFactor * ratio, fractureWork: edge.fractureWork * ratio,
    criticalStress: edge.faces[1] < 0 ? Infinity : toughness / (1.12 * Math.sqrt(Math.PI * flaw * (0.65 + 0.7 * rearDefects()))),
  }));
  const rearFaces = faces.map((face): Face => ({ ...face, edges: face.edges.map(i => i + edges.length) as Triple }));
  const vertices = new Int32Array(2 * cornerVertex.length), masses = new Float64Array(2 * cornerMass.length);
  vertices.set(cornerVertex); vertices.set(cornerVertex, cornerVertex.length);
  masses.set(cornerMass); masses.set(cornerMass.map(m => m * ratio), cornerMass.length);
  return { ...mesh, faces: faces.concat(rearFaces), edges: edges.concat(rearEdges), totalMass: (1 + ratio) * mesh.totalMass,
    cornerVertex: vertices, cornerMass: masses, ply: { faces: faces.length, edges: edges.length,
      frontZ: (thickness + config.filmThickness) / 2, rearZ: -(config.rearThickness + config.filmThickness) / 2 } };
}

class UnionFind {
  private readonly parent: Int32Array;
  count: number;
  constructor(size: number) {
    this.count = size;
    this.parent = new Int32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }
  root(i: number): number {
    const parent = this.parent;
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  join(a: number, b: number): void {
    const ra = this.root(a), rb = this.root(b);
    if (ra !== rb) {
      this.parent[Math.max(ra, rb)] = Math.min(ra, rb);
      this.count--;
    }
  }
}

export interface Component {
  faces: number[];
  supported: boolean;
  mass: number;
}

export interface Topology {
  cornerNode: Int32Array;
  nodeMass: Float64Array;
  pinned: Uint8Array;
  nodeFace: Int32Array;
  faceComponent: Int32Array;
  components: Component[];
}

function groupFaces(mesh: Mesh, sets: UnionFind) {
  const faceComponent = new Int32Array(mesh.faces.length), components: Component[] = [];
  for (let f = 0; f < faceComponent.length; f++) {
    // UnionFind keeps the smallest ID as root. Its ID is assigned first.
    const root = sets.root(f);
    if (root === f) {
      faceComponent[f] = components.length;
      components.push({ faces: [], supported: false, mass: 0 });
    } else faceComponent[f] = faceComponent[root];
    const group = components[faceComponent[f]];
    group.faces.push(f);
    group.mass += mesh.cornerMass[3 * f] * 3;
  }
  for (const edge of mesh.edges) if (edge.supported) components[faceComponent[edge.faces[0]]].supported = true;
  return { faceComponent, components };
}

export function partitionFaces(mesh: Mesh, broken: Uint8Array): Component[] {
  const sets = new UnionFind(mesh.faces.length);
  for (let i = 0; i < mesh.edges.length; i++) {
    const faces = mesh.edges[i].faces;
    if (faces[1] >= 0 && !broken[i]) sets.join(faces[0], faces[1]);
  }
  return groupFaces(mesh, sets).components;
}

export function partition(mesh: Mesh, broken: Uint8Array): Topology {
  const cornerSets = new UnionFind(mesh.cornerVertex.length), faceSets = new UnionFind(mesh.faces.length);
  for (let i = 0; i < mesh.edges.length; i++) {
    const edge = mesh.edges[i];
    if (edge.faces[1] < 0 || broken[i]) continue;
    cornerSets.join(edge.left[0], edge.right[0]);
    cornerSets.join(edge.left[1], edge.right[1]);
    faceSets.join(edge.faces[0], edge.faces[1]);
  }
  const cornerNode = new Int32Array(mesh.cornerVertex.length), nodeMass = new Float64Array(cornerSets.count);
  const nodeFace = new Int32Array(cornerSets.count), pinned = new Uint8Array(cornerSets.count);
  let count = 0;
  for (let c = 0; c < cornerNode.length; c++) {
    const root = cornerSets.root(c);
    if (root === c) {
      cornerNode[c] = count;
      nodeFace[count++] = Math.floor(c / 3);
    } else cornerNode[c] = cornerNode[root];
    nodeMass[cornerNode[c]] += mesh.cornerMass[c];
  }
  for (const edge of mesh.edges) {
    if (edge.supported) pinned[cornerNode[edge.left[0]]] = pinned[cornerNode[edge.left[1]]] = 1;
  }
  return { cornerNode, nodeMass, nodeFace, pinned, ...groupFaces(mesh, faceSets) };
}
