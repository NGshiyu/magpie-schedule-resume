const $ = (id) => document.getElementById(id);
const state = {
  sessions: [],
  quotas: [],
  jobs: [],
  agents: [],
  picked: null,
  agent: "",
  quotaError: "",
  page: 1,
};

const params = new URLSearchParams(location.search);
if (params.get("theme") === "dark" || params.get("theme") === "light") {
  document.documentElement.dataset.theme = params.get("theme");
}

async function api(path, opts) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      "content-type": "application/json",
      "x-sr-token": globalThis.__SR_TOKEN || "",
      ...(opts?.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  // 口令在进程启动时签发。开着的旧页面拿不到新口令，只重载一次。
  const here = new URL(location.href);
  if (res.status === 403 && body.error === "口令不对" && here.searchParams.get("sr") !== "1") {
    here.searchParams.set("sr", "1");
    location.replace(here);
    return new Promise(() => {});
  }
  throw new Error(body.error || `HTTP ${res.status}`);
}

function catalog(id) {
  return state.agents.find((a) => a.id === id);
}

function official(id) {
  return catalog(id)?.name || id || "未知";
}

function letter(id, large) {
  const s = document.createElement("span");
  s.className = large ? "letter lg" : "letter";
  s.textContent = official(id).slice(0, 1);
  return s;
}

function iconEl(id, large) {
  const file = catalog(id)?.icon;
  if (!file) return letter(id, large);
  const img = document.createElement("img");
  if (large) img.className = "lg";
  img.src = `/icons/${encodeURIComponent(file)}`;
  img.alt = "";
  img.width = large ? 28 : 20;
  img.height = large ? 28 : 20;
  img.addEventListener("error", () => img.replaceWith(letter(id, large)));
  return img;
}

