// Run both source trees inside the same JS engine. This includes boundary and
// tearable cases outside the three full-duration performance scenarios.
import assert from "node:assert/strict";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
const [before, after] = process.argv.slice(2);
if (!before || !after) throw new Error("node scripts/check-equivalence.mjs <база> <кандидат>");

async function load(root) {
  const pkg = name => import(pathToFileURL(join(resolve(root), "src", name + ".ts")));
  const [{ Simulation }, { PRESETS }, { sheet }] = await Promise.all([pkg("simulation"), pkg("config"), pkg("sheet")]);
  return { Simulation, PRESETS, sheet };
}
const [old, next] = await Promise.all([load(before), load(after)]);
const bytes = view => Buffer.from(view.buffer, view.byteOffset, view.byteLength);
function sameBytes(a, b, label) { assert.ok(bytes(a).equals(bytes(b)), label); }
function compare(a, b, label, render) {
  assert.deepEqual(b.snapshot(), a.snapshot(), label + " / telemetry");
  assert.deepEqual(b.events, a.events, label + " / events");
  assert.equal(b.supportImpulse, a.supportImpulse, label + " / impulse");
  assert.equal(b.digest(), a.digest(), label + " / state");
  for (const key of ["z", "vz", "broken", "stress"]) sameBytes(a[key], b[key], label + " / " + key);
  if (a.film) for (const key of ["z", "vz", "force"]) sameBytes(a.film[key], b.film[key], label + " / film " + key);
  if (a.film?.tears) sameBytes(a.film.tears.broken, b.film.tears.broken, label + " / film cuts");
  if (render) {
    const orig = old.sheet(a), out = next.sheet(b);
    assert.deepEqual(out.layers, orig.layers, label + " / layers");
    for (const key of ["surfaces", "lines"]) {
      sameBytes(out[key], orig[key], label + " / " + key);
    }
  }
}

const cases = { center: {}, temperedSide: {}, laminated: {}, tearable: {}, elastic: {},
  mixed: { ...old.PRESETS.laminated, seed: 9125, plyTreatment: "front", aimX: .13 } };
for (const [name, overrides] of Object.entries(cases)) {
  const cfg = { ...old.PRESETS[name], ...overrides };
  let a = new old.Simulation(cfg), b = new next.Simulation(cfg);
  compare(a, b, name + " initial", true);
  a.start(); b.start();
  for (let tick = 1; tick <= 16; tick++) {
    a.step(); b.step();
    compare(a, b, name + " " + tick, [1, 8, 16].includes(tick));
  }
  if (cfg.load === "impact") {
    a.resetSphere(); b.resetSphere();
    a.aimSphere(-.11, .047); b.aimSphere(-.11, .047);
    compare(a, b, name + " rearmed", true);
    a.start(); b.start();
    a.step(5); b.step(5);
    compare(a, b, name + " second impact", true);
    a = a.withRestoredGlass(); b = b.withRestoredGlass();
    a.step(2); b.step(2);
    compare(a, b, name + " restored", true);
  }
  console.log(name, a.ticks, a.digest());
}
