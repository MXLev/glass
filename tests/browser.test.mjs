import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { serve } from "../scripts/serve.mjs";
import { DEFAULT, EXPERIMENT_TICKS, PRESETS, TICK } from "../src/config.ts";
import { Simulation } from "../src/simulation.ts";
import { CASES } from "../src/validation.ts";

const root = new URL("../", import.meta.url);
const outputs = new URL("test-results/", root);
const output = name => fileURLToPath(new URL(name, outputs));
let browser, server, url, referenceSource;

before(async () => {
  await mkdir(outputs, { recursive: true });
  // Produce an independent, direct solver call in the same JS engine as the UI.
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(root),
      contents: `
        import { Simulation } from "./src/simulation.ts";
        self.onmessage = ({ data }) => {
          const sim = new Simulation(data.config);
          const history = [sim.snapshot()];
          sim.start();
          for (let i = 0; i < data.ticks; i++) {
            sim.step();
            history.push(sim.snapshot());
          }
          self.postMessage({ history, digest: sim.digest() });
        };
      `,
    }, bundle: true, write: false, target: "es2022",
  });
  referenceSource = bundle.outputFiles[0].text;
  server = await serve(0);
  url = "http://127.0.0.1:" + server.address().port + "/";
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function open(t, initScript, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1240, height: 840 }, ...options });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  t.after(() => assert.deepEqual(errors, []));
  if (initScript) await page.addInitScript(initScript);
  await page.goto(process.env.GLASS_TEST_URL ?? url);
  await page.locator("#run:enabled").waitFor();
  await context.setOffline(true);
  return page;
}

async function download(page, id, filename, savedName = filename) {
  const event = page.waitForEvent("download");
  await page.locator("#" + id).click();
  const file = await event;
  assert.equal(file.suggestedFilename(), filename);
  await file.saveAs(output(savedName));
  return readFile(output(savedName), "utf8");
}
async function report(page, filename) {
  return JSON.parse(await download(page, "validation-export", filename));
}
async function afterPaint(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}
async function solveInChromium(page, config, ticks) {
  return page.evaluate(({ source, config, ticks }) => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = event => { worker.terminate(); resolve(event.data); };
    worker.onerror = event => { worker.terminate(); reject(new Error(event.message)); };
    worker.postMessage({ config, ticks });
  }), { source: referenceSource, config, ticks });
}
async function phase(page, name) {
  await page.waitForFunction(expected => document.querySelector("#scene-status").textContent === expected, name, { timeout: 90000 });
}
async function tick(page) {
  return Number((await page.locator("#sim-time").getAttribute("title")).split(" ").at(-1));
}
function csvRows(text) {
  const [headers, ...rows] = text.trim().split(/\r?\n/).map(row => row.split(","));
  return rows.map(row => {
    assert.equal(row.length, headers.length);
    return Object.fromEntries(headers.map((key, i) => [key, key === "event" ? row[i] : Number(row[i])]));
  });
}
async function hasSeriesPixels(canvas) {
  return canvas.evaluate(el => {
    const { data } = el.getContext("2d").getImageData(0, 0, el.width, el.height);
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] === 166 && data[i + 1] === 233 && data[i + 2] === 200 && data[i + 3] > 0) return true;
    }
    return false;
  });
}

test("Задняя трещина видна сквозь триплекс, сфера закрывает её в обоих движках", async t => {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  t.after(() => page.close());
  const fixture = await build({ entryPoints: [fileURLToPath(new URL("tests/laminate-optics.mjs", root))],
    bundle: true, format: "iife", globalName: "optics", write: false });
  await page.addScriptTag({ content: fixture.outputFiles[0].text });
  const measured = await page.evaluate(() => window.optics.measureVisibility());
  for (const [renderer, result] of Object.entries(measured)) {
    assert.deepEqual(result, { assembly: 9, rear: 9, front: 0, film: 0, covered: 0 }, renderer);
  }
});

