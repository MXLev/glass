import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = join(root, "dist");
const entries = ["scene-worker", "lab-worker", "main"];
const [bundles, template, css] = await Promise.all([
  build({
    absWorkingDir: root, entryPoints: entries.map(name => "src/" + name + ".ts"),
    outdir: dist, bundle: true, write: false, format: "iife", target: "es2022", charset: "utf8",
  }),
  readFile(join(root, "src/template.html"), "utf8"),
  readFile(join(root, "src/lab.css"), "utf8"),
]);

const outputs = new Map(bundles.outputFiles.map(file => [basename(file.path, ".js"), file.text]));
const scripts = entries.map(name => {
  const attrs = name === "main" ? "" : ' type="text/plain" id="' + name + '"';
  return "<script" + attrs + ">\n" + outputs.get(name).replace(/<\/script/gi, "<\\/script") + "\n</script>";
});
const html = template.replace("<!-- STYLES -->", () => "<style>\n" + css + "\n</style>")
  .replace("<!-- BUNDLE -->", () => scripts.join("\n"));
await mkdir(dist, { recursive: true });
await writeFile(join(dist, "index.html"), html, "utf8");
console.log("Собран dist/index.html");
