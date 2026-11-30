import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fillTemplate, runShell } from "../src/shared/lib/shell.ts";
import { safeError } from "../src/shared/lib/logging.ts";
import { createSerialQueue } from "../src/shared/lib/queue.ts";

test("placeholder values are one quoted shell word", () => {
  if (process.platform === "win32") {
    assert.equal(fillTemplate("echo {name}", { name: 'a&b"c' }), 'echo "a&b""c"');
  } else {
    assert.equal(fillTemplate("echo {name}", { name: "a; touch pwned" }), "echo 'a; touch pwned'");
    assert.equal(fillTemplate("echo {name}", { name: "a'b" }), "echo 'a'\\''b'");
  }
  assert.equal(fillTemplate("echo {missing}", {}), "echo {missing}");
});

test(
  "a timed out shell command stops its child process",
  { skip: process.platform === "win32" },
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mf-shell-"));
    try {
      writeFileSync(
        path.join(dir, "child.cjs"),
        'require("node:fs").writeFileSync("started", "yes"); setTimeout(() => require("node:fs").writeFileSync("marker", "done"), 800);',
      );
      await assert.rejects(
        runShell(`"${process.execPath}" child.cjs`, dir, 500),
        (error: unknown) => {
          assert.equal(safeError(error).stage, "shell");
          assert.equal(safeError(error).reason, "timeout");
          assert.equal(safeError(error).timeoutMs, 500);
          return true;
        },
      );
      assert.equal(existsSync(path.join(dir, "started")), true);
      await new Promise((resolve) => setTimeout(resolve, 900));
      assert.equal(existsSync(path.join(dir, "marker")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("normal shell exit returns the actual exit code", async () => {
  assert.equal(await runShell(`"${process.execPath}" -e "process.exit(7)"`, tmpdir(), 5000), 7);
});

test(
  "cancelling a shell build stops the running process before returning",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "mf-shell-cancel-"));
    const controller = new AbortController();
    t.after(() => {
      controller.abort();
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(
      path.join(dir, "child.cjs"),
      'require("node:fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000);',
    );
    const completion = assert.rejects(
      runShell(`"${process.execPath}" child.cjs`, dir, 5000, undefined, controller.signal),
      (error) => error === controller.signal.reason,
    );
    const record = path.join(dir, "pid");
    for (let attempt = 0; attempt < 200 && !existsSync(record); attempt++) await delay(10);
    const pid = Number(readFileSync(record, "utf8"));
    controller.abort();
    await completion;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  },
);

test(
  "captured output returns on shell exit without preventing background writes",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "mf-shell-output-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const child = `const fs = require("node:fs"); setTimeout(() => {
    process.stdout.write("background", () => fs.writeFileSync("marker", "done"));
  }, 1000);`;
    writeFileSync(path.join(dir, "background.cjs"), child);
    let output = "";
    const status = await runShell(
      `"${process.execPath}" background.cjs & printf 'compiler error' >&2; exit 7`,
      dir,
      500,
      (chunk) => (output += chunk.toString()),
    );
    assert.equal(status, 7);
    assert.equal(output, "compiler error");
    assert.equal(existsSync(path.join(dir, "marker")), false);
    for (let attempt = 0; attempt < 50 && !existsSync(path.join(dir, "marker")); attempt++)
      await delay(50);
    assert.equal(readFileSync(path.join(dir, "marker"), "utf8"), "done");
  },
);

test(
  "timeout waits for SIGKILL when the generator or its descendant ignores SIGTERM",
  { skip: process.platform === "win32" },
  async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "mf-shell-resistant-"));
    t.after(() => {
      for (const file of ["ready", "parent-pid"]) {
        const record = path.join(dir, file);
        if (!existsSync(record)) continue;
        try {
          process.kill(Number(readFileSync(record, "utf8")), "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      rmSync(dir, { recursive: true, force: true });
    });
    // The shell exits on TERM; the writer in its process group deliberately survives it.
    writeFileSync(
      path.join(dir, "writer.cjs"),
      `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync('ready',String(process.pid));let i=0;setInterval(()=>fs.writeFileSync('pulse',String(++i)),25);`,
    );
    writeFileSync(
      path.join(dir, "parent.cjs"),
      `require('node:fs').writeFileSync('parent-pid',String(process.pid));const {spawn}=require('node:child_process');spawn(process.execPath,['writer.cjs'],{stdio:'ignore'});setInterval(()=>{},1000);`,
    );
    const run = createSerialQueue();
    const outcome = run(() => runShell(`"${process.execPath}" parent.cjs`, dir, 700));
    const next = run(async () => {
      assert.equal(existsSync(path.join(dir, "ready")), true);
      const pulse = readFileSync(path.join(dir, "pulse"), "utf8");
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(readFileSync(path.join(dir, "pulse"), "utf8"), pulse);
    });
    await assert.rejects(outcome, (error) => safeError(error).reason === "timeout");
    await next;
  },
);