test("Стенд WebGL2 — удар, пауза, шаг, режимы и покадровый CSV", { timeout: 150000 }, async t => {
  const page = await open(t);
  assert.equal(await page.locator("#renderer-label").innerText(), "WebGL2");
  await page.locator("#step").click();
  await phase(page, "Пауза");
  assert.equal(await tick(page), 1);
  await page.locator("#reset").click();
  await phase(page, "Готов к запуску");
  assert.equal(await tick(page), 0);

  await page.locator("#playback-speed").selectOption(".1");
  await page.locator("#run").click();
  await page.waitForFunction(() => Number(document.querySelector("#stat-cracks").textContent) > 0);
  await page.locator("#run").click();
  await phase(page, "Пауза");
  const paused = await tick(page);
  await afterPaint(page);
  assert.equal(await tick(page), paused);
  await page.locator("#step").click();
  await phase(page, "Пауза");
  assert.equal(await tick(page), paused + 1);

  const canvas = page.locator("#viewport");
  const rendered = new Set();
  for (const mode of ["0", "1", "2", "3"]) {
    const button = page.locator('[data-view="' + mode + '"]');
    await button.click();
    await afterPaint(page);
    assert.equal(await button.getAttribute("aria-pressed"), "true");
    rendered.add((await canvas.screenshot()).toString("base64"));
  }
  assert.equal(rendered.size, 4);
  await page.locator("#camera-front").click();
  await afterPaint(page);
  assert.ok(!rendered.has((await canvas.screenshot()).toString("base64")));
  await page.locator("#camera-orbit").click();
  await page.locator('[data-view="0"]').click();
  for (const kind of ["stress", "energy", "fragments", "force"]) {
    await page.locator("#trace-kind").selectOption(kind);
    assert.ok(await hasSeriesPixels(page.locator("#trace-chart")), kind);
  }
  assert.match(await page.locator("#trace-key").innerText(), /максимум за физический кадр/);
  await page.screenshot({ path: output("scene.png") });
  await page.locator("#playback-speed").selectOption("1");
  await page.locator("#run").click();
  await phase(page, "Опыт завершён");
  assert.equal(await tick(page), EXPERIMENT_TICKS);
  assert.ok(await page.locator("#step").isDisabled());
  const rows = csvRows(await download(page, "export-csv", "glass-telemetry.csv"));
  assert.equal(rows.length, EXPERIMENT_TICKS + 1);
  const reference = new Simulation(DEFAULT);
  const direct = await solveInChromium(page, DEFAULT, EXPERIMENT_TICKS);
  let maxStressDifference = 0;
  for (const [i, row] of rows.entries()) {
    if (i === 1) reference.start();
    if (i) reference.step();
    const expected = reference.snapshot();
    assert.equal(row.tick, i);
    assert.equal(row.time_s, i * TICK);
    assert.equal(row.framePeakForce_N, expected.framePeakForce);
    assert.equal(row.framePeakStress_Pa, direct.history[i].framePeakStress);
    maxStressDifference = Math.max(maxStressDifference, Math.abs(row.framePeakStress_Pa - expected.framePeakStress));
    assert.equal(row.brokenEdges, expected.broken);
    assert.equal(row.detachedFragments, expected.detached);
    assert.equal(row.mass_kg, expected.mass);
  }
  t.diagnostic("Максимальная разность пиков напряжения по кадрам Chromium и Node — " + maxStressDifference + " Па");
  assert.ok(Math.max(...rows.map(row => row.framePeakForce_N)) > Math.max(...rows.map(row => row.contactForce_N)));
  assert.equal(await page.locator("#stat-fragments").innerText(), String(reference.snapshot().detached));
  assert.equal(await page.locator("#renderer-error").isHidden(), true);
  await page.locator("#reset-sphere").click();
  await phase(page, "Пауза");
  assert.equal(await tick(page), EXPERIMENT_TICKS);
  await page.locator("#step").click();
  await phase(page, "Пауза");
  assert.equal(await tick(page), EXPERIMENT_TICKS + 1);
  await page.locator("#cfg-material").selectOption("tempered");
  assert.equal(await page.locator("#run-text").innerText(), "Запустить новый опыт");
  await page.locator("#step").click();
  await phase(page, "Пауза");
  assert.equal(await tick(page), 1);
  assert.match(await page.locator("#sample-description").innerText(), /Закалённое/);
});

