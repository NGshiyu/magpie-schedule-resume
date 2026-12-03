import { spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendPrompt,
  assertFireAt,
  assertQuotaId,
  clockMillis,
  delaySeconds,
  gatesOpen,
  insertArgs,
  normalizePrompt,
  parseGates,
  previewCommand,
  quotaId,
  resolveFireAt,
  terminalScript,
  tokenize,
} from "./schedule.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UI = path.join(ROOT, "ui");
const PORT = 3488;
const WEB_PORT = Number(process.env.MAGPIE_PAGE_PORT || 3430);
const DATA = path.join(os.homedir(), ".config", "magpie", "schedule-resume");
const JOBS = path.join(DATA, "jobs.json");

const timers = new Map();
const aborts = new Map();
let sessionCache = { at: 0, rows: null };

function readJobs() {
  try {
    const data = JSON.parse(fs.readFileSync(JOBS, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeJobs(jobs) {
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
  const tmp = `${JOBS}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(jobs, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, JOBS);
}

function updateJob(id, patch) {
  const jobs = readJobs();
  const i = jobs.findIndex((j) => j.id === id);
  if (i < 0) return null;
  jobs[i] = { ...jobs[i], ...patch };
  writeJobs(jobs);
  return jobs[i];
}

function logJob(id, line) {
  const jobs = readJobs();
  const i = jobs.findIndex((j) => j.id === id);
  if (i < 0) return;
  const log = (jobs[i].log || []).concat(`${new Date().toISOString()} ${line}`).slice(-40);
  jobs[i] = { ...jobs[i], log };
  writeJobs(jobs);
}

function magpieJson(args) {
  const r = spawnSync("magpie", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120_000,
  });
  if (r.error) throw new Error(r.error.message);
  if (r.status !== 0) {
    throw new Error((r.stderr || r.stdout || `magpie ${args[0]} 退出 ${r.status}`).trim().slice(0, 500));
  }
  return JSON.parse(r.stdout);
}

export function listSessions(limit = 300, fresh = false) {
  const n = Math.min(1000, Math.max(1, Number(limit) || 300));
  if (!fresh && sessionCache.rows && Date.now() - sessionCache.at < 2000) {
    return sessionCache.rows.slice(0, n);
  }
  const data = magpieJson(["sessions", "--json", "--limit", "1000"]);
  if (!Array.isArray(data)) throw new Error("magpie sessions --json 不是数组");
  sessionCache = { at: Date.now(), rows: data };
  return data.slice(0, n);
}

function findSession(agent, id, fresh = false) {
  const hit = listSessions(1000, fresh).find((s) => s.agent === agent && s.id === id);
  if (!hit) throw new Error("会话不在 magpie sessions 列表里");
  return hit;
}

export function listQuotas() {
  const rows = magpieJson(["quota", "--json"]);
  if (!Array.isArray(rows)) throw new Error("magpie quota --json 不是数组");
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const id = quotaId(row);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const bits = [row.name || row.provider, row.plan || row.kind].filter(Boolean);
    if (row.user) bits.push(row.user);
    const windows = Array.isArray(row.windows)
      ? row.windows
          .filter((w) => w && typeof w.name === "string" && w.name && !/[\n\r]/.test(w.name))
          .slice(0, 24)
          .map((w) => ({
            name: w.name.slice(0, 80),
            remaining: typeof w.remaining === "number" ? w.remaining : null,
            resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : "",
            aside: !!w.aside,
          }))
      : [];
    out.push({ id, label: bits.join(" · "), windows });
  }
  return out;
}

const AGENTS_FILE = path.join(os.homedir(), ".cache", "magpie", "agents-state.json");
let iconRootCache = null;

function iconRootDir() {
  if (iconRootCache !== null) return iconRootCache;
  iconRootCache = "";
  const base = path.join(os.homedir(), ".cache", "magpie", "bun", "install-cache");
  let best = "";
  let bestM = 0;
  let names = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    return "";
  }
  for (const name of names) {
    const dir = path.join(base, name, "page", "icons");
    try {
      const m = fs.statSync(path.join(dir, "claudecode-color.svg")).mtimeMs;
      if (m >= bestM) {
        bestM = m;
        best = dir;
      }
    } catch {
      // not this package
    }
  }
  iconRootCache = best;
  return best;
}

function iconFilename(icon) {
  const root = iconRootDir();
  if (!root || typeof icon !== "string" || !icon) return "";
  const base = icon.startsWith("file:") ? path.basename(icon.slice(5)) : icon;
  if (!/^[\w.-]+$/.test(base)) return "";
  const names = base.includes(".") ? [base] : [`${base}.svg`, `${base}.png`];
  for (const name of names) {
    if (fs.existsSync(path.join(root, name))) return name;
  }
  return "";
}

function resolveIcon(name) {
  const root = iconRootDir();
  if (!root || !/^[\w.-]+\.(svg|png)$/.test(name)) return "";
  const file = path.join(root, name);
  if (path.dirname(file) !== root || !fs.existsSync(file)) return "";
  return file;
}

export function listAgents() {
  try {
    const data = JSON.parse(fs.readFileSync(AGENTS_FILE, "utf8"));
    const rows = data?.state?.agents;
    if (!Array.isArray(rows)) return [];
    return rows
      .filter((a) => a && typeof a.id === "string" && typeof a.name === "string")
      .map((a) => ({ id: a.id, name: a.name, icon: iconFilename(a.icon) }));
  } catch {
    return [];
  }
}

function webKey() {
  const file = path.join(os.homedir(), ".config", "magpie", "web-page.json");
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!cfg.key) throw new Error("web-page.json 没有 key");
  return cfg.key;
}

async function carryOver(agent, id, to) {
  const key = webKey();
  const res = await fetch(`http://127.0.0.1:${WEB_PORT}/api/sessions/carry`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: ["magpie_web_", WEB_PORT, "=", key].join(""),
    },
    body: JSON.stringify({ Agent: agent, ID: id, To: to, Open: false }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(text.slice(0, 300) || `carry HTTP ${res.status}`);
  const body = JSON.parse(text);
  if (!body.command) throw new Error("carry 没有返回命令");
  return body;
}

function openCommand(command) {
  if (process.platform === "darwin") {
    const r = spawnSync("osascript", ["-e", terminalScript(command)], { encoding: "utf8" });
    if (r.status !== 0) throw new Error((r.stderr || "Terminal 没有打开").trim().slice(0, 300));
    return "已在 Terminal 打开";
  }
  const child = spawn("sh", ["-lc", command], { detached: true, stdio: "ignore" });
  child.unref();
  return "非 macOS，已在后台 shell 启动，没有终端窗口";
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(t);
      reject(Object.assign(new Error("已取消"), { code: "ABORT" }));
    };
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
  });
}

async function waitGates(spec, signal) {
  const deadline = Date.now() + 366 * 24 * 3600 * 1000;
  while (Date.now() < deadline) {
    if (signal.aborted) throw Object.assign(new Error("已取消"), { code: "ABORT" });
    try {
      if (gatesOpen(listQuotas(), spec)) return;
    } catch (err) {
      console.error(`[schedule-resume] 读额度失败 ${err.message}`);
    }
    await sleep(20_000, signal);
  }
  throw new Error("等到 366 天，额度仍未恢复");
}

function waitQuota(target, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn("magpie", ["quota", "wait", target, "--quiet"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (d) => {
      err = (err + d).slice(-2000);
    });
    const stop = () => child.kill("SIGTERM");
    signal.addEventListener("abort", stop);
    child.on("error", (e) => {
      signal.removeEventListener("abort", stop);
      reject(e);
    });
    child.on("exit", (code) => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(Object.assign(new Error("已取消"), { code: "ABORT" }));
      else if (code === 0) resolve();
      else reject(new Error(err.trim() || `quota wait 退出 ${code}`));
    });
  });
}

