import { DEFAULT, MATERIALS, specimenThickness, type Config, type Material } from "./config.ts";
import { PlaybackClock, type Snapshot } from "./simulation.ts";
import { Viewport } from "./viewport.ts";
import { Projection } from "./projection.ts";
import type { PickPoint, SceneView, ViewMode } from "./scene-view.ts";
import { selectLayer, type LayerView } from "./sheet.ts";
import type { ResetPart, SceneFrame, SceneRequest, SceneResponse, SceneSample } from "./scene-worker.ts";
import type { Chart } from "./validation.ts";
import { connectConfig, type StartAction } from "./config-form.ts";
import { drawChart } from "./chart.ts";
import { flightPath, type FlightPath } from "./flight.ts";
import { byId, download, element, errorText, fixed, message, workerFromPage } from "./ui.ts";

const phases = {
  loading: "Подготовка образца", ready: "Готов к запуску", running: "Идёт расчёт",
  pausing: "Пауза после текущего расчёта", stepping: "Выполняется шаг", paused: "Пауза",
  resetting: "Сброс состояния", ended: "Опыт завершён", error: "Ошибка расчёта",
};
type Phase = keyof typeof phases;

const csvColumns: [keyof Snapshot, string][] = [
  ["tick", "tick"], ["time", "time_s"], ["framePeakForce", "framePeakForce_N"],
  ["framePeakStress", "framePeakStress_Pa"], ["contactForce", "contactForce_N"],
  ["currentStress", "currentStress_Pa"], ["peakForce", "peakForce_N"], ["peakStress", "peakStress_Pa"],
  ["broken", "brokenEdges"], ["detached", "detachedFragments"], ["components", "components"],
  ["faces", "faces"], ["nodes", "nodes"], ["mass", "mass_kg"], ["crackLength", "crackLength_m"],
  ["deflection", "deflection_m"], ["elasticEnergy", "elasticEnergy_J"], ["impactorEnergy", "impactorEnergy_J"],
  ["glassKinetic", "glassKinetic_J"], ["contactEnergy", "contactEnergy_J"], ["gravityEnergy", "gravityEnergy_J"],
  ["fractureWork", "fractureWork_J"], ["removedElasticEnergy", "removedElasticEnergy_J"], ["minimumStep", "minimumStep_s"],
  ["frontBroken", "frontBrokenEdges"], ["rearBroken", "rearBrokenEdges"], ["retained", "retainedGlassParts"],
  ["frontExtensions", "frontTipExtensions"], ["rearExtensions", "rearTipExtensions"],
  ["residualEnergy", "residualEnergy_J"], ["releasedEnergy", "releasedEnergy_J"], ["filmMass", "filmMass_kg"],
  ["interlayerEnergy", "interlayerEnergy_J"], ["interlayerDissipation", "interlayerDissipation_J"],
  ["interlayerOpening", "interlayerOpening_m"], ["filmKinetic", "filmKinetic_J"],
  ["filmDeflection", "filmDeflection_m"], ["rearDeflection", "rearDeflection_m"],
  ["sphereZ", "sphereZ_m"], ["sphereVz", "sphereVz_m_s"],
  ["aimX", "aimX_m"], ["aimY", "aimY_m"],
  ["filmTears", "tornFilmEdges"],
];

function traceChart(history: Snapshot[], kind: string, material: Material): Chart {
  const line = (name: string, key: keyof Snapshot, scale = 1) => ({
    name, points: history.map(row => ({ x: row.time * 1000, y: row[key] * scale })),
  });
  const xLabel = "t, мс";
  switch (kind) {
    case "material":
      return { title: "Энергия материала", xLabel, yLabel: "Дж", series: material === "tempered"
        ? [line("Запас закалки", "residualEnergy"), line("Высвобождено", "releasedEnergy")]
        : [line("Плёнка и связи", "interlayerEnergy"), line("Диссипация PVB", "interlayerDissipation"),
          ...(history[0]?.residualEnergy ? [line("Запас закалки", "residualEnergy"), line("Высвобождено", "releasedEnergy")] : [])] };
    case "stress":
      return { title: "Напряжение", xLabel, yLabel: "МПа", series: [line("Напряжение · максимум за физический кадр", "framePeakStress", 1e-6)] };
    case "energy":
      return { title: "Энергия", xLabel, yLabel: "Дж", series: [
        line("Изгиб", "elasticEnergy"), line("Движение стекла", "glassKinetic"),
        line("Сфера", "impactorEnergy"), line("Разрушение", "fractureWork"),
      ] };
    case "fragments":
      return { title: "Стеклянные части", xLabel, yLabel: "шт.", series: material === "laminated"
        ? [line("На плёнке", "retained"), line("Свободные", "detached")] : [line("Свободные фрагменты", "detached")] };
    default:
      return { title: "Усилие", xLabel, yLabel: "Н", series: [line("Усилие · максимум за физический кадр", "framePeakForce")] };
  }
}