test("Предпросмотр следующего броска и раздельный сброс по телеметрии", { timeout: 90000 }, async t => {
  const page = await open(t);
  const guide = page.locator("#flight-guide"), info = page.locator("#flight-info");
  await guide.waitFor();
  assert.match(await info.innerText(), /12,5 мс/);
  const start = await page.locator("#flight-target").boundingBox();
  await page.locator("#cfg-aim-x").fill("-190");
  await info.filter({ hasText: "-190" }).waitFor();
  await afterPaint(page);
  const moved = await page.locator("#flight-target").boundingBox();
  assert.ok(moved.x < start.x - 20);
  await page.locator("#show-preview").uncheck();
  assert.ok(await guide.isHidden());
  await page.locator("#show-preview").check();
  await guide.waitFor();
  await page.locator("#cfg-aim-x").fill("70");
  await page.locator("#playback-speed").selectOption(".1");
  await page.locator("#run").click();
  await page.waitForFunction(() => Number(document.querySelector("#stat-cracks").textContent) > 0);
  assert.ok(await guide.isHidden());
  await page.locator("#reset-sphere").click();
  await page.locator("#reset-status").filter({ hasText: "Сфера на старте" }).waitFor();
  await phase(page, "Пауза"); await guide.waitFor();
  const csv = async name => csvRows(await download(page, "export-csv", "glass-telemetry.csv", name));
  const rows = await csv("reset-sphere.csv"), before = rows.at(-2), after = rows.at(-1);
  assert.equal(after.event, "reset-sphere"); assert.equal(before.tick, after.tick);
  assert.equal(after.sphereZ_m, rows[0].sphereZ_m); assert.equal(after.sphereVz_m_s, 0);
  assert.ok(after.brokenEdges > 0);
  for (const key of ["brokenEdges", "glassKinetic_J", "fractureWork_J"]) assert.equal(after[key], before[key]);
  await page.locator("#cfg-aim-x").fill("-120");
  await page.locator("#flight-info").filter({ hasText: "-120" }).waitFor();
  assert.equal(await page.locator("#run-text").innerText(), "Повторить удар");
  await page.locator("#step").click(); await phase(page, "Пауза");
  assert.ok(await guide.isHidden());
  await page.locator("#cfg-material").selectOption("laminated");
  await guide.waitFor();
  await page.locator("#reset-glass").click();
  await page.locator("#reset-status").filter({ hasText: "Установлено целое стекло" }).waitFor();
  const restored = await csv("reset-glass.csv"), old = restored.at(-2), fresh = restored.at(-1);
  assert.equal(fresh.event, "reset-glass");
  for (const key of ["time_s", "tick", "sphereZ_m", "sphereVz_m_s"]) assert.equal(fresh[key], old[key]);
  assert.equal(fresh.brokenEdges, 0); assert.equal(fresh.glassKinetic_J, 0);
  assert.equal(old.sphereVz_m_s, -DEFAULT.speed);
  assert.equal(old.aimX_m, -.12);
  assert.equal(old.tick, after.tick + 1);
  assert.ok(old.brokenEdges >= after.brokenEdges);
  assert.match(await page.locator("#sample-description").innerText(), /Отожжённое/);
  assert.equal(await page.locator("#cfg-material").inputValue(), "laminated");
  await page.locator("#reset").click(); await phase(page, "Готов к запуску");
  assert.equal(await tick(page), 0);
  assert.equal((await csv("reset-all.csv")).length, 1);
});

test("Сквозной разрыв подложки, срез PVB и восстановление триплекса", { timeout: 120000 }, async t => {
  const page = await open(t);
  await page.evaluate(() => { location.hash = "scene/tearable"; });
  await page.waitForFunction(() => document.querySelector("#preset").value === "tearable");
  await phase(page, "Готов к запуску");
  assert.ok(await page.locator("#reset-sphere").isHidden());
  assert.ok(await page.locator("#preview-control").isHidden());
  assert.equal(await page.locator("#cfg-film-failure").inputValue(), "tearable");
  await page.locator("#layer-view").selectOption("film");
  const canvas = page.locator("#viewport"); await afterPaint(page);
  const intact = await canvas.screenshot();
  await page.locator("#playback-speed").selectOption("1");
  await page.locator("#run").click();
  await page.waitForFunction(() => Number(document.querySelector("#stat-fragments").textContent) > 0, undefined, { timeout: 60000 });
  await page.locator("#run").click(); await phase(page, "Пауза"); await afterPaint(page);
  assert.ok(Number(await page.locator("#detail-tears").innerText()) > 0);
  const damaged = await canvas.screenshot({ path: output("pvb-rupture.png") });
  assert.ok(!damaged.equals(intact));
  const csv = csvRows(await download(page, "export-csv", "glass-telemetry.csv", "pvb-rupture.csv"));
  assert.ok(csv.at(-1).tornFilmEdges > 0);
  await page.locator("#reset-glass").click();
  await page.locator("#reset-status").filter({ hasText: "Установлено целое стекло" }).waitFor();
  assert.equal(await page.locator("#detail-tears").innerText(), "0");
  assert.equal(await page.locator("#stat-fragments").innerText(), "0");
  assert.equal(await page.locator("#layer-view").inputValue(), "film");
});

