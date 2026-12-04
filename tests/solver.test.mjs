import assert from "node:assert/strict";
import test from "node:test";
import baseline from "../reports/validation-windows.json" with { type: "json" };
import { DEFAULT, PRESETS, TICK, frontSurfaceZ, parseConfig } from "../src/config.ts";
import { Simulation } from "../src/simulation.ts";
import { CASES, metric, validateCase } from "../src/validation.ts";

for (const scenario of CASES) {
  test(scenario.title, () => {
    const report = validateCase(scenario.id);
    const outside = report.measurements.filter(m => !m.pass);
    assert.ok(report.pass, JSON.stringify({ failure: report.failure, measurements: outside }));
    assert.ok(report.measurements.length > 0);
  });
}

test("Исходные границы физических проверок совпадают с архивным эталоном", () => {
  for (const { id, measurements } of baseline.results) {
    const current = validateCase(id);
    for (const expected of measurements) {
      const measured = current.measurements.find(m => m.label === expected.label);
      assert.ok(measured, id + " / " + expected.label);
      for (const key of ["unit", "target", "lower", "upper"]) {
        assert.equal(measured[key], expected[key], id + " / " + expected.label + " / " + key);
      }
    }
  }
});

test("Конфигурация отклоняет NaN, дробный seed и прицел вне пластины", () => {
  assert.throws(() => parseConfig({ ...DEFAULT, thickness: NaN }), /thickness/);
  assert.throws(() => parseConfig({ ...DEFAULT, seed: 1.25 }), /целыми/);
  assert.throws(() => parseConfig({ ...DEFAULT, aimX: DEFAULT.width / 2 + 0.000001 }), /область/);
  assert.deepEqual(parseConfig(JSON.parse(JSON.stringify(DEFAULT))), DEFAULT);
});

test("Диагностика сохраняет границы и измерение при нарушении допуска", () => {
  const failed = metric("Баланс", 1.2, "Н·с", "Заданный контрольный интервал.", { lower: -1, upper: 1 });
  assert.equal(failed.pass, false);
  assert.deepEqual([failed.observed, failed.lower, failed.upper], [1.2, -1, 1]);
  const atBoundary = metric("Баланс", 1, "Н·с", failed.rationale, { upper: 1 });
  assert.equal(atBoundary.pass, true);
  const invalid = metric("Баланс", NaN, "Н·с", failed.rationale, { upper: 1 });
  assert.equal(invalid.pass, false);
  assert.equal(invalid.observed, null);
});

test("Импорт v0.1 и проверка параметров материала", () => {
  const { material, rearThickness, plyTreatment, surfaceCompression, filmThickness, ...legacy } = DEFAULT;
  assert.deepEqual(parseConfig(legacy), DEFAULT);
  for (const bad of [{ material: "unknown" }, { plyTreatment: ["none"] }, { rearThickness: 0 }, { surfaceCompression: -1 }, { filmThickness: 0 }]) {
    assert.throws(() => parseConfig({ ...DEFAULT, ...bad }));
  }
});

for (const key of ["tempered", "laminated"]) {
  test("Воспроизводимость разрушения · " + key, () => {
    const a = new Simulation(PRESETS[key]), b = new Simulation(PRESETS[key]);
    const initialMass = a.snapshot().mass;
    a.start(); b.start(); a.step(30);
    for (const count of [1, 7, 2, 17, 3]) b.step(count);
    assert.equal(a.digest(), b.digest());
    const s = a.snapshot();
    assert.ok(s.broken > 0 && a.finite());
    assert.ok(Math.abs(s.mass - initialMass) <= 5e-12 * initialMass);
    if (key === "tempered") assert.ok(s.releasedEnergy > 0 && s.detached > 0);
    else assert.ok(s.frontBroken > 0 && s.rearBroken > 0 && s.retained > 0 && s.detached === 0);
  });
}

test("Сброс во время контакта снимает кэшированную нагрузку обеих сторон", () => {
  const sim = new Simulation(DEFAULT, { fracture: false, damping: 0 });
  sim.sphereZ = frontSurfaceZ(DEFAULT) + DEFAULT.radius - .0001;
  sim.start();
  assert.ok(sim.snapshot().contactForce > 0);
  sim.resetSphere();
  sim.start(); sim.step();
  assert.equal(sim.sphereVz, -DEFAULT.speed);
  assert.equal(sim.snapshot().glassKinetic, 0);
  assert.equal(sim.supportImpulse, 0);
});