export class Scene {
  private readonly clock = new PlaybackClock();
  private readonly history: SceneSample[] = [];
  private readonly speed = byId<HTMLSelectElement>("playback-speed");
  private worker?: Worker;
  private viewport?: SceneView;
  private readonly setAim: PickPoint;
  private readonly form: ReturnType<typeof connectConfig>;
  private config: Config = { ...DEFAULT };
  private frame?: SceneFrame;
  private visibleFrame?: SceneFrame;
  private phase: Phase = "loading";
  private busy = false;
  private view: ViewMode = 0;
  private flight?: FlightPath;
  private visible = false;
  private raf?: number;
  private readonly wake = (): void => {
    if (this.visible && this.raf === undefined) this.raf = requestAnimationFrame(this.animate);
  };
  private lastTime = 0;

  constructor() {
    this.form = connectConfig((config, action) => this.reset(config, action), materialChanged => {
      if (materialChanged && this.form.pending) {
        if (this.phase === "ready" || this.phase === "loading") this.form.applyDraft();
        else this.pause();
      }
      this.updateTransport();
      this.updatePreview();
    });
    this.setAim = (x, y, stageOnly) => this.form.pick(x, y, stageOnly || this.phase !== "ready");
    try {
      this.viewport = new Viewport(byId("viewport"), this.setAim, msg => this.graphicsError(msg));
    } catch (error) {
      this.graphicsError(errorText(error));
    }
    if (this.viewport) this.viewport.onChange = this.wake;
    new ResizeObserver(this.wake).observe(byId("viewport").parentElement!);
    window.addEventListener("resize", this.wake);
    const watchPixelRatio = () => matchMedia("(resolution: " + devicePixelRatio + "dppx)")
      .addEventListener("change", () => { this.wake(); watchPixelRatio(); }, { once: true });
    watchPixelRatio();
    byId("camera-orbit").onclick = () => this.viewport?.camera("orbit");
    byId("camera-front").onclick = () => this.viewport?.camera("front");
    byId("layer-view").onchange = () => this.updateLayer();
    const modes = byId("view-modes").querySelectorAll<HTMLButtonElement>("button[data-view]");
    for (const button of modes) {
      button.onclick = () => {
        this.view = Number(button.dataset.view) as ViewMode;
        for (const item of modes) item.setAttribute("aria-pressed", String(item === button));
        byId("stress-guide").hidden = this.view !== 1;
        this.wake();
      };
    }
    byId("run").onclick = () => this.phase === "running" ? this.pause() : this.start("run");
    byId("step").onclick = () => this.start("step");
    byId("reset").onclick = () => this.form.pending ? this.form.applyDraft() : this.reset(this.config);
    byId("reset-sphere").onclick = () => this.resetPart("sphere");
    byId("reset-glass").onclick = () => this.resetPart("glass");
    byId("show-preview").onchange = () => this.updatePreview();
    this.speed.onchange = () => {
      this.clock.reset();
      this.lastTime = performance.now();
    };
    byId("trace-kind").onchange = () => this.drawTrace();
    byId("export-csv").onclick = () => {
      const rows = [[...csvColumns.map(([, label]) => label), "event"].join(",")];
      for (const sample of this.history) {
        const values = csvColumns.map(([key]) => sample[key]);
        rows.push([...values, sample.reset ? "reset-" + sample.reset : ""].join(","));
      }
      download("glass-telemetry.csv", rows.join("\r\n") + "\r\n", "text/csv;charset=utf-8");
    };
    new ResizeObserver(() => this.drawTrace()).observe(byId("trace-chart"));
    document.addEventListener("visibilitychange", () => { if (document.hidden) this.pause(); });
    this.form.initialize();
  }