export async function commandFor(job, session, convert = carryOver) {
  const tokens = job.args || [];
  let line;
  if (!job.target || job.target === session.agent) {
    if (!session.resume) throw new Error("这条会话没有恢复命令");
    line = insertArgs(session.resume, session.agent, tokens);
  } else {
    const carry = (session.carry || []).find((c) => c.agent === job.target);
    if (!carry) throw new Error("该智能体不在这条会话的 carry 列表里");
    if (carry.command) line = insertArgs(carry.command, job.target, tokens);
    else {
      const made = await convert(session.agent, session.id, job.target);
      line = insertArgs(made.command, job.target, tokens);
    }
  }
  return appendPrompt(line, job.prompt, job.target || session.agent);
}

async function runJob(id) {
  timers.delete(id);
  const job = readJobs().find((j) => j.id === id);
  if (!job || job.status !== "scheduled") return;
  const ac = new AbortController();
  aborts.set(id, ac);
  try {
    if (job.wait && typeof job.wait === "object") {
      updateJob(id, { status: "waiting-quota" });
      logJob(id, `等待额度 ${job.wait.op} ${job.wait.gates.length} 个窗口`);
      await waitGates(job.wait, ac.signal);
    } else if (job.wait) {
      updateJob(id, { status: "waiting-quota" });
      logJob(id, `等待额度 ${job.wait}`);
      await waitQuota(job.wait, ac.signal);
    }
    if (ac.signal.aborted) throw Object.assign(new Error("已取消"), { code: "ABORT" });
    updateJob(id, { status: "running" });
    const session = findSession(job.agent, job.sessionId, true);
    const command = await commandFor(job, session);
    if (ac.signal.aborted) throw Object.assign(new Error("已取消"), { code: "ABORT" });
    if (aborts.get(id) !== ac) return;
    logJob(id, command);
    const how = openCommand(command);
    updateJob(id, { status: "done", command, finishedAt: new Date().toISOString() });
    logJob(id, how);
  } catch (err) {
    // A replaced quota worker no longer owns this id's state or logs.
    if (aborts.get(id) !== ac) return;
    if (err?.code === "ABORT" || ac.signal.aborted) {
      updateJob(id, { status: "cancelled", finishedAt: new Date().toISOString() });
      logJob(id, "已取消");
    } else {
      updateJob(id, { status: "failed", error: err.message, finishedAt: new Date().toISOString() });
      logJob(id, err.message);
    }
  } finally {
    if (aborts.get(id) === ac) aborts.delete(id);
  }
}

