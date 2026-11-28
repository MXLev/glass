import { EXPERIMENT_TICKS, type Config } from "./config.ts";
import { Simulation, type Snapshot } from "./simulation.ts";
import { sheet, type SheetGeometry } from "./sheet.ts";

export type ResetPart = "sphere" | "glass";
export type SceneSample = Snapshot & { reset?: ResetPart };
export type SceneRequest = { kind: "init"; config: Config } | { kind: "advance"; count: number; aim?: [number, number] } | { kind: "reset"; part: ResetPart };
export interface SceneFrame {
  kind: "frame";
  history: SceneSample[];
  endTick: number;
  geometry: SheetGeometry;
  sphereZ: number;
  sphereReady: boolean;
  contactSurface: number | null;
  firstBreak?: number;
  cpuPerFrame?: number;
}
export type SceneResponse = SceneFrame | { kind: "error"; message: string };

interface ScenePort {
  onmessage: ((event: MessageEvent<SceneRequest>) => void) | null;
  postMessage(value: SceneResponse, transfer?: Transferable[]): void;
}

const port = self as unknown as ScenePort;
let simulation: Simulation | undefined;
let endTick = EXPERIMENT_TICKS;

port.onmessage = ({ data }) => {
  try {
    const history: SceneSample[] = [];
    let cpuPerFrame: number | undefined;
    if (data.kind === "init") {
      simulation = new Simulation(data.config);
      endTick = EXPERIMENT_TICKS;
      history.push(simulation.snapshot());
    } else if (!simulation) {
      throw new Error("Образец ещё не создан.");
    } else if (data.kind === "reset") {
      if (data.part === "sphere") simulation.resetSphere();
      else simulation = simulation.withRestoredGlass();
      endTick = simulation.ticks + EXPERIMENT_TICKS;
      history.push({ ...simulation.snapshot(), reset: data.part });
    } else {
      if (!Number.isInteger(data.count) || data.count < 1 || data.count > endTick - simulation.ticks) {
        throw new Error("Недопустимое количество физических кадров.");
      }
      if (data.aim) simulation.aimSphere(...data.aim);
      simulation.start();
      let cpu = 0;
      for (let i = 0; i < data.count; i++) {
        const start = performance.now();
        simulation.step();
        cpu += performance.now() - start;
        history.push(simulation.snapshot());
      }
      cpuPerFrame = cpu / data.count;
    }
    const geometry = sheet(simulation);
    port.postMessage({
      kind: "frame", history, endTick, geometry, sphereZ: simulation.sphereZ,
      sphereReady: simulation.config.load === "impact" && !simulation.started,
      contactSurface: simulation.contactSurfaceZ(),
      firstBreak: simulation.events[0]?.time, cpuPerFrame,
    }, [geometry.surfaces.buffer, geometry.lines.buffer]);
  } catch (error) {
    port.postMessage({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
