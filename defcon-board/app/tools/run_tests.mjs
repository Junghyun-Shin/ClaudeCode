#!/usr/bin/env node
// Test runner (no dependencies): discovers app/tests/*.test.mjs, runs each file with Node one after the other
// (browser tests start their own headless Chromium through Playwright) and prints a table.
//
//   node app/tools/run_tests.mjs [filter ...] [--list] [--verbose] [--bail] [--timeout-s 1200] [--json out.json]
//
// A filter is a substring of the file name ("engine", "sum", "T3" does not match: use file names).
// A test file passes when it exits with code 0. Files that print TAP (node:test does when piped, and so does
// app/tests/lib/harness.mjs) get one table row per case, including the measured numbers a case reported.
// After the table comes one line per suite (the gates T1..T7 of docs/RUNTIME_SPEC.md section 10 are suites:
// a file names its suite in the first comment line of its output), and for every failed case its error with
// the top of the stack.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TESTS_DIR = path.resolve(HERE, "..", "tests");

function parseArgs(argv) {
  const o = { filters: [], list: false, verbose: false, bail: false, timeoutS: 1200, json: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") o.list = true;
    else if (a === "--verbose" || a === "-v") o.verbose = true;
    else if (a === "--bail") o.bail = true;
    else if (a === "--timeout-s") o.timeoutS = Number(argv[++i]);
    else if (a === "--json") o.json = argv[++i];
    else if (a === "--help" || a === "-h") o.help = true;
    else if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
    else o.filters.push(a);
  }
  if (!(o.timeoutS > 0)) throw new Error("--timeout-s needs a positive number");
  return o;
}

/** Name of the suite a file ran: the first comment line of its TAP output ("# T3 sum"), or "". */
export function suiteName(text) {
  for (const line of text.split(/\r?\n/)) {
    if (/^(not ok|ok) \d+/.test(line)) break;
    const m = /^# (.+?)\s*$/.exec(line);
    if (m) return m[1];
  }
  return "";
}

/** Parse TAP output into cases. Only top-level test points count (subtests are indented). */
export function parseTap(text) {
  const cases = [];
  let cur = null;
  let inYaml = false;
  let inStack = false;
  for (const line of text.split(/\r?\n/)) {
    const m = /^(not ok|ok) (\d+)(?: - (.*))?$/.exec(line);
    if (m) {
      let title = m[3] || `case ${m[2]}`;
      let status = m[1] === "ok" ? "pass" : "fail";
      const d = /\s+# (SKIP|TODO)\b\s*(.*)$/i.exec(title);
      if (d) {
        title = title.slice(0, d.index);
        if (d[1].toUpperCase() === "SKIP") status = "skip";
        else if (status === "fail") status = "todo";
      }
      cur = { title, status, ms: null, numbers: "", error: "", stack: [] };
      cases.push(cur);
      inYaml = false;
      inStack = false;
      continue;
    }
    if (!cur) continue;
    if (/^ {2}---\s*$/.test(line)) {
      inYaml = true;
      inStack = false;
      continue;
    }
    if (/^ {2}\.\.\.\s*$/.test(line)) {
      inYaml = false;
      inStack = false;
      continue;
    }
    if (inYaml) {
      if (inStack && /^ {4}/.test(line)) {
        cur.stack.push(line.slice(4));
        continue;
      }
      inStack = false;
      const kv = /^ {2}([A-Za-z_]+): (.*)$/.exec(line);
      if (!kv) continue;
      if (kv[1] === "stack") {
        inStack = kv[2] === "|-" || kv[2] === "|";
        continue;
      }
      const unq = (s) => (/^'.*'$/.test(s) ? s.slice(1, -1).replace(/''/g, "'") : s);
      if (kv[1] === "duration_ms") cur.ms = Number(kv[2]);
      else if (kv[1] === "numbers") cur.numbers = unq(kv[2]);
      else if (kv[1] === "error" && kv[2] !== "|-") cur.error = unq(kv[2]);
    }
  }
  return cases;
}

function runFile(file, opts) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [file], {
      cwd: path.dirname(file),
      env: { ...process.env, FORCE_COLOR: "0", NODE_NO_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutS * 1000);
    child.stdout.on("data", (d) => {
      out += d;
      if (opts.verbose) process.stdout.write(d);
    });
    child.stderr.on("data", (d) => {
      err += d;
      if (opts.verbose) process.stderr.write(d);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 1, out, err: err + String(e), ms: Date.now() - started, timedOut });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code: code === null ? 1 : code, signal, out, err, ms: Date.now() - started, timedOut });
    });
  });
}

const dur = (ms) => (ms === null || ms === undefined || Number.isNaN(ms) ? "" : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);