function counts() {
  const m = new Map();
  for (const s of state.sessions) {
    const key = s.agent || "unknown";
    m.set(key, (m.get(key) || 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function renderAgentButton() {
  const body = $("agent-btn-body");
  body.replaceChildren();
  if (!state.agent) {
    body.textContent = "没有会话";
    return;
  }
  const name = document.createElement("span");
  name.className = "agent-name";
  name.textContent = official(state.agent);
  body.append(iconEl(state.agent, false), name);
}

function closeMenu() {
  $("agent-list").hidden = true;
  $("agent-btn").setAttribute("aria-expanded", "false");
}

function openMenu() {
  $("agent-list").hidden = false;
  $("agent-btn").setAttribute("aria-expanded", "true");
  const menu = $("agent-list");
  const current = menu.querySelector('[aria-selected="true"]') || menu.querySelector("[role=option]");
  current?.focus();
}

function renderAgentMenu() {
  const menu = $("agent-list");
  menu.replaceChildren();
  for (const [id, n] of counts()) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", id === state.agent ? "true" : "false");
    const name = document.createElement("span");
    name.textContent = official(id);
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = String(n);
    btn.append(iconEl(id, false), name, count);
    btn.addEventListener("click", () => selectAgent(id));
    btn.addEventListener("keydown", (ev) => {
      const items = [...menu.querySelectorAll("[role=option]")];
      const i = items.indexOf(btn);
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        items[Math.min(i + 1, items.length - 1)]?.focus();
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        items[Math.max(i - 1, 0)]?.focus();
      } else if (ev.key === "Home") {
        ev.preventDefault();
        items[0]?.focus();
      } else if (ev.key === "End") {
        ev.preventDefault();
        items.at(-1)?.focus();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        closeMenu();
        $("agent-btn").focus();
      }
    });
    menu.append(btn);
  }
}

function selectAgent(id) {
  state.agent = id;
  state.page = 1;
  if (state.picked && state.picked.agent !== id) {
    state.picked = null;
    $("form").hidden = true;
    $("empty").hidden = false;
  }
  closeMenu();
  renderAgentButton();
  renderAgentMenu();
  renderSessions();
}

function pageSize() {
  const n = Number($("page-size").value);
  return n === 20 || n === 50 ? n : 10;
}

function renderSessions() {
  const q = $("q").value.trim().toLowerCase();
  const box = $("sessions");
  box.replaceChildren();
  const rows = state.sessions.filter((s) => {
    if ((s.agent || "unknown") !== state.agent) return false;
    const title = String(s.title || "");
    return !q || title.toLowerCase().includes(q);
  });
  const size = pageSize();
  const pages = Math.max(1, Math.ceil(rows.length / size));
  if (state.page > pages) state.page = pages;
  if (state.page < 1) state.page = 1;
  const slice = rows.slice((state.page - 1) * size, state.page * size);
  $("page-prev").disabled = state.page <= 1 || !rows.length;
  $("page-next").disabled = state.page >= pages || !rows.length;
  $("page-no").textContent = rows.length ? `${state.page}/${pages}` : "";
  if (!state.sessions.length) {
    $("list-state").textContent = "正在读取会话…";
    return;
  }
  if (!rows.length) {
    $("list-state").textContent = "没有标题对得上的会话。";
    return;
  }
  $("list-state").textContent = `${rows.length} 条`;
  for (const s of slice) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "session";
    const on = state.picked?.id === s.id && state.picked?.agent === s.agent;
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    const id = document.createElement("span");
    id.className = "sid";
    id.textContent = s.id;
    const title = document.createElement("span");
    title.className = "secondary clamp";
    title.textContent = s.title || "（无标题）";
    if (s.title) title.title = s.title;
    btn.append(id, title);
    btn.addEventListener("click", () => pick(s));
    box.append(btn);
  }
}

function pick(s) {
  state.picked = s;
  $("empty").hidden = true;
  $("form").hidden = false;
  $("picked-icon").replaceChildren(iconEl(s.agent, false));
  $("picked-title").textContent = `${official(s.agent)} · ${s.id}`;
  $("picked-name").textContent = s.title || "（无标题）";
  $("picked-dir").textContent = s.cwd || "没有目录";
  const agents = $("agents");
  agents.replaceChildren();
  const choices = [{ agent: s.agent, value: "" }].concat(
    (s.carry || []).map((c) => ({ agent: c.agent, value: c.agent })),
  );
  for (const c of choices) {
    const label = document.createElement("label");
    label.className = "agent-pick";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "target";
    input.value = c.value;
    if (!c.value) {
      input.checked = true;
      const dot = document.createElement("span");
      dot.className = "live";
      dot.title = "原会话";
      label.append(dot);
    }
    const name = document.createElement("span");
    name.className = "agent-name";
    name.textContent = official(c.agent);
    label.append(input, iconEl(c.agent, false), name);
    agents.append(label);
  }
  const hints = {
    claude: "插在 claude 和 --resume 之间，例如 --permission-mode acceptEdits",
    codex: "插在 codex resume 和会话 id 之间，例如 -c model_reasoning_effort=high",
    grok: "插在 grok 和 --resume 之间，例如 --model grok-4",
    opencode: "插在 opencode 和 --session 之间",
    pi: "插在 pi 和 --session 之间",
  };
  $("args-hint").textContent = hints[s.agent] || "插在该智能体恢复命令里约定的位置；认不出的命令则附在末尾。";
  renderSessions();
  syncGates();
  showFire();
  refreshPreview();
}

function windowLabel(w) {
  const pct = typeof w.remaining === "number" ? `剩余 ${Math.round(w.remaining)}%` : "剩余未知";
  const reset = w.resetsAt && !Number.isNaN(Date.parse(w.resetsAt))
    ? ` · ${new Date(w.resetsAt).toLocaleString()} 重置`
    : "";
  const aside = w.aside ? "（附带）" : "";
  return `${w.name}${aside} · ${pct}${reset}`;
}

function paintQuotaBtn() {
  const n = $("quotas").querySelectorAll("input:checked").length;
  $("quota-btn").textContent = n ? `已选 ${n} 项` : "选择订阅";
}

function renderQuotas() {
  const box = $("quotas");
  const kept = new Set(
    [...box.querySelectorAll("input:checked")].map((el) => `${el.dataset.account}\0${el.dataset.window}`),
  );
  box.replaceChildren();
  if (!state.quotas.length) {
    const p = document.createElement("p");
    p.className = "secondary";
    p.textContent = state.quotaError || "没有读到额度";
    box.append(p);
    paintQuotaBtn();
    return;
  }
  for (const q of state.quotas) {
    const group = document.createElement("div");
    group.className = "group";
    group.textContent = q.label;
    box.append(group);
    if (!q.windows?.length) {
      const dead = document.createElement("button");
      dead.type = "button";
      dead.disabled = true;
      dead.textContent = "没有窗口";
      box.append(dead);
      continue;
    }
    for (const w of q.windows) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "option");
      const input = document.createElement("input");
      input.type = "checkbox";
      input.tabIndex = -1;
      input.dataset.account = q.id;
      input.dataset.window = w.name;
      input.checked = kept.has(`${q.id}\0${w.name}`);
      btn.setAttribute("aria-selected", input.checked ? "true" : "false");
      const text = document.createElement("span");
      text.textContent = windowLabel(w);
      btn.append(input, text);
      btn.addEventListener("click", () => {
        if ($("quota-btn").disabled) return;
        input.checked = !input.checked;
        btn.setAttribute("aria-selected", input.checked ? "true" : "false");
        paintQuotaBtn();
        refreshPreview();
      });
      box.append(btn);
    }
  }
  syncGates();
  paintQuotaBtn();
}

