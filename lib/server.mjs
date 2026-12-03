import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendPrompt,
  assertFireAt,
  clockMillis,
  delaySeconds,
  gatesOpen,
  insertArgs,
  normalizePrompt,
  parseGates,
  previewCommand,
  quotaId,
  resolveFireAt,
  shellQuote,
  terminalScript,
  tokenize,
} from "./schedule.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UI = path.join(ROOT, "ui");
const PORT = 3488;
const WEB_PORT = Number(process.env.MAGPIE_PAGE_PORT || 3430);
const DATA = path.join(os.homedir(), ".config", "magpie", "schedule-resume");
const JOBS = path.join(DATA, "jobs.json");

// A kernel-owned port guards the data directory across hosts and UI ports, even during synchronous CLI calls.
// Hash collisions fail closed; no host may restore or serve jobs without the guard.
const OWNER_PORT = 40000 + createHash("sha256").update(DATA).digest().readUInt16BE(0) % 20000;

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
    env: { ...process.env, MAGPIE_SCHEDULE_RESUME_CLIENT: "1" },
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
    const error = typeof row.error === "string" ? row.error : "";
    if (error) bits.push(`额度读取失败：${error}`);
    const windows = Array.isArray(row.windows)
      ? row.windows
          .filter((w) => w && typeof w.name === "string" && w.name && w.name.length <= 80 && !/[\n\r]/.test(w.name))
          .map((w) => ({
            name: w.name,
            remaining: !error && !w.text && Number.isFinite(w.remaining) ? w.remaining : null,
            resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : "",
            aside: !!w.aside,
          }))
      : [];
    if (!windows.length && !error) bits.push("无额度窗口");
    out.push({ id, label: bits.join(" · "), windows, error });
  }
  return out;
}

const AGENTS_FILE = path.join(os.homedir(), ".cache", "magpie", "agents-state.json");
function iconFilename(icon) {
  if (typeof icon !== "string" || icon === "generic") return "";
  return /^(?:file:)?[\w-]+(?:\.(?:svg|png))?$/.test(icon) ? icon : "";
}