test("Пресеты, прицел, импорт и сетка максимального разрешения", { timeout: 90000 }, async t => {
  const page = await open(t);
  await page.locator("#preset").selectOption("side");
  await phase(page, "Готов к запуску");
  assert.equal(await page.locator("#cfg-support").inputValue(), "sides");
  await page.locator("#preset").selectOption("elastic");
  await phase(page, "Готов к запуску");
  assert.equal(await page.locator("#cfg-load-n").inputValue(), String(PRESETS.elastic.loadN));
  assert.ok(await page.locator("#impact-inputs").isHidden());
  const exportConfig = async () => JSON.parse(await download(page, "save-config", "glass-config.json"));
  assert.deepEqual(await exportConfig(), PRESETS.elastic);
  await page.locator("#cfg-aim-x").fill("590");
  await page.locator("#apply-config").click();
  assert.match(await page.locator("#config-error").innerText(), /область/);
  assert.deepEqual(await exportConfig(), PRESETS.elastic);
  await page.locator("#camera-front").click();
  await afterPaint(page);
  const box = await page.locator("#viewport").boundingBox();
  await page.locator("#viewport").click({ modifiers: ["Shift"], position: { x: box.width / 2, y: box.height / 2 } });
  await page.locator("#apply-config").click();
  await phase(page, "Готов к запуску");
  assert.equal(await page.locator("#preset").inputValue(), "custom");
  const depth = 1.87 - .035 - PRESETS.elastic.thickness / 2;
  const mmPerPixel = 2000 * Math.tan(17 * Math.PI / 180) * depth / box.height;
  assert.ok(Math.abs(Number(await page.locator("#cfg-aim-x").inputValue())) <= mmPerPixel, "центр проекции с точностью до пикселя");
  assert.ok(await page.locator("#config-error").isHidden());
  const config = await exportConfig();
  const importText = text => page.locator("#config-file").setInputFiles({
    name: "experiment.json", mimeType: "application/json", buffer: Buffer.from(text),
  });
  await importText("{");
  await page.locator("#config-error").filter({ hasText: /Не удалось загрузить/ }).waitFor();
  assert.deepEqual(await exportConfig(), config);
  await importText(JSON.stringify({ ...DEFAULT, thickness: 42 }));
  await page.locator("#config-error").filter({ hasText: /thickness/ }).waitFor();
  assert.deepEqual(await exportConfig(), config);
  const largest = { ...DEFAULT, columns: 30, height: .82, width: .45, thickness: .012, young: 85e9 };
  await importText(JSON.stringify(largest));
  await page.waitForFunction(() => document.querySelector("#cfg-columns").value === "30" && !document.querySelector("#run").disabled);
  assert.deepEqual(await exportConfig(), largest);
  await page.locator("#run").click();
  await page.waitForFunction(() => document.querySelector("#sim-time").title !== "Физический кадр 0", undefined, { timeout: 60000 });
  await page.locator("#nav-validation").click();
  await page.locator("#run-selected").waitFor();
  assert.equal(await page.locator("#case-count").innerText(), String(CASES.length));
  await page.locator("#nav-scene").click();
  await phase(page, "Пауза");
  await page.locator("#step").click();
  await page.locator("#preset").selectOption("center");
  await phase(page, "Готов к запуску");
  assert.equal(await tick(page), 0);
  assert.deepEqual(await exportConfig(), DEFAULT);
});

