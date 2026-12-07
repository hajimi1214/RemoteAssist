import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const moduleRoot = join(repositoryRoot, "server/third_party/libpq");
const provenanceRoot = join(repositoryRoot, "server/third_party/libpq-provenance");
const modulePath = "github.com/lib/pq";
const upstreamVersion = "v1.10.9";
const upstreamSum = "h1:YXG7RB+JIjhP29X+OtkiDnYaXQwpS4JEWq7dtCCRUEw=";
const upstreamGoModSum = "h1:AlVN5x4E4T544tWzH6hKfbfQvm3HdbOxrmggDNAPY9o=";
const upstreamCommit = "2a217b94f5ccd3de31aec4152a541b9ff64bed05";
const upstreamZipSha256 = "6791a7af67f846a86335350012c4efadd0850096ebf22350b7b20e01e216e6f2";
const changedPaths = ["cancellation_context.go", "cancellation_context_test.go", "go.mod"];
const patchId = "remoteassist-bounded-cancel-1";

function fail(message) {
  throw new Error(`lib/pq provenance: ${message}`);
}

function sha256(value, encoding = "hex") {
  return createHash("sha256").update(value).digest(encoding);
}

function readJson(name) {
  const path = join(provenanceRoot, name);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) fail("provenance records must be regular files");
  return JSON.parse(readFileSync(path, "utf8"));
}

function validPath(path) {
  return typeof path === "string" && path.length > 0 &&
    !path.startsWith("/") && !path.includes("\\") && !path.includes(":") &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function listFiles(directory, prefix = "") {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix + entry.name;
    if (!validPath(relative) || entry.isSymbolicLink()) fail("unsafe snapshot path");
    if (entry.isDirectory()) files.push(...listFiles(join(directory, entry.name), `${relative}/`));
    else if (entry.isFile()) files.push(relative);
    else fail("snapshot contains a non-regular file");
  }
  return files.sort();
}

// Go's dirhash.Hash1 hashes sorted per-file SHA-256 records. Authenticate the
// original file-hash inventory against the committed Go checksum without
// downloading anything, following symlinks, or consulting the module cache.
function goHash(files, prefix = "") {
  const records = Object.keys(files).sort().map(path => `${files[path]}  ${prefix}${path}\n`).join("");
  return `h1:${sha256(records, "base64")}`;
}

function upstreamData() {
  const upstream = readJson("upstream.json");
  if (upstream.module !== modulePath || upstream.version !== upstreamVersion ||
      upstream.sum !== upstreamSum || upstream.goModSum !== upstreamGoModSum ||
      upstream.zipSha256 !== upstreamZipSha256 ||
      upstream.origin?.VCS !== "git" || upstream.origin?.URL !== "https://github.com/lib/pq" ||
      upstream.origin?.Hash !== upstreamCommit || upstream.origin?.Ref !== `refs/tags/${upstreamVersion}`) {
    fail("upstream identity differs from the reviewed immutable source");
  }
  if (!upstream.files || Object.keys(upstream.files).length !== 66) fail("upstream file inventory is incomplete");
  for (const [path, digest] of Object.entries(upstream.files)) {
    if (!validPath(path) || !/^[a-f0-9]{64}$/.test(digest)) fail("invalid upstream file record");
  }
  if (goHash(upstream.files, `${modulePath}@${upstreamVersion}/`) !== upstreamSum) {
    fail("upstream file hashes do not match the authenticated Go module checksum");
  }
  const originalGoMod = readFileSync(join(provenanceRoot, "upstream-go.mod"));
  if (sha256(originalGoMod) !== upstream.files["go.mod"] ||
      goHash({ "go.mod": sha256(originalGoMod) }) !== upstreamGoModSum) {
    fail("original go.mod does not match its authenticated checksum");
  }
  const projectLicense = readFileSync(join(repositoryRoot, "LICENSE"), "utf8").replaceAll("\r\n", "\n");
  if (readFileSync(join(provenanceRoot, "Apache-2.0.txt"), "utf8") !== projectLicense) {
    fail("local patch Apache-2.0 license differs from the project license");
  }
  return { upstream, originalGoMod };
}

function linesForDiff(bytes) {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes) || text.includes("\r") || (text && !text.endsWith("\n"))) {
    fail("declared patch files must be UTF-8 with LF and a final newline");
  }
  return text ? text.slice(0, -1).split("\n") : [];
}

