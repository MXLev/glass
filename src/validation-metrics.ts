export interface PointOnPlot { x: number; y: number }
export interface Series { name: string; points: PointOnPlot[] }
export interface Chart { title: string; xLabel: string; yLabel: string; series: Series[] }

export interface Measurement {
  label: string;
  observed: number | null;
  lower?: number;
  upper?: number;
  target?: number;
  unit: string;
  rationale: string;
  pass: boolean;
}

interface CaseOutput {
  measurements: Measurement[];
  chart?: Chart;
}

export interface Check {
  id: string;
  title: string;
  class: "Аналитика" | "Инвариант" | "Сценарий";
  detail: string;
  investigate: string;
  evaluate(): CaseOutput;
}

export interface CaseInfo { id: string; title: string; class: Check["class"]; detail: string }
export interface CaseResult extends CaseInfo {
  pass: boolean;
  duration: number;
  measurements: Measurement[];
  chart?: Chart;
  failure?: string;
}
export interface ValidationReport {
  version: string;
  environment: string;
  results: CaseResult[];
}

// Frozen before the first solver run. See VALIDATION.md for derivations and scope.
export const ROUND_OFF_RELATIVE = 5e-12;
export const PATCH_RELATIVE = 5e-11;
export const ELASTIC_RELATIVE = 1e-8;
export const MOMENTUM_ABSOLUTE = 2e-10;
export const RIGID_ABSOLUTE = 1e-12;
export const REFINEMENT_RATIO = [3.2, 4.8] as const;

export function metric(label: string, observed: number, unit: string, rationale: string,
  limits: { lower?: number; upper?: number; target?: number }): Measurement {
  const pass = Number.isFinite(observed) && observed >= (limits.lower ?? -Infinity)
    && observed <= (limits.upper ?? Infinity);
  return { label, observed: Number.isFinite(observed) ? observed : null, unit, rationale, ...limits, pass };
}

export function near(label: string, observed: number, target: number, tolerance: number, unit: string, rationale: string): Measurement {
  return metric(label, observed, unit, rationale, { lower: target - tolerance, upper: target + tolerance, target });
}

export function exact(label: string, observed: number, target: number, rationale: string): Measurement {
  return near(label, observed, target, 0, "", rationale);
}