test("Validation Lab — индивидуальный запуск, весь каталог, допуски и CLI", { timeout: 100000 }, async t => {
  const page = await open(t);
  await page.locator("#nav-validation").click();
  await page.locator('[data-case-id="time"]').click();
  await page.locator("#run-selected").click();
  await page.locator("#validation-export:enabled").waitFor();
  const single = await report(page, "glass-validation.json");
  assert.deepEqual(single.results.map(c => c.id), ["time"]);
  await page.locator("#run-validation").click();
  await page.locator("#validation-export:enabled").waitFor();
  const checks = await report(page, "glass-validation.json");
  await promisify(execFile)(process.execPath, ["scripts/run-lab.mjs", "validate", output("cli-validation.json")], { cwd: fileURLToPath(root) });
  const cli = JSON.parse(await readFile(output("cli-validation.json"), "utf8"));
  assert.equal(checks.version, cli.version);
  assert.deepEqual(checks.results.map(c => c.id), cli.results.map(c => c.id));
  let exact = 0, total = 0;
  for (const [i, c] of checks.results.entries()) {
    const ref = cli.results[i];
    assert.ok(c.pass && ref.pass);
    assert.equal(c.measurements.length, ref.measurements.length);
    await page.locator('[data-case-id="' + c.id + '"]').click();
    assert.equal(await page.locator(".measurement-table tbody tr").count(), ref.measurements.length);
    for (const [j, m] of c.measurements.entries()) {
      const { observed, ...criterion } = m, { observed: nodeValue, ...nodeCriterion } = ref.measurements[j];
      assert.deepEqual(criterion, nodeCriterion);
      assert.ok(Number.isFinite(observed) && observed >= (m.lower ?? -Infinity) && observed <= (m.upper ?? Infinity));
      if (observed === nodeValue) exact++;
      else t.diagnostic(c.title + " / " + m.label + " — Chromium " + observed + ", Node " + nodeValue);
      total++;
    }
    if (c.chart) {
      assert.ok(await hasSeriesPixels(page.locator("#case-chart")), c.id);
      assert.equal(c.chart.title, ref.chart.title);
      assert.deepEqual(c.chart.series.map(s => s.points.map(p => p.x)), ref.chart.series.map(s => s.points.map(p => p.x)));
      if (c.id !== "time") assert.deepEqual(c.chart, ref.chart);
    }
  }
  t.diagnostic("Численно идентичные измерения браузера и CLI — " + exact + " из " + total);
  await page.locator('[data-case-id="fracture"]').click();
  await page.locator(".basis summary").nth(2).click();
  assert.match(await page.locator(".basis[open] p").innerText(), /подшагам/);
  await page.screenshot({ path: output("validation.png") });
  assert.equal(await page.locator("#validation-progress").innerText(), "Пройдено " + CASES.length + " из " + CASES.length + " · сбоев 0");

  await page.locator("#show-bench").click();
  await page.locator("#run-benchmark").click();
  await page.locator("#validation-export:enabled").waitFor({ timeout: 70000 });
  const bench = await report(page, "glass-benchmark.json");
  assert.equal(bench.fixedFrameSeconds, TICK);
  assert.deepEqual(bench.rows.map(r => r.columns), bench.protocol.columns);
  for (const row of bench.rows) {
    assert.equal(row.raw.length, bench.protocol.repetitions);
    assert.equal(row.setupRaw.length, bench.protocol.repetitions);
    assert.ok(row.deterministic);
    assert.deepEqual(row.states, Array(bench.protocol.repetitions).fill(row.state));
    assert.ok(row.median > 0 && row.p95 >= row.median);
    const config = { ...DEFAULT, columns: row.columns, seed: bench.protocol.seed };
    const direct = await solveInChromium(page, config, bench.protocol.ticks);
    assert.equal(row.state, direct.digest);
    const sim = new Simulation(config);
    sim.start();
    sim.step(bench.protocol.ticks);
    assert.equal(row.edges, sim.snapshot().broken);
    assert.equal(row.fragments, sim.snapshot().detached);
    t.diagnostic(row.columns + " столбцов, отпечаток Chromium " + row.state + ", Node " + sim.digest());
  }
  assert.ok(await hasSeriesPixels(page.locator("#bench-chart")));
});

test("Диагностика потока, нарушенного допуска и повторный запуск", { timeout: 40000 }, async t => {
  // Isolate transport failures from the physical criteria. Only this page receives the injected messages.
  const page = await open(t, () => {
    const send = Worker.prototype.postMessage;
    let attempt = 0;
    Worker.prototype.postMessage = function (data, ...args) {
      if (data.kind === "validate" && data.id) {
        attempt++;
        if (attempt === 1) return send.call(this, { ...data, id: "unknown-test-case" }, ...args);
        if (attempt === 2) {
          this.dispatchEvent(new MessageEvent("message", { data: { kind: "result", result: {
            id: data.id, pass: false, duration: 1, failure: "Контрольный сбой измерения",
            measurements: [{ label: "Контрольное значение", observed: 2, unit: "м", upper: 1, pass: false, rationale: "Проверка вывода границы." }],
          } } }));
          this.dispatchEvent(new MessageEvent("message", { data: { kind: "done" } }));
          return;
        }
      }
      return send.call(this, data, ...args);
    };
  });
  await page.locator("#nav-validation").click();
  await page.locator("#run-selected").click();
  await page.locator("#lab-error").filter({ hasText: /Неизвестный сценарий/ }).waitFor();
  await page.locator("#run-selected").click();
  await page.locator(".failure-message").filter({ hasText: "Контрольный сбой измерения" }).waitFor();
  assert.match(await page.locator(".measurement-table").innerText(), /≤ 1 м/);
  assert.match(await page.locator(".measurement-table").innerText(), /2 м/);
  assert.match(await page.locator("#validation-progress").innerText(), /сбоев 1/);
  await page.locator("#run-selected").click();
  await page.locator(".result-status.pass").waitFor();
  assert.ok(await page.locator("#lab-error").isHidden());
  assert.equal(await page.locator(".failure-message").count(), 0);
});