function syncQuota() {
  const on = $("use-quota").checked;
  $("quota-box").dataset.off = on ? "false" : "true";
  $("quota-btn").disabled = !on;
  $("quota-box").querySelectorAll("input[name=op]").forEach((el) => {
    el.disabled = !on;
  });
  if (!on) {
    $("quotas").hidden = true;
    $("quota-btn").setAttribute("aria-expanded", "false");
  }
}

function setOff(boxId, on) {
  const box = $(boxId);
  box.dataset.off = on ? "false" : "true";
  box.querySelectorAll("input, select, textarea, button").forEach((el) => {
    el.disabled = !on;
  });
}

function syncGates() {
  syncQuota();
  const timed = $("use-when").checked;
  setOff("when-box", timed);
  $("plan").disabled = !timed && !$("use-quota").checked;
}

function isClock() {
  return document.querySelector("input[name=when]:checked")?.value === "clock";
}

const SPIN = { h: 24, m: 60, s: 60 };

function clampSpin(id) {
  const el = $(id);
  const raw = String(el.value ?? "").trim();
  let n = raw === "" ? 0 : Number(raw);
  if (!Number.isInteger(n)) n = Math.trunc(n);
  if (!Number.isFinite(n) || n < 0) n = 0;
  if (n > SPIN[id]) n = SPIN[id];
  el.value = String(n);
}

function syncWhen() {
  const clock = isClock();
  $("form").dataset.when = clock ? "clock" : "delay";
  $("delay-fields").inert = clock;
  $("clock-fields").inert = !clock;
  if (clock && !$("at-date").value) {
    const d = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const p = (n) => String(n).padStart(2, "0");
    $("at-date").value = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    const h24 = d.getHours();
    const h12 = h24 % 12 || 12;
    $("at-h").value = String(h12);
    $("at-m").value = String(d.getMinutes());
    $("at-ap").value = h24 >= 12 ? "pm" : "am";
  }
}

// Same edges as clockMillis in lib/schedule.mjs. Sent as fireAt so a host
// that has not reloaded still schedules the picked wall time.
function clientClockMs() {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec($("at-date").value.trim());
  const hour = String($("at-h").value ?? "").trim();
  const minute = String($("at-m").value ?? "").trim() || "0";
  const ap = String($("at-ap").value ?? "").trim().toLowerCase();
  if (!m || !/^\d{1,2}$/.test(hour) || !/^\d{1,2}$/.test(minute)) return null;
  const h = Number(hour);
  const min = Number(minute);
  if (h < 1 || h > 12 || min > 59 || (ap !== "am" && ap !== "pm")) return null;
  const hour24 = h === 12 ? (ap === "am" ? 0 : 12) : ap === "pm" ? h + 12 : h;
  const y = +m[1];
  const mo = +m[2];
  const d = +m[3];
  const t = new Date(y, mo - 1, d, hour24, min, 0, 0).getTime();
  if (!Number.isFinite(t)) return null;
  const check = new Date(t);
  if (check.getFullYear() !== y || check.getMonth() !== mo - 1 || check.getDate() !== d) return null;
  return t;
}

