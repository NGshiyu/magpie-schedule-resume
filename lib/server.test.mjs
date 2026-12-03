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
const { startServer, cancelJob, commandFor, listQuotas, scheduleJob } = await import("./server.mjs");
const jobsFile = path.join(home, ".config/magpie/schedule-resume/jobs.json");
const readJobs = () => JSON.parse(fs.readFileSync(jobsFile, "utf8"));
const saveJobs = (jobs) => fs.writeFileSync(jobsFile, JSON.stringify(jobs));
const session = { agent: "codex", id: "source", cwd: home, resume: `cd '${home}' && codex resume source`, carry: [{ agent: "claude", convert: true }] };
const base = { agent: "codex", id: "source", when: "delay", h: "100001", m: "60", s: "60", args: "--test old", prompt: "original" };

const quotaWait = { waitOn: true, op: "and", gates: [{ account: "codex", window: "Weekly" }] };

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
  let quotaRows = [{ provider: "codex", windows: [{ name: "Weekly", remaining: 0 }] }];
  let cliDelay = false;
  const cliTimings = [];
  let injectOldError = false;
  t.mock.method(childProcess, "spawnSync", (bin, args, options) => {
    if (bin === "magpie") assert.equal(options.env.MAGPIE_SCHEDULE_RESUME_CLIENT, "1");
    if (cliDelay && bin === "magpie") {
      const start = performance.now();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, args[0] === "sessions" ? 80 : 120);
      cliTimings.push([args[0], performance.now() - start]);
    }
    if (bin === "magpie" && args[0] === "sessions") return { status: 0, stdout: JSON.stringify([session]) };
    if (bin === "magpie" && args[0] === "quota") return { status: 0, stdout: JSON.stringify(quotaRows) };
    if (bin === "osascript") {
      opened.push(args);
      if (injectOldError) {
        const jobs = readJobs();
        jobs.find(job => job.status === "running").error = "插件宿主重启时这条计划还在执行，没有再次打开终端";
        saveJobs(jobs);
      }
      return { status: 0 };
    }
    throw new Error(`unexpected executable: ${bin}`);
  });
  t.mock.method(childProcess, "spawn", (bin, args, options) => {
    assert.equal(options.env.MAGPIE_SCHEDULE_RESUME_CLIENT, "1");
    assert.equal(bin, "magpie");
    assert.deepEqual(args, ["quota", "wait", "codex", "--quiet"]);
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    children.push(child);
    return child;
  });
  syncBuiltinESMExports();
  let info = await startServer({ port: 0, restoreJobs: false });
  let origin = `http://127.0.0.1:${info.port}`;
  const html = await (await fetch(origin)).text();
  const token = html.match(/__SR_TOKEN="([a-f0-9]+)"/)[1];
  async function restart() {
    await new Promise(resolve => info.server.close(resolve));
    info = await startServer({ port: 0 });
    origin = `http://127.0.0.1:${info.port}`;
  }
  async function post(route, body, authenticated = true, activate = true) {
    const res = await fetch(origin + route, {
      method: "POST", headers: { "content-type": "application/json", ...(authenticated ? { "x-sr-token": token } : {}) },
      body: JSON.stringify(body),
    });
    const result = { status: res.status, ...await res.json() };
    // Existing worker tests explicitly acknowledge the saved record before dispatch.
    if (activate && result.job?.status === "pending-activation" && /^\/api\/jobs(?:\/[^/]+)?$/.test(route)) {
      return post(`/api/jobs/${result.job.id}/activate`, { activation: result.job.activation });
    }
    return result;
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
    await t.test("quota reader keeps configured accounts, errors and exact windows", () => {
      const previous = quotaRows;
      try {
        quotaRows = [
          { provider: "bailian-token-plan", windows: [], error: "upstream unavailable" },
          { provider: "codex", user: "first", windows: [
            { name: "5 hours", remaining: 79 }, { name: "7 days", remaining: 97 },
            { name: "Image generation", remaining: 100, display: "Unknown", text: true },
            { name: "unknown", remaining: "100" },
          ] },
          { provider: "codex", user: "second", windows: [], error: "sign-in expired" },
          { provider: "codex", user: "stale", windows: [{ name: "5 hours", remaining: 99 }], error: "refresh failed" },
          { provider: "extra", windows: Array.from({ length: 25 }, (_, i) => ({ name: `window-${i}`, remaining: 1 })) },
          { provider: "long", windows: [{ name: "x".repeat(81), remaining: 1 }] },
        ];
        const rows = listQuotas();
        assert.deepEqual(rows.map((r) => r.id), ["bailian-token-plan", "codex/first", "codex/second", "codex/stale", "extra", "long"]);
        assert.match(rows[0].label, /额度读取失败：upstream unavailable/);
        assert.equal(rows[2].error, "sign-in expired");
        assert.deepEqual(rows[1].windows.map((w) => w.remaining), [79, 97, null, null]);
        assert.equal(rows[3].windows[0].remaining, null);
        assert.equal(rows[4].windows.length, 25);
        assert.deepEqual(rows[5].windows, []);
        assert.match(rows[5].label, /无额度窗口/);
      } finally { quotaRows = previous; }
    });
    await t.test("new and edited quota waits require a selected known window", async () => {
      const { job } = await post("/api/jobs", base);
      const before = fs.readFileSync(jobsFile, "utf8");
      for (const fields of [
        { waitOn: true }, { waitOn: true, gates: [] },
        { wait: "codex" }, { waitOn: false, wait: "codex" },
        { waitOn: true, wait: "codex", gates: [] },
        { ...quotaWait, gates: [{ account: "codex", window: "missing" }] },
      ]) {
        for (const route of ["/api/preview", "/api/jobs", `/api/jobs/${job.id}`]) {
          const response = await post(route, { ...base, ...fields });
          assert.equal(response.status, 400);
          assert.match(response.error, /窗口/);
          assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
        }
      }
      await remove(job.id);
    });
    await t.test("preview returns resolved quota gates and never converts or launches", async () => {
      for (const op of ["and", "or"]) {
        const gates = [{ account: "codex", window: "Weekly" }];
        const view = await post("/api/preview", { ...base, target: "claude", waitOn: true, op, gates });
        assert.equal(view.status, 200);
        assert.equal(view.agent, "codex");
        assert.equal(view.sessionId, "source");
        assert.equal(view.target, "claude");
        assert.deepEqual(view.wait, { op, gates });
        assert.equal(view.carry, true);
        assert.match(view.command, /<新会话>/);
        assert.ok(Number.isFinite(view.fireAt));
      }
      const legacy = await post("/api/preview", { ...base, when: "none", wait: "codex" });
      assert.equal(legacy.status, 400);
      assert.match(legacy.error, /窗口/);
      assert.equal((await post("/api/preview", { ...base, waitOn: true, gates: [] })).status, 400);
      assert.equal(opened.length, 0);
      assert.equal(children.length, 0);
    });
    await t.test("Codex config-shaped missing directories explain -C without banning valid paths or configs", async () => {
      const missing = ["-C modelLreasoning_effort=low", "--cd model_reasoning_effort=low", "--cd=modelLreasoning_effort=low", "-Cmodel_reasoning_effort=low", "-C=modelLreasoning_effort=low"];
      const old = (await post("/api/jobs", base)).job;
      const before = fs.readFileSync(jobsFile, "utf8");
      for (const args of missing) {
        for (const route of ["/api/preview", "/api/jobs", `/api/jobs/${old.id}`]) {
          const result = await post(route, { ...base, args });
          assert.equal(result.status, 400);
          assert.match(result.error, /-C \/ --cd 指定目录/);
          assert.match(result.error, /-c model_reasoning_effort=low/);
          assert.match(result.error, /下划线，不是字母 L/);
          assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
        }
        await assert.rejects(commandFor({ args: args.split(" ") }, session), /-c model_reasoning_effort=low/);
      }
      for (const name of ["modelLreasoning_effort=low", "model_reasoning_effort=low"]) fs.mkdirSync(path.join(home, name));
      for (const args of [...missing, "-C .", `-C ${home}`, "-c model_reasoning_effort=low", "--config custom.nested=value", "-c modelLreasoning_effort=low"]) {
        const result = await post("/api/preview", { ...base, args });
        assert.equal(result.status, 200, result.error);
        assert.ok(result.command.includes(args.split(" ").map((v) => `'${v}'`).join(" ")));
        assert.equal(await commandFor({ args: args.split(" "), prompt: base.prompt }, session), result.command);
      }
      const actualCwd = path.join(home, "actual-cwd");
      fs.mkdirSync(actualCwd);
      fs.mkdirSync(path.join(actualCwd, "model_reasoning_effort=low"));
      const differentLaunchDir = { ...session, resume: `cd '${actualCwd}' && codex resume source` };
      assert.match(await commandFor({ args: ["-C", "model_reasoning_effort=low"] }, differentLaunchDir), /model_reasoning_effort=low/);
      fs.rmSync(actualCwd, { recursive: true });
      for (const name of ["modelLreasoning_effort=low", "model_reasoning_effort=low"]) fs.rmdirSync(path.join(home, name));
      const other = await post("/api/preview", { ...base, target: "claude", args: missing[0] });
      assert.equal(other.status, 200);
      const unknownBase = await commandFor({ args: ["-C", "modelLreasoning_effort=low"] }, { ...session, cwd: "" });
      assert.match(unknownBase, /modelLreasoning_effort=low/);
      await remove(old.id);
      assert.equal(readJobs().length, 0);
      assert.equal(opened.length, 0);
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
    await t.test("update keeps identity and moves to the top; route wins over body jobId", async () => {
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
      assert.deepEqual(readJobs().map((job) => job.id), [old.id, other.id]);
      const listed = await (await fetch(origin + "/api/jobs", { headers: { "x-sr-token": token } })).json();
      assert.equal(listed.jobs[0].id, old.id);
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
      const saved = await post(`/api/jobs/${jobs[0].id}`, { ...body, ...quotaWait });
      assert.equal(saved.status, 200, saved.error);
      assert.deepEqual(saved.job.timing, jobs[0].timing);
      assert.equal(saved.job.fireAt, jobs[0].fireAt);
      await until(() => readJobs().find((job) => job.id === jobs[0].id).status === "waiting-quota");
      // Replacing the wait must revoke ownership before the old process exits.
      const replacement = await post(`/api/jobs/${jobs[0].id}`, base);
      assert.equal(replacement.status, 200, replacement.error);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(readJobs().find((job) => job.id === jobs[0].id), replacement.job);
      const wrongSource = await post("/api/preview", { ...body, id: "wrong" });
      assert.equal(wrongSource.status, 400);
    });
    await t.test("write failure leaves old worker alive; replacement cannot delete new abort owner", async () => {
      const waiting = await post("/api/jobs", { ...base, when: "none", ...quotaWait });
      assert.equal(waiting.status, 200, waiting.error);
      assert.equal(waiting.job.timing, null);
      await until(() => readJobs().find((job) => job.id === waiting.job.id).status === "waiting-quota");
      const before = fs.readFileSync(jobsFile, "utf8");
      const tmp = `${jobsFile}.${process.pid}.tmp`;
      fs.mkdirSync(tmp);
      try {
        assert.equal((await post(`/api/jobs/${waiting.job.id}`, base)).status, 400);
        assert.equal(readJobs().find((job) => job.id === waiting.job.id).status, "waiting-quota");
        assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
      } finally { fs.rmdirSync(tmp); }
      const replaced = await post(`/api/jobs/${waiting.job.id}`, { ...base, when: "none", ...quotaWait });
      assert.equal(replaced.status, 200, replaced.error);
      await until(() => readJobs().find((job) => job.id === waiting.job.id).status === "waiting-quota");
      await new Promise((resolve) => setImmediate(resolve));
      await post(`/api/jobs/${waiting.job.id}/cancel`, {});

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
      await restart();
      await new Promise((resolve) => setTimeout(resolve, 1100));
      assert.equal(readJobs().some((row) => row.id === job.id), false);
      assert.equal(opened.length, 0);
    });
    await t.test("delete waits for durable write and late quota exits cannot resurrect records", async () => {
      const count = children.length;
      // Seed an already-saved legacy job; API writes must no longer accept strings.
      const { job } = await post("/api/jobs", base);
      const jobs = readJobs();
      Object.assign(jobs.find((row) => row.id === job.id), { wait: "codex", fireAt: Date.now() });
      saveJobs(jobs);
      await restart();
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
    await t.test("saved jobs wait for versioned activation across restart, edits, cancellation and deletion", async () => {
      const spec = { ...base, h: 0, m: 0, s: 0 };
      const { job } = await post("/api/jobs", spec, true, false);
      assert.equal(job.status, "pending-activation");
      await restart();
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(readJobs().find(row => row.id === job.id).status, "pending-activation");
      assert.equal(opened.length, 0);
      const route = `/api/jobs/${job.id}/activate`;
      assert.equal((await post(route, { activation: job.activation }, false)).status, 403);
      assert.equal((await post(route, {})).status, 400);
      const replacement = (await post(`/api/jobs/${job.id}`, base, true, false)).job;
      assert.notEqual(replacement.activation, job.activation);
      assert.equal((await post(route, { activation: job.activation })).status, 400);
      const tmp = `${jobsFile}.${process.pid}.tmp`;
      fs.mkdirSync(tmp);
      try {
        assert.equal((await post(route, { activation: replacement.activation })).status, 400);
        assert.equal(readJobs().find(row => row.id === job.id).status, "pending-activation");
      } finally { fs.rmdirSync(tmp); }
      await post(`/api/jobs/${job.id}/cancel`, {});
      assert.equal((await post(route, { activation: replacement.activation })).status, 400);
      await remove(job.id);
      assert.equal((await post(route, { activation: replacement.activation })).status, 400);
      const pending = (await post("/api/jobs", spec, true, false)).job;
      await remove(pending.id);
      assert.equal((await post(`/api/jobs/${pending.id}/activate`, { activation: pending.activation })).status, 400);
    });
    await t.test("plugin-owned CLI hosts skip scheduler startup", async () => {
      const plugin = (await import("../index.mjs")).default;
      const old = process.env.MAGPIE_SCHEDULE_RESUME_CLIENT;
      process.env.MAGPIE_SCHEDULE_RESUME_CLIENT = "1";
      try { assert.deepEqual(await plugin.server({}, { port: 0 }), {}); }
      finally {
        if (old === undefined) delete process.env.MAGPIE_SCHEDULE_RESUME_CLIENT;
        else process.env.MAGPIE_SCHEDULE_RESUME_CLIENT = old;
      }
    });
    await t.test("measures fresh CLI validation and deduplicates an unconfirmed save", (t) => {
      const body = { ...base, ...quotaWait, requestId: crypto.randomUUID() };
      cliDelay = true;
      let job;
      try {
        const start = performance.now();
        job = scheduleJob(body);
        const elapsed = performance.now() - start;
        assert.deepEqual(cliTimings.map(([name]) => name), ["sessions", "quota"]);
        assert.ok(elapsed >= 200);
        assert.equal(job.status, "pending-activation");
        assert.equal(scheduleJob(body).id, job.id);
        assert.equal(cliTimings.length, 2, "retry must reuse durable record without CLI or dispatch");
        assert.equal(readJobs().filter(row => row.requestId === body.requestId).length, 1);
        t.diagnostic(`fixture sessions=${cliTimings[0][1].toFixed(1)}ms quota=${cliTimings[1][1].toFixed(1)}ms save=${elapsed.toFixed(1)}ms`);
      } finally { cliDelay = false; if (job) cancelJob(job.id); }
    });
    await t.test("another process with a different UI port cannot restore shared jobs", () => {
      const jobs = readJobs();
      saveJobs([...jobs, { id: "owner-running", status: "running" }, { id: "owner-waiting", status: "waiting-quota" }]);
      const before = fs.readFileSync(jobsFile, "utf8");
      const script = `import { startServer } from ${JSON.stringify(new URL("./server.mjs", import.meta.url).href)};
        console.error = () => {};
        const timeout = setTimeout(() => { process.stdout.write("waiting-owner"); process.exit(0); }, 150);
        await startServer({port: 0}); clearTimeout(timeout); process.stdout.write("acquired"); process.exit(1);`;
      try {
        const output = childProcess.execFileSync(process.execPath, ["--input-type=module", "-e", script], {
          env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 5000,
        });
        assert.equal(output, "waiting-owner");
        assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
      } finally { saveJobs(jobs); }
    });
    await t.test("delete a launched plan does not terminate its agent", async () => {
      injectOldError = true;
      const { job } = await post("/api/jobs", { ...base, h: 0, m: 0, s: 0 });
      await until(() => readJobs().find((row) => row.id === job.id).status === "done");
      injectOldError = false;
      assert.equal(readJobs().find(row => row.id === job.id).error, "");
      assert.equal(opened.length, 1);
      await Promise.all([1, 2].map(() => post(`/api/jobs/${job.id}/activate`, { activation: job.activation })));
      await new Promise(resolve => setTimeout(resolve, 20));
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
    await t.test("a waiting host restores only after the current owner closes", async () => {
      saveJobs([...readJobs(), { id: "interrupted", status: "running" }]);
      const before = fs.readFileSync(jobsFile, "utf8");
      let acquired = false;
      const next = startServer({ port: 0 }).then(value => { acquired = true; return value; });
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(acquired, false);
      assert.equal(fs.readFileSync(jobsFile, "utf8"), before);
      await new Promise(resolve => info.server.close(resolve));
      info = await next;
      origin = `http://127.0.0.1:${info.port}`;
      assert.equal(readJobs().find(job => job.id === "interrupted").status, "failed");
      assert.equal(opened.length, 1);
      await remove("interrupted");
    });
    await t.test("restart resumes both quota wait formats without relaunching uncertain running jobs", async () => {
      const initialOpened = opened.length;
      const initialChildren = children.length;
      const fixture = { agent: session.agent, sessionId: session.id, fireAt: Date.now() - 1000, status: "waiting-quota" };
      saveJobs([...readJobs(),
        { ...fixture, id: "restore-gates", wait: { op: "and", gates: quotaWait.gates } },
        { ...fixture, id: "restore-legacy", wait: "codex" },
        { ...fixture, id: "restore-running", status: "running", command: "uncertain" },
      ]);
      quotaRows = [{ provider: "codex", windows: [{ name: "Weekly", remaining: 0 }] }];
      await restart();
      await until(() => children.length === initialChildren + 1 && readJobs().find(j => j.id === "restore-gates").status === "waiting-quota");
      assert.equal(readJobs().find(j => j.id === "restore-running").status, "failed");
      assert.equal(opened.length, initialOpened);
      const oldChild = children.at(-1);
      await restart();
      await until(() => children.length === initialChildren + 2 && readJobs().find(j => j.id === "restore-gates").status === "waiting-quota");
      assert.equal(oldChild.killed, true);
      oldChild.emit("exit", 0);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(opened.length, initialOpened, "retired worker cannot launch");
      assert.equal(readJobs().find(j => j.id === "restore-legacy").status, "waiting-quota");
      children.at(-1).emit("exit", 0);
      await until(() => readJobs().find(j => j.id === "restore-legacy").status === "done");
      assert.equal(opened.length, initialOpened + 1);
      quotaRows = [{ provider: "codex", windows: [{ name: "Weekly", remaining: 50 }] }];
      await restart();
      await until(() => readJobs().find(j => j.id === "restore-gates").status === "done");
      assert.equal(opened.length, initialOpened + 2);
      await restart();
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(opened.length, initialOpened + 2, "completed and uncertain jobs cannot relaunch");
      for (const id of ["restore-gates", "restore-legacy", "restore-running"]) await remove(id);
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