function arm(job) {
  const prev = timers.get(job.id);
  if (prev) clearTimeout(prev);
  // setTimeout overflows past 2^31-1 ms and fires at once.
  const wait = Math.max(0, (job.fireAt ?? Date.now()) - Date.now());
  const slice = Math.min(wait, 2_000_000_000);
  const t = setTimeout(() => {
    if ((job.fireAt ?? 0) - Date.now() > 1000) arm(job);
    else runJob(job.id);
  }, slice);
  timers.set(job.id, t);
}

function matchingJob(body, id) {
  const job = id ? readJobs().find((j) => j.id === id) : null;
  if (id && !job) throw new Error("没有这条计划");
  if (job && (job.agent !== body.agent || job.sessionId !== body.id)) throw new Error("不能更换计划的来源会话");
  return job;
}

function fireAtOf(body, existing) {
  if (body.keepTime === true && existing) return existing.fireAt;
  const now = Date.now();
  if (body.when === "none") return now;
  if (body.when === "clock") {
    return assertFireAt(now, clockMillis(body.date, body.hour, body.minute, body.ap));
  }
  if (body.when === "delay") {
    const fireAt = now + delaySeconds(body.h, body.m, body.s) * 1000;
    if (!Number.isFinite(new Date(fireAt).getTime())) throw new Error("倒计时超出日期范围");
    return fireAt;
  }
  if (body.fireAt != null && body.fireAt !== "") return assertFireAt(now, body.fireAt);
  return assertFireAt(now, resolveFireAt(now, delaySeconds(body.h, body.m, body.s), body.at || ""));
}

function timingOf(body, existing) {
  if (body.keepTime === true && existing) return existing.timing;
  if (body.when === "none") return null;
  if (body.when === "delay") return { when: "delay", h: body.h, m: body.m, s: body.s };
  if (body.when === "clock") return { when: "clock", date: body.date, hour: body.hour, minute: body.minute, ap: body.ap };
  return undefined;
}

function withPrompt(view, prompt, agent) {
  const text = normalizePrompt(prompt);
  return { ...view, command: view.command ? appendPrompt(view.command, text, agent) : view.command, prompt: text };
}

