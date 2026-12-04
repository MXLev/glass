import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Node's TypeScript loader also needs WebAssembly. Bundle first, as the
// browser does, then run all solver tests with WebAssembly truly unavailable.
const temp = await mkdtemp(join(tmpdir(), "glass-js-"));
try {
  const bundle = join(temp, "solver.test.mjs");
  await build({ entryPoints: [fileURLToPath(new URL("../tests/solver.test.mjs", import.meta.url))],
    outfile: bundle, bundle: true, platform: "node", target: "node24", format: "esm" });
  execFileSync(process.execPath, ["--import", "data:text/javascript,globalThis.WebAssembly=undefined", "--test", bundle],
    { stdio: "inherit" });
} finally { await rm(temp, { recursive: true, force: true }); }
