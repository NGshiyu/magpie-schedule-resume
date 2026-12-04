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

function logText(value) {
  const text = String(value).replace(/((?:authorization|cookie)["']?\s*[:=]\s*)[^\n\r]+/gi, "$1[已隐藏]")
    .replace(/((?:token|api[_-]?key|password|secret)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s"',;}]+)/gi, "$1[已隐藏]")
    .replace(/(--(?:[\w-]*token|api-key|password|secret)["']?\s+)("(?:\\.|[^"\\])*"|'[^']*'|[^\s"']+)/gi, "$1[已隐藏]")
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [已隐藏]");
  return text.length > 6000 ? text.slice(0, 5994) + "…[截断]" : text;
}

function logEntry(line) {
  return `${new Date().toISOString()} ${logText(line)}`;
}

function logJob(id, line) {
  // Logging must never turn a successful launch into a retry or disrupt a quota worker.
  try {
    const jobs = readJobs();
    const i = jobs.findIndex((j) => j.id === id);
    if (i < 0) return;
    const log = (jobs[i].log || []).concat(logEntry(line)).slice(-200);
    jobs[i] = { ...jobs[i], log };
    writeJobs(jobs);
  } catch {
    console.error("[schedule-resume] 计划日志写入失败");
  }
}

function magpieJson(args, record = () => {}) {
  const command = ["magpie", ...args].map(shellQuote).join(" ");
  const started = Date.now();
  record(`CLI 开始：${command}`);
  let r;
  try {
    r = spawnSync("magpie", args, {
      env: { ...process.env, MAGPIE_SCHEDULE_RESUME_CLIENT: "1" },
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120_000,
    });
  } catch {
    record(`CLI 返回：${command}；耗时 ${Date.now() - started} ms；进程调用异常`);
    throw new Error(`magpie ${args[0]} 进程调用异常`);
  }
  // Raw output can include unrelated accounts or credentials; record metadata before parsing selected fields.
  record(`CLI 返回：${command}；耗时 ${Date.now() - started} ms；退出码 ${r.status ?? "无"}；信号 ${r.signal || "无"}；stdout ${Buffer.byteLength(r.stdout || "")} 字节；stderr ${Buffer.byteLength(r.stderr || "")} 字节${r.error ? `；进程错误 ${r.error.code || "未知"}` : ""}`);
  if (r.error || r.status !== 0) throw new Error(`magpie ${args[0]} 调用失败；退出码 ${r.status ?? "无"}；错误 ${r.error?.code || r.signal || "无"}`);
  try { return JSON.parse(r.stdout); }
  catch {
    record(`CLI 解析失败：${command}；返回不是合法 JSON`);
    throw new Error(`magpie ${args[0]} 返回不是合法 JSON`);
  }
}

export function listSessions(limit = 300, fresh = false, record) {
  const n = Math.min(1000, Math.max(1, Number(limit) || 300));
  if (!fresh && sessionCache.rows && Date.now() - sessionCache.at < 2000) {
    return sessionCache.rows.slice(0, n);
  }
  const data = magpieJson(["sessions", "--json", "--limit", "1000"], record);
  if (!Array.isArray(data)) {
    record?.("CLI 数据无效：magpie sessions --json 不是数组");
    throw new Error("magpie sessions --json 不是数组");
  }
  sessionCache = { at: Date.now(), rows: data };
  return data.slice(0, n);
}

function findSession(agent, id, fresh = false, record = () => {}) {
  const hit = listSessions(1000, fresh, record).find((s) => s.agent === agent && s.id === id);
  record(`会话匹配：${JSON.stringify(hit ? { agent: hit.agent, id: hit.id, cwd: hit.cwd, resume: typeof hit.resume === "string" ? logText(hit.resume) : undefined, carry: hit.carry?.map((c) => ({ agent: c.agent, command: typeof c.command === "string" ? logText(c.command) : undefined, convert: c.convert })) } : { agent, id, found: false })}`);
  if (!hit) throw new Error("会话不在 magpie sessions 列表里");
  return hit;
}

export function listQuotas(record, gates = []) {
  const rows = magpieJson(["quota", "--json"], record);
  if (!Array.isArray(rows)) {
    record?.("CLI 数据无效：magpie quota --json 不是数组");
    throw new Error("magpie quota --json 不是数组");
  }
  for (const gate of gates) {
    const row = rows.find((r) => quotaId(r) === gate.account);
    const window = Array.isArray(row?.windows) ? row.windows.find((w) => w && w.name === gate.window) : undefined;
    record?.(`额度返回：${JSON.stringify({ account: gate.account, user: row?.user || "", window: gate.window, remaining: Number.isFinite(window?.remaining) ? window.remaining : null, reset: typeof window?.resetsAt === "string" ? window.resetsAt : "", error: typeof row?.error === "string" ? logText(row.error) : "", found: !!row, windowFound: !!window, text: !!window?.text })}`);
  }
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

async function carryOver(agent, id, to, record = () => {}) {
  const key = webKey();
  const url = `http://127.0.0.1:${WEB_PORT}/api/sessions/carry`;
  const body = { Agent: agent, ID: id, To: to, Open: false };
  const started = Date.now();
  record(`HTTP 开始：POST ${url}；body ${JSON.stringify(body)}`);
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ["magpie_web_", WEB_PORT, "=", key].join("") },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    record(`HTTP 返回：POST ${url}；耗时 ${Date.now() - started} ms；状态 ${res.status}；body ${Buffer.byteLength(text)} 字节`);
    if (!res.ok) throw new Error(`carry HTTP ${res.status}`);
    let data;
    try { data = JSON.parse(text); }
    catch { throw new Error("carry 返回不是合法 JSON"); }
    if (typeof data?.command !== "string" || !data.command) throw new Error("carry 没有返回命令");
    record(`接管返回 command：${data.command}`);
    return data;
  } catch (error) {
    record(`接管失败；耗时 ${Date.now() - started} ms；${res ? error.message : "HTTP 请求未完成"}`);
    throw new Error(res ? error.message : "carry HTTP 请求未完成");
  }
}

async function openCommand(command, record = () => {}) {
  const started = Date.now();
  if (process.platform === "darwin") {
    const args = ["-e", terminalScript(command)];
    record(`终端调用：${["osascript", "-e", terminalScript(logText(command))].map(shellQuote).join(" ")}`);
    const r = spawnSync("osascript", args, { encoding: "utf8" });
    record(`终端返回：耗时 ${Date.now() - started} ms；退出码 ${r.status ?? "无"}；信号 ${r.signal || "无"}；错误 ${r.error?.code || "无"}；stderr ${Buffer.byteLength(r.stderr || "")} 字节`);
    if (r.error || r.status !== 0) throw new Error(`Terminal 没有打开；退出码 ${r.status ?? "无"}；错误 ${r.error?.code || "无"}`);
    return "已在 Terminal 打开";
  }
  record(`后台 shell 调用：${["sh", "-lc", logText(command)].map(shellQuote).join(" ")}`);
  const child = spawn("sh", ["-lc", command], { detached: true, stdio: "ignore" });
  await new Promise((resolve, reject) => {
    child.once("error", () => { record("后台 shell 启动失败"); reject(new Error("后台 shell 启动失败")); });
    child.once("spawn", resolve);
  });
  record(`后台 shell 已创建；耗时 ${Date.now() - started} ms；pid ${child.pid}`);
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

export async function waitGates(spec, signal, record = () => {}) {
  const deadline = Date.now() + 366 * 24 * 3600 * 1000;
  while (Date.now() < deadline) {
    if (signal.aborted) throw Object.assign(new Error("已取消"), { code: "ABORT" });
    let rows;
    try {
      rows = listQuotas(record, spec.gates);
    } catch {
      // Do not persist CLI stderr: it may contain credentials or environment values.
    }
    const open = rows ? gatesOpen(rows, spec) : false;
    const checks = spec.gates.map((g) => {
      const row = rows?.find((r) => r.id === g.account);
      const window = row?.windows?.find((w) => w.name === g.window);
      const reason = !rows ? "读取失败，不放行" : !row ? "账户缺失，不放行"
        : row.error ? "账户读取失败，不放行" : !window ? "窗口缺失，不放行"
        : !Number.isFinite(window.remaining) ? "无有效数值，不放行"
        : `剩余 ${window.remaining}，${window.remaining > 0 ? "满足 > 0" : "未满足 > 0"}`;
      return `${g.account} / ${g.window}：${reason}`;
    });
    const decision = `额度判断 ${spec.op === "or" ? "OR（任一）" : "AND（全部）"}：${checks.join("；")}；${open ? "条件满足，放行" : "继续等待，20 秒后重查"}`;
    record(decision);
    if (open) return;
    await sleep(20_000, signal);
  }
  throw new Error("等到 366 天，额度仍未恢复");
}

function waitQuota(target, signal, record = () => {}) {
  const started = Date.now();
  record(`CLI 开始：${["magpie", "quota", "wait", target, "--quiet"].map(shellQuote).join(" ")}`);
  return new Promise((resolve, reject) => {
    const child = spawn("magpie", ["quota", "wait", target, "--quiet"], {
      env: { ...process.env, MAGPIE_SCHEDULE_RESUME_CLIENT: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderrBytes = 0;
    let stdoutBytes = 0;
    child.stderr.on("data", (d) => { stderrBytes += d.length; });
    child.stdout?.on("data", (d) => { stdoutBytes += d.length; });
    const stop = () => child.kill("SIGTERM");
    signal.addEventListener("abort", stop);
    child.on("error", (e) => {
      signal.removeEventListener("abort", stop);
      record(`CLI 启动失败：magpie quota wait；耗时 ${Date.now() - started} ms；错误 ${e.code || "未知"}`);
      reject(new Error(`quota wait 启动失败：${e.code || "未知"}`));
    });
    child.on("exit", (code, exitSignal) => {
      record(`CLI 返回：magpie quota wait；耗时 ${Date.now() - started} ms；退出码 ${code ?? "无"}；信号 ${exitSignal || "无"}；stdout ${stdoutBytes} 字节；stderr ${stderrBytes} 字节`);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) reject(Object.assign(new Error("已取消"), { code: "ABORT" }));
      else if (code === 0) resolve();
      else reject(new Error(`quota wait 退出 ${code}`));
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
  const record = (line) => { if (aborts.get(id) === ac) logJob(id, line); };
  try {
    logJob(id, job.timing === null ? "未设定时，开始检查额度" : "定时条件已满足，开始执行计划");
    if (job.wait && typeof job.wait === "object") {
      updateJob(id, { status: "waiting-quota" });
      await waitGates(job.wait, ac.signal, record);
    } else if (job.wait) {
      updateJob(id, { status: "waiting-quota" });
      logJob(id, `旧版额度等待：${job.wait}；由 magpie quota wait 判断恢复`);
      await waitQuota(job.wait, ac.signal, record);
      if (!ac.signal.aborted && aborts.get(id) === ac) logJob(id, "旧版额度等待成功退出（退出码 0），放行");
    }
    if (ac.signal.aborted) throw Object.assign(new Error("已取消"), { code: "ABORT" });
    updateJob(id, { status: "running" });
    logJob(id, "重新读取来源会话，准备恢复命令");
    const session = findSession(job.agent, job.sessionId, true, record);
    logJob(id, job.target && job.target !== session.agent
      ? `准备接管：${session.agent} → ${job.target}，检查接管命令或请求会话转换`
      : `准备恢复原会话：${session.agent}`);
    const command = await commandFor(job, session, (agent, sessionId, to) => carryOver(agent, sessionId, to, record));
    if (ac.signal.aborted) throw Object.assign(new Error("已取消"), { code: "ABORT" });
    if (aborts.get(id) !== ac) return;
    record(`准备启动命令：${command}`);
    const how = await openCommand(command, record);
    if (aborts.get(id) !== ac) return;
    if (ac.signal.aborted) throw Object.assign(new Error("已取消"), { code: "ABORT" });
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
      logJob(id, `执行失败：${err.message}`);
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

function waitOf(body, record) {
  if (!body.waitOn && !body.wait) return null;
  if (!body.waitOn) throw new Error("等待额度须勾选窗口，不能只指定旧版额度目标");
  if (!Array.isArray(body.gates) || !body.gates.length) throw new Error("勾了等待额度，但没有选窗口");
  return parseGates(body, listQuotas(record, body.gates));
}

export function scheduleJob(body, id, activation) {
  if (body.requestId != null && (typeof body.requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(body.requestId))) throw new Error("保存请求标识无效");
  const repeated = body.requestId && readJobs().find((job) => job.requestId === body.requestId);
  if (repeated && !activation) {
    if (repeated.agent !== body.agent || repeated.sessionId !== body.id || (id && repeated.id !== id)) throw new Error("保存请求不匹配");
    return repeated;
  }
  const existing = matchingJob(body, id);
  if (existing && !["pending-activation", "scheduled", "waiting-quota"].includes(existing.status)) throw new Error("仅待执行或等待额度的计划可编辑");
  const deferred = body.deferValidation === true && !activation;
  if (typeof body.agent !== "string" || !body.agent || typeof body.id !== "string" || !body.id) throw new Error("来源会话无效");
  const validationLog = [];
  const record = (line) => {
    validationLog.push(logEntry(`保存校验：${line}`));
    if (activation) logJob(id, `保存校验：${line}`);
  };
  // New pages persist first; older clients may still request validation during save.
  const session = deferred
    ? sessionCache.rows?.find((s) => s.agent === body.agent && s.id === body.id) || { agent: body.agent, id: body.id }
    : findSession(body.agent, body.id, true, record);
  const target = body.target ? String(body.target) : "";
  const carry = (session.carry || []).find((c) => c.agent === target);
  const knownCommand = !target || target === session.agent ? session.resume : carry?.command;
  const args = deferred ? tokenize(body.args) : checkedArgs(tokenize(body.args), session, target, knownCommand);
  const fireAt = fireAtOf(body, existing);
  const timing = timingOf(body, existing);
  // Deferred saves check gate shape; activation checks live account/window membership.
  const wait = deferred && body.waitOn
    ? parseGates(body, (Array.isArray(body.gates) ? body.gates : []).map((g) => ({
      id: g?.account,
      windows: body.gates.filter((other) => other?.account === g?.account).map((other) => ({ name: other?.window })),
    })))
    : waitOf(body, record);
  if (timing === null && !wait) throw new Error("定时与额度至少选一项");
  if (!deferred && target && target !== session.agent) {
    if (!(session.carry || []).some((c) => c.agent === target)) {
      throw new Error("该智能体不在这条会话的 carry 列表里");
    }
  }
  const preview = withPrompt(deferred ? { command: "" } : previewCommand(session, target, args), body.prompt, target || session.agent);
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
    activation: activation || crypto.randomUUID(),
    input: deferred ? { ...body, deferValidation: false, keepTime: true } : undefined,
    log: (existing?.log || []).concat(validationLog, logEntry(`${existing ? "修改" : "保存"}计划，等待启用；${timing === null ? "不设定时" : `定时 ${new Date(fireAt).toISOString()}`}；${wait ? `额度 ${wait.op === "or" ? "OR（任一）" : "AND（全部）"}：${wait.gates.map((g) => `${g.account} / ${g.window}`).join("；")}` : "不等待额度"}`)).slice(-200),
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
  if (job.input) {
    try { scheduleJob(job.input, id, activation); }
    catch (error) {
      updateJob(id, { status: "failed", error: error.message, finishedAt: new Date().toISOString() });
      logJob(id, `校验失败：${error.message}`);
      return readJobs().find((j) => j.id === id);
    }
  }
  const active = updateJob(id, { status: "scheduled" });
  arm(active);
  logJob(id, `已激活；${active.fireAt > Date.now() ? `等待定时 ${new Date(active.fireAt).toISOString()}` : "开始时间已到，准备调度"}`);
  return readJobs().find((j) => j.id === id);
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

export function cleanLogs(now = Date.now()) {
  const jobs = readJobs();
  let changed = false;
  for (const job of jobs) {
    if (!["done", "failed", "cancelled"].includes(job.status)) continue;
    let finished = Date.parse(job.finishedAt);
    if (!Number.isFinite(finished)) {
      const dates = (Array.isArray(job.log) ? job.log : []).map((line) => Date.parse(String(line).split(" ")[0])).filter(Number.isFinite);
      // Without a dated log, retain old history for a full day after first observation.
      finished = dates.length ? Math.max(...dates) : now;
      job.finishedAt = new Date(finished).toISOString();
      changed = true;
    }
    if (now - finished >= 86_400_000 && Array.isArray(job.log) && job.log.length) {
      job.log = [];
      changed = true;
    }
  }
  if (changed) writeJobs(jobs);
}

function restore() {
  for (const job of readJobs()) {
    if (job.status === "scheduled") {
      logJob(job.id, `宿主重启，恢复定时等待：${new Date(job.fireAt ?? Date.now()).toString()}`);
      arm(job);
    } else if (job.status === "waiting-quota") {
      updateJob(job.id, { status: "scheduled" });
      logJob(job.id, "宿主重启，恢复额度等待，重新检查条件");
      arm(job);
    } else if (job.status === "running") {
      updateJob(job.id, {
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: "插件宿主重启时这条计划还在执行，没有再次打开终端",
      });
      logJob(job.id, "宿主重启时正在启动，结果不确定；标记失败，不重复启动");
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
    const cleanup = () => {
      try { cleanLogs(); }
      catch { console.error("[schedule-resume] 过期日志清理失败，将重试"); }
    };
    const cleanupTimer = setInterval(cleanup, 60_000);
    cleanupTimer.unref();
    server.once("close", () => {
      clearInterval(cleanupTimer);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      const workers = [...aborts.values()];
      aborts.clear();
      for (const worker of workers) worker.abort();
      owner.close();
    });
    if (restoreJobs) restore();
    cleanup();
    const bound = server.address();
    return { port: bound && typeof bound === "object" ? bound.port : port, server };
  } catch (error) {
    if (server) server.close();
    else owner.close();
    throw error;
  }
}
