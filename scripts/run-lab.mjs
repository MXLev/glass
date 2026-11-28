import { cpus, platform, arch } from "node:os";
import { writeFile } from "node:fs/promises";
import { validate } from "../src/validation.ts";
import { benchmark } from "../src/benchmark.ts";
import { MATERIALS } from "../src/config.ts";

const [mode, ...options] = process.argv.slice(2);
const flags = options.filter(s => s.startsWith("--"));
const files = options.filter(s => !s.startsWith("--"));
const material = flags[0]?.slice("--material=".length) ?? "annealed";
const environment = `Node ${process.versions.node} / ${platform()} ${arch()} / ${cpus()[0]?.model ?? "неизвестный CPU"}`;
if (!["validate", "benchmark"].includes(mode) || files.length > 1 || flags.length > 1
  || (flags.length && (mode !== "benchmark" || !flags[0].startsWith("--material=") || !Object.hasOwn(MATERIALS, material)))) {
  console.error("node scripts/run-lab.mjs validate|benchmark [report.json] [--material=annealed|tempered|laminated]");
  process.exitCode = 2;
} else {
  const report = mode === "validate" ? validate(environment) : benchmark(environment, material);
  const json = JSON.stringify(report, null, 2) + "\n";
  if (files[0]) await writeFile(files[0], json, "utf8");
  else process.stdout.write(json);
  const passed = "results" in report ? report.results.every(c => c.pass) : report.rows.every(c => c.deterministic);
  if (!passed) process.exitCode = 1;
}