async function resolveIcon(name) {
  if (!iconFilename(name)) return null;
  const custom = name.startsWith("file:");
  const base = custom ? name.slice(5) : name;
  const names = base.includes(".") ? [base] : [`${base}.svg`, `${base}.png`];
  // Host assets include brands absent from other plugins' install caches.
  for (const filename of names) {
    const route = custom ? "/api/icons/" : "/icons/";
    const response = await fetch(`http://127.0.0.1:${WEB_PORT}${route}${filename}`, {
      headers: { cookie: `magpie_web_${WEB_PORT}=${webKey()}` },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 404) { await response.body?.cancel(); continue; }
    const type = response.headers.get("content-type")?.split(";")[0];
    if (!response.ok || !["image/svg+xml", "image/png"].includes(type)) {
      await response.body?.cancel();
      throw new Error("宿主图标读取失败");
    }
    return { body: Buffer.from(await response.arrayBuffer()), type };
  }
  return null;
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
      env: { ...process.env, MAGPIE_SCHEDULE_RESUME_CLIENT: "1" },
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

// Only diagnose the reported config-shaped directory when its base is known.
// An existing directory, even one containing '=', remains a valid -C value.
function checkedArgs(tokens, session, target, command) {
  const cwd = session.cwd && command?.startsWith(`cd ${shellQuote(session.cwd)} && `) ? session.cwd : "";
  if ((target || session.agent) !== "codex" || !cwd) return tokens;
  for (let i = 0; i < tokens.length; i++) {
    const flag = tokens[i];
    if (flag === "--") break;
    if (flag === "-c" || flag === "--config") { i++; continue; }
    const dir = flag === "-C" || flag === "--cd" ? tokens[++i]
      : flag.startsWith("--cd=") ? flag.slice(5)
      : flag.startsWith("-C") ? flag.slice(2).replace(/^=/, "") : "";
    if (!/^model(?:L|_)reasoning_effort=[\w.-]+$/.test(dir || "")) continue;
    try {
      if (fs.statSync(path.resolve(cwd, dir)).isDirectory()) continue;
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
    }
    throw new Error(`Codex -C / --cd 指定目录，但 ${dir} 不是 ${cwd} 下的有效目录。若要设置推理强度，请填写 -c model_reasoning_effort=low（小写 c；键名用下划线，不是字母 L）；若要切换目录，请填写有效目录路径。`);
  }
  return tokens;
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
  checkedArgs(tokens, session, job.target, line);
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
    updateJob(id, { status: "done", error: "", command, finishedAt: new Date().toISOString() });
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

function waitOf(body) {
  if (!body.waitOn && !body.wait) return null;
  if (!body.waitOn) throw new Error("等待额度须勾选窗口，不能只指定旧版额度目标");
  if (!Array.isArray(body.gates) || !body.gates.length) throw new Error("勾了等待额度，但没有选窗口");
  return parseGates(body, listQuotas());
}

export function scheduleJob(body, id) {
  if (body.requestId != null && (typeof body.requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(body.requestId))) throw new Error("保存请求标识无效");
  const repeated = body.requestId && readJobs().find((job) => job.requestId === body.requestId);
  if (repeated) {
    if (repeated.agent !== body.agent || repeated.sessionId !== body.id || (id && repeated.id !== id)) throw new Error("保存请求不匹配");
    return repeated;
  }
  const existing = matchingJob(body, id);
  if (existing && !["pending-activation", "scheduled", "waiting-quota"].includes(existing.status)) throw new Error("仅待执行或等待额度的计划可编辑");
  const session = findSession(body.agent, body.id, true);
  const target = body.target ? String(body.target) : "";
  const carry = (session.carry || []).find((c) => c.agent === target);
  const knownCommand = !target || target === session.agent ? session.resume : carry?.command;
  const args = checkedArgs(tokenize(body.args), session, target, knownCommand);
  const fireAt = fireAtOf(body, existing);
  const timing = timingOf(body, existing);
  const wait = waitOf(body);
  if (timing === null && !wait) throw new Error("定时与额度至少选一项");
  if (target && target !== session.agent) {
    if (!(session.carry || []).some((c) => c.agent === target)) {
      throw new Error("该智能体不在这条会话的 carry 列表里");
    }
  }
  const preview = withPrompt(previewCommand(session, target, args), body.prompt, target || session.agent);
  const job = {
    id: existing?.id || crypto.randomUUID(),
    requestId: body.requestId,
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
    status: "pending-activation",
    activation: crypto.randomUUID(),
    log: (existing?.log || []).concat(`${new Date().toISOString()} 计划 ${new Date(fireAt).toString()}`).slice(-40),
    createdAt: existing?.createdAt || new Date().toISOString(),
  };
  const jobs = readJobs();
  if (existing) jobs.splice(jobs.findIndex((j) => j.id === id), 1);
  jobs.unshift(job);
  writeJobs(existing ? jobs : jobs.slice(0, 100));
  // Persist first: failed validation or writes must leave the old worker intact.
  const ac = aborts.get(job.id);
  aborts.delete(job.id);
  if (ac) ac.abort();
  clearTimeout(timers.get(job.id));
  timers.delete(job.id);
  return job;
}

function activateJob(id, activation) {
  const job = readJobs().find((j) => j.id === id);
  if (!job) throw new Error("没有这条计划");
  if (!activation || activation !== job.activation) throw new Error("计划已更改，请刷新后启用");
  if (["cancelled", "failed"].includes(job.status)) throw new Error("计划已停止，不能启用");
  // A repeated acknowledgement must never rearm an already dispatched job.
  if (job.status !== "pending-activation") return job;
  const active = updateJob(id, { status: "scheduled" });
  arm(active);
  return active;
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
    else if (job.status === "waiting-quota") {
      updateJob(job.id, { status: "scheduled" });
      arm(job);
    } else if (job.status === "running") {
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

export async function startServer({ port = PORT, restoreJobs = true } = {}) {
  const owner = await bindWhenFree(() => new Promise((resolve, reject) => {
    const guard = net.createServer((socket) => socket.destroy());
    guard.once("error", reject);
    guard.listen(OWNER_PORT, "127.0.0.1", () => resolve(guard));
  }), OWNER_PORT);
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
          name = decodeURIComponent(url.pathname.slice("/icons/".length));
        } catch {
          return send(res, 404, { error: "没有这个图标" }, "application/json; charset=utf-8", cors);
        }
        const icon = await resolveIcon(name);
        if (!icon) return send(res, 404, { error: "没有这个图标" }, "application/json; charset=utf-8", cors);
        return send(res, 200, icon.body, icon.type, cors);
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
        const target = body.target || "";
        const tokens = tokenize(body.args);
        const preview = previewCommand(session, target, tokens);
        checkedArgs(tokens, session, target, preview.carry ? "" : preview.command);
        const view = withPrompt(
          preview,
          body.prompt,
          target || session.agent,
        );
        let fireAt = null;
        let fireError = "";
        try {
          fireAt = fireAtOf(body, matchingJob(body, body.jobId));
        } catch (err) {
          fireError = err.message || String(err);
        }
        const wait = waitOf(body);
        return send(res, 200, { ...view, fireAt, fireError, wait, agent: session.agent, sessionId: session.id, target: body.target || session.agent }, "application/json; charset=utf-8", cors);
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
      const activate = /^\/api\/jobs\/([^/]+)\/activate$/.exec(url.pathname);
      if (req.method === "POST" && activate) {
        const body = await readBody(req);
        return send(res, 200, { job: activateJob(decodeURIComponent(activate[1]), body.activation) }, "application/json; charset=utf-8", cors);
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

  let server;
  try {
    server = await bindWhenFree(listen, port);
    server.once("close", () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      const workers = [...aborts.values()];
      aborts.clear();
      for (const worker of workers) worker.abort();
      owner.close();
    });
    if (restoreJobs) restore();
    const bound = server.address();
    return { port: bound && typeof bound === "object" ? bound.port : port, server };
  } catch (error) {
    if (server) server.close();
    else owner.close();
    throw error;
  }
}