  private graphicsError(reason: string): void {
    if (!(this.viewport instanceof Projection)) {
      const old = byId<HTMLCanvasElement>("viewport");
      const canvas = old.cloneNode(false) as HTMLCanvasElement;
      old.replaceWith(canvas);
      try {
        this.viewport = new Projection(canvas, this.setAim);
        this.viewport.onChange = this.wake;
        this.wake();
        byId("renderer-label").textContent = "Проекция Canvas 2D";
        byId("renderer-label").title = reason;
        return;
      } catch (error) { reason += " " + errorText(error); }
    }
    this.viewport = undefined;
    byId("renderer-label").textContent = "Недоступен";
    byId("aim-marker").hidden = true;
    byId("flight-guide").hidden = true;
    message("renderer-error", reason);
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    byId("scene-status").textContent = phases[phase];
    byId("phase-dot").dataset.phase = phase;
    this.updateTransport();
    this.updatePreview();
  }

  private updatePreview(): void {
    this.wake();
    this.flight = undefined;
    const pending = this.form.pending;
    let next: Config | undefined;
    try { next = pending ? this.form.draft() : this.config; } catch { /* Incomplete form input. */ }
    byId("preview-control").hidden = next?.load !== "impact";
    const eligible = this.phase !== "resetting" && this.phase !== "error" && this.frame
      && (pending || (this.frame.sphereReady && (this.phase === "ready" || this.phase === "paused")));
    if (next?.load === "impact" && eligible && byId<HTMLInputElement>("show-preview").checked) {
      this.flight = flightPath(next, pending ? undefined : this.frame!.contactSurface);
      const reference = pending && this.canReaim(next) ? "К плоскости образца"
        : this.flight.opening ? "Проём на линии броска"
        : (!pending && this.frame!.history.at(-1)!.deflection > 0 ? "До текущей поверхности ≈ " : "До касания ") + fixed(this.flight.seconds * 1000, 1) + " мс";
      message("flight-info", "Следующий бросок · X " + fixed(next.aimX * 1000, 1) + " мм, Y " + fixed(next.aimY * 1000, 1) + " мм · " + reference);
    } else {
      message("flight-info");
      byId("flight-guide").hidden = true;
    }
  }

  private canReaim(config: Config): boolean {
    return !!this.frame?.sphereReady && this.history.at(-1)!.tick > 0
      && (Object.keys(DEFAULT) as (keyof Config)[]).every(k => k === "aimX" || k === "aimY" || config[k] === this.config[k]);
  }

  private repeatConfig(): Config | undefined {
    if (!this.form.pending || !this.frame?.sphereReady) return;
    try {
      const config = this.form.draft();
      if (this.canReaim(config)) return config;
    } catch { /* The form reports invalid input on application. */ }
  }

  private updateTransport(): void {
    const phase = this.phase, pending = this.form.pending;
    const ready = phase === "ready" || phase === "paused" || (pending && (phase === "ended" || phase === "error"));
    const step = byId<HTMLButtonElement>("step");
    step.disabled = !ready;
    const repeat = this.repeatConfig();
    step.title = pending && !repeat ? "Первый шаг нового опыта с выбранными параметрами" : "Один шаг физики (4,167 мс)";
    byId<HTMLButtonElement>("run").disabled = !ready && phase !== "running";
    byId("run-text").textContent = phase === "running" ? "Пауза" : repeat ? "Повторить удар" : pending ? "Запустить новый опыт"
      : phase === "paused" ? "Продолжить" : "Запустить";
    byId("run-icon").textContent = phase === "running" ? "Ⅱ" : "▶";
    const canReset = !!this.frame && phase !== "resetting" && phase !== "error";
    byId<HTMLButtonElement>("reset-glass").disabled = !canReset;
    byId<HTMLButtonElement>("reset-sphere").disabled = !canReset || this.config.load !== "impact";
  }

  private start(action: StartAction): void {
    const repeat = this.repeatConfig();
    if (this.form.pending && !repeat) { this.form.applyDraft(action); return; }
    if (this.phase !== "ready" && this.phase !== "paused") return;
    const aim: [number, number] | undefined = repeat && [repeat.aimX, repeat.aimY];
    if (repeat) {
      this.config = repeat;
      this.form.sync(repeat);
      byId("pick-status").textContent = "Точка нагрузки · X " + fixed(repeat.aimX * 1000, 2) + " мм, Y " + fixed(repeat.aimY * 1000, 2) + " мм";
    }
    byId("reset-status").textContent = "";
    if (action === "step") {
      this.setPhase("stepping");
      this.advance(1, aim);
    } else {
      this.clock.reset();
      this.lastTime = performance.now();
      this.setPhase("running");
      if (aim) this.advance(1, aim);
    }
  }

  private resetPart(part: ResetPart): void {
    if (!this.worker || !this.frame || this.phase === "resetting") return;
    this.clock.reset();
    this.busy = true;
    this.setPhase("resetting");
    this.worker.postMessage({ kind: "reset", part } satisfies SceneRequest);
  }

