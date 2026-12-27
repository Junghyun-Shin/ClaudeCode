// Minimal test harness of all test files. Prints TAP 13 (the same shape node:test prints when piped),
// which app/tools/run_tests.mjs turns into a table. Each case can attach measured numbers.
//
//   const t = suite("T3 sum");
//   await t.test("webgpu default", async (c) => { c.numbers({ meanRel: 1e-4 }); assert.ok(...); });
//   await t.done();

import process from "node:process";

function fmt(v) {
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return String(v);
    if (Number.isInteger(v)) return String(v);
    const a = Math.abs(v);
    return a !== 0 && (a < 1e-3 || a >= 1e5) ? v.toExponential(2) : String(Number(v.toPrecision(4)));
  }
  return String(v);
}

export function formatNumbers(obj) {
  return Object.entries(obj)
    .map(([k, v]) => `${k}=${fmt(v)}`)
    .join(" ");
}

const yamlString = (s) => `'${String(s).replace(/\r?\n/g, " | ").replace(/'/g, "''")}'`;

export function suite(name) {
  let count = 0;
  let failed = 0;
  const started = Date.now();
  console.log("TAP version 13");
  console.log(`# ${name}`);

  const emit = (ok, title, info) => {
    count++;
    // A case marked todo() documents a known limit: it is measured and reported, but its failure does not
    // fail the suite (TAP "TODO" directive). A skipped case did not run.
    if (!ok && !info.todo) failed++;
    const directive = info.skip ? ` # SKIP ${info.skip}` : info.todo ? ` # TODO ${info.todo}` : "";
    console.log(`${ok ? "ok" : "not ok"} ${count} - ${title}${directive}`);
    console.log("  ---");
    console.log(`  duration_ms: ${info.ms}`);
    if (info.numbers) console.log(`  numbers: ${yamlString(info.numbers)}`);
    if (info.error) {
      console.log(`  error: ${yamlString(info.error.message || info.error)}`);
      if (info.error.stack) {
        console.log("  stack: |-");
        for (const line of String(info.error.stack).split("\n").slice(0, 12)) console.log(`    ${line}`);
      }
    }
    console.log("  ...");
  };

  return {
    name,
    /**
     * Run one case. The callback receives { numbers(obj), note(text), skip(reason), todo(reason) }.
     * A thrown error fails the case; the suite continues with the next one. skip(): the case could not run
     * here (reported as skipped). todo(): the case documents a known limit; a failure is reported as "todo"
     * with its numbers and does not fail the suite.
     */
    async test(title, fn) {
      const t0 = Date.now();
      const parts = [];
      let skip = null;
      let todo = null;
      const ctx = {
        numbers: (obj) => parts.push(typeof obj === "string" ? obj : formatNumbers(obj)),
        note: (text) => console.log(`# ${String(text).replace(/\n/g, "\n# ")}`),
        skip: (reason) => {
          skip = String(reason || "skipped").replace(/\s+/g, " ");
        },
        todo: (reason) => {
          todo = String(reason || "known limit").replace(/\s+/g, " ");
        },
      };
      let error = null;
      try {
        await fn(ctx);
      } catch (err) {
        error = err instanceof Error ? err : new Error(String(err));
      }
      emit(!error, title, { ms: Date.now() - t0, numbers: parts.join("; ") || null, error, skip, todo });
      return !error;
    },
    /** Print the plan and summary and set the process exit code. */
    async done() {
      console.log(`1..${count}`);
      console.log(`# tests ${count}`);
      console.log(`# pass ${count - failed}`);
      console.log(`# fail ${failed}`);
      console.log(`# duration_ms ${Date.now() - started}`);
      if (failed) process.exitCode = 1;
      return failed === 0;
    },
  };
}

/** assert-style helper that reports the measured value in the message. */
export function expectBelow(value, limit, what) {
  if (!(value <= limit)) {
    throw new Error(`${what}: ${fmt(value)} exceeds the limit ${fmt(limit)}`);
  }
}
