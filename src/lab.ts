import { BENCHMARK, type BenchRow, type BenchmarkReport } from "./benchmark.ts";
import { TICK, VERSION, type Material } from "./config.ts";
import type { CaseInfo, CaseResult, Measurement, ValidationReport } from "./validation.ts";
import type { LabRequest, LabResponse } from "./lab-worker.ts";
import { drawChart } from "./chart.ts";
import { byId, downloadJSON, element, errorText, fixed, message, workerFromPage } from "./ui.ts";

function measured(value: number, unit: string): string {
  return String(value).replace(".", ",") + (unit ? " " + unit : "");
}

function limits(m: Measurement): string {
  const { lower, upper, unit } = m;
  if (lower !== undefined && upper !== undefined) {
    return lower === upper ? "= " + measured(lower, unit) : measured(lower, "") + " … " + measured(upper, unit);
  }
  if (lower !== undefined) return "≥ " + measured(lower, unit);
  if (upper !== undefined) return "≤ " + measured(upper, unit);
  return "Любое конечное значение";
}

function tableWithHeader(className: string, titles: string[]): HTMLTableElement {
  const table = element("table", "", className);
  const header = table.createTHead().insertRow();
  for (const title of titles) {
    const cell = element("th", title);
    cell.scope = "col";
    header.append(cell);
  }
  return table;
}

function metricsTable(result: CaseResult): HTMLTableElement {
  const table = tableWithHeader("measurement-table", ["Величина", "Измерено", "Допуск", "Итог"]);
  const body = table.createTBody();
  for (const m of result.measurements) {
    const row = body.insertRow();
    const title = row.insertCell();
    const basis = element("details", "", "basis");
    basis.append(element("summary", "Обоснование"), element("p", m.rationale));
    title.append(element("span", m.label, "metric-title"), basis);
    row.append(element("td", m.observed === null ? "Нечисловое значение" : measured(m.observed, m.unit), "cell-numeric"));
    const range = element("td", limits(m), "cell-numeric");
    if (m.target !== undefined && m.lower !== m.upper) {
      range.append(element("div", "Эталон " + measured(m.target, m.unit), "result-meta"));
    }
    row.append(range, element("td", m.pass ? "Пройдено" : "Сбой", m.pass ? "pass" : "fail"));
  }
  return table;
}

export class ValidationLab {
  private worker?: Worker;
  private cases: CaseInfo[] = [];
  private selected = "";
  private readonly results = new Map<string, CaseResult>();
  private readonly rows: BenchRow[] = [];
  private readonly benchMaterial = byId<HTMLSelectElement>("bench-material");
  private busy?: LabRequest["kind"];
  private tab: "checks" | "bench" = "checks";

  constructor() {
    byId("show-checks").onclick = () => this.showTab("checks");
    byId("show-bench").onclick = () => {
      history.replaceState(null, "", "#validation");
      this.showTab("bench");
    };
    byId("run-validation").onclick = () => this.run({ kind: "validate" });
    byId("run-benchmark").onclick = () => this.run({ kind: "bench", material: this.benchMaterial.value as Material });
    this.benchMaterial.onchange = () => {
      this.rows.length = 0;
      this.renderBench();
      this.controls();
    };
    byId("validation-export").onclick = () => this.export();
    byId("bench-protocol").textContent = BENCHMARK.columns.join(" / ") + " столбцов, seed " + BENCHMARK.seed +
      ". Для каждой сетки — " + BENCHMARK.warmups + " разогрева и " + BENCHMARK.repetitions +
      " повторов по " + BENCHMARK.ticks + " кадров. p50 и p95 по средним временам физического кадра в каждом повторе.";
    const resize = new ResizeObserver(() => this.paintPlots());
    resize.observe(byId("case-detail"));
    resize.observe(byId("bench-chart"));
    this.renderBench();
    this.controls();
  }

