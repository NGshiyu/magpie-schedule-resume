// Time gate, argv insert, and the shell line magpie would resume with.
// Agent shapes follow internal/sessions resumeCommand (claude --resume,
// codex resume, opencode/pi/kimi/step --session, agy --conversation, …).

const TOKEN = /^[\w@./:=+,._~%-]+$/u;
const SESSION_ID = /^[0-9A-Za-z_.:-]+$/;

// after: flags sit after this word (codex resume -c … <id>).
// before: flags sit before this flag (claude <flags> --resume <id>).
const SPOT = {
  claude: { bin: "claude", before: "--resume" },
  codex: { bin: "codex", after: "resume" },
  opencode: { bin: "opencode", before: "--session" },
  pi: { bin: "pi", before: "--session" },
  stepcode: { bin: "step", before: "--session" },
  cline: { bin: "cline", before: "--id" },
  qoder: { bin: "qodercli", before: "--resume" },
  "qoder-cn": { bin: "qoderclicn", before: "--resume" },
  grok: { bin: "grok", before: "--resume" },
  codebuddy: { bin: "codebuddy", before: "--resume" },
  omp: { bin: "omp", before: "--resume" },
  droid: { bin: "droid", before: "--resume" },
  kimi: { bin: "kimi", before: "--session" },
  agy: { bin: "agy", before: "--conversation" },
  cursor: { bin: "cursor-agent", before: "--resume" },
};

export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// shortcut: 按空白拆词，词内不能有空格；要带空格的值时再做引号解析。
export function tokenize(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return [];
  if (/[\n\r;&|`$<>\\]/.test(s)) {
    throw new Error("参数里不能有换行或 ; & | ` $ < > \\");
  }
  const parts = s.split(/\s+/).filter(Boolean);
  for (const p of parts) {
    if (!TOKEN.test(p)) throw new Error(`参数只接受标志和普通值：${p}`);
  }
  return parts;
}

export function delaySeconds(h, m, s) {
  const nums = [h, m, s].map((n) => {
    const v = n == null || n === "" ? 0 : Number(n);
    if (!Number.isInteger(v) || v < 0 || v > 100000) {
      throw new Error("时、分、秒须为 0 到 100000 的整数");
    }
    return v;
  });
  const total = nums[0] * 3600 + nums[1] * 60 + nums[2];
  if (total > 366 * 24 * 3600) throw new Error("倒计时最长 366 天");
  return total;
}

// 12-hour wall clock. 12 AM is 00:00, 12 PM is 12:00.
export function hour24(hour, ap) {
  const raw = String(hour ?? "").trim();
  if (!/^\d{1,2}$/.test(raw)) throw new Error("时须为 1 到 12");
  const h = Number(raw);
  if (h < 1 || h > 12) throw new Error("时须为 1 到 12");
  const half = String(ap ?? "").trim().toLowerCase();
  if (half !== "am" && half !== "pm") throw new Error("须选 AM 或 PM");
  if (h === 12) return half === "am" ? 0 : 12;
  return half === "pm" ? h + 12 : h;
}

// Local date plus a 12-hour clock. Rejects dates that roll over, like Feb 31.
export function clockMillis(date, hour, minute, ap) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date ?? "").trim());
  if (!m) throw new Error("请选日期");
  const rawMin = String(minute ?? "").trim();
  const minText = rawMin === "" ? "0" : rawMin;
  if (!/^\d{1,2}$/.test(minText)) throw new Error("分须为 0 到 59");
  const min = Number(minText);
  if (min > 59) throw new Error("分须为 0 到 59");
  const y = +m[1];
  const mo = +m[2];
  const d = +m[3];
  const t = new Date(y, mo - 1, d, hour24(hour, ap), min, 0, 0).getTime();
  if (Number.isNaN(t)) throw new Error("指定时间无效");
  const check = new Date(t);
  if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d) {
    throw new Error("指定时间无效");
  }
  return t;
}

// Local wall time from <input type="datetime-local">: YYYY-MM-DDTHH:mm
export function parseLocal(at) {
  if (at == null || at === "") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(at));
  if (!m) throw new Error("指定时间格式应为 YYYY-MM-DDTHH:mm");
  const t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], 0, 0).getTime();
  if (Number.isNaN(t)) throw new Error("指定时间无效");
  return t;
}

// Both set: the later one. Either set: that one. Neither: now.
export function resolveFireAt(now, delaySec, at) {
  const clock = parseLocal(at);
  let t = null;
  if (delaySec > 0) t = now + delaySec * 1000;
  if (clock != null) {
    if (clock <= now) throw new Error("指定时间已过");
    t = t == null ? clock : Math.max(t, clock);
  }
  return t ?? now;
}

function findWord(line, word, from = 0) {
  const re = new RegExp(`(?:^|[\\s;&])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[\\s;&])`, "g");
  re.lastIndex = from;
  const m = re.exec(line);
  if (!m) return -1;
  return m.index + m[0].length - word.length;
}

export function insertArgs(line, agent, tokens) {
  if (!tokens.length) return line;
  if (/[\n\r]/.test(line)) throw new Error("恢复命令含换行，已拒绝");
  const quoted = tokens.map(shellQuote).join(" ");
  const spot = SPOT[agent];
  if (!spot) return `${line} ${quoted}`;
  const binAt = findWord(line, spot.bin);
  if (binAt < 0) return `${line} ${quoted}`;
  if (spot.after) {
    const wordAt = findWord(line, spot.after, binAt + spot.bin.length);
    if (wordAt >= 0) {
      const pos = wordAt + spot.after.length;
      return `${line.slice(0, pos)} ${quoted}${line.slice(pos)}`;
    }
  }
  if (spot.before) {
    const flagAt = line.indexOf(spot.before, binAt);
    if (flagAt > binAt) return `${line.slice(0, flagAt)}${quoted} ${line.slice(flagAt)}`;
  }
  const end = binAt + spot.bin.length;
  return `${line.slice(0, end)} ${quoted}${line.slice(end)}`;
}

