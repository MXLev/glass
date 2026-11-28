import { DEFAULT, MATERIALS, PRESETS, parseConfig, type Config, type Material } from "./config.ts";
import { byId, downloadJSON, errorText, message } from "./ui.ts";

type NumericKey = Exclude<keyof Config, "support" | "load" | "material" | "plyTreatment" | "filmFailure">;
const displayScale: Partial<Record<NumericKey, number>> = {
  width: 1000, height: 1000, thickness: 1000, radius: 1000, aimX: 1000, aimY: 1000,
  young: 1e-9, toughness: 1e-6, flaw: 1e6, surfaceCompression: 1e-6, filmThickness: 1000, rearThickness: 1000,
};

export type StartAction = "run" | "step";

export function connectConfig(reset: (config: Config, action?: StartAction) => void, onEdit: (materialChanged: boolean) => void) {
  const form = byId<HTMLFormElement>("experiment-form");
  const preset = byId<HTMLSelectElement>("preset");
  const load = byId<HTMLSelectElement>("cfg-load");
  const support = byId<HTMLSelectElement>("cfg-support");
  const material = byId<HTMLSelectElement>("cfg-material");
  const treatment = byId<HTMLSelectElement>("cfg-treatment");
  const filmFailure = byId<HTMLSelectElement>("cfg-film-failure");
  const numbers = Array.from(form.querySelectorAll<HTMLInputElement>("input[type=number]"));
  const apply = byId<HTMLButtonElement>("apply-config");
  const file = byId<HTMLInputElement>("config-file");
  let current: Config = { ...DEFAULT };
  let revision = 0;
  // parseConfig is the authority for imported SI values and the allowed aim area.
  form.noValidate = true;
  function loadFields(): void {
    const impact = load.value === "impact";
    byId("impact-inputs").hidden = !impact;
    byId("ramp-inputs").hidden = impact;
    const laminated = material.value === "laminated";
    const tempered = material.value === "tempered" || (laminated && treatment.value !== "none");
    byId("tempering-field").hidden = !tempered;
    for (const id of ["film-field", "rear-field", "ply-field", "tear-field"]) byId(id).hidden = !laminated;
    form.querySelector('label[for="cfg-thickness"]')!.textContent = laminated ? "Передний лист" : "Толщина листа";
    for (const input of numbers) {
      input.disabled = (impact && input.name === "loadN") || (!impact && ["speed", "mass", "radius"].includes(input.name))
        || (input.name === "surfaceCompression" && !tempered)
        || (["filmThickness", "rearThickness"].includes(input.name) && !laminated);
    }
  }
  function sync(config: Config): void {
    revision++;
    current = config;
    for (const input of numbers) {
      const key = input.name as NumericKey;
      const displayed = config[key] * (displayScale[key] ?? 1);
      input.defaultValue = input.value = String(Number(displayed.toPrecision(16)));
    }
    support.value = config.support;
    load.value = config.load;
    material.value = config.material;
    treatment.value = config.plyTreatment;
    filmFailure.value = config.filmFailure;
    preset.value = Object.entries(PRESETS).find(([, candidate]) =>
      (Object.keys(DEFAULT) as (keyof Config)[]).every(k => config[k] === candidate[k]))?.[0] ?? "custom";
    loadFields();
    apply.disabled = true;
    byId("config-status").textContent = "Применены";
    message("config-error");
  }
  function applyConfig(raw: unknown, action?: StartAction): void {
    const config = parseConfig(raw);
    sync(config);
    reset(config, action);
  }
  function changed(materialChanged = false): void {
    revision++;
    loadFields();
    const dirty = material.value !== current.material || treatment.value !== current.plyTreatment || filmFailure.value !== current.filmFailure
      || support.value !== current.support || load.value !== current.load
      || numbers.some(input => !input.disabled && input.value !== input.defaultValue);
    apply.disabled = !dirty;
    byId("config-status").textContent = !dirty ? "Применены" : material.value === current.material
      ? "Есть изменения" : "Следующий опыт · " + MATERIALS[material.value as Material];
    message("config-error");
    onEdit(materialChanged);
  }
  function readDraft() {
    const draft = { ...current, load: load.value, support: support.value, material: material.value, plyTreatment: treatment.value, filmFailure: filmFailure.value };
    for (const input of numbers) {
      const key = input.name as NumericKey;
      if (!input.disabled && input.value !== input.defaultValue) {
        draft[key] = input.valueAsNumber / (displayScale[key] ?? 1);
      }
    }
    return draft;
  }
  function applyDraft(action?: StartAction): void {
    try { applyConfig(readDraft(), action); }
    catch (error) {
      message("config-error", errorText(error));
      if (action) byId("config-error").scrollIntoView({ block: "nearest" });
    }
  }
  form.addEventListener("input", event => { if (event.target !== material) changed(); });
  material.onchange = () => changed(true);
  form.addEventListener("submit", event => {
    event.preventDefault();
    applyDraft();
  });
  function selectPreset(name: string): void {
    if (Object.hasOwn(PRESETS, name)) applyConfig(PRESETS[name as keyof typeof PRESETS]);
  }
  preset.onchange = () => selectPreset(preset.value);
  byId("save-config").onclick = () => downloadJSON("glass-config.json", current);
  byId("load-config").onclick = () => file.click();
  file.onchange = async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    const attempt = ++revision;
    file.value = "";
    try {
      const contents = await selected.text();
      if (attempt === revision) applyConfig(JSON.parse(contents));
    } catch (error) {
      if (attempt === revision) message("config-error", "Не удалось загрузить конфигурацию. " + errorText(error));
    }
  };
  function pick(x: number, y: number, stageOnly = false): void {
    if (Math.abs(x) > current.width / 2 + 1e-10 || Math.abs(y) > current.height / 2 + 1e-10) {
      byId("pick-status").textContent = "За кромкой стекла. Нажмите на поверхность образца.";
      return;
    }
    const within = (v: number, span: number) => Math.max(-span / 2, Math.min(span / 2, Number(v.toFixed(6))));
    const aimX = within(x, current.width), aimY = within(y, current.height);
    if (apply.disabled && !stageOnly) {
      applyConfig({ ...current, aimX, aimY });
      return;
    }
    byId<HTMLInputElement>("cfg-aim-x").value = String(aimX * 1000);
    byId<HTMLInputElement>("cfg-aim-y").value = String(aimY * 1000);
    changed();
    byId("pick-status").textContent = "Выбрана следующая точка нагрузки.";
  }
  return { pick, applyDraft, selectPreset, sync, draft: () => parseConfig(readDraft()), get pending() { return !apply.disabled; }, initialize: () => applyConfig(DEFAULT) };
}