test("Замена панели перед прошедшей сферой сохраняет её свободную траекторию", () => {
  for (const z of [-.3, frontSurfaceZ(DEFAULT)]) {
    const original = new Simulation(DEFAULT, { jitter: 0 });
    original.start(); original.step();
    original.sphereZ = z;
    const sim = original.withRestoredGlass(), speed = original.sphereVz;
    assert.deepEqual(sim.mesh.points, original.mesh.points);
    assert.equal(sim.snapshot().contactEnergy, 0);
    sim.start(); sim.step(2);
    assert.ok(Math.abs(sim.sphereZ - (z + 2 * TICK * speed)) < 5e-12);
    assert.equal(sim.sphereVz, speed);
    assert.equal(sim.snapshot().deflection, 0);
    sim.resetSphere(); sim.start(); sim.step(5);
    assert.ok(sim.snapshot().peakForce > 0);
  }
  const ramp = new Simulation(PRESETS.elastic);
  ramp.start(); ramp.step(3);
  assert.equal(ramp.withRestoredGlass().snapshot().contactForce, ramp.snapshot().contactForce);
  assert.throws(() => ramp.resetSphere(), /при ударе/);
});

test("Повторный бросок сохраняет запас закалки, трещины, ориентации и скорости осколков", () => {
  const sim = new Simulation(PRESETS.tempered);
  sim.start(); sim.step(30);
  const state = sim.snapshot(), bodies = structuredClone(sim.rigidBodies);
  assert.ok(state.releasedEnergy > 0 && bodies.length > 0);
  const arrival = sim.tempering.arrival.slice();
  sim.resetSphere();
  assert.deepEqual(sim.rigidBodies, bodies);
  assert.deepEqual(sim.tempering.arrival, arrival);
  assert.equal(sim.snapshot().releasedEnergy, state.releasedEnergy);
  const ready = sim.withRestoredGlass();
  assert.equal(ready.snapshot().releasedEnergy, 0);
  assert.equal(ready.snapshot().residualEnergy, new Simulation(PRESETS.tempered).snapshot().residualEnergy);
  ready.start(); ready.step();
  assert.equal(ready.sphereVz, -ready.config.speed);
});

test("Триплекс удерживается до разрыва последнего из трёх слоёв", () => {
  const sim = new Simulation(PRESETS.tearable), tears = sim.film.tears, ply = sim.mesh.ply;
  const f = tears.mesh.faces.findIndex(face => face.vertices.every(v => Math.hypot(tears.mesh.points[v].x, tears.mesh.points[v].y) < .12));
  const edges = sim.mesh.faces[f].edges;
  const broken = new Uint8Array(sim.broken.length);
  for (const e of edges) { tears.broken[e] = 1; broken[e] = 1; }
  tears.count = edges.length;
  assert.deepEqual(tears.freePackages(broken), []);
  for (const e of edges) broken[e + ply.edges] = 1;
  assert.deepEqual(tears.freePackages(broken), [[f]]);
  const { filmFailure, ...old } = PRESETS.laminated;
  assert.equal(parseConfig(old).filmFailure, "continuous");
  assert.throws(() => parseConfig({ ...old, filmFailure: "unknown" }), /PVB/);
  const mild = new Simulation({ ...PRESETS.laminated, filmFailure: "tearable" });
  mild.start(); mild.step(30);
  assert.equal(mild.snapshot().filmTears, 0);
});

test("Рост трещин учитывает обработку каждого листа и раздельный сброс", () => {
  for (const treatment of ["front", "rear"]) {
    const sim = new Simulation({ ...PRESETS.laminated, plyTreatment: treatment });
    sim.start(); sim.step(30);
    const { frontExtensions, rearExtensions } = sim.snapshot(), frontTreated = treatment === "front";
    assert.equal(frontTreated ? frontExtensions : rearExtensions, 0);
    assert.ok((frontTreated ? rearExtensions : frontExtensions) > 0);
    const history = sim.annealedTips.openedAt.slice();
    const propagated = sim.annealedTips.propagated.slice();
    sim.resetSphere();
    assert.deepEqual(sim.annealedTips.openedAt, history);
    assert.deepEqual(sim.annealedTips.propagated, propagated);
    const replacement = sim.withRestoredGlass();
    assert.ok(replacement.annealedTips.openedAt.every(t => t < 0));
    assert.equal(replacement.snapshot().broken, 0);
  }
});

test("Свободный полёт не останавливает заданное движение стекла и плёнки", () => {
  for (const part of ["glass", "film"]) {
    const sim = new Simulation(PRESETS.laminated);
    sim.start();
    const layer = part === "film" ? sim.film : sim;
    const free = (layer.pinned ?? sim.topology.pinned).findIndex(p => !p);
    layer.vz[free] = .02;
    sim.step();
    const s = sim.snapshot();
    assert.equal(s.contactForce, 0);
    assert.ok(s.glassKinetic > 0 && s.filmKinetic > 0, part);
  }
});