// Full-file unified hunks keep this generator small and byte-deterministic.
// Only go.mod is modified upstream; the two hook/test files are additions.
function patchDiff(originalGoMod) {
  const hunks = [];
  for (const path of changedPaths) {
    const previous = path === "go.mod" ? linesForDiff(originalGoMod) : [];
    const current = linesForDiff(readFileSync(join(moduleRoot, path)));
    if (previous.join("\n") === current.join("\n")) fail(`declared patch has no change: ${path}`);
    const oldRange = previous.length ? `1,${previous.length}` : "0,0";
    const newRange = current.length ? `1,${current.length}` : "0,0";
    hunks.push(`diff --git a/${path} b/${path}\n` +
      (previous.length ? "" : "new file mode 100644\n") +
      `--- ${previous.length ? `a/${path}` : "/dev/null"}\n+++ b/${path}\n` +
      `@@ -${oldRange} +${newRange} @@\n` +
      previous.map(line => `-${line}\n`).join("") + current.map(line => `+${line}\n`).join(""));
  }
  return hunks.join("");
}

function snapshotState(upstream, originalGoMod) {
  if (lstatSync(moduleRoot).isSymbolicLink() || lstatSync(provenanceRoot).isSymbolicLink()) {
    fail("module and provenance directories must not be symlinks");
  }
  const files = listFiles(moduleRoot);
  const expected = [...new Set([...Object.keys(upstream.files), ...changedPaths])].sort();
  if (JSON.stringify(files) !== JSON.stringify(expected)) fail("snapshot has missing or undeclared files");
  const changes = {};
  for (const path of files) {
    const content = readFileSync(join(moduleRoot, path));
    const digest = sha256(content);
    if (changedPaths.includes(path)) {
      changes[path] = { upstreamSha256: upstream.files[path] ?? null, patchedSha256: digest };
      if (path.endsWith(".go") && !content.toString("utf8").includes("SPDX-License-Identifier: Apache-2.0")) {
        fail(`local patch is missing its project license identifier: ${path}`);
      }
    } else if (digest !== upstream.files[path]) {
      fail(`unlisted modification to upstream file: ${path}`);
    }
  }
  const goMod = readFileSync(join(moduleRoot, "go.mod"), "utf8");
  if (goMod !== "module github.com/lib/pq\n\ngo 1.21\n") fail("nested go.mod must declare only pq and Go 1.21");
  const parentGoMod = readFileSync(join(repositoryRoot, "server/go.mod"), "utf8");
  if (!/^\s*github\.com\/lib\/pq v1\.10\.9\s*$/m.test(parentGoMod) ||
      !/^replace github\.com\/lib\/pq => \.\/third_party\/libpq\s*$/m.test(parentGoMod)) {
    fail("parent module does not select the pinned local replacement");
  }
  const sumFile = readFileSync(join(repositoryRoot, "server/go.sum"), "utf8");
  if (!sumFile.split(/\r?\n/).includes(`${modulePath} ${upstreamVersion} ${upstreamSum}`) ||
      !sumFile.split(/\r?\n/).includes(`${modulePath} ${upstreamVersion}/go.mod ${upstreamGoModSum}`)) {
    fail("parent go.sum is missing the retained authenticated upstream identity");
  }
  const diff = patchDiff(originalGoMod);
  return { changes, diff, patchSha256: sha256(diff) };
}

export function verifyLibpqProvenance({ updatePatch = false } = {}) {
  const { upstream, originalGoMod } = upstreamData();
  const state = snapshotState(upstream, originalGoMod);
  const expectedPatch = {
    patchId,
    upstreamVersion,
    minimumGoVersion: "1.21",
    license: "MIT AND Apache-2.0",
    changedFiles: state.changes,
    patchFile: "bounded-cancel.patch",
    patchSha256: state.patchSha256
  };
  if (updatePatch) {
    writeFileSync(join(provenanceRoot, "bounded-cancel.patch"), state.diff, "utf8");
    writeFileSync(join(provenanceRoot, "patch.json"), `${JSON.stringify(expectedPatch, null, 2)}\n`, "utf8");
  }
  if (JSON.stringify(readJson("patch.json")) !== JSON.stringify(expectedPatch) ||
      !readFileSync(join(provenanceRoot, "bounded-cancel.patch")).equals(Buffer.from(state.diff))) {
    fail("patch manifest/diff is stale; review changes before --update-patch");
  }
  return { modulePath, upstreamVersion, patchId, patchSha256: state.patchSha256, fileCount: Object.keys(upstream.files).length + 2 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--update-patch")) fail("unsupported argument");
  const result = verifyLibpqProvenance({ updatePatch: args[0] === "--update-patch" });
  console.log(`Verified lib/pq ${result.upstreamVersion} + ${result.patchId} (${result.fileCount} files; patch SHA-256 ${result.patchSha256}).`);
}