  private reset(config: Config, action?: StartAction): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.config = config;
    this.frame = undefined;
    this.visibleFrame = undefined;
    this.history.length = 0;
    this.clock.reset();
    this.busy = true;
    this.setPhase("loading");
    message("simulation-error");
    byId("reset-status").textContent = "";
    byId("reset-sphere").hidden = config.load !== "impact";
    byId("sphere-stat").hidden = config.load !== "impact";
    byId("aim-marker").hidden = true;
    byId<HTMLButtonElement>("export-csv").disabled = true;
    byId("scene-dimensions").textContent = [config.width, config.height, specimenThickness(config)]
      .map(n => Number((n * 1000).toPrecision(10))).join(" × ") + " мм";
    const mm = (m: number) => String(Number((m * 1000).toFixed(4))).replace(".", ",");
    const description = config.material === "laminated"
      ? mm(config.thickness) + " мм + PVB " + mm(config.filmThickness) + " мм + " + mm(config.rearThickness) + " мм · " + (config.filmFailure === "tearable" ? "разрываемая плёнка" : "сплошная плёнка")
      : config.material === "tempered" ? "поверхностное сжатие " + fixed(config.surfaceCompression / 1e6, 1) + " МПа" : "одиночный лист";
    byId("sample-description").textContent = MATERIALS[config.material] + " · " + description;
    byId("pick-status").textContent = "Точка нагрузки · X " + mm(config.aimX) + " мм, Y " + mm(config.aimY) + " мм";
    byId("layer-control").hidden = config.material !== "laminated";
    if (config.material !== "laminated") byId<HTMLSelectElement>("layer-view").value = "all";
    byId("trace-material").hidden = config.material === "annealed";
    const trace = byId<HTMLSelectElement>("trace-kind");
    if (config.material === "annealed" && trace.value === "material") trace.value = "force";
    for (const row of document.querySelectorAll<HTMLElement>(".film-stat")) row.hidden = config.material !== "laminated";
    const tempered = config.material === "tempered" || (config.material === "laminated" && config.plyTreatment !== "none");
    for (const row of document.querySelectorAll<HTMLElement>(".tempered-stat")) row.hidden = !tempered;
    this.updateReadouts();
    try {
      const worker = workerFromPage("scene-worker");
      this.worker = worker;
      worker.onmessage = ({ data }: MessageEvent<SceneResponse>) => {
        if (this.worker !== worker) return;
        if (data.kind === "error") { this.fail(data.message); return; }
        this.frame = data;
        this.updateLayer();
        this.history.push(...data.history);
        const last = this.history.at(-1)!;
        // A previously requested batch can finish before the queued reset.
        this.busy = this.phase === "resetting" && !last.reset;
        if (last.reset) {
          byId("reset-status").textContent = last.reset === "sphere" ? "Сфера на старте" : "Установлено целое стекло";
          this.setPhase(last.tick === 0 ? "ready" : "paused");
        } else if (!this.busy && last.tick >= data.endTick) this.setPhase("ended");
        else if (this.phase === "loading") {
          this.setPhase("ready");
          if (action && !this.form.pending && !document.hidden && !byId("workspace-scene").hidden) this.start(action);
        }
        else if (this.phase === "stepping" || this.phase === "pausing") this.setPhase("paused");
        byId<HTMLButtonElement>("export-csv").disabled = false;
        this.updateReadouts();
      };
      worker.onerror = event => { if (this.worker === worker) this.fail(event.message || "Не удалось запустить поток расчёта."); };
      worker.onmessageerror = () => { if (this.worker === worker) this.fail("Не удалось прочитать кадр решателя."); };
      worker.postMessage({ kind: "init", config } satisfies SceneRequest);
    } catch (error) { this.fail(errorText(error)); }
  }

  private updateLayer(): void {
    this.wake();
    if (!this.frame) return;
    const layer = byId<HTMLSelectElement>("layer-view").value as LayerView;
    this.visibleFrame = layer === "all" ? this.frame : { ...this.frame, geometry: selectLayer(this.frame.geometry, layer) };
  }

  private fail(reason: string): void {
    this.worker?.terminate();
    this.worker = undefined;
    this.busy = false;
    this.setPhase("error");
    message("simulation-error", reason);
  }

  private advance(count: number, aim?: [number, number]): void {
    this.busy = true;
    this.worker!.postMessage({ kind: "advance", count, aim } satisfies SceneRequest);
  }

  private pause(): void {
    if (this.phase !== "running") return;
    this.clock.reset();
    this.setPhase(this.busy ? "pausing" : "paused");
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) {
      this.pause();
      if (this.raf !== undefined) cancelAnimationFrame(this.raf);
      this.raf = undefined;
    } else if (this.raf === undefined) {
      this.drawTrace();
      this.wake();
    }
  }

  openPreset(name: string): void { this.form.selectPreset(name); }

  private animate = (time: number): void => {
    this.raf = undefined;
    if (this.viewport && this.visibleFrame) {
      try {
        const overlay = this.viewport.draw(this.config, this.visibleFrame, this.view, this.flight);
        if (overlay) {
          const place = (id: string, [x, y]: [number, number]) => {
            const el = byId(id);
            el.style.left = x + "px"; el.style.top = y + "px";
          };
          const marker = byId("aim-marker");
          place("aim-marker", overlay.mark);
          marker.hidden = !!overlay.flight;
          const guide = byId("flight-guide");
          guide.hidden = !overlay.flight;
          if (overlay.flight) {
            const { start, end, target } = overlay.flight;
            place("flight-start", start); place("flight-line", start); place("flight-target", target);
            const dx = end[0] - start[0], dy = end[1] - start[1];
            const line = byId("flight-line");
            line.style.width = Math.hypot(dx, dy) + "px";
            line.style.transform = "rotate(" + Math.atan2(dy, dx) + "rad)";
            guide.dataset.axial = String(Math.hypot(dx, dy) < 9);
            guide.dataset.opening = String(this.flight!.opening);
          }
        }
      } catch (error) { this.graphicsError(errorText(error)); }
    }
    if (this.phase === "running" && !this.busy && this.frame) {
      const count = this.clock.take((time - this.lastTime) / 1000, Number(this.speed.value), 4);
      this.lastTime = time;
      if (count) this.advance(Math.min(count, this.frame.endTick - this.history.at(-1)!.tick));
    }
    if (this.phase === "running" && !this.busy) this.wake();
  };

  private drawTrace(): void {
    const canvas = byId<HTMLCanvasElement>("trace-chart");
    if (canvas.clientWidth) drawChart(canvas, byId("trace-key"), traceChart(this.history, byId<HTMLSelectElement>("trace-kind").value, this.config.material));
  }

  private updateReadouts(): void {
    const sample = this.history.at(-1);
    const time = byId("sim-time");
    time.textContent = sample ? fixed(sample.time, 4) + " с" : "—";
    time.title = sample ? "Физический кадр " + sample.tick : "";
    byId("stat-cracks").textContent = sample ? String(sample.broken) : "—";
    byId("stat-fragments").textContent = sample ? String(sample.detached) : "—";
    byId("stat-mass").replaceChildren(sample ? fixed(sample.mass, 3) : "—", element("small", " кг"));
    byId("stat-stress").replaceChildren(sample ? fixed(sample.peakStress / 1e6, 2) : "—", element("small", " МПа"));
    byId("detail-mesh").textContent = sample ? sample.faces + " / " + sample.nodes : "—";
    byId("detail-sphere").textContent = sample ? fixed(sample.sphereZ * 1000, 2) + " мм / " + fixed(sample.sphereVz, 2) + " м/с" : "—";
    byId("detail-step").textContent = sample?.minimumStep ? fixed(sample.minimumStep * 1e6, 3) + " мкс" : "—";
    const first = this.frame?.firstBreak, cpu = this.frame?.cpuPerFrame;
    byId("detail-first").textContent = first !== undefined ? fixed(first * 1000, 3) + " мс" : "—";
    byId("detail-length").textContent = sample ? fixed(sample.crackLength, 3) + " м" : "—";
    byId("detail-cpu").textContent = cpu !== undefined ? fixed(cpu, 2) + " мс" : "—";
    byId("detail-residual").textContent = sample ? fixed(sample.residualEnergy, 3) + " Дж" : "—";
    byId("detail-released").textContent = sample ? fixed(sample.releasedEnergy, 3) + " Дж" : "—";
    byId("detail-plies").textContent = sample ? sample.frontBroken + " / " + sample.rearBroken : "—";
    byId("detail-growth").textContent = sample ? sample.frontExtensions + " / " + sample.rearExtensions : "—";
    byId("detail-retained").textContent = sample ? String(sample.retained) : "—";
    byId("detail-tears").textContent = sample ? String(sample.filmTears) : "—";
    byId("detail-dissipation").textContent = sample ? fixed(sample.interlayerDissipation, 4) + " Дж" : "—";
    this.drawTrace();
  }
}
