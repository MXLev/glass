import { Scene } from "./scene.ts";
import { ValidationLab } from "./lab.ts";
import { byId } from "./ui.ts";

let scene: Scene | undefined;
let lab: ValidationLab | undefined;

function navigate(): void {
  const [workspace, caseId] = location.hash.slice(1).split("/");
  const validation = workspace === "validation";
  byId("workspace-scene").hidden = validation;
  byId("workspace-validation").hidden = !validation;
  byId(validation ? "nav-validation" : "nav-scene").setAttribute("aria-current", "page");
  byId(validation ? "nav-scene" : "nav-validation").removeAttribute("aria-current");
  if (validation) {
    scene?.setVisible(false);
    (lab ??= new ValidationLab()).open(caseId);
  } else {
    scene ??= new Scene();
    scene.setVisible(true);
    if (workspace === "scene" && caseId) scene.openPreset(caseId);
  }
}
byId("nav-validation").onclick = () => { location.hash = "validation"; };
byId("nav-scene").onclick = () => { location.hash = "scene"; };
window.addEventListener("hashchange", navigate);
navigate();
