export const VERSION = "0.2.3";
export const TICK = 1 / 240;
export const STANDARD_GRAVITY = 9.80665;
export const DECK_Y = 0.10;
export const PANE_CENTER_Y = 0.60;
export const EXPERIMENT_TICKS = 300;
export const AIR_DAMPING = 5; // Transverse mass-proportional damping, s⁻¹.
export const CONTACT_STIFFNESS = 1.4e6; // Effective load train stiffness, N/m.
export const APPROACH = 0.10; // Initial distance from the front face, m.
export const RAMP_TIME = 0.075; // Linear load rise, s.

export type Support = "all" | "sides";
export type Load = "impact" | "ramp";
export type Material = "annealed" | "tempered" | "laminated";
export type PlyTreatment = "none" | "front" | "rear" | "both";
export const MATERIALS: Record<Material, string> = {
  annealed: "Отожжённое стекло", tempered: "Закалённое стекло", laminated: "Триплекс",
};

export interface Config {
  material: Material;
  filmFailure: "continuous" | "tearable";
  surfaceCompression: number;
  filmThickness: number;
  rearThickness: number;
  plyTreatment: PlyTreatment;
  width: number;
  height: number;
  thickness: number;
  density: number;
  young: number;
  poisson: number;
  toughness: number;
  flaw: number;
  support: Support;
  columns: number;
  seed: number;
  load: Load;
  speed: number;
  mass: number;
  radius: number;
  loadN: number;
  aimX: number;
  aimY: number;
}

export const DEFAULT: Readonly<Config> = Object.freeze({
  material: "annealed", filmFailure: "continuous", surfaceCompression: 75e6, filmThickness: 0.00076, rearThickness: 0.003, plyTreatment: "none",
  width: 0.96, height: 0.68, thickness: 0.006,
  density: 2500, young: 72e9, poisson: 0.22, toughness: 0.75e6, flaw: 75e-6,
  support: "all", columns: 18, seed: 41027,
  load: "impact", speed: 8, mass: 0.32, radius: 0.031, loadN: 80,
  aimX: 0.07, aimY: 0.04,
});

export const PRESETS = {
  center: { ...DEFAULT },
  side: { ...DEFAULT, support: "sides", aimX: -0.275, aimY: 0.12 },
  elastic: { ...DEFAULT, load: "ramp", loadN: 65, aimX: 0, aimY: 0 },
  tempered: { ...DEFAULT, material: "tempered", thickness: 0.004, mass: 0.65 },
  temperedSide: { ...DEFAULT, material: "tempered", support: "sides", speed: 12, mass: 1.2, radius: .021, aimX: .099896, aimY: .095371 },
  laminated: { ...DEFAULT, material: "laminated", thickness: 0.003 },
  tearable: { ...DEFAULT, material: "laminated", filmFailure: "tearable", load: "ramp", loadN: 2500, aimX: 0, aimY: 0 },
} satisfies Record<string, Config>;

const ranges = {
  surfaceCompression: [30e6, 150e6], filmThickness: [0.00038, 0.00228], rearThickness: [0.003, 0.012],
  width: [0.45, 1.4], height: [0.35, 0.82], thickness: [0.003, 0.012],
  density: [2200, 2800], young: [55e9, 85e9], poisson: [0.15, 0.3],
  toughness: [0.45e6, 1.2e6], flaw: [5e-6, 350e-6],
  columns: [10, 30], seed: [0, 0xffffffff],
  speed: [0.15, 12], mass: [0.04, 1.2], radius: [0.012, 0.065], loadN: [1, 2500],
  aimX: [-0.7, 0.7], aimY: [-0.41, 0.41],
} satisfies Partial<Record<keyof Config, [number, number]>>;

export function parseConfig(raw: unknown): Config {
  if (typeof raw !== "object" || raw === null) throw new Error("Ожидался объект конфигурации.");
  // Material fields were absent from version 0.1 JSON.
  const data: Record<string, unknown> = {
    material: DEFAULT.material, filmFailure: DEFAULT.filmFailure, surfaceCompression: DEFAULT.surfaceCompression, filmThickness: DEFAULT.filmThickness,
    rearThickness: DEFAULT.rearThickness, plyTreatment: DEFAULT.plyTreatment,
    ...raw,
  };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    const value = data[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
      throw new Error(`Параметр «${key}» должен быть числом от ${min} до ${max} в СИ.`);
    }
  }
  if (!Number.isInteger(data.columns) || !Number.isInteger(data.seed)) {
    throw new Error("Разрешение сетки и seed должны быть целыми.");
  }
  if (data.support !== "all" && data.support !== "sides") throw new Error("Неизвестная опора.");
  if (data.load !== "impact" && data.load !== "ramp") throw new Error("Неизвестное нагружение.");
  if (typeof data.material !== "string" || !Object.hasOwn(MATERIALS, data.material)) throw new Error("Неизвестный материал.");
  if (data.filmFailure !== "continuous" && data.filmFailure !== "tearable") throw new Error("Неизвестный режим разрыва PVB.");
  if (typeof data.plyTreatment !== "string" || !["none", "front", "rear", "both"].includes(data.plyTreatment)) throw new Error("Неизвестная обработка листов.");
  const config = Object.fromEntries(Object.keys(DEFAULT).map(key => [key, data[key]])) as unknown as Config;
  if (Math.abs(config.aimX) > config.width / 2 || Math.abs(config.aimY) > config.height / 2) {
    throw new Error("Точка нагрузки выходит за допустимую область образца.");
  }
  return config;
}

export function specimenThickness(config: Config): number {
  return config.material === "laminated" ? config.thickness + config.rearThickness + config.filmThickness : config.thickness;
}

export function frontSurfaceZ(config: Config): number {
  return config.material === "laminated" ? config.thickness + config.filmThickness / 2 : config.thickness / 2;
}

export function sphereLaunchZ(config: Config): number {
  return frontSurfaceZ(config) + config.radius + APPROACH;
}

export function plateRigidity(config: Config): number {
  return config.young * config.thickness ** 3 / (12 * (1 - config.poisson ** 2));
}