export function agentRun(agent, id, tokens = []) {
  if (!SESSION_ID.test(id) && id !== "<新会话>") return null;
  const extra = tokens.length ? ` ${tokens.map(shellQuote).join(" ")}` : "";
  switch (agent) {
    case "claude": return `claude${extra} --resume ${id}`;
    case "codex": return `codex resume${extra} ${id}`;
    case "opencode": return `opencode${extra} --session ${id}`;
    case "pi": return `pi${extra} --session ${id}`;
    case "stepcode": return `step${extra} --session ${id}`;
    case "cline": return `cline${extra} --id ${id}`;
    case "qoder": return `qodercli${extra} --resume ${id}`;
    case "qoder-cn": return `qoderclicn${extra} --resume ${id}`;
    case "grok": return `grok${extra} --resume ${id}`;
    case "codebuddy": return `codebuddy${extra} --resume ${id}`;
    case "omp": return `omp${extra} --resume ${id}`;
    case "droid": return `droid${extra} --resume ${id}`;
    case "kimi": return `kimi${extra} --session ${id}`;
    case "agy": return `agy${extra} --conversation ${id}`;
    case "cursor": return `cursor-agent${extra} --resume ${id}`;
    default: return null;
  }
}

export function inFolder(cwd, run) {
  if (!cwd) return run;
  return `cd ${shellQuote(cwd)} && ${run}`;
}

// Preview. convert targets have no command until carry runs.
export function previewCommand(session, target, tokens) {
  const to = target || session.agent;
  if (!target || target === session.agent) {
    if (!session.resume) throw new Error("这条会话没有恢复命令");
    return { command: insertArgs(session.resume, session.agent, tokens), carry: false };
  }
  const carry = (session.carry || []).find((c) => c.agent === target);
  if (!carry) throw new Error("该智能体不在这条会话的 carry 列表里");
  if (carry.command) {
    return { command: insertArgs(carry.command, target, tokens), carry: false };
  }
  const run = agentRun(target, "<新会话>", tokens);
  return {
    command: run ? inFolder(session.cwd, run) : "",
    carry: true,
    note: run
      ? "到点后先让 magpie 把会话转成新会话，再把参数放进它返回的命令。<新会话> 会换成新 id。"
      : "到点后先让 magpie 转换会话，命令以它返回的那行为准，参数附在末尾。",
  };
}

export function terminalScript(command) {
  if (/[\n\r]/.test(command)) throw new Error("命令含换行，已拒绝");
  const escaped = command.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `tell application "Terminal" to do script "${escaped}"`;
}

export function quotaId(row) {
  if (!row?.provider) return "";
  return row.user ? `${row.provider}/${row.user}` : row.provider;
}

export function assertQuotaId(id) {
  if (!/^[\w.@+/-]+$/.test(id)) throw new Error("额度目标无效");
  return id;
}

const MAX_AHEAD = 366 * 24 * 3600 * 1000;

// One instant. The page converts a countdown into this before sending.
export function assertFireAt(now, fireAt) {
  const t = Number(fireAt);
  if (!Number.isFinite(t)) throw new Error("开始时间无效");
  if (t < now - 2000) throw new Error("开始时间已过");
  if (t - now > MAX_AHEAD) throw new Error("开始时间最远 366 天");
  return t;
}

export function normalizePrompt(prompt) {
  const p = String(prompt ?? "").trim();
  if (!p) return "";
  if (/[\0\n\r]/.test(p)) throw new Error("问题不能换行");
  if (p.length > 4000) throw new Error("问题最长 4000 字");
  return p;
}

// First user message. claude, codex, grok, pi and omp take it as a trailing
// positional. opencode and agy only read their own flag.
const PROMPT_FLAG = {
  opencode: "--prompt",
  agy: "--prompt-interactive",
};

export function appendPrompt(command, prompt, agent) {
  const p = normalizePrompt(prompt);
  if (!p) return command;
  const quoted = shellQuote(p);
  const flag = PROMPT_FLAG[agent];
  return flag ? `${command} ${flag} ${quoted}` : `${command} ${quoted}`;
}

export function parseGates(raw, known) {
  if (!raw?.waitOn) return null;
  const op = raw.op === "or" ? "or" : "and";
  if (!Array.isArray(raw.gates) || !raw.gates.length) throw new Error("勾了等待额度，但没有选窗口");
  if (raw.gates.length > 40) throw new Error("额度条件最多 40 个");
  const gates = raw.gates.map((g) => {
    const account = String(g?.account || "");
    const window = String(g?.window || "");
    if (!/^[\w.@+/-]+$/.test(account)) throw new Error("额度目标无效");
    if (!window || window.length > 80 || /[\n\r]/.test(window)) throw new Error("额度窗口无效");
    const row = known.find((q) => q.id === account);
    if (!row?.windows?.some((w) => w.name === window)) throw new Error("额度窗口不在列表里");
    return { account, window };
  });
  return { op, gates };
}

// shortcut: 剩余按百分数，大于 0 算恢复。没有数字就当没恢复。升级：resetsAt 已过也算恢复。
export function gatesOpen(rows, spec) {
  const checks = spec.gates.map((g) => {
    const row = rows.find((r) => r.id === g.account);
    const w = row?.windows?.find((x) => x.name === g.window);
    return typeof w?.remaining === "number" && w.remaining > 0;
  });
  if (!checks.length) return false;
  return spec.op === "or" ? checks.some(Boolean) : checks.every(Boolean);
}