function showFire() {
  if (!$("use-when").checked) {
    $("fire-line").textContent = " ";
    return;
  }
  if (isClock()) {
    const t = clientClockMs();
    $("fire-line").textContent = t == null ? "定时无效" : `${new Date(t).toLocaleString()} 开始`;
    return;
  }
  const parts = ["h", "m", "s"].map((id) => Number($(id).value || 0));
  if (!parts.every((n) => Number.isFinite(n) && n >= 0)) {
    $("fire-line").textContent = "定时无效";
    return;
  }
  const t = Date.now() + (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
  $("fire-line").textContent = `${new Date(t).toLocaleString()} 开始`;
}

function formBody() {
  const use = $("use-quota").checked;
  const gates = [];
  if (use) {
    for (const el of $("quotas").querySelectorAll("input:checked")) {
      gates.push({ account: el.dataset.account, window: el.dataset.window });
    }
  }
  const timed = $("use-when").checked;
  const clock = timed && isClock();
  const body = {
    agent: state.picked.agent,
    id: state.picked.id,
    when: "delay",
    waitOn: use,
    op: document.querySelector("input[name=op]:checked")?.value || "and",
    gates,
    target: document.querySelector("input[name=target]:checked")?.value || "",
    args: $("args").value,
    prompt: $("prompt").value,
  };
  if (!timed) {
    body.h = "0";
    body.m = "0";
    body.s = "0";
    body.fireAt = Date.now();
  } else if (clock) {
    body.when = "clock";
    body.date = $("at-date").value;
    body.hour = $("at-h").value;
    body.minute = $("at-m").value;
    body.ap = $("at-ap").value;
    const t = clientClockMs();
    if (t != null) body.fireAt = t;
  } else {
    for (const id of ["h", "m", "s"]) clampSpin(id);
    body.h = $("h").value;
    body.m = $("m").value;
    body.s = $("s").value;
    const parts = [body.h, body.m, body.s].map((n) => Number(n || 0));
    if (parts.every((n) => Number.isFinite(n) && n >= 0)) {
      body.fireAt = Date.now() + (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
    }
  }
  return body;
}

let previewTimer = 0;
function refreshPreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    if (!state.picked) return;
    const body = formBody();
    try {
      const view = await api("/api/preview", { method: "POST", body: JSON.stringify(body) });
      const command = view.command || "";
      $("preview").textContent = command || view.note || "";
      const show = Boolean($("preview").textContent);
      $("preview").hidden = !show;
      $("cmd-label").hidden = !show;
      $("preview-note").textContent = command && view.note ? view.note : "";
      $("preview-note").hidden = !$("preview-note").textContent;
      $("form-error").textContent = view.fireError || " ";
    } catch (err) {
      $("preview").hidden = true;
      $("cmd-label").hidden = true;
      $("preview-note").hidden = true;
      $("form-error").textContent = err.message || " ";
    }
  }, 250);
}

function waitText(w) {
  if (!w) return "";
  if (typeof w === "string") return `额度 ${w.split("/")[0]}`;
  const op = w.op === "or" ? "任一" : "全部";
  const names = (w.gates || []).map((g) => `${String(g.account).split("/")[0]} ${g.window}`).join("、");
  return `额度${op}：${names}`;
}

function renderJobs() {
  const list = $("jobs");
  list.replaceChildren();
  $("jobs-state").textContent = state.jobs.length ? `${state.jobs.length} 条计划` : "还没有计划。";
  const label = {
    scheduled: "等待时刻",
    "waiting-quota": "等待额度",
    running: "正在打开",
    done: "已打开终端",
    failed: "失败",
    cancelled: "已取消",
  };
  for (const job of state.jobs) {
    const li = document.createElement("li");
    li.className = "job";
    const title = document.createElement("strong");
    title.textContent = `${label[job.status] || job.status} · ${job.title || job.sessionId}`;
    const meta = document.createElement("small");
    meta.className = "secondary";
    const who = job.target ? `交给 ${official(job.target)}` : official(job.agent);
    const fire = job.fireAt ? new Date(job.fireAt).toLocaleString() : "";
    const quota = waitText(job.wait);
    const prompt = job.prompt ? ` · ${job.prompt.slice(0, 40)}` : "";
    meta.textContent = `${who}${quota ? ` · ${quota}` : ""} · ${fire}${prompt}`;
    li.append(title, meta);
    if (job.preview || job.command) {
      const code = document.createElement("code");
      code.textContent = job.command || job.preview;
      li.append(code);
    }
    if (job.error) {
      const err = document.createElement("span");
      err.className = "error";
      err.textContent = job.error;
      li.append(err);
    }
    if (job.status === "scheduled" || job.status === "waiting-quota" || job.status === "running") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ghost";
      btn.textContent = "取消这条";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await api(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: "POST", body: "{}" });
          await loadJobs();
        } catch (err) {
          $("jobs-state").textContent = err.message;
          btn.disabled = false;
        }
      });
      li.append(btn);
    }
    list.append(li);
  }
}

