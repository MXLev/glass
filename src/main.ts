import { Scene } from "./scene.ts";
import { ValidationLab } from "./lab.ts";
import { byId } from "./ui.ts";

const scene = new Scene();
const lab = new ValidationLab();

function navigate(): void {
  const [workspace, caseId] = location.hash.slice(1).split("/");
  const validation = workspace === "validation";
  byId("workspace-scene").hidden = validation;
  byId("workspace-validation").hidden = !validation;
  byId(validation ? "nav-validation" : "nav-scene").setAttribute("aria-current", "page");
  byId(validation ? "nav-scene" : "nav-validation").removeAttribute("aria-current");
  scene.setVisible(!validation);
  if (validation) lab.open(caseId);
  else if (workspace === "scene" && caseId) scene.openPreset(caseId);
}
byId("nav-validation").onclick = () => { location.hash = "validation"; };
byId("nav-scene").onclick = () => { location.hash = "scene"; };
window.addEventListener("hashchange", navigate);
navigate();