export function scheduleJob(body, id) {
  const existing = matchingJob(body, id);
  if (existing && !["scheduled", "waiting-quota"].includes(existing.status)) throw new Error("仅待执行或等待额度的计划可编辑");
  const session = findSession(body.agent, body.id, true);
  const args = tokenize(body.args);
  const fireAt = fireAtOf(body, existing);
  const timing = timingOf(body, existing);
  let wait = null;
  if (body.waitOn || body.wait) {
    const quotas = listQuotas();
    if (body.waitOn) wait = parseGates(body, quotas);
    else {
      wait = assertQuotaId(body.wait);
      if (!quotas.some((q) => q.id === wait)) throw new Error("额度目标不在 magpie quota 列表里");
    }
  }
  if (timing === null && !wait) throw new Error("定时与额度至少选一项");
  const target = body.target ? String(body.target) : "";
  if (target && target !== session.agent) {
    if (!(session.carry || []).some((c) => c.agent === target)) {
      throw new Error("该智能体不在这条会话的 carry 列表里");
    }
  }
  const preview = withPrompt(previewCommand(session, target, args), body.prompt, target || session.agent);
  const job = {
    id: existing?.id || crypto.randomUUID(),
    agent: session.agent,
    sessionId: session.id,
    title: String(session.title || "").slice(0, 180),
    cwd: session.cwd || "",
    target,
    args,
    prompt: preview.prompt,
    wait,
    fireAt,
    timing,
    preview: preview.command,
    carry: preview.carry,
    note: preview.note || "",
    status: "scheduled",
    log: (existing?.log || []).concat(`${new Date().toISOString()} 计划 ${new Date(fireAt).toString()}`).slice(-40),
    createdAt: existing?.createdAt || new Date().toISOString(),
  };
  const jobs = readJobs();
  if (existing) jobs[jobs.findIndex((j) => j.id === id)] = job;
  else jobs.unshift(job);
  writeJobs(existing ? jobs : jobs.slice(0, 100));
  // Persist first: failed validation or writes must leave the old worker intact.
  const ac = aborts.get(job.id);
  aborts.delete(job.id);
  if (ac) ac.abort();
  arm(job);
  return job;
}

export function cancelJob(id) {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
  const ac = aborts.get(id);
  if (ac) ac.abort();
  const job = readJobs().find((j) => j.id === id);
  if (!job) throw new Error("没有这条计划");
  if (job.status === "done" || job.status === "failed" || job.status === "cancelled") return job;
  if (!ac) {
    updateJob(id, { status: "cancelled", finishedAt: new Date().toISOString() });
    logJob(id, "已取消");
  }
  return readJobs().find((j) => j.id === id);
}

function deleteJob(id) {
  const jobs = readJobs();
  if (!jobs.some((job) => job.id === id)) throw new Error("没有这条计划");
  // Persist before stopping work; revoke ownership before abort callbacks run.
  writeJobs(jobs.filter((job) => job.id !== id));
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
  const ac = aborts.get(id);
  aborts.delete(id);
  if (ac) ac.abort();
}

function restore() {
  for (const job of readJobs()) {
    if (job.status === "scheduled") arm(job);
    else if (job.status === "waiting-quota" || job.status === "running") {
      updateJob(job.id, {
        status: "failed",
        error: "插件宿主重启时这条计划还在执行，没有再次打开终端",
      });
    }
  }
}

function send(res, code, body, type = "application/json; charset=utf-8", extra = {}) {
  if (code === 204) {
    res.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
    res.end();
    return;
  }
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  res.writeHead(code, {
    "content-type": type,
    "content-length": buf.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extra,
  });
  res.end(buf);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > 64_000) {
        reject(new Error("请求过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("请求不是 JSON"));
      }
    });
    req.on("error", reject);
  });
}

const TOKEN = randomBytes(32).toString("hex");
const TOKEN_HEADER = "x-sr-token";

function allowed(req, port) {
  const host = String(req.headers.host || "");
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
  const origin = req.headers.origin;
  if (origin && origin !== "null" && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
    return false;
  }
  return true;
}

// After navigation the page is still sandbox="allow-scripts", so its origin is the
// literal "null". Module scripts and fetch fail closed without this header.
function corsHeaders(req, port) {
  const origin = req.headers.origin;
  const own = origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
  const allow = origin === "null" ? "null" : own ? origin : "";
  if (!allow) return {};
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-headers": "content-type, " + TOKEN_HEADER,
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    vary: "Origin",
  };
}

