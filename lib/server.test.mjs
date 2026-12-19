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
const { startServer, cancelJob, commandFor, listQuotas, scheduleJob, waitGates, cleanLogs } = await import("./server.mjs");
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
  let quotaReadError = false;
  let quotaReads = 0;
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
    if (bin === "magpie" && args[0] === "quota") {
      quotaReads++;
      if (quotaReadError) throw new Error("credential sentinel must not enter logs");
      return { status: 0, stdout: JSON.stringify(quotaRows) };
    }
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
    await t.test("service proxy serves assets and authenticated sessions under its path prefix", async () => {
      const prefix = "/_magpie/service/test/";
      const proxy = http.createServer((req, res) => {
        if (!req.url.startsWith(prefix)) { res.writeHead(404); res.end(); return; }
        const upstream = http.request(new URL(req.url.slice(prefix.length), origin + "/"), {
          method: req.method, headers: { ...req.headers, host: new URL(origin).host },
        }, response => {
          res.writeHead(response.statusCode, response.headers);
          response.pipe(res);
        });
        upstream.on("error", () => { res.writeHead(502); res.end(); });
        req.pipe(upstream);
      });
      await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
      try {
        const base = `http://127.0.0.1:${proxy.address().port}${prefix}`;
        const response = await fetch(base);
        assert.equal(response.status, 200);
        const document = await response.text();
        const pageToken = document.match(/__SR_TOKEN="([a-f0-9]+)"/)[1];
        const assets = [...document.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]);
        for (const asset of assets) {
          const result = await fetch(new URL(asset, base), { headers: { origin: "null" } });
          assert.equal(result.status, 200, asset);
          if (asset.endsWith(".js")) {
            const script = await result.text();
            const dependency = script.match(/^import .* from "([^"]+)"/)[1];
            assert.equal((await fetch(new URL(dependency, result.url))).status, 200);
          }
        }
        const sessions = await fetch(new URL("./api/sessions?limit=300", base), {
          headers: { origin: "null", "x-sr-token": pageToken },
        });
        assert.equal(sessions.status, 200);
        assert.deepEqual((await sessions.json()).sessions, [session]);
        const unauthenticated = await fetch(new URL("./api/sessions", base));
        assert.equal(unauthenticated.status, 403);
        assert.equal((await fetch(new URL("/app.js", base))).status, 404);
      } finally {
        await new Promise(resolve => proxy.close(resolve));
      }
    });
    await t.test("quota waits tolerate omitted recorders and retain supplied decisions", async () => {
      const previous = quotaRows;
      try {
        quotaRows = [{ provider: "codex", windows: [{ name: "Weekly", remaining: 1 }] }];
        const spec = { op: "and", gates: quotaWait.gates };
        await waitGates(spec, new AbortController().signal);
        const lines = [];
        await waitGates(spec, new AbortController().signal, line => lines.push(line));
        assert.match(lines.join("\n"), /CLI 开始[\s\S]*额度返回[\s\S]*条件满足，放行/);
      } finally { quotaRows = previous; }
    });
    await t.test("deferred save persists without CLI, then validates on acknowledgement exactly once", async () => {
      const initialOpened = opened.length;
      const body = { ...base, h: 0, m: 0, s: 0, deferValidation: true, requestId: crypto.randomUUID() };
      const original = childProcess.spawnSync;
      const blocked = t.mock.method(childProcess, "spawnSync", () => assert.fail("save must not invoke CLI"));
      syncBuiltinESMExports();
      let job;
      try {
        job = (await post("/api/jobs", body, true, false)).job;
        assert.equal(job.status, "pending-activation");
        assert.equal(readJobs().find(row => row.id === job.id).input.keepTime, true);
        assert.equal((await post("/api/jobs", body, true, false)).job.id, job.id);
        const gates = ["Weekly", "5 hours"].map(window => ({ account: "codex", window }));
        const quota = (await post("/api/jobs", { ...body, requestId: crypto.randomUUID(), waitOn: true, gates }, true, false)).job;
        assert.deepEqual(quota.wait.gates, gates);
        await remove(quota.id);
        for (const gates of [[], [null], [{ account: "bad\naccount", window: "Weekly" }]]) {
          const invalid = await post("/api/jobs", { ...body, requestId: crypto.randomUUID(), waitOn: true, gates }, true, false);
          assert.equal(invalid.status, 400);
        }
      } finally { blocked.mock.restore(); syncBuiltinESMExports(); }
      assert.equal(childProcess.spawnSync, original);
      await restart();
      assert.equal(readJobs().find(row => row.id === job.id).status, "pending-activation");
      assert.equal(opened.length, initialOpened);
      const route = `/api/jobs/${job.id}/activate`;
      await post(route, { activation: job.activation });
      await until(() => readJobs().find(row => row.id === job.id).status === "done");
      await post(route, { activation: job.activation });
      assert.equal(opened.length, initialOpened + 1);
      assert.equal(readJobs().find(row => row.id === job.id).fireAt, job.fireAt);
      assert.match(readJobs().find(row => row.id === job.id).log.join("\n"), /保存校验：CLI/);
      await remove(job.id);
      const invalid = (await post("/api/jobs", { ...body, requestId: crypto.randomUUID(), target: "missing" }, true, false)).job;
      assert.equal(invalid.status, "pending-activation");
      const failed = (await post(`/api/jobs/${invalid.id}/activate`, { activation: invalid.activation })).job;
      assert.equal(failed.status, "failed");
      assert.ok(failed.finishedAt);
      assert.match(failed.log.join("\n"), /校验失败/);
      assert.equal(opened.length, initialOpened + 1);
      await remove(invalid.id);
      opened.length = initialOpened;
    });
    await t.test("terminal logs expire after 24 hours, preserve plans, and catch up after restart", async () => {
      const before = readJobs();
      const now = Date.now();
      const old = new Date(now - 86_400_000).toISOString();
      const fixtures = [
        ...["done", "failed", "cancelled"].map(status => ({ id: status, status, finishedAt: old, log: ["history"], command: "keep" })),
        { id: "recent", status: "done", finishedAt: new Date(now - 86_399_999).toISOString(), log: ["keep"] },
        { id: "legacy", status: "done", log: [`${old} finished`] },
        { id: "undated", status: "failed", createdAt: old, log: ["keep"] },
        ...["scheduled", "waiting-quota", "running", "pending-activation"].map(status => ({ id: status, status, finishedAt: old, log: ["keep"] })),
      ];
      saveJobs(fixtures);
      cleanLogs(now);
      const result = readJobs();
      assert.equal(result.length, fixtures.length);
      for (const id of ["done", "failed", "cancelled", "legacy"]) assert.deepEqual(result.find(j => j.id === id).log, []);
      for (const row of result.filter(j => !["done", "failed", "cancelled", "legacy"].includes(j.id))) assert.deepEqual(row.log, ["keep"]);
      assert.equal(result.find(j => j.id === "undated").finishedAt, new Date(now).toISOString());
      assert.equal(result[0].command, "keep");
      cleanLogs(now + 86_400_000);
      assert.deepEqual(readJobs().find(j => j.id === "undated").log, []);
      saveJobs([{ id: "restart-cleanup", status: "done", finishedAt: old, log: ["expired"] }]);
      await restart();
      assert.deepEqual(readJobs()[0].log, []);
      saveJobs(before);
    });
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
    await t.test("quota logging tolerates malformed windows and redacts quoted headers", () => {
      const previous = quotaRows;
      try {
        quotaRows = [
          { provider: "codex", windows: [null, { name: "Weekly", remaining: 1 }] },
          { provider: "missing", windows: {} },
          { provider: "failed", error: JSON.stringify({ Authorization: "Basic private-auth" }) },
          { provider: "cookie", error: JSON.stringify({ Cookie: "session=private-cookie" }) },
        ];
        const gates = quotaRows.map((row) => ({ account: row.provider, window: "Weekly" }));
        const lines = [];
        const rows = listQuotas((line) => lines.push(line), gates);
        assert.equal(rows[0].windows[0].remaining, 1);
        assert.deepEqual(rows[1].windows, []);
        assert.doesNotMatch(lines.join("\n"), /private-auth|private-cookie/);
        const job = scheduleJob({ ...base, ...quotaWait });
        assert.equal(job.status, "pending-activation");
        assert.match(job.log.join("\n"), /额度返回/);
      } finally { quotaRows = previous; }
    });
    await t.test("quota logs record every call and decision, redact read failures and launch once", async () => {
      const previous = quotaRows;
      const realTimeout = globalThis.setTimeout;
      const clock = t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => realTimeout(callback, ms === 20_000 ? 5 : ms, ...args));
      try {
        quotaRows = [
          { provider: "codex", user: "alice", windows: [{ name: "5 hours", remaining: 0 }] },
          { provider: "codex", user: "bob", windows: [{ name: "5 hours", remaining: 4 }] },
        ];
        const gates = quotaRows.map((row) => ({ account: `codex/${row.user}`, window: "5 hours" }));
        const { job } = await post("/api/jobs", { ...base, when: "none", waitOn: true, op: "and", gates });
        const current = () => readJobs().find((row) => row.id === job.id);
        await until(() => current().log.some((line) => line.includes("额度判断")));
        assert.match(current().log.join("\n"), /保存计划[\s\S]*已激活[\s\S]*AND（全部）.*codex\/alice.*未满足 > 0.*codex\/bob.*满足 > 0.*继续等待/);
        const count = current().log.length;
        const reads = quotaReads;
        await until(() => quotaReads >= reads + 3);
        assert.ok(current().log.length >= count + 3);
        quotaReadError = true;
        await until(() => current().log.some((line) => line.includes("读取失败，不放行")));
        assert.doesNotMatch(current().log.join("\n"), /credential sentinel/);
        quotaReadError = false;
        const launches = opened.length;
        quotaRows[0].windows[0].remaining = 1;
        await until(() => current().status === "done");
        assert.equal(opened.length, launches + 1);
        assert.match(current().log.join("\n"), /条件满足，放行[\s\S]*准备恢复原会话[\s\S]*准备启动命令[\s\S]*已在 Terminal 打开/);
        quotaRows[0].windows[0].remaining = 0;
        const result = await post("/api/jobs", { ...base, when: "none", waitOn: true, op: "or", gates });
        await until(() => readJobs().find((row) => row.id === result.job.id).status === "done");
        assert.match(readJobs().find((row) => row.id === result.job.id).log.join("\n"), /OR（任一）.*未满足 > 0.*满足 > 0.*条件满足，放行/);
      } finally {
        quotaRows = previous;
        quotaReadError = false;
        clock.mock.restore();
      }
    });
    await t.test("validation and polling log selected data, process failure and malformed JSON without raw output", async () => {
      const original = childProcess.spawnSync;
      const realTimeout = globalThis.setTimeout;
      const clock = t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => realTimeout(callback, ms === 20_000 ? 5 : ms, ...args));
      let result;
      const mock = t.mock.method(childProcess, "spawnSync", (bin, args, options) => {
        if (bin === "magpie" && args[0] === "sessions") return { status: 0, stdout: JSON.stringify([
          { ...session, token: "private-session-token" },
          { agent: "codex", id: "unrelated-session", resume: "unrelated-command" },
        ]) };
        if (bin === "magpie" && args[0] === "quota" && result) return result;
        return original(bin, args, options);
      });
      syncBuiltinESMExports();
      let job;
      try {
        result = { status: 0, stdout: JSON.stringify([
          { provider: "codex", user: "selected", windows: [{ name: "Weekly", remaining: 0, resetsAt: "2026-12-04T00:00:00Z" }], token: "private-quota-token" },
          { provider: "codex", user: "unrelated-user", windows: [{ name: "Weekly", remaining: 9 }] },
        ]) };
        job = (await post("/api/jobs", { ...base, when: "none", waitOn: true, gates: [{ account: "codex/selected", window: "Weekly" }] })).job;
        const current = () => readJobs().find((row) => row.id === job.id);
        await until(() => current().log.some((line) => line.includes("额度判断")));
        const log = current().log.join("\n");
        assert.match(log, /保存校验：CLI 开始：'magpie' 'sessions' '--json' '--limit' '1000'/);
        assert.match(log, /保存校验：CLI 返回：.*耗时 \d+ ms；退出码 0/);
        assert.match(log, /"user":"selected".*"window":"Weekly".*"remaining":0.*"reset":"2026-12-04T00:00:00Z"/);
        assert.doesNotMatch(log, /unrelated|private-session-token|private-quota-token/);
        result = { status: 0, stdout: JSON.stringify([{ provider: "codex", user: "selected", error: 'refresh failed token=hidden-quota-secret', windows: [{ name: "Weekly", remaining: 90 }] }]) };
        await until(() => current().log.some(line => line.includes("refresh failed")));
        assert.doesNotMatch(current().log.join("\n"), /hidden-quota-secret/);
        assert.equal(current().status, "waiting-quota");
        result = { status: 7, stdout: "private raw stdout", stderr: "Authorization: Bearer private raw stderr" };
        await until(() => current().log.some((line) => line.includes("退出码 7")));
        assert.equal(current().status, "waiting-quota");
        result = { status: 0, stdout: "invalid JSON private-output", stderr: "" };
        await until(() => current().log.some((line) => line.includes("返回不是合法 JSON")));
        assert.doesNotMatch(current().log.join("\n"), /private raw|private-output/);
        result = { status: null, error: Object.assign(new Error("private process message"), { code: "ETIMEDOUT" }), signal: "SIGTERM" };
        await until(() => current().log.some((line) => line.includes("ETIMEDOUT")));
        assert.doesNotMatch(current().log.join("\n"), /private process message/);
        t.diagnostic(current().log.filter((line) => /CLI|额度返回|额度判断/.test(line)).slice(-6).join("\n"));
      } finally {
        if (job) cancelJob(job.id);
        await new Promise(resolve => setImmediate(resolve));
        if (job) await remove(job.id);
        mock.mock.restore();
        clock.mock.restore();
        syncBuiltinESMExports();
      }
    });
    await t.test("log write failures cannot restart a quota wait or mark a launch failed", async () => {
      const previous = quotaRows;
      const realTimeout = globalThis.setTimeout;
      const clock = t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => realTimeout(callback, ms === 20_000 ? 5 : ms, ...args));
      const rename = fs.renameSync;
      let failures = 0;
      const disk = t.mock.method(fs, "renameSync", (from, to) => {
        const jobs = JSON.parse(fs.readFileSync(from, "utf8"));
        if (jobs.some((row) => /额度判断|已在 Terminal 打开/.test(row.log?.at(-1) || ""))) {
          failures++;
          throw new Error("log disk failure");
        }
        return rename(from, to);
      });
      try {
        // Avoid matching earlier jobs' final logs in the injected write failure.
        saveJobs([]);
        quotaRows = [{ provider: "codex", windows: [{ name: "Weekly", remaining: 0 }] }];
        const launches = opened.length;
        const { job } = await post("/api/jobs", { ...base, when: "none", ...quotaWait });
        await until(() => failures > 0);
        assert.equal(readJobs().find((row) => row.id === job.id).status, "waiting-quota");
        quotaRows[0].windows[0].remaining = 1;
        await until(() => readJobs().find((row) => row.id === job.id).status === "done");
        assert.equal(opened.length, launches + 1);
        assert.ok(failures >= 3);
      } finally {
        disk.mock.restore();
        clock.mock.restore();
        quotaRows = previous;
        saveJobs([]);
        opened.length = 0;
      }
    });
    await t.test("saved and edited history stays bounded and includes cancellation", async () => {
      const before = readJobs();
      let job = scheduleJob(base);
      for (let i = 0; i < 70; i++) job = scheduleJob({ ...base, prompt: String(i) }, job.id);
      assert.equal(job.log.length, 200);
      assert.ok(job.log.some((line) => /保存校验：CLI 开始/.test(line)));
      cancelJob(job.id);
      const cancelled = readJobs().find((row) => row.id === job.id);
      assert.equal(cancelled.log.length, 200);
      assert.match(cancelled.log.at(-1), /已取消/);
      saveJobs(before);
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
    await t.test("terminal failure logs exit metadata without persisting stderr credentials", async () => {
      const original = childProcess.spawnSync;
      const mock = t.mock.method(childProcess, "spawnSync", (bin, args, options) => bin === "osascript"
        ? { status: 1, stderr: "private-terminal-credential" }
        : original(bin, args, options));
      syncBuiltinESMExports();
      try {
        const { job } = await post("/api/jobs", { ...base, h: 0, m: 0, s: 0 });
        await until(() => readJobs().find(row => row.id === job.id).status === "failed");
        const log = readJobs().find(row => row.id === job.id).log.join("\n");
        assert.match(log, /终端调用：[\s\S]*终端返回：.*退出码 1[\s\S]*执行失败：Terminal 没有打开/);
        assert.doesNotMatch(log, /private-terminal-credential|已在 Terminal 打开/);
        await remove(job.id);
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    });
    await t.test("carry logs real HTTP and returned command before terminal result, and bounds selected output", async () => {
      const realFetch = globalThis.fetch;
      const initialOpened = opened.length;
      const mock = t.mock.method(globalThis, "fetch", (url, options) => {
        if (String(url).endsWith("/api/sessions/carry")) {
          assert.deepEqual(JSON.parse(options.body), { Agent: "codex", ID: "source", To: "claude", Open: false });
          return Promise.resolve(new Response(JSON.stringify({ command: "claude --resume carried", token: "private-carry-token" })));
        }
        return realFetch(url, options);
      });
      try {
        const { job } = await post("/api/jobs", { ...base, target: "claude", h: 0, m: 0, s: 0 });
        await until(() => readJobs().find(row => row.id === job.id).status === "done");
        const log = readJobs().find(row => row.id === job.id).log.join("\n");
        assert.match(log, /HTTP 开始：POST http:\/\/127.0.0.1:\d+\/api\/sessions\/carry[\s\S]*HTTP 返回：.*状态 200[\s\S]*接管返回 command：claude --resume carried[\s\S]*终端调用：'osascript'[\s\S]*终端返回：.*退出码 0/);
        assert.doesNotMatch(log, /private-carry-token|cookie|magpie_web_/);
        t.diagnostic(log.split("\n").filter(line => /HTTP|接管返回|终端返回/.test(line)).join("\n"));
        await remove(job.id);
        const resume = session.resume;
        try {
          session.resume = "codex --token 'secret-token multiword-secret' " + "x".repeat(20000);
          const saved = scheduleJob(base);
          assert.ok(saved.log.every(line => line.length <= 6025));
          assert.doesNotMatch(saved.log.join("\n"), /secret-token|multiword-secret/);
          await remove(saved.id);
        } finally { session.resume = resume; }
      } finally {
        mock.mock.restore();
        opened.length = initialOpened;
      }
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
      assert.match(readJobs().find(j => j.id === "restore-running").log.join("\n"), /结果不确定.*不重复启动/);
      assert.match(readJobs().find(j => j.id === "restore-gates").log.join("\n"), /宿主重启，恢复额度等待[\s\S]*AND（全部）/);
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
      assert.match(readJobs().find(j => j.id === "restore-legacy").log.join("\n"), /旧版额度等待成功退出（退出码 0），放行/);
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
