import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Optional CPU profiler workload. The counter wraps the force evaluation,
// so a topology rebuild and a physical substep can be counted separately.
const root = resolve(process.argv[2] ?? ".");
const load = name => import(pathToFileURL(join(root, "src", name + ".ts")));
const [{ Simulation }, { PRESETS }] = await Promise.all([load("simulation"), load("config")]);
for (const name of ["center", "tempered", "laminated", "tearable"]) {
  const sim = new Simulation(PRESETS[name]);
  sim.start();
  let substeps = 0, hinges = 0;
  const evaluate = sim.evaluate.bind(sim);
  sim.evaluate = (time, allowBreak) => {
    if (allowBreak) { substeps++; hinges += sim.activeCount; }
    evaluate(time, allowBreak);
  };
  const checkpoints = [];
  for (const frames of [3, 5, 12, 10, 30]) {
    sim.step(frames);
    const s = sim.snapshot();
    checkpoints.push({ tick: s.tick, broken: s.broken, detached: s.detached, activeHinges: sim.activeCount,
      nominalSubsteps: Math.ceil((1 / 240) / sim.stabilityStep) });
  }
  console.log(JSON.stringify({ name, substepsWithMaterialEvaluation: substeps, hingeEvaluations: hinges, checkpoints, state: sim.digest() }));
}
