// Run only after changing native/plate.c. The checked-in module keeps the
// application self-contained, including file:// and offline workers.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "glass-wasm-"));
const [compiler = "clang", ...prefix] = process.argv.slice(2);
try {
  const wasm = join(dir, "plate.wasm");
  execFileSync(compiler, [...prefix, prefix.includes("cc") ? "--target=wasm32-freestanding" : "--target=wasm32-unknown-unknown", "-O3", "-nostdlib", "-mbulk-memory", "-msimd128", "-fno-fast-math",
    "-ffp-contract=off", "-fno-stack-protector", "-Wl,--no-entry", "-Wl,--import-memory", "-Wl,-z,stack-size=0",
    "-Wl,--strip-all", "-Wl,--export=hinges", "-Wl,--export=interlayer", "native/plate.c", "-o", wasm], { cwd: root, stdio: "inherit" });
  const data = readFileSync(wasm);
  writeFileSync(join(root, "src/plate-wasm.ts"), "// Generated from native/plate.c by scripts/build-kernel.mjs.\nexport const binary = \""
    + data.toString("base64") + "\";\n");
} finally { rmSync(dir, { recursive: true, force: true }); }
