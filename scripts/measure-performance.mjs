import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus, platform, arch } from "node:os";
import { GCProfiler, getHeapStatistics } from "node:v8";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Use this same driver for both revisions. Each observation has its own V8 heap.
const script = fileURLToPath(import.meta.url);
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const materials = ["center", "tempered", "laminated"];

async function observe(root, preset, workload) {
  const module = name => import(pathToFileURL(join(root, "src", name + ".ts")));
  const { PRESETS, EXPERIMENT_TICKS } = await module("config");
  const { Simulation } = await module("simulation");
  const config = PRESETS[preset];
  if (workload === "flight") {
    const samples = [];
    let last;
    for (let i = -5; i < 21; i++) {
      const sim = new Simulation(config);
      sim.start();
      const start = performance.now();
      sim.step();
      const ms = performance.now() - start;
      last = sim.snapshot();
      if (last.framePeakForce || last.currentStress || last.broken) throw new Error("На первом кадре уже есть контакт.");
      if (i >= 0) samples.push(ms);
    }
    const medianMs = [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
    return { preset, seed: config.seed, columns: config.columns, ticks: 1, samples, medianMs, history: digest(last) };
  }
  if (workload === "geometry") {
    const { sheet } = await module("sheet");
    const sim = new Simulation({ ...config, columns: 30 });
    sim.start(); sim.step(8);
    sheet(sim);
    global.gc();
    const rssAtStartKiB = process.memoryUsage.rss() / 1024;
    const profiler = new GCProfiler();
    profiler.start();
    const heapBefore = getHeapStatistics().used_heap_size;
    let geometry;
    const start = performance.now();
    for (let i = 0; i < 16; i++) geometry = sheet(sim);
    const ms = (performance.now() - start) / 16;
    const heapAfter = getHeapStatistics().used_heap_size;
    const gc = profiler.stop().statistics;
    const gcReclaimed = gc.reduce((sum, e) => sum + e.beforeGC.heapStatistics.usedHeapSize - e.afterGC.heapStatistics.usedHeapSize, 0);
    const hash = createHash("sha256").update(Buffer.from(geometry.surfaces.buffer))
      .update(Buffer.from(geometry.lines.buffer)).update(JSON.stringify(geometry.layers ?? null)).digest("hex");
    return { ms, calls: 16, rssAtStartKiB, peakRssKiB: process.resourceUsage().maxRSS, heapBefore, heapAfter, gcEvents: gc.length, gcReclaimed,
      jsAllocatedPerCall: (heapAfter - heapBefore + gcReclaimed) / 16, bytes: geometry.surfaces.byteLength + geometry.lines.byteLength, hash };
  }
  const warmup = new Simulation(config);
  warmup.start(); warmup.step(20); warmup.snapshot();
  global.gc();
  const history = [];
  const cpu = process.cpuUsage(), start = performance.now();
  const sim = new Simulation(config);
  history.push(sim.snapshot());
  sim.start();
  for (let i = 0; i < EXPERIMENT_TICKS; i++) {
    sim.step(); history.push(sim.snapshot());
  }
  const wallMs = performance.now() - start, { user, system } = process.cpuUsage(cpu);
  const peakRssKiB = process.resourceUsage().maxRSS;
  return { wallMs, cpuMs: (user + system) / 1000, peakRssKiB, state: sim.digest(),
    history: digest(history), events: digest(sim.events), broken: history.at(-1).broken, ticks: sim.ticks };
}

const median = values => {
  const v = [...values].sort((a, b) => a - b);
  return (v[Math.floor((v.length - 1) / 2)] + v[Math.floor(v.length / 2)]) / 2;
};

if (process.argv[2] === "--compare") {
  const [a, b] = process.argv.slice(3).map(file => JSON.parse(readFileSync(file, "utf8")));
  for (const key of ["node", "os", "cpu", "seed", "columns", "protocol"]) assert.deepEqual(b[key], a[key], key);
  let before = 0, after = 0;
  const times = [];
  for (const preset of materials) {
    const old = a.runs.filter(r => r.preset === preset), next = b.runs.filter(r => r.preset === preset);
    assert.equal(next.length, old.length);
    for (const run of [...old, ...next]) {
      for (const key of ["history", "events", "state", "broken", "ticks"]) assert.equal(run[key], old[0][key], preset + " / " + key);
    }
    const previous = median(old.map(r => r.wallMs)), current = median(next.map(r => r.wallMs));
    before += previous; after += current;
    times.push({ preset, beforeMs: previous, afterMs: current, speedup: previous / current });
    assert.equal(a.flight.find(f => f.preset === preset).history, b.flight.find(f => f.preset === preset).history);
  }
  for (const g of [...a.geometry, ...b.geometry]) {
    assert.equal(g.hash, a.geometry[0].hash);
    assert.equal(g.bytes, a.geometry[0].bytes);
  }
  console.table(times);
  console.log("Сумма медиан", before, after, before / after);
} else if (process.argv[2] === "--worker") {
  const [, , , root, preset, workload] = process.argv;
  console.log("RESULT " + JSON.stringify(await observe(root, preset, workload)));
} else {
  const [, , source, output, repeats = "3"] = process.argv;
  if (!source || !output || !Number.isInteger(+repeats) || +repeats < 1) {
    throw new Error("node scripts/measure-performance.mjs <каталог исходников> <отчёт.json> [число повторов]");
  }
  const root = resolve(source);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const report = { revision, node: process.version, os: platform() + " " + arch(), cpu: cpus()[0].model,
    columns: 18, seed: 41027, protocol: { repeats: +repeats, warmupTicks: 20, ticks: 300, snapshots: 301,
      geometryColumns: 30, geometryTick: 8, geometryCalls: 16, flightWarmups: 5, flightTrials: 21 }, runs: [], geometry: [], flight: [] };
  for (let n = 0; n < +repeats; n++) for (const preset of materials) {
    const raw = execFileSync(process.execPath, ["--expose-gc", script, "--worker", root, preset, "solver"], { encoding: "utf8" });
    report.runs.push({ trial: n + 1, preset, ...JSON.parse(raw.split("RESULT ").at(-1)) });
    writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  }
  for (let n = 0; n < +repeats; n++) {
    const raw = execFileSync(process.execPath, ["--expose-gc", script, "--worker", root, "laminated", "geometry"], { encoding: "utf8" });
    report.geometry.push({ trial: n + 1, ...JSON.parse(raw.split("RESULT ").at(-1)) });
  }
  for (const preset of materials) {
    const raw = execFileSync(process.execPath, ["--expose-gc", script, "--worker", root, preset, "flight"], { encoding: "utf8" });
    report.flight.push(JSON.parse(raw.split("RESULT ").at(-1)));
  }
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
}