  open(caseId?: string): void {
    if (caseId && (!this.cases.length || this.cases.some(c => c.id === caseId))) {
      this.selected = caseId;
      this.showTab("checks");
      this.renderDetail();
    }
    if (!this.cases.length && !this.worker) {
      try { this.ensureWorker(); } catch (error) { this.fail(errorText(error)); }
    }
    this.paintPlots();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = workerFromPage("lab-worker");
    this.worker = worker;
    worker.onmessage = ({ data }: MessageEvent<LabResponse>) => {
      if (this.worker !== worker) return;
      switch (data.kind) {
        case "catalog":
          this.cases = data.cases;
          if (!this.cases.some(c => c.id === this.selected)) this.selected = this.cases[0].id;
          this.buildList();
          this.renderDetail();
          break;
        case "result":
          this.results.set(data.result.id, data.result);
          if (data.result.id === this.selected) this.renderDetail();
          break;
        case "bench-row":
          this.rows.push(data.row);
          this.renderBench();
          break;
        case "error":
          this.fail(data.message);
          return;
        case "done":
          this.busy = undefined;
          break;
      }
      this.controls();
    };
    worker.onerror = event => { if (this.worker === worker) this.fail(event.message || "Не удалось запустить поток Validation Lab."); };
    worker.onmessageerror = () => { if (this.worker === worker) this.fail("Не удалось прочитать результат Validation Lab."); };
    return worker;
  }