test("Проекция без WebGL2 и работа Validation Lab на узком экране", { timeout: 40000 }, async t => {
  const page = await open(t, () => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      return type === "webgl2" ? null : getContext.call(this, type, ...args);
    };
  });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.match(await page.locator("#renderer-label").textContent(), /Canvas 2D/);
  assert.ok(await page.locator("#renderer-error").isHidden());
  await afterPaint(page);
  const initial = await page.locator("#viewport").screenshot();
  await page.locator("#camera-front").click();
  await afterPaint(page);
  assert.ok(!initial.equals(await page.locator("#viewport").screenshot()));
  await page.locator("#run").click();
  await page.waitForFunction(() => Number(document.querySelector("#stat-cracks").textContent) > 0);
  await page.locator("#nav-validation").click();
  await page.locator("#run-validation").click();
  await page.locator("#validation-export:enabled").waitFor();
  await page.locator('[data-case-id="time"]').click();
  assert.ok(await hasSeriesPixels(page.locator("#case-chart")));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
});

for (const touch of [false, true]) {
  test("Свободная точка возле кромки · " + (touch ? "касание" : "мышь"), async t => {
    const page = await open(t, undefined, { hasTouch: touch, viewport: { width: 860, height: 760 } });
    await page.locator("#camera-front").click();
    const canvas = page.locator("#viewport");
    await canvas.scrollIntoViewIfNeeded();
    await afterPaint(page);
    const box = await canvas.boundingBox();
    const depth = 1.87 - .035 - DEFAULT.thickness / 2;
    const metresPerPixel = 2 * Math.tan(17 * Math.PI / 180) * depth / box.height;
    const x = DEFAULT.width * .484, y = -.21 * DEFAULT.height;
    const sx = Math.round(box.x + box.width / 2 + x / metresPerPixel);
    const sy = Math.round(box.y + box.height / 2 - (y + .60 - .54) / metresPerPixel);
    if (touch) await page.touchscreen.tap(sx, sy);
    else await page.mouse.click(sx, sy);
    await page.waitForFunction(() => Number(document.querySelector("#cfg-aim-x").value) > 450);
    await phase(page, "Готов к запуску");
    const cfg = JSON.parse(await download(page, "save-config", "glass-config.json", "pick-" + (touch ? "touch" : "mouse") + ".json"));
    assert.ok(Math.abs(cfg.aimX - x) <= 1.5 * metresPerPixel, "погрешность дискретизации экрана X");
    assert.ok(Math.abs(cfg.aimY - y) <= 1.5 * metresPerPixel, "погрешность дискретизации экрана Y");
    assert.ok(await page.locator("#apply-config").isDisabled());
    if (!touch) {
      await page.mouse.move(sx, sy); await page.mouse.down();
      await page.mouse.move(sx - 32, sy + 17, { steps: 3 }); await page.mouse.up();
      assert.equal(Number(await page.locator("#cfg-aim-x").inputValue()) / 1000, cfg.aimX);
    }
    await page.locator("#cfg-aim-x").fill(String(DEFAULT.width * 500));
    await page.locator("#cfg-aim-y").fill(String(-DEFAULT.height * 500));
    await page.locator("#apply-config").click();
    await phase(page, "Готов к запуску");
    assert.ok(await page.locator("#config-error").isHidden());
    await page.locator("#step").click();
    await phase(page, "Пауза");
    assert.equal(await tick(page), 1);
  });
}

