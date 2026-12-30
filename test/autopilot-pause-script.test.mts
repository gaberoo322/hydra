/**
 * scripts/autopilot/pause.sh drives the autopilot pause route: `on` and `off`
 * write the pause state and exit non-zero when the write did not land; `status`
 * reads it. Hermetic: a local stub server answers through HYDRA_API_BASE, never
 * the live service.
 */

import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = join(resolve(import.meta.dirname, ".."), "scripts", "autopilot", "pause.sh");

describe("pause.sh on / off / status", () => {
  let dir: string;
  let mock: ChildProcess;
  let base: string;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "pause-script-"));
    const mockScript = join(dir, "mock.mjs");
    // POST /api/autopilot/paused stores the flag; GET returns it; /broken answers 500.
    writeFileSync(
      mockScript,
      [
        `import { createServer } from "node:http";`,
        `const seen = [];`,
        `let paused = false;`,
        `const s = createServer((req, res) => {`,
        `  let buf = "";`,
        `  req.on("data", (d) => { buf += d; });`,
        `  req.on("end", () => {`,
        `    if (req.url === "/__log") { res.end(JSON.stringify(seen)); return; }`,
        `    seen.push({ method: req.method, url: req.url, body: buf });`,
        `    if (req.url !== "/api/autopilot/paused") { res.writeHead(500); res.end("{}"); return; }`,
        `    if (req.method === "POST") paused = JSON.parse(buf).paused;`,
        `    res.writeHead(200, { "Content-Type": "application/json" });`,
        `    res.end(JSON.stringify({ paused }));`,
        `  });`,
        `});`,
        `s.listen(0, "127.0.0.1", () => { process.stdout.write(String(s.address().port)); });`,
      ].join("\n"),
      "utf-8",
    );
    mock = spawn("node", [mockScript], { stdio: ["ignore", "pipe", "inherit"] });
    const port = await new Promise<string>((res, rej) => {
      let buf = "";
      mock.stdout!.on("data", (d) => {
        buf += String(d);
        if (buf.trim()) res(buf.trim());
      });
      mock.on("error", rej);
      setTimeout(() => rej(new Error("mock did not report a port in time")), 5000);
    });
    base = `http://127.0.0.1:${port}`;
  });

  after(() => {
    mock?.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  function run(args: string[], apiBase = base) {
    const r = spawnSync("bash", [SCRIPT, ...args], {
      env: { ...process.env, HYDRA_API_BASE: apiBase },
      encoding: "utf-8",
      timeout: 15_000,
    });
    return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  async function requests(): Promise<Array<{ method: string; url: string; body: string }>> {
    return (await fetch(`${base}/__log`)).json() as Promise<Array<{ method: string; url: string; body: string }>>;
  }

  test("on writes paused:true and status reads it back", async () => {
    const on = run(["on"]);
    assert.equal(on.status, 0);
    const posted = (await requests()).filter((q) => q.method === "POST").pop()!;
    assert.deepEqual(JSON.parse(posted.body), { paused: true });
    assert.deepEqual(JSON.parse(run(["status"]).stdout), { paused: true });
  });

  test("off writes paused:false", async () => {
    assert.equal(run(["off"]).status, 0);
    const posted = (await requests()).filter((q) => q.method === "POST").pop()!;
    assert.deepEqual(JSON.parse(posted.body), { paused: false });
    assert.deepEqual(JSON.parse(run(["status"]).stdout), { paused: false });
  });

  test("on and off exit non-zero and say the state was not written when the route refuses", () => {
    // Port 1 refuses connections, so the POST cannot land.
    for (const verb of ["on", "off"]) {
      const r = run([verb], "http://127.0.0.1:1");
      assert.notEqual(r.status, 0, verb);
      assert.match(r.stderr, /was not written/, verb);
    }
  });

  test("on and off exit non-zero and say the state was not written when the route answers 5xx", () => {
    // A base path other than the pause route makes the stub answer 500.
    for (const verb of ["on", "off"]) {
      const r = run([verb], `${base}/broken`);
      assert.notEqual(r.status, 0, verb);
      assert.match(r.stderr, /was not written/, verb);
    }
  });

  test("status exits non-zero when the route answers 5xx", () => {
    const r = run(["status"], `${base}/broken`);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /was not read/);
  });

  test("status exits non-zero when the route is unreachable", () => {
    const r = run(["status"], "http://127.0.0.1:1");
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /was not read/);
  });

  test("an unknown verb is a usage error and sends nothing", async () => {
    const before = (await requests()).length;
    const r = run(["sideways"]);
    assert.equal(r.status, 2);
    assert.equal((await requests()).length, before);
  });
});