  private fail(reason: string): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.busy = undefined;
    message("lab-error", reason);
    this.controls();
  }

  private run(request: LabRequest): void {
    if (this.busy) return;
    this.busy = request.kind;
    message("lab-error");
    if (request.kind === "bench") {
      this.rows.length = 0;
      this.renderBench();
    } else {
      if (request.id) this.results.delete(request.id);
      else this.results.clear();
      this.renderDetail();
    }
    this.controls();
    try { this.ensureWorker().postMessage(request); }
    catch (error) { this.fail(errorText(error)); }
  }

  private showTab(tab: "checks" | "bench"): void {
    this.tab = tab;
    const bench = tab === "bench";
    byId("show-checks").setAttribute("aria-pressed", String(!bench));
    byId("show-bench").setAttribute("aria-pressed", String(bench));
    byId("lab-checks").hidden = bench;
    byId("lab-bench").hidden = !bench;
    byId("run-validation").hidden = bench;
    this.controls();
    this.paintPlots();
  }

  private buildList(): void {
    const list = byId("cases");
    list.replaceChildren(...this.cases.map(info => {
      const button = element("button");
      button.type = "button";
      button.dataset.caseId = info.id;
      button.append(element("span", "○", "status-symbol"), element("span", info.title), element("span", "", "duration"));
      button.onclick = () => {
        this.selected = info.id;
        history.replaceState(null, "", "#validation/" + info.id);
        this.renderDetail();
        this.controls();
      };
      return button;
    }));
    byId("case-count").textContent = String(this.cases.length);
  }

  private controls(): void {
    const busy = !!this.busy;
    byId<HTMLButtonElement>("run-validation").disabled = busy;
    byId<HTMLButtonElement>("run-benchmark").disabled = busy;
    this.benchMaterial.disabled = busy;
    const single = document.querySelector<HTMLButtonElement>("#run-selected");
    if (single) single.disabled = busy;
    for (const button of byId("cases").querySelectorAll("button")) {
      const id = button.dataset.caseId!;
      const result = this.results.get(id);
      button.setAttribute("aria-pressed", String(this.selected === id));
      const symbol = button.querySelector<HTMLElement>(".status-symbol")!;
      symbol.textContent = result ? (result.pass ? "✓" : "×") : "○";
      symbol.className = "status-symbol" + (result ? (result.pass ? " pass" : " fail") : "");
      const status = result ? (result.pass ? "пройден" : "сбой") : "ещё не проверен";
      button.setAttribute("aria-label", (this.cases.find(c => c.id === id)?.title ?? id) + ", " + status);
      button.querySelector(".duration")!.textContent = result ? fixed(result.duration, 1) + " мс" : "";
    }
    const bench = this.tab === "bench";
    const complete = bench ? this.rows.length : this.results.size;
    const total = bench ? BENCHMARK.columns.length : this.cases.length;
    const failures = bench ? this.rows.filter(r => !r.deterministic).length : [...this.results.values()].filter(c => !c.pass).length;
    byId<HTMLButtonElement>("validation-export").disabled = busy || !complete;
    let status = bench ? "Бенчмарк ещё не запускался" : "Проверки ещё не запускались";
    if (this.busy === (bench ? "bench" : "validate")) {
      status = "Выполняется · " + complete + " из " + total;
    } else if (complete) {
      status = (bench ? "Измерено сеток " : "Пройдено ") + (bench ? complete : complete - failures) + " из " + total + " · сбоев " + failures;
    }
    byId("validation-progress").textContent = status;
  }

  private renderDetail(): void {
    const info = this.cases.find(c => c.id === this.selected);
    if (!info) return;
    const panel = byId("case-detail");
    const result = this.results.get(info.id);
    const heading = element("div", "", "result-top");
    const title = element("div");
    title.append(element("span", info.class, "result-meta"), element("h2", info.title), element("p", info.detail, "result-sub"));
    const run = element("button", "Проверить");
    run.id = "run-selected";
    run.type = "button";
    run.disabled = !!this.busy;
    run.onclick = () => this.run({ kind: "validate", id: info.id });
    heading.append(title, run);
    panel.replaceChildren(heading);
    if (!result) {
      panel.append(element("p", this.busy === "validate" ? "Ожидается результат расчёта." : "Запустите сценарий, чтобы получить измерения.", "empty-state"));
      return;
    }
    panel.append(element("p", (result.pass ? "Проверка пройдена" : "Проверка не пройдена") + " · " +
      fixed(result.duration, 2) + " мс", "result-status " + (result.pass ? "pass" : "fail")));
    if (result.failure) {
      const diagnostic = element("p", result.failure, "failure-message");
      diagnostic.setAttribute("role", "alert");
      panel.append(diagnostic);
    }
    if (result.measurements.length) panel.append(metricsTable(result));
    if (result.chart) {
      const plot = element("div", "", "result-plot"), canvas = element("canvas");
      canvas.id = "case-chart";
      canvas.setAttribute("role", "img");
      plot.append(canvas);
      const key = element("div", "", "plot-key");
      key.id = "case-key";
      panel.append(element("h3", result.chart.title, "result-chart-title"), plot, key);
      drawChart(canvas, key, result.chart);
    }
  }

  private renderBench(): void {
    const target = byId("bench-results");
    if (!this.rows.length) {
      target.replaceChildren(element("p", this.busy === "bench" ? "Измеряется первая сетка…" : "Запустите бенчмарк, чтобы измерить время на этом устройстве.", "empty-state"));
    } else {
      const table = tableWithHeader("bench-data", ["Столбцы / грани", "p50, мс", "p95, мс", "Подготовка p50, мс", "Повторы"]);
      const body = table.createTBody();
      for (const row of this.rows) {
        const tr = body.insertRow();
        const repeats = element("td", row.deterministic ? "Совпали" : "Расхождение", row.deterministic ? "pass" : "fail");
        if (!row.deterministic) {
          const differences = row.states.flatMap((state, i) => state === row.state ? [] : ["№" + (i + 1) + " " + state]);
          repeats.append(element("div", "Первый повтор " + row.state + ". Отличаются " + differences.join(", ")));
        }
        tr.append(element("td", row.columns + " / " + row.elements), element("td", fixed(row.median, 2)),
          element("td", fixed(row.p95, 2)), element("td", fixed(row.setupMedian, 2)),
          repeats);
      }
      target.replaceChildren(table);
    }
    this.paintPlots();
  }

  private paintPlots(): void {
    if (byId("workspace-validation").hidden) return;
    if (this.tab === "bench") {
      drawChart(byId("bench-chart"), byId("bench-key"), {
        title: "Время расчёта физического кадра", xLabel: "треугольники", yLabel: "мс/кадр",
        series: (["median", "p95"] as const).map(field => ({
          name: field === "median" ? "p50" : "p95", points: this.rows.map(r => ({ x: r.elements, y: r[field] })),
        })),
      });
    } else {
      const chart = this.results.get(this.selected)?.chart, canvas = document.querySelector<HTMLCanvasElement>("#case-chart");
      if (chart && canvas) drawChart(canvas, byId("case-key"), chart);
    }
  }

  private export(): void {
    const environment = navigator.userAgent;
    if (this.tab === "bench") {
      downloadJSON("glass-benchmark.json", {
        version: VERSION, environment, material: this.benchMaterial.value as Material,
        protocol: BENCHMARK, fixedFrameSeconds: TICK, rows: this.rows,
      } satisfies BenchmarkReport);
    } else {
      downloadJSON("glass-validation.json", {
        version: VERSION, environment, results: this.cases.flatMap(c => this.results.get(c.id) ?? []),
      } satisfies ValidationReport);
    }
  }
}