test("Выбор материала через форму и три отклика при одинаковом ударе", { timeout: 120000 }, async t => {
  const page = await open(t);
  const rows = {};
  await page.locator("#playback-speed").selectOption("1");
  for (const material of ["tempered", "annealed", "laminated"]) {
    await page.locator("#cfg-material").selectOption(material);
    if (material === "tempered") {
      await phase(page, "Готов к запуску");
      assert.match(await page.locator("#sample-description").innerText(), /Закалённое/);
      assert.ok(await page.locator("#apply-config").isDisabled());
    } else assert.equal(await page.locator("#run-text").innerText(), "Запустить новый опыт");
    await page.locator("#run").click();
    await page.waitForFunction(() => Number(document.querySelector("#sim-time").title.split(" ").at(-1)) >= 30);
    await page.locator("#run").click();
    await phase(page, "Пауза");
    const cfg = JSON.parse(await download(page, "save-config", "glass-config.json", "same-" + material + ".json"));
    assert.deepEqual(cfg, { ...DEFAULT, material });
    const csv = csvRows(await download(page, "export-csv", "glass-telemetry.csv", "same-" + material + ".csv"));
    assert.equal(csv[0].tick, 0);
    const observed = csv[30], direct = await solveInChromium(page, cfg, 30), expected = direct.history.at(-1);
    assert.equal(observed.time_s, 30 * TICK);
    assert.deepEqual([observed.frontBrokenEdges, observed.rearBrokenEdges, observed.detachedFragments],
      [expected.frontBroken, expected.rearBroken, expected.detached]);
    rows[material] = observed;
  }
  assert.ok(rows.annealed.detachedFragments > 0 && rows.tempered.brokenEdges === 0);
  assert.ok(rows.laminated.frontBrokenEdges > 0 && rows.laminated.rearBrokenEdges > 0 && rows.laminated.detachedFragments === 0);
  await page.getByRole("link", { name: "Сравнить материалы" }).click();
  await page.locator("#case-detail h2").filter({ hasText: "Один удар по трём материалам" }).waitFor();
  await page.locator("#run-selected").click();
  await page.locator("#validation-export:enabled").waitFor();
  const check = JSON.parse(await download(page, "validation-export", "glass-validation.json", "same-impact-validation.json")).results[0];
  assert.ok(check.id === "same-impact" && check.pass);
  assert.deepEqual(check.chart.series.map(s => s.points.at(-1).y),
    [rows.annealed.brokenEdges, rows.tempered.brokenEdges, rows.laminated.frontBrokenEdges, rows.laminated.rearBrokenEdges]);
  assert.ok(await hasSeriesPixels(page.locator("#case-chart")));
});

test("Смена стекла во время опыта, сохранение истории и первый шаг с правками", async t => {
  const page = await open(t);
  await page.locator("#playback-speed").selectOption(".025");
  await page.locator("#run").click();
  await page.waitForFunction(() => Number(document.querySelector("#sim-time").title.split(" ").at(-1)) > 0);
  await page.locator("#cfg-material").selectOption("laminated");
  await phase(page, "Пауза");
  const previous = await tick(page);
  assert.ok(previous > 0);
  assert.match(await page.locator("#sample-description").innerText(), /Отожжённое/);
  assert.equal(await page.locator("#run-text").innerText(), "Запустить новый опыт");
  const old = csvRows(await download(page, "export-csv", "glass-telemetry.csv", "before-material-change.csv"));
  assert.equal(old.at(-1).tick, previous);
  await page.locator("#cfg-aim-x").fill("600");
  await page.locator("#run").click();
  await page.locator("#config-error").filter({ hasText: "область" }).waitFor();
  assert.equal(await tick(page), previous);
  await page.locator("#cfg-aim-x").fill("-150");
  await page.locator("#step").click();
  await phase(page, "Пауза");
  assert.equal(await tick(page), 1);
  const config = JSON.parse(await download(page, "save-config", "glass-config.json", "changed-on-step.json"));
  assert.deepEqual(config, { ...DEFAULT, material: "laminated", aimX: -.15 });
  assert.match(await page.locator("#sample-description").innerText(), /Триплекс/);
  await page.locator("#cfg-material").selectOption("tempered");
  await page.locator("#cfg-material").selectOption("laminated");
  assert.equal(await page.locator("#run-text").innerText(), "Продолжить");
  assert.equal(await tick(page), 1);
  await page.locator("#cfg-material").selectOption("annealed");
  await page.locator("#reset").click();
  await phase(page, "Готов к запуску");
  assert.equal(await tick(page), 0);
  assert.match(await page.locator("#sample-description").innerText(), /Отожжённое/);
});

