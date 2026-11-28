import { DEFAULT, PRESETS, TICK, VERSION, type Config, type Material } from "./config.ts";
import { Simulation } from "./simulation.ts";

export const BENCHMARK = Object.freeze({ columns: [12, 18, 26] as const, warmups: 2, repetitions: 9, ticks: 20, seed: DEFAULT.seed });

export interface BenchRow {
  config: Config;
  columns: number;
  elements: number;
  seed: number;
  median: number;
  p95: number;
  setupMedian: number;
  raw: number[];
  setupRaw: number[];
  fragments: number;
  edges: number;
  minimumStep: number;
  state: string;
  states: string[];
  deterministic: boolean;
}

export interface BenchmarkReport {
  material: Material;
  version: string;
  environment: string;
  protocol: typeof BENCHMARK;
  fixedFrameSeconds: number;
  rows: BenchRow[];
}

function percentile(sample: number[], p: number): number {
  const sorted = [...sample].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
}

export function runBenchmarkSize(columns: number, material: Material = "annealed"): BenchRow {
  const { warmups, repetitions, ticks, seed } = BENCHMARK;
  const base = material === "laminated" ? PRESETS.laminated : material === "tempered" ? PRESETS.tempered : DEFAULT;
  const config = { ...base, seed, columns };
  const raw: number[] = [], setupRaw: number[] = [], digests: string[] = [];
  let final: Simulation | undefined;
  for (let run = -warmups; run < repetitions; run++) {
    const setupStart = performance.now();
    const sim = new Simulation(config);
    const setup = performance.now() - setupStart;
    sim.start();
    const start = performance.now();
    sim.step(ticks);
    const wall = (performance.now() - start) / ticks;
    if (run >= 0) {
      raw.push(wall);
      setupRaw.push(setup);
      digests.push(sim.digest());
      final = sim;
    }
  }
  const snapshot = final!.snapshot();
  return {
    config, columns, elements: snapshot.faces, seed,
    median: percentile(raw, 0.5), p95: percentile(raw, 0.95),
    setupMedian: percentile(setupRaw, 0.5), raw, setupRaw, fragments: snapshot.detached,
    edges: snapshot.broken, minimumStep: snapshot.minimumStep, state: digests[0], states: digests,
    deterministic: digests.every(d => d === digests[0]),
  };
}

export function benchmark(environment: string, material: Material = "annealed"): BenchmarkReport {
  return { version: VERSION, environment, material, protocol: BENCHMARK, fixedFrameSeconds: TICK,
    rows: BENCHMARK.columns.map(columns => runBenchmarkSize(columns, material)) };
}
