import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyLibpqProvenance } from "./verify-libpq-provenance.mjs";

verifyLibpqProvenance();
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = spawnSync("go", ["test", "-race", "-json", "-run", "^TestCancelContext", "-count=1", "-timeout=120s", "."], {
  cwd: resolve(repositoryRoot, "server/third_party/libpq"),
  env: { ...process.env, GOTOOLCHAIN: "go1.26.12" },
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
  timeout: 180_000,
  windowsHide: true
});
if (result.error) throw result.error;
const rawStdoutLines = (typeof result.stdout === "string" ? result.stdout : "").split(/\r?\n/).filter(Boolean);
const invalidJsonLines = [];
const events = [];
for (const line of rawStdoutLines) {
  try { events.push(JSON.parse(line)); }
  catch { invalidJsonLines.push(line); }
}
const runs = events.filter(event => event.Action === "run" && event.Test);
const passes = events.filter(event => event.Action === "pass" && event.Test);
const failures = events.filter(event => event.Action === "fail" || event.Action === "skip");
const packagePassed = events.some(event => event.Action === "pass" && !event.Test);
if (result.status !== 0 || !packagePassed || runs.length === 0 || passes.length !== runs.length || failures.length) {
  const names = failures.filter(event => event.Test).map(event => event.Test).join(", ");
  const stderrTail = typeof result.stderr === "string" ? result.stderr.trim().slice(-4_000) : "";
  const testOutput = events.filter(event => event.Action === "output").map(event => typeof event.Output === "string" ? event.Output : "").join("");
  const rawOutput = invalidJsonLines.join("\n");
  const safeRawOutput = rawOutput.split(/\r?\n/).map(line => {
    const upper = line.toUpperCase();
    return ["PASSWORD=", "SECRET=", "TOKEN=", "API_KEY=", "PRIVATE KEY", "DATABASE_URL=", "POSTGRES://", "POSTGRESQL://"].some(marker => upper.includes(marker))
      ? "<redacted-sensitive-raw-output>"
      : line;
  }).join("\n").slice(-4_000);
  const safeOutput = testOutput.split(/\r?\n/).map(line => {
    const upper = line.toUpperCase();
    return ["PASSWORD=", "SECRET=", "TOKEN=", "API_KEY=", "PRIVATE KEY", "DATABASE_URL=", "POSTGRES://", "POSTGRESQL://"].some(marker => upper.includes(marker))
      ? "<redacted-sensitive-test-output>"
      : line;
  }).join("\n").slice(-4_000);
  const diagnostics = [stderrTail && `Go stderr:\n${stderrTail}`, safeOutput && `Go test output:\n${safeOutput}`, safeRawOutput && `Unparsed Go output:\n${safeRawOutput}`].filter(Boolean).join("\n");
  throw new Error(`Hermetic lib/pq cancellation tests did not pass without skips (exit ${result.status}; ${names || "no failing test name was emitted"}).${diagnostics ? `\n${diagnostics}` : ""}`);
}
const names = passes.map(event => event.Test);
const topLevel = names.filter(name => !name.includes("/")).length;
const leaves = names.filter(name => !names.some(other => other.startsWith(`${name}/`))).length;
console.log(`PASS libpq-cancellation top_level=${topLevel} leaf=${leaves} completions=${passes.length} skipped=0 race=true`);