test("Материалы на стенде, срезы триплекса и выгрузка измерений", { timeout: 150000 }, async t => {
  const page = await open(t);
  for (const material of ["tempered", "laminated"]) {
    await page.locator("#preset").selectOption(material);
    await phase(page, "Готов к запуску");
    assert.equal(await page.locator("#cfg-material").inputValue(), material);
    await page.locator("#playback-speed").selectOption(".1");
    await page.locator("#run").click();
    const metric = material === "tempered" ? "#detail-released" : "#detail-retained";
    await page.waitForFunction(sel => parseFloat(document.querySelector(sel).textContent.replace(",", ".")) > 0, metric);
    await page.locator("#run").click();
    await phase(page, "Пауза");
    await page.locator("#trace-kind").selectOption("material");
    assert.ok(await hasSeriesPixels(page.locator("#trace-chart")));
    const rows = csvRows(await download(page, "export-csv", "glass-telemetry.csv", material + "-telemetry.csv"));
    const last = rows.at(-1), direct = await solveInChromium(page, PRESETS[material], last.tick);
    const expected = direct.history.at(-1);
    assert.equal(last.frontBrokenEdges, expected.frontBroken);
    assert.equal(last.rearBrokenEdges, expected.rearBroken);
    assert.equal(last.retainedGlassParts, expected.retained);
    assert.equal(last.releasedEnergy_J, expected.releasedEnergy);
    assert.equal(last.interlayerEnergy_J, expected.interlayerEnergy);
    await page.screenshot({ path: output(material + ".png") });
    if (material === "laminated") {
      assert.ok(last.retainedGlassParts > 0 && last.detachedFragments === 0);
      const images = new Set();
      for (const layer of ["front", "film", "rear"]) {
        await page.locator("#layer-view").selectOption(layer);
        await afterPaint(page);
        images.add((await page.locator("#viewport").screenshot()).toString("base64"));
      }
      assert.equal(images.size, 3);
      await page.locator("#cfg-rear").fill("6");
      await page.locator("#cfg-treatment").selectOption("rear");
      await page.locator("#apply-config").click();
      await phase(page, "Готов к запуску");
      assert.match(await page.locator("#scene-dimensions").innerText(), /9.76 мм/);
      assert.ok(parseFloat((await page.locator("#detail-residual").innerText()).replace(",", ".")) > 0);
    } else assert.ok(last.releasedEnergy_J > 0);
  }
});

test("Бенчмарки новых материалов с независимым повтором в Chromium", { timeout: 300000 }, async t => {
  const page = await open(t);
  await page.locator("#nav-validation").click();
  await page.locator("#show-bench").click();
  for (const material of ["tempered", "laminated"]) {
    await page.locator("#bench-material").selectOption(material);
    await page.locator("#run-benchmark").click();
    await page.locator("#validation-export:enabled").waitFor({ timeout: 140000 });
    const result = JSON.parse(await download(page, "validation-export", "glass-benchmark.json", "benchmark-" + material + ".json"));
    assert.equal(result.material, material);
    assert.deepEqual(result.rows.map(r => r.columns), result.protocol.columns);
    for (const row of result.rows) {
      assert.ok(row.deterministic && row.config.material === material);
      assert.equal(row.raw.length, result.protocol.repetitions);
      assert.deepEqual(row.states, Array(result.protocol.repetitions).fill(row.state));
      const direct = await solveInChromium(page, row.config, result.protocol.ticks);
      assert.equal(row.state, direct.digest);
      assert.equal(row.edges, direct.history.at(-1).broken);
    }
    assert.ok(await hasSeriesPixels(page.locator("#bench-chart")));
  }
});


test("Прямая ссылка Validation Lab и покой сцены сохраняют ресурсы браузера", async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addInitScript(() => {
    window.glassCounts = { frames: 0, webgl: 0, sizes: 0 };
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = fn => raf(ts => { window.glassCounts.frames++; fn(ts); });
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type, ...rest) {
      if (type === "webgl2") window.glassCounts.webgl++;
      return getContext.call(this, type, ...rest);
    };
    for (const key of ["clientWidth", "clientHeight"]) {
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, key);
      Object.defineProperty(Element.prototype, key, { ...desc, get() {
        if (this.id === "viewport") window.glassCounts.sizes++;
        return desc.get.call(this);
      } });
    }
  });
  const page = await context.newPage();
  await page.goto(url + "#validation/laminate-cracks");
  await page.locator("#run-selected:enabled").waitFor();
  assert.equal(page.workers().length, 1);
  assert.equal(await page.evaluate(() => window.glassCounts.webgl), 0);
  await page.locator("#nav-scene").click();
  await page.locator("#run:enabled").waitFor();
  await page.waitForFunction(() => window.glassCounts.sizes > 0);
  await afterPaint(page);
  const old = await page.evaluate(() => ({ ...window.glassCounts }));
  await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => window.glassCounts), old);
  await page.locator("#viewport").press("ArrowLeft");
  await page.waitForFunction(n => window.glassCounts.sizes > n, old.sizes);
  await page.locator("#step").click();
  await page.waitForFunction(() => document.querySelector("#sim-time").title.endsWith(" 1"));
  await afterPaint(page);
  const paused = await page.evaluate(() => ({ ...window.glassCounts }));
  await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(() => window.glassCounts), paused);
});
