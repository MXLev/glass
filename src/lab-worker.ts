import { BENCHMARK, runBenchmarkSize, type BenchRow } from "./benchmark.ts";
import type { Material } from "./config.ts";
import { CASES, validateCase, type CaseInfo, type CaseResult } from "./validation.ts";

export type LabRequest = { kind: "validate"; id?: string } | { kind: "bench"; material: Material };
export type LabResponse = { kind: "catalog"; cases: CaseInfo[] }
  | { kind: "result"; result: CaseResult } | { kind: "bench-row"; row: BenchRow }
  | { kind: "error"; message: string } | { kind: "done" };

interface WorkerPort {
  onmessage: ((event: MessageEvent<LabRequest>) => void) | null;
  postMessage(value: LabResponse): void;
}

const port = self as unknown as WorkerPort;
port.postMessage({ kind: "catalog", cases: CASES });
port.onmessage = ({ data }) => {
  try {
    if (data.kind === "validate") {
      const ids = data.id ? [data.id] : CASES.map(c => c.id);
      for (const id of ids) port.postMessage({ kind: "result", result: validateCase(id) });
    } else {
      for (const columns of BENCHMARK.columns) port.postMessage({ kind: "bench-row", row: runBenchmarkSize(columns, data.material) });
    }
    port.postMessage({ kind: "done" });
  } catch (error) {
    port.postMessage({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
