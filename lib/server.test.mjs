import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import childProcess from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";

// Isolate persistence before server.mjs resolves its HOME-dependent paths.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-resume-test-"));
const previousHome = process.env.HOME;
process.env.HOME = home;
const { startServer, cancelJob } = await import("./server.mjs");
const jobsFile = path.join(home, ".config/magpie/schedule-resume/jobs.json");
const readJobs = () => JSON.parse(fs.readFileSync(jobsFile, "utf8"));
const saveJobs = (jobs) => fs.writeFileSync(jobsFile, JSON.stringify(jobs));
const session = { agent: "codex", id: "source", resume: "codex resume source", carry: [{ agent: "claude", convert: true }] };
const base = { agent: "codex", id: "source", when: "delay", h: "100001", m: "60", s: "60", args: "--test old", prompt: "original" };

async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("condition did not settle");
}

test("job editing validates, persists and replaces workers without touching real agents", async (t) => {
  const children = [];
  const opened = [];
  t.mock.method(childProcess, "spawnSync", (bin, args) => {
    if (bin === "magpie" && args[0] === "sessions") return { status: 0, stdout: JSON.stringify([session]) };
    if (bin === "magpie" && args[0] === "quota") return { status: 0, stdout: JSON.stringify([{ provider: "codex", windows: [{ name: "Weekly", remaining: 0 }] }]) };
    if (bin === "osascript") { opened.push(args); return { status: 0 }; }
    throw new Error(`unexpected executable: ${bin}`);
  });
  t.mock.method(childProcess, "spawn", (bin, args) => {
    assert.equal(bin, "magpie");
    assert.deepEqual(args, ["quota", "wait", "codex", "--quiet"]);
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  const info = await startServer({ port: 0, restoreJobs: false });
  const origin = `http://127.0.0.1:${info.port}`;
  const html = await (await fetch(origin)).text();
  const token = html.match(/__SR_TOKEN="([a-f0-9]+)"/)[1];
  async function post(route, body, authenticated = true) {
    const res = await fetch(origin + route, {
      method: "POST", headers: { "content-type": "application/json", ...(authenticated ? { "x-sr-token": token } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, ...await res.json() };
  }
  const remove = (id, headers = { "x-sr-token": token }) => fetch(`${origin}/api/jobs/${id}`, { method: "DELETE", headers });
  try {
    await t.test("agent icons use host assets without another plugin's cache and reject traversal", async () => {
      const cache = path.join(home, ".cache/magpie");
      fs.mkdirSync(cache, { recursive: true });
      const icons = ["claudecode-color", "orca", "cherrystudio-color", "file:custom.svg", "generic", "../secret.svg", "file:../secret.svg"];
      fs.writeFileSync(path.join(cache, "agents-state.json"), JSON.stringify({ state: {
        agents: icons.map((icon, i) => ({ id: String(i), name: String(i), icon })),
      } }));
      fs.mkdirSync(path.join(home, ".config/magpie"), { recursive: true });
      fs.writeFileSync(path.join(home, ".config/magpie/web-page.json"), JSON.stringify({ key: "test-icon-key" }));
      const realFetch = globalThis.fetch;
      const requests = [];
      const fetchMock = t.mock.method(globalThis, "fetch", (url, options) => {
        if (String(url).startsWith(origin)) return realFetch(url, options);
        requests.push(String(url));
        assert.equal(options.headers.cookie, `magpie_web_${process.env.MAGPIE_PAGE_PORT || 3430}=test-icon-key`);
        assert.equal(options.redirect, "error");
        const route = new URL(url).pathname;
        if (["/icons/claudecode-color.svg", "/icons/cherrystudio-color.svg", "/api/icons/custom.svg"].includes(route)) {
          return Promise.resolve(new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }));
        }
        if (route === "/icons/orca.png") return Promise.resolve(new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } }));
        if (route === "/icons/bad.svg") return Promise.resolve(new Response("login", { headers: { "content-type": "text/html" } }));
        return Promise.resolve(new Response("missing", { status: 404 }));
      });
      try {
        const catalog = await (await fetch(origin + "/api/agents", { headers: { "x-sr-token": token } })).json();
        assert.deepEqual(catalog.agents.map((a) => a.icon), [...icons.slice(0, 4), "", "", ""]);
        for (const icon of icons.slice(0, 4)) {
          const response = await fetch(`${origin}/icons/${encodeURIComponent(icon)}`);
          assert.equal(response.status, 200);
          assert.equal(response.headers.get("content-type"), icon === "orca" ? "image/png" : "image/svg+xml");
          assert.ok((await response.arrayBuffer()).byteLength);
        }
        assert.equal((await fetch(origin + "/icons/claudecode-color.svg")).status, 200);
        assert.equal((await fetch(origin + "/icons/missing")).status, 404);
        assert.notEqual((await fetch(origin + "/icons/bad.svg")).status, 200);
        const before = requests.length;
        for (const name of ["../custom.svg", "file:../custom.svg", "file:/custom.svg", "a/custom.svg", "a\\custom.svg", "%2e%2e%2fcustom.svg", "custom.svg?key=x", "custom.svg\0", "https://evil.example/a.svg"]) {
          assert.equal((await fetch(`${origin}/icons/${encodeURIComponent(name)}`)).status, 404, name);
        }
        assert.equal((await fetch(origin + "/icons/%ZZ")).status, 404);
        assert.equal(requests.length, before);
      } finally { fetchMock.mock.restore(); }
    });
    await t.test("preview returns resolved quota gates and never converts or launches", async () => {
      for (const op of ["and", "or"]) {
        const gates = [{ account: "codex", window: "Weekly" }];
        const view = await post("/api/preview", { ...base, target: "claude", waitOn: true, op, gates });
        assert.equal(view.status, 200);
        assert.deepEqual(view.wait, { op, gates });
        assert.equal(view.carry, true);
        assert.match(view.command, /<新会话>/);
        assert.ok(Number.isFinite(view.fireAt));
      }
      const legacy = await post("/api/preview", { ...base, when: "none", wait: "codex" });
      assert.equal(legacy.wait, "codex");
      assert.equal((await post("/api/preview", { ...base, waitOn: true, gates: [] })).status, 400);
      assert.equal(opened.length, 0);
      assert.equal(children.length, 0);
    });
    await t.test("countdown keeps original units and has only Date's range limit", async () => {
      const created = await post("/api/jobs", base);
      assert.equal(created.status, 200, created.error);
      assert.deepEqual(created.job.timing, { when: "delay", h: "100001", m: "60", s: "60" });
      assert.ok(created.job.fireAt > Date.now() + 366 * 86400000);
      for (const fields of [{ h: 3e9 }, { m: 61 }, { s: -1 }, { h: 1.5 }]) {
        assert.equal((await post("/api/jobs", { ...base, ...fields })).status, 400);
      }
      assert.equal(readJobs().length, 1);
    });
    await t.test("update keeps identity and position; route wins over body jobId", async () => {
      const old = readJobs()[0];
      const other = (await post("/api/jobs", base)).job;
      const saved = await post(`/api/jobs/${old.id}`, { ...base, jobId: other.id, keepTime: true, args: "--test new", prompt: "edited" });
      assert.equal(saved.status, 200, saved.error);
      assert.equal(saved.job.id, old.id);
      assert.equal(saved.job.createdAt, old.createdAt);
      assert.equal(saved.job.fireAt, old.fireAt);
      assert.deepEqual(saved.job.timing, old.timing);
      assert.deepEqual(saved.job.args, ["--test", "new"]);
      assert.equal(saved.job.prompt, "edited");
      assert.deepEqual(readJobs().map((job) => job.id), [other.id, old.id]);
      for (const fields of [{ id: "wrong" }, { agent: "wrong" }, { args: ";bad" }, { prompt: "bad\nline" }, { target: "missing" }, { wait: "unknown" }, { when: "delay", h: -1, keepTime: false }]) {
        const before = fs.readFileSync(jobsFile, "utf8");
        assert.equal((await post(`/api/jobs/${old.id}`, { ...base, ...fields })).status, 400);
        assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
      }
      assert.equal((await post(`/api/jobs/${old.id}`, base, false)).status, 403);
      assert.equal((await post("/api/jobs/absent", base)).status, 400);
    });
    await t.test("expired timing previews and unchanged edits retain original deadline", async () => {
      const jobs = readJobs();
      jobs[0].fireAt = Date.now() - 10000;
      jobs[0].timing = { when: "clock", date: "2020-01-01", hour: "12", minute: "0", ap: "am" };
      saveJobs(jobs);
      const body = { ...base, ...jobs[0].timing, jobId: jobs[0].id, keepTime: true };
      const preview = await post("/api/preview", body);
      assert.equal(preview.fireAt, jobs[0].fireAt);
      assert.equal(preview.fireError, "");
      const saved = await post(`/api/jobs/${jobs[0].id}`, { ...body, wait: "codex" });
      assert.equal(saved.status, 200, saved.error);
      assert.deepEqual(saved.job.timing, jobs[0].timing);
      assert.equal(saved.job.fireAt, jobs[0].fireAt);
      await until(() => children.length === 1);
      // Replacing the wait must revoke ownership before the old process exits.
      const replacement = await post(`/api/jobs/${jobs[0].id}`, base);
      assert.equal(replacement.status, 200, replacement.error);
      assert.equal(children[0].killed, true);
      children[0].emit("exit", 0);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(readJobs().find((job) => job.id === jobs[0].id), replacement.job);
      const wrongSource = await post("/api/preview", { ...body, id: "wrong" });
      assert.equal(wrongSource.status, 400);
    });
    await t.test("write failure leaves old worker alive; replacement cannot delete new abort owner", async () => {
      const waiting = await post("/api/jobs", { ...base, when: "none", wait: "codex" });
      assert.equal(waiting.status, 200, waiting.error);
      assert.equal(waiting.job.timing, null);
      await until(() => children.length === 2);
      const before = fs.readFileSync(jobsFile, "utf8");
      const tmp = `${jobsFile}.${process.pid}.tmp`;
      fs.mkdirSync(tmp);
      try {
        assert.equal((await post(`/api/jobs/${waiting.job.id}`, base)).status, 400);
        assert.equal(children[1].killed, undefined);
        assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
      } finally { fs.rmdirSync(tmp); }
      const replaced = await post(`/api/jobs/${waiting.job.id}`, { ...base, when: "none", wait: "codex" });
      assert.equal(replaced.status, 200, replaced.error);
      await until(() => children.length === 3);
      children[1].emit("exit", 0);
      await new Promise((resolve) => setImmediate(resolve));
      await post(`/api/jobs/${waiting.job.id}/cancel`, {});
      assert.equal(children[2].killed, true);
      children[2].emit("exit", 0);
      await until(() => readJobs().find((job) => job.id === waiting.job.id).status === "cancelled");
    });
    await t.test("running and final jobs reject edits; legacy plans preserve absent timing", async () => {
      const jobs = readJobs();
      const id = jobs[0].id;
      for (const status of ["running", "done", "failed", "cancelled"]) {
        jobs[0].status = status;
        saveJobs(jobs);
        assert.equal((await post(`/api/jobs/${id}`, base)).status, 400);
        assert.equal(readJobs()[0].status, status);
      }
      jobs[0].status = "scheduled";
      jobs[0].fireAt = Date.now() + 600000;
      delete jobs[0].timing;
      saveJobs(jobs);
      const saved = await post(`/api/jobs/${id}`, { ...base, keepTime: true });
      assert.equal(saved.status, 200, saved.error);
      assert.equal(saved.job.fireAt, jobs[0].fireAt);
      assert.equal(saved.job.timing, undefined);
    });
    await t.test("quota gates replace in place and keepTime cannot bypass new-job validation", async () => {
      const spec = { ...base, when: "none", waitOn: true, op: "or", gates: [{ account: "codex", window: "Weekly" }] };
      const created = await post("/api/jobs", spec);
      assert.equal(created.status, 200, created.error);
      await until(() => readJobs().find((job) => job.id === created.job.id).status === "waiting-quota");
      const before = fs.readFileSync(jobsFile, "utf8");
      const invalid = await post(`/api/jobs/${created.job.id}`, { ...spec, gates: [{ account: "codex", window: "missing" }] });
      assert.equal(invalid.status, 400);
      assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
      const replaced = await post(`/api/jobs/${created.job.id}`, base);
      assert.equal(replaced.status, 200, replaced.error);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(readJobs().find((job) => job.id === created.job.id), replaced.job);
      assert.equal((await post("/api/jobs", { ...base, jobId: created.job.id, keepTime: true, h: -1 })).status, 400);
      assert.equal((await post("/api/jobs", { ...base, when: "none" })).status, 400);
      const preview = await post("/api/preview", { ...base, jobId: created.job.id, keepTime: true });
      assert.equal(preview.fireAt, replaced.job.fireAt);
    });
    await t.test("cancel during awaited carry never opens command", async () => {
      fs.writeFileSync(path.join(home, ".config/magpie/web-page.json"), JSON.stringify({ key: "fake" }));
      const realFetch = globalThis.fetch;
      let release;
      const fetchMock = t.mock.method(globalThis, "fetch", (url, options) => {
        if (String(url).endsWith("/api/sessions/carry")) {
          return new Promise((resolve) => { release = () => resolve(new Response(JSON.stringify({ command: "claude --resume fake" }))); });
        }
        return realFetch(url, options);
      });
      try {
        const created = await post("/api/jobs", { ...base, target: "claude", h: 0, m: 0, s: 0 });
        assert.equal(created.status, 200, created.error);
        await until(() => !!release);
        assert.equal(readJobs().find((job) => job.id === created.job.id).status, "running");
        assert.equal((await post(`/api/jobs/${created.job.id}`, base)).status, 400);
        await post(`/api/jobs/${created.job.id}/cancel`, {});
        release();
        await until(() => readJobs().find((job) => job.id === created.job.id).status === "cancelled");
        assert.equal(opened.length, 0);
      } finally {
        release?.();
        fetchMock.mock.restore();
      }
    });
    await t.test("delete enforces token, origin and host checks; preflight permits DELETE", async () => {
      const { job } = await post("/api/jobs", base);
      const before = fs.readFileSync(jobsFile, "utf8");
      for (const headers of [{}, { "x-sr-token": "wrong" }, { "x-sr-token": token, origin: "https://evil.example" }]) {
        assert.equal((await remove(job.id, headers)).status, 403);
        assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
      }
      // fetch normalizes Host, so use HTTP directly to exercise rebinding protection.
      const wrongHost = await new Promise((resolve, reject) => {
        const req = http.request(`${origin}/api/jobs/${job.id}`, { method: "DELETE", headers: { "x-sr-token": token, host: "evil.example" } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        });
        req.on("error", reject);
        req.end();
      });
      assert.equal(wrongHost, 403);
      assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
      for (const allowedOrigin of ["null", origin]) {
        const preflight = await fetch(`${origin}/api/jobs/${job.id}`, {
          method: "OPTIONS",
          headers: { origin: allowedOrigin, "access-control-request-method": "DELETE", "access-control-request-headers": "x-sr-token" },
        });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get("access-control-allow-origin"), allowedOrigin);
        assert.ok(preflight.headers.get("access-control-allow-methods").split(", ").includes("DELETE"));
        assert.ok(preflight.headers.get("access-control-allow-headers").includes("x-sr-token"));
      }
      const denied = await fetch(`${origin}/api/jobs/${job.id}`, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
      assert.equal(denied.status, 403);
      const deleted = await remove(job.id, { "x-sr-token": token, origin: "null" });
      assert.equal(deleted.status, 204);
      assert.equal(await deleted.text(), "");
      assert.equal(deleted.headers.get("access-control-allow-origin"), "null");
      assert.equal((await remove(job.id)).status, 400);
      assert.equal((await post(`/api/jobs/${job.id}`, base)).status, 400);
      assert.equal((await post(`/api/jobs/${job.id}/cancel`, {})).status, 400);
      assert.equal((await remove("%ZZ")).status, 400);
    });
    await t.test("delete terminal records preserves every other record", async () => {
      for (const status of ["done", "failed", "cancelled"]) {
        const { job } = await post("/api/jobs", base);
        const jobs = readJobs();
        jobs.find((row) => row.id === job.id).status = status;
        saveJobs(jobs);
        assert.equal((await remove(job.id)).status, 204);
        assert.deepEqual(readJobs(), jobs.filter((row) => row.id !== job.id));
      }
    });
    await t.test("delete scheduled record clears its timer and survives restore", async () => {
      const { job } = await post("/api/jobs", { ...base, h: 0, m: 0, s: 1 });
      assert.equal((await remove(job.id)).status, 204);
      // Restore only the isolated fixture; no real agent or user's jobs are read.
      const restored = await startServer({ port: 0 });
      try {
        await new Promise((resolve) => setTimeout(resolve, 1100));
        assert.equal(readJobs().some((row) => row.id === job.id), false);
        assert.equal(opened.length, 0);
      } finally {
        await new Promise((resolve) => restored.server.close(resolve));
      }
    });
    await t.test("delete waits for durable write and late quota exits cannot resurrect records", async () => {
      const count = children.length;
      const { job } = await post("/api/jobs", { ...base, when: "none", wait: "codex" });
      await until(() => children.length === count + 1);
      const child = children[count];
      const before = fs.readFileSync(jobsFile, "utf8");
      const tmp = `${jobsFile}.${process.pid}.tmp`;
      fs.mkdirSync(tmp);
      try {
        assert.equal((await remove(job.id)).status, 400);
        assert.equal(child.killed, undefined);
        assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
      } finally { fs.rmdirSync(tmp); }
      child.kill = () => {
        assert.equal(readJobs().some((row) => row.id === job.id), false);
        child.killed = true;
      };
      assert.equal((await remove(job.id)).status, 204);
      assert.equal(child.killed, true);
      const after = readJobs();
      child.emit("exit", 0);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(readJobs(), after);
      assert.equal(opened.length, 0);
    });
    await t.test("delete aborts quota gate polling without resurrecting its record", async () => {
      const { job } = await post("/api/jobs", { ...base, when: "none", waitOn: true, op: "or", gates: [{ account: "codex", window: "Weekly" }] });
      await until(() => readJobs().find((row) => row.id === job.id).status === "waiting-quota");
      assert.equal((await remove(job.id)).status, 204);
      const after = readJobs();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(readJobs(), after);
    });
    await t.test("delete during carry prevents launch and late success or failure writes", async () => {
      const realFetch = globalThis.fetch;
      for (const fails of [false, true]) {
        let release;
        const fetchMock = t.mock.method(globalThis, "fetch", (url, options) => {
          if (String(url).endsWith("/api/sessions/carry")) {
            return new Promise((resolve, reject) => {
              release = () => fails ? reject(new Error("late carry failure")) : resolve(new Response(JSON.stringify({ command: "claude --resume fake" })));
            });
          }
          return realFetch(url, options);
        });
        try {
          const { job } = await post("/api/jobs", { ...base, target: "claude", h: 0, m: 0, s: 0 });
          await until(() => !!release);
          assert.equal(readJobs().find((row) => row.id === job.id).status, "running");
          assert.equal((await remove(job.id)).status, 204);
          const after = readJobs();
          release();
          await new Promise((resolve) => setImmediate(resolve));
          assert.deepEqual(readJobs(), after);
          assert.equal(opened.length, 0);
        } finally {
          release?.();
          fetchMock.mock.restore();
        }
      }
    });
    assert.equal(opened.length, 0);
    await t.test("delete a launched plan does not terminate its agent", async () => {
      const { job } = await post("/api/jobs", { ...base, h: 0, m: 0, s: 0 });
      await until(() => readJobs().find((row) => row.id === job.id).status === "done");
      assert.equal(opened.length, 1);
      const killed = children.map((child) => child.killed);
      const kill = t.mock.method(process, "kill", () => assert.fail("must not terminate launched agents"));
      try {
        assert.equal((await remove(job.id)).status, 204);
        assert.equal(readJobs().some((row) => row.id === job.id), false);
        assert.deepEqual(children.map((child) => child.killed), killed);
        assert.equal(opened.length, 1);
      } finally { kill.mock.restore(); }
    });
  } finally {
    for (const job of fs.existsSync(jobsFile) ? readJobs() : []) cancelJob(job.id);
    for (const child of children) child.emit("exit", 0);
    await new Promise((resolve) => info.server.close(resolve));
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