async function loadJobs() {
  const body = await api("/api/jobs");
  state.jobs = body.jobs || [];
  renderJobs();
}

async function loadAll() {
  $("list-state").textContent = "正在读取会话…";
  try {
    const [sessions, agents, quotas] = await Promise.all([
      api("/api/sessions?limit=300"),
      api("/api/agents").catch(() => ({ agents: [] })),
      api("/api/quotas").catch((err) => ({ quotas: [], error: err.message })),
    ]);
    state.sessions = sessions.sessions || [];
    state.agents = agents.agents || [];
    state.quotas = quotas.quotas || [];
    state.quotaError = quotas.error || "";
    const ranked = counts();
    if (!ranked.some(([id]) => id === state.agent)) state.agent = ranked[0]?.[0] || "";
    $("list-state").textContent = state.sessions.length ? "" : "magpie sessions 没有返回会话。";
    renderAgentButton();
    renderAgentMenu();
    renderSessions();
    renderQuotas();
    if (state.picked) {
      const still = state.sessions.find((s) => s.agent === state.picked.agent && s.id === state.picked.id);
      if (still) pick(still);
    }
    await loadJobs();
  } catch (err) {
    $("list-state").textContent = err.message;
  }
}

$("q").addEventListener("input", () => {
  state.page = 1;
  renderSessions();
});
$("page-size").addEventListener("change", () => {
  state.page = 1;
  renderSessions();
});
$("page-prev").addEventListener("click", () => {
  state.page -= 1;
  renderSessions();
});
$("page-next").addEventListener("click", () => {
  state.page += 1;
  renderSessions();
});
$("reload").addEventListener("click", loadAll);
$("agent-btn").addEventListener("click", () => {
  if ($("agent-list").hidden) openMenu();
  else closeMenu();
});
$("agent-btn").addEventListener("keydown", (ev) => {
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    openMenu();
  } else if (ev.key === "Escape") {
    closeMenu();
  }
});
document.addEventListener("click", (ev) => {
  if (!$("picker").contains(ev.target)) closeMenu();
  if (!$("quota-picker").contains(ev.target)) {
    $("quotas").hidden = true;
    $("quota-btn").setAttribute("aria-expanded", "false");
  }
});
$("quota-btn").addEventListener("click", () => {
  if ($("quota-btn").disabled) return;
  const open = $("quotas").hidden;
  $("quotas").hidden = !open;
  $("quota-btn").setAttribute("aria-expanded", open ? "true" : "false");
});
$("form").addEventListener("input", () => {
  showFire();
  refreshPreview();
});
$("delay-fields").addEventListener("click", (ev) => {
  const btn = ev.target.closest("button.step");
  if (!btn || btn.disabled) return;
  const id = btn.dataset.for;
  let n = Number($(id).value);
  if (!Number.isFinite(n)) n = 0;
  n = Math.min(SPIN[id], Math.max(0, n + Number(btn.dataset.dir)));
  $(id).value = String(n);
  $(id).dispatchEvent(new Event("input", { bubbles: true }));
});
$("form").addEventListener("change", (ev) => {
  if (SPIN[ev.target?.id]) clampSpin(ev.target.id);
  if (String(ev.target?.id || "").startsWith("use-")) syncGates();
  if (ev.target?.name === "when") syncWhen();
  showFire();
  refreshPreview();
});
$("form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  if (!$("use-when").checked && !$("use-quota").checked) return;
  const btn = $("plan");
  btn.disabled = true;
  $("form-error").textContent = "";
  try {
    const body = formBody();
    if (body.when === "clock" && body.fireAt == null) throw new Error("指定时间无效");
    await api("/api/jobs", { method: "POST", body: JSON.stringify(body) });
    await loadJobs();
  } catch (err) {
    $("form-error").textContent = err.message;
  } finally {
    syncGates();
  }
});

syncWhen();
showFire();
syncGates();
loadAll();
setInterval(() => loadJobs().catch(() => {}), 3000);
