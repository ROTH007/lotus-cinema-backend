// Dependency security gate. Runs `npm audit` for the packages that ship (--omit=dev) and compares the advisories with audit-baseline.json.
//   exit 0  nothing new at high/critical (known advisories are counted in the log and listed, with their severity, in audit-baseline.json)
//   exit 1  a high or critical advisory that is NOT in the baseline: fix it, or add it to the baseline on purpose, with a reason, in the same change
//   exit 2  the audit itself could not run (registry unreachable, bad output): never treated as "all clear"
// `node scripts/audit-gate.mjs --write-baseline` rewrites the baseline from today's audit (review the diff before committing).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const baselineFile = join(root, "audit-baseline.json");
const BLOCKING = new Set(["high", "critical"]);

function audit(args) {
  let out;
  try {
    out = execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["audit", ...args, "--json"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, shell: process.platform === "win32" });
  } catch (e) {
    out = e.stdout; // npm audit exits 1 whenever it finds anything
    if (!out) { console.error("npm audit could not run:", e.message); process.exit(2); }
  }
  let report;
  try { report = JSON.parse(out); } catch { console.error("npm audit did not return JSON:", String(out).slice(0, 300)); process.exit(2); }
  if (report.error) { console.error("npm audit failed:", report.error.summary || JSON.stringify(report.error)); process.exit(2); }
  return report;
}

// one entry per advisory (GHSA id), with the packages it reaches
function advisories(report) {
  const found = new Map();
  for (const [name, v] of Object.entries(report.vulnerabilities || {})) {
    for (const via of v.via || []) {
      if (typeof via === "string") continue; // a package that is only vulnerable through another one
      const id = String(via.url || "").split("/").pop() || String(via.source);
      const a = found.get(id) || { id, severity: via.severity, title: via.title, package: via.name || name, url: via.url, range: via.range, reaches: new Set() };
      a.reaches.add(name);
      found.set(id, a);
    }
  }
  return [...found.values()];
}

const current = advisories(audit(["--omit=dev"]));

if (process.argv.includes("--write-baseline")) {
  const today = new Date().toISOString().slice(0, 10);
  const old = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, "utf8")).advisories : {};
  const advisoriesOut = {};
  for (const a of current.sort((x, y) => x.id.localeCompare(y.id))) {
    advisoriesOut[a.id] = old[a.id] ? { package: old[a.id].package, severity: old[a.id].severity, firstRecorded: old[a.id].firstRecorded } : { package: a.package, severity: a.severity, firstRecorded: today };
  }
  writeFileSync(baselineFile, JSON.stringify({ note: "Advisories that already existed when the gate was introduced. The gate fails on any NEW high or critical advisory. Remove an entry when its package is fixed; never add one without a reason. Only ids, package and severity are kept here on purpose; triage notes live outside this public repository.", advisories: advisoriesOut }, null, 2) + "\n");
  console.log(`baseline written: ${current.length} advisories`);
  process.exit(0);
}

const baseline = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, "utf8")).advisories : {};
const known = current.filter((a) => baseline[a.id]);
const fresh = current.filter((a) => !baseline[a.id]);
const gone = Object.keys(baseline).filter((id) => !current.some((a) => a.id === id));
const line = (a) => `  [${a.severity}] ${a.package}: ${a.title} (${a.id})`;

console.log(`npm audit (runtime packages): ${current.length} advisories, ${known.length} in the baseline, ${fresh.length} new`);
if (known.length) {
  const bySev = {}; for (const a of known) bySev[a.severity] = (bySev[a.severity] || 0) + 1;
  console.log("Known and tracked in audit-baseline.json (not new): " + Object.entries(bySev).map(([k, v]) => `${v} ${k}`).join(", "));
}
if (gone.length) console.log("Fixed upstream or removed; delete from audit-baseline.json:\n" + gone.map((id) => `  ${id} (${baseline[id].package})`).join("\n"));
const blocking = fresh.filter((a) => BLOCKING.has(a.severity));
const warn = fresh.filter((a) => !BLOCKING.has(a.severity));
if (warn.length) console.log("New, below high (warning only):\n" + warn.map(line).join("\n"));
if (blocking.length) { console.error("NEW high or critical advisories:\n" + blocking.map(line).join("\n")); process.exit(1); }
console.log("gate passed");