function table(rows, widths) {
  const lines = [];
  for (const r of rows) {
    lines.push(
      r
        .map((cell, i) => {
          const s = String(cell);
          return i === r.length - 1 ? s : s.length > widths[i] ? s.slice(0, widths[i] - 1) + "…" : s.padEnd(widths[i]);
        })
        .join("  ")
        .trimEnd(),
    );
  }
  return lines.join("\n");
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (opts.help) {
    console.log("usage: node app/tools/run_tests.mjs [filter ...] [--list] [--verbose] [--bail] [--timeout-s N] [--json file]");
    return;
  }
  let files = [];
  try {
    files = fs
      .readdirSync(TESTS_DIR)
      .filter((f) => f.endsWith(".test.mjs"))
      .sort();
  } catch {
    console.error(`no tests directory at ${TESTS_DIR}`);
    process.exit(2);
  }
  if (opts.filters.length) files = files.filter((f) => opts.filters.some((s) => f.includes(s)));
  if (opts.list) {
    for (const f of files) console.log(f);
    return;
  }
  if (!files.length) {
    console.error("no test files match");
    process.exit(2);
  }

  const results = [];
  for (const f of files) {
    process.stdout.write(`▶ ${f} ...`);
    const r = await runFile(path.join(TESTS_DIR, f), opts);
    const cases = parseTap(r.out);
    const failedCases = cases.filter((c) => c.status === "fail").length;
    const ok = r.code === 0 && !r.timedOut && failedCases === 0;
    process.stdout.write(` ${ok ? "ok" : "FAILED"} (${dur(r.ms)})\n`);
    results.push({ file: f, ok, ...r, cases, suite: suiteName(r.out) });
    if (!ok) {
      const note = r.timedOut ? `timed out after ${opts.timeoutS}s` : `exit code ${r.code}${r.signal ? ` (${r.signal})` : ""}`;
      console.log(`  ${note}`);
      if (!opts.verbose) {
        // The failed cases with the top of their stacks; when no case failed (a crash, a timeout), the end of
        // what the file printed.
        const failed = cases.filter((c) => c.status === "fail");
        for (const c of failed) {
          console.log(`  | FAILED: ${c.title}`);
          console.log(`  |   ${c.error || "(no message)"}`);
          for (const l of c.stack.filter((x) => x.trim()).slice(0, 8)) console.log(`  |   ${l}`);
        }
        const tail = (r.err.trim() || (failed.length ? "" : r.out.trim())).split("\n").slice(-25);
        for (const l of tail) if (l) console.log(`  | ${l}`);
      }
      if (opts.bail) break;
    }
  }

  const rows = [["FILE", "CASE", "STATUS", "TIME", "NUMBERS"]];
  let pass = 0;
  let fail = 0;
  let skip = 0;
  let todo = 0;
  for (const r of results) {
    if (!r.cases.length) {
      rows.push([r.file, "(whole file)", r.ok ? "pass" : "FAIL", dur(r.ms), r.ok ? "" : r.timedOut ? "timed out" : `exit code ${r.code}`]);
      if (r.ok) pass++;
      else fail++;
      continue;
    }
    r.cases.forEach((c, i) => {
      const status = c.status === "pass" ? "pass" : c.status === "skip" ? "skip" : c.status === "todo" ? "todo" : "FAIL";
      const failed = c.status === "fail" || c.status === "todo";
      rows.push([i === 0 ? r.file : "", c.title, status, dur(c.ms), failed && c.error ? `${c.error}${c.numbers ? ` [${c.numbers}]` : ""}` : c.numbers]);
      if (c.status === "pass") pass++;
      else if (c.status === "fail") fail++;
      else if (c.status === "todo") todo++;
      else skip++;
    });
    if (!r.ok && !r.cases.some((c) => c.status === "fail")) {
      rows.push(["", "(process)", "FAIL", dur(r.ms), r.timedOut ? "timed out" : `exit code ${r.code}`]);
      fail++;
    }
  }
  const widths = [0, 1, 2, 3].map((i) => Math.min(i === 1 ? 58 : 30, Math.max(...rows.map((r) => String(r[i]).length))));
  console.log("");
  console.log(table(rows, widths));
  console.log("");
  const suites = [["SUITE", "FILE", "CASES", "PASS", "FAIL", "TODO", "SKIP", "TIME"]];
  for (const r of results) {
    const n = (status) => r.cases.filter((c) => c.status === status).length;
    const crashed = !r.ok && !n("fail") ? 1 : 0; // the file failed without a failing case
    suites.push([r.suite || "(unnamed)", r.file, r.cases.length, n("pass"), n("fail") + crashed, n("todo"), n("skip"), dur(r.ms)]);
  }
  console.log(table(suites, [0, 1, 2, 3, 4, 5, 6].map((i) => Math.max(...suites.map((r) => String(r[i]).length)))));
  console.log("");
  const filesFailed = results.filter((r) => !r.ok).length;
  console.log(
    `${results.length} file(s): ${results.length - filesFailed} passed, ${filesFailed} failed; cases: ${pass} passed, ${fail} failed` +
      (skip ? `, ${skip} skipped` : "") +
      (todo ? `, ${todo} known limit(s) (todo: measured, not met, not counted as failures)` : "") +
      `; total ${dur(results.reduce((s, r) => s + r.ms, 0))}`,
  );
  if (opts.json) {
    const data = results.map((r) => ({ file: r.file, suite: r.suite, ok: r.ok, code: r.code, ms: r.ms, timedOut: r.timedOut, cases: r.cases }));
    fs.writeFileSync(opts.json, JSON.stringify(data, null, 1));
  }
  process.exit(filesFailed ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
