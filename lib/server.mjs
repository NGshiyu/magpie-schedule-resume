import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertQuotaId,
  delaySeconds,
  insertArgs,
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
    out.push({ id, label: bits.join(" · ") });
  }
  return out;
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

async function commandFor(job, session) {
  const tokens = job.args || [];
  if (!job.target || job.target === session.agent) {
    if (!session.resume) throw new Error("这条会话没有恢复命令");
    return insertArgs(session.resume, session.agent, tokens);
  }
  const carry = (session.carry || []).find((c) => c.agent === job.target);
  if (!carry) throw new Error("该智能体不在这条会话的 carry 列表里");
  if (carry.command) return insertArgs(carry.command, job.target, tokens);
  const made = await carryOver(session.agent, session.id, job.target);
  return insertArgs(made.command, job.target, tokens);
}

async function runJob(id) {
  timers.delete(id);
  const job = readJobs().find((j) => j.id === id);
  if (!job || job.status === "cancelled" || job.status === "done") return;
  const ac = new AbortController();
  aborts.set(id, ac);
  try {
    if (job.wait) {
      updateJob(id, { status: "waiting-quota" });
      logJob(id, `等待额度 ${job.wait}`);
      await waitQuota(job.wait, ac.signal);
    }
    if (ac.signal.aborted) throw Object.assign(new Error("已取消"), { code: "ABORT" });
    updateJob(id, { status: "running" });
    const session = findSession(job.agent, job.sessionId, true);
    const command = await commandFor({ ...job, ...readJobs().find((j) => j.id === id) }, session);
    logJob(id, command);
    const how = openCommand(command);
    updateJob(id, { status: "done", command, finishedAt: new Date().toISOString() });
    logJob(id, how);
  } catch (err) {
    if (err?.code === "ABORT" || ac.signal.aborted) {
      updateJob(id, { status: "cancelled", finishedAt: new Date().toISOString() });
      logJob(id, "已取消");
    } else {
      updateJob(id, { status: "failed", error: err.message, finishedAt: new Date().toISOString() });
      logJob(id, err.message);
    }
  } finally {
    aborts.delete(id);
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

export function scheduleJob(body) {
  const session = findSession(body.agent, body.id, true);
  const args = tokenize(body.args);
  const delay = delaySeconds(body.h, body.m, body.s);
  const fireAt = resolveFireAt(Date.now(), delay, body.at || "");
  let wait = "";
  if (body.wait) {
    wait = assertQuotaId(body.wait);
    if (!listQuotas().some((q) => q.id === wait)) throw new Error("额度目标不在 magpie quota 列表里");
  }
  const target = body.target ? String(body.target) : "";
  if (target && target !== session.agent) {
    if (!(session.carry || []).some((c) => c.agent === target)) {
      throw new Error("该智能体不在这条会话的 carry 列表里");
    }
  }
  const preview = previewCommand(session, target, args);
  const job = {
    id: crypto.randomUUID(),
    agent: session.agent,
    sessionId: session.id,
    title: String(session.title || "").slice(0, 180),
    cwd: session.cwd || "",
    target,
    args,
    wait,
    delay,
    at: body.at || "",
    fireAt,
    preview: preview.command,
    carry: preview.carry,
    note: preview.note || "",
    status: "scheduled",
    log: [],
    createdAt: new Date().toISOString(),
  };
  const jobs = readJobs();
  jobs.unshift(job);
  writeJobs(jobs.slice(0, 100));
  logJob(job.id, `计划 ${new Date(fireAt).toString()}`);
  arm(job);
  return readJobs().find((j) => j.id === job.id);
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

function send(res, code, body, type = "application/json; charset=utf-8") {
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  res.writeHead(code, {
    "content-type": type,
    "content-length": buf.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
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

function allowed(req, port) {
  const host = String(req.headers.host || "");
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false;
  const origin = req.headers.origin;
  if (origin && origin !== "null" && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
    return false;
  }
  return true;
}

const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
};

export function startServer({ port = PORT } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      if (!allowed(req, port)) return send(res, 403, { error: "只接受本机页面" });
      const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      if (req.method === "GET" && FILES[url.pathname]) {
        const [name, type] = FILES[url.pathname];
        return send(res, 200, fs.readFileSync(path.join(UI, name)), type);
      }
      if (req.method === "GET" && url.pathname === "/api/sessions") {
        return send(res, 200, { sessions: listSessions(url.searchParams.get("limit"), true) });
      }
      if (req.method === "GET" && url.pathname === "/api/quotas") {
        return send(res, 200, { quotas: listQuotas() });
      }
      if (req.method === "GET" && url.pathname === "/api/jobs") {
        return send(res, 200, { jobs: readJobs() });
      }
      if (req.method === "POST" && url.pathname === "/api/preview") {
        const body = await readBody(req);
        const session = findSession(body.agent, body.id);
        const view = previewCommand(session, body.target || "", tokenize(body.args));
        const fireAt = resolveFireAt(Date.now(), delaySeconds(body.h, body.m, body.s), body.at || "");
        return send(res, 200, { ...view, fireAt });
      }
      if (req.method === "POST" && url.pathname === "/api/jobs") {
        return send(res, 200, { job: scheduleJob(await readBody(req)) });
      }
      const cancel = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(url.pathname);
      if (req.method === "POST" && cancel) {
        return send(res, 200, { job: cancelJob(decodeURIComponent(cancel[1])) });
      }
      send(res, 404, { error: "没有这个地址" });
    } catch (err) {
      send(res, 400, { error: err.message || String(err) });
    }
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      restore();
      resolve({ port, server });
    });
  });
}