function tokenOK(req) {
  const got = Buffer.from(String(req.headers[TOKEN_HEADER] || ""));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

const FILES = {
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/schedule.mjs": ["../lib/schedule.mjs", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  "/action-delete.svg": ["icons/trash.svg", "image/svg+xml"],
  "/status-clock.svg": ["icons/clock.svg", "image/svg+xml"],
  "/status-done.svg": ["icons/circle-check.svg", "image/svg+xml"],
  "/status-cancelled.svg": ["icons/circle-x.svg", "image/svg+xml"],
  "/status-failed.svg": ["icons/triangle-alert.svg", "image/svg+xml"],
  "/session-origin.svg": ["icons/schedule-resume.svg", "image/svg+xml"],
};

// Resolves with the listener. EADDRINUSE keeps trying: a host swap can hold the port for minutes.
export async function bindWhenFree(listen, port) {
  let waits = 0;
  for (;;) {
    try {
      return await listen();
    } catch (error) {
      if (error?.code !== "EADDRINUSE") throw error;
      if (waits % 15 === 0) console.error(`[schedule-resume] ${port} 还被占着`);
      waits += 1;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

export function startServer({ port = PORT, restoreJobs = true } = {}) {
  let boundPort = port;
  const onRequest = async (req, res) => {
    let cors = {};
    try {
      if (!allowed(req, boundPort)) return send(res, 403, { error: "只接受本机页面" });
      const url = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
      cors = corsHeaders(req, boundPort);
      if (req.method === "OPTIONS") return send(res, 204, "", "text/plain; charset=utf-8", cors);
      if (req.method === "GET" && url.pathname === "/") {
        const html = fs.readFileSync(path.join(UI, "index.html"), "utf8").replaceAll("__SR_TOKEN_VALUE__", TOKEN);
        return send(res, 200, html, "text/html; charset=utf-8");
      }
      if (req.method === "GET" && FILES[url.pathname]) {
        const [name, type] = FILES[url.pathname];
        return send(res, 200, fs.readFileSync(path.join(UI, name)), type, cors);
      }
      if (req.method === "GET" && url.pathname.startsWith("/icons/")) {
        let name = "";
        try {
          name = path.basename(decodeURIComponent(url.pathname.slice("/icons/".length)));
        } catch {
          return send(res, 404, { error: "没有这个图标" }, "application/json; charset=utf-8", cors);
        }
        const file = resolveIcon(name);
        if (!file) return send(res, 404, { error: "没有这个图标" }, "application/json; charset=utf-8", cors);
        const type = file.endsWith(".png") ? "image/png" : "image/svg+xml";
        return send(res, 200, fs.readFileSync(file), type, cors);
      }
      if (url.pathname.startsWith("/api/") && !tokenOK(req)) {
        return send(res, 403, { error: "口令不对" }, "application/json; charset=utf-8", cors);
      }
      if (req.method === "GET" && url.pathname === "/api/sessions") {
        return send(res, 200, { sessions: listSessions(url.searchParams.get("limit"), true) }, "application/json; charset=utf-8", cors);
      }
      if (req.method === "GET" && url.pathname === "/api/quotas") {
        return send(res, 200, { quotas: listQuotas() }, "application/json; charset=utf-8", cors);
      }
      if (req.method === "GET" && url.pathname === "/api/agents") {
        return send(res, 200, { agents: listAgents() }, "application/json; charset=utf-8", cors);
      }
      if (req.method === "GET" && url.pathname === "/api/jobs") {
        return send(res, 200, { jobs: readJobs() }, "application/json; charset=utf-8", cors);
      }
      if (req.method === "POST" && url.pathname === "/api/preview") {
        const body = await readBody(req);
        const session = findSession(body.agent, body.id);
        const view = withPrompt(
          previewCommand(session, body.target || "", tokenize(body.args)),
          body.prompt,
          body.target || session.agent,
        );
        let fireAt = null;
        let fireError = "";
        try {
          fireAt = fireAtOf(body, matchingJob(body, body.jobId));
        } catch (err) {
          fireError = err.message || String(err);
        }
        return send(res, 200, { ...view, fireAt, fireError }, "application/json; charset=utf-8", cors);
      }
      if (req.method === "POST" && url.pathname === "/api/jobs") {
        return send(res, 200, { job: scheduleJob(await readBody(req)) }, "application/json; charset=utf-8", cors);
      }
      const edit = /^\/api\/jobs\/([^/]+)$/.exec(url.pathname);
      if (req.method === "POST" && edit) {
        return send(res, 200, { job: scheduleJob(await readBody(req), decodeURIComponent(edit[1])) }, "application/json; charset=utf-8", cors);
      }
      if (req.method === "DELETE" && edit) {
        deleteJob(decodeURIComponent(edit[1]));
        return send(res, 204, "", "text/plain; charset=utf-8", cors);
      }
      const cancel = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(url.pathname);
      if (req.method === "POST" && cancel) {
        return send(res, 200, { job: cancelJob(decodeURIComponent(cancel[1])) }, "application/json; charset=utf-8", cors);
      }
      send(res, 404, { error: "没有这个地址" }, "application/json; charset=utf-8", cors);
    } catch (err) {
      send(res, 400, { error: err.message || String(err) }, "application/json; charset=utf-8", cors);
    }
  };

  const listen = () =>
    new Promise((resolve, reject) => {
      const server = http.createServer(onRequest);
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr === "object") boundPort = addr.port;
        server.removeAllListeners("error");
        resolve(server);
      });
    });

  return bindWhenFree(listen, port).then((server) => {
    if (restoreJobs) restore();
    const bound = server.address();
    return { port: bound && typeof bound === "object" ? bound.port : port, server };
  });
}
