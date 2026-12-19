import { argsHelp, carryNote, localTimestamp, planPreview, previewLoading } from "./schedule.mjs";

const $ = (id) => document.getElementById(id);
const state = {
  sessions: [],
  quotas: [],
  jobs: [],
  agents: [],
  picked: null,
  job: null,
  timingKey: "",
  sessionMissing: false,
  sessionLimit: 300,
  saving: false,
  agent: "",
  quotaError: "",
  quotaLoading: true,
  page: 1,
  jobsPage: 1,
};

const params = new URLSearchParams(location.search);
if (params.get("theme") === "dark" || params.get("theme") === "light") {
  document.documentElement.dataset.theme = params.get("theme");
}

let authReloading = false;
async function api(path, opts) {
  const res = await fetch(`.${path}`, {
    signal: AbortSignal.timeout(300_000),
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
  // URL 仅记口令摘要；同口令不循环重载，新口令允许下次重启恢复。
  if (res.status === 403 && body.error === "口令不对" && !authReloading) {
    authReloading = true;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(globalThis.__SR_TOKEN || ""));
    const fingerprint = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
    const here = new URL(location.href);
    if (here.searchParams.get("sr") !== fingerprint) {
      here.searchParams.set("sr", fingerprint);
      location.replace(here);
    }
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
  img.src = `./icons/${encodeURIComponent(file)}`;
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
  selectionRevision++;
  state.agent = id;
  state.page = 1;
  if (state.picked && state.picked.agent !== id) clearPick();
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
    btn.addEventListener("click", () => {
      pick(s);
      const selected = box.querySelector('[aria-pressed="true"]');
      selected?.focus({ preventScroll: true });
      selected?.scrollIntoView({ block: "nearest" });
    });
    box.append(btn);
  }
}

const statusLabels = {
  "pending-activation": "已保存，待自动校验",
  scheduled: "等待时刻", "waiting-quota": "等待额度", running: "正在打开",
  done: "已打开终端", failed: "失败", cancelled: "已取消",
};

function statusIcon(status) {
  const img = document.createElement("img");
  img.src = status === "done" ? "./status-done.svg"
    : status === "cancelled" ? "./status-cancelled.svg"
    : status === "failed" ? "./status-failed.svg" : "./status-clock.svg";
  img.alt = "";
  return img;
}

function renderPickedStatus() {
  const box = $("picked-status");
  box.replaceChildren();
  box.hidden = !state.job;
  if (state.job) {
    const img = statusIcon(state.job.status);
    img.alt = statusLabels[state.job.status] || state.job.status;
    box.append(img);
  }
}

function clearPick() {
  if (state.job) restoreJobFields(null);
  state.job = state.picked = null;
  renderPickedStatus();
  $("form").hidden = true;
  $("empty").hidden = false;
  markJob();
  refreshPreview();
}

function pick(s, job = null, missing = false) {
  selectionRevision++;
  const hadJob = state.job;
  state.picked = s;
  state.job = job;
  state.sessionMissing = missing;
  $("form-error").textContent = "";
  $("save-state").hidden = true;
  $("empty").hidden = true;
  $("form").hidden = false;
  renderPickedStatus();
  $("picked-icon").replaceChildren(iconEl(s.agent, false));
  $("picked-text").textContent = `${official(s.agent)} · ${s.id}`;
  $("picked-name").textContent = s.title || "（无标题）";
  $("picked-dir").textContent = s.cwd || "没有目录";
  const agents = $("agents");
  agents.replaceChildren();
  const choices = [{ agent: s.agent, value: "" }].concat(
    (s.carry || []).map((c) => ({ agent: c.agent, value: c.agent })),
  );
  if (job?.target && !choices.some((c) => c.value === job.target)) {
    choices.push({ agent: job.target, value: job.target, unavailable: true });
  }
  for (const c of choices) {
    const label = document.createElement("label");
    label.className = "agent-pick";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "target";
    input.value = c.value;
    input.checked = c.value === (job?.target || "");
    input.disabled = Boolean(c.unavailable);
    input.setAttribute("aria-label", `${official(c.agent)}${!c.value ? "，原会话智能体" : ""}${c.unavailable ? "，不可接管" : ""}`);
    input.setAttribute("aria-describedby", "agents-hint");
    if (!c.value) {
      const dot = document.createElement("span");
      dot.className = "live";
      dot.setAttribute("aria-hidden", "true");
      label.append(dot);
    }
    const name = document.createElement("span");
    name.className = "agent-name";
    name.textContent = official(c.agent);
    label.append(input, iconEl(c.agent, false), name);
    agents.append(label);
  }
  if (job || hadJob) restoreJobFields(job);
  renderSessions();
  markJob();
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

function selectedGates() {
  return [...$("quotas").querySelectorAll("input:checked")].map((el) => ({
    account: el.dataset.account, window: el.dataset.window,
  }));
}

function quotaValidation() {
  if (!$("use-quota").checked) return "";
  if (state.quotaLoading) return "正在读取额度，请稍候。";
  if (state.quotaError) return `读取额度失败：${state.quotaError}`;
  const gates = selectedGates();
  if (!gates.length) return "请选择至少一个有效额度窗口。";
  if (gates.some((g) => !state.quotas.some((q) => q.id === g.account && !q.error
    && q.windows?.some((w) => w.name === g.window && !w.unavailable)))) {
    return "所选额度窗口已不可用，请重新选择有效窗口。";
  }
  return "";
}

function paintQuotaBtn() {
  const n = selectedGates().length;
  const legacy = typeof state.job?.wait === "string" ? `旧版条件：${state.job.wait}` : "";
  $("quota-btn").textContent = n ? `已选 ${n} 项` : legacy || "选择订阅";
}

function renderQuotas(selected = selectedGates()) {
  const box = $("quotas");
  const kept = new Set(selected.map((g) => `${g.account}\0${g.window}`));
  const quotas = state.quotas.concat(selected.filter((g) => !state.quotas.some(
    (q) => q.id === g.account && q.windows?.some((w) => w.name === g.window),
  )).map((g) => ({ id: g.account, label: g.account, windows: [{ name: g.window, unavailable: true }] })));
  box.replaceChildren();
  if (!quotas.length) {
    const p = document.createElement("p");
    p.className = "secondary";
    p.textContent = state.quotaError || "没有读到额度";
    box.append(p);
    paintQuotaBtn();
    syncGates();
    return;
  }
  for (const q of quotas) {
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
      text.textContent = w.unavailable ? `${w.name}（已不可用）` : windowLabel(w);
      btn.append(input, text);
      btn.addEventListener("click", (ev) => {
        if ($("quota-btn").disabled) return;
        if (ev.target !== input) input.checked = !input.checked;
        btn.setAttribute("aria-selected", input.checked ? "true" : "false");
        paintQuotaBtn();
        syncGates();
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

function canEdit(job) {
  return job.status === "pending-activation" || job.status === "scheduled" || job.status === "waiting-quota";
}

function syncGates() {
  const { job, sessionMissing } = state;
  const saving = state.saving || activatingJobs.size > 0;
  const locked = Boolean(job && (sessionMissing || !canEdit(job)));
  const config = $("config");
  config.disabled = locked || saving;
  syncQuota();
  const timed = $("use-when").checked;
  $("when-box").dataset.off = timed ? "false" : "true";
  for (const radio of document.querySelectorAll("input[name=when]")) radio.disabled = !timed;
  syncWhen();
  const btn = $("plan");
  btn.textContent = job ? "保存并覆盖" : "排入计划";
  btn.hidden = locked;
  btn.disabled = locked || saving || (!timed && !$("use-quota").checked) || Boolean(quotaValidation());
  $("exit-edit").hidden = !job;
  $("exit-edit").disabled = saving;
  const note = $("edit-state");
  note.hidden = !job;
  const text = sessionMissing ? "原会话不在列表中，仅可查看配置。"
    : locked ? "此计划已开始执行或结束，仅可查看配置。"
    : job ? "正在编辑已有计划。定时不变时，保留原开始时间。" : "";
  if (note.textContent !== text) note.textContent = text;
}

function isClock() {
  return document.querySelector("input[name=when]:checked")?.value === "clock";
}

function checkRadio(name, value) {
  for (const radio of document.querySelectorAll(`input[name=${name}]`)) {
    radio.checked = radio.value === value;
  }
}

function setClock(d) {
  const pad = (n) => String(n).padStart(2, "0");
  $("at-date").value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  $("at-h").value = String(d.getHours() % 12 || 12);
  $("at-m").value = String(d.getMinutes());
  $("at-ap").value = d.getHours() >= 12 ? "pm" : "am";
}

function syncWhen() {
  const clock = isClock();
  const timed = $("use-when").checked;
  $("form").dataset.when = clock ? "clock" : "delay";
  $("delay-fields").inert = clock;
  $("clock-fields").inert = !clock;
  for (const input of $("delay-fields").querySelectorAll("input")) input.disabled = !timed || clock;
  for (const input of $("clock-fields").querySelectorAll("input, select")) input.disabled = !timed || !clock;
  if (clock && !$("at-date").value) setClock(new Date(Date.now() + 7_200_000));
}

function timingFields() {
  if (!$("use-when").checked) return { when: "none" };
  if (isClock()) return {
    when: "clock", date: $("at-date").value, hour: $("at-h").value,
    minute: $("at-m").value, ap: $("at-ap").value,
  };
  return { when: "delay", h: $("h").value, m: $("m").value, s: $("s").value };
}

function restoreTiming(job) {
  // 旧计划只存执行时刻，无法还原倒计时模式。
  const saved = job?.timing;
  const legacy = job && saved === undefined && job.fireAt > Date.parse(job.createdAt);
  $("use-when").checked = Boolean(saved || legacy);
  checkRadio("when", saved?.when === "clock" || legacy ? "clock" : "delay");
  for (const id of ["h", "m", "s"]) $(id).value = String(saved?.[id] ?? 0);
  $("at-date").value = "";
  if (legacy) setClock(new Date(job.fireAt));
  if (saved?.when === "clock") {
    $("at-date").value = saved.date;
    for (const [id, key] of [["at-h", "hour"], ["at-m", "minute"], ["at-ap", "ap"]]) {
      $(id).value = String(saved[key]);
    }
  }
  return timingFields();
}

function restoreJobFields(job) {
  state.timingKey = JSON.stringify(restoreTiming(job));
  $("use-quota").checked = Boolean(job?.wait);
  checkRadio("op", job?.wait?.op || "and");
  renderQuotas(job?.wait?.gates || []);
  $("args").value = (job?.args || []).join(" ");
  $("prompt").value = job?.prompt || "";
}

function showFire(fireAt, error = "") {
  const date = localTimestamp(fireAt);
  $("fire-line").textContent = $("use-when").checked ? error || (date ? `${date} 开始` : " ") : " ";
}

function formBody() {
  const use = $("use-quota").checked;
  const gates = use ? selectedGates() : [];
  const timing = timingFields();
  return {
    ...timing,
    agent: state.picked.agent,
    id: state.picked.id,
    jobId: state.job?.id,
    keepTime: Boolean(state.job && state.timingKey === JSON.stringify(timing)),
    waitOn: use,
    op: document.querySelector("input[name=op]:checked")?.value || "and",
    gates,
    target: document.querySelector("input[name=target]:checked")?.value || "",
    args: $("args").value,
    prompt: $("prompt").value,
  };
}

let previewTimer = 0;
let previewRevision = 0;
function refreshPreview() {
  clearTimeout(previewTimer);
  const revision = ++previewRevision;
  $("preview").textContent = "-";
  $("cmd-label").textContent = "计划";
  $("preview-note").textContent = "";
  $("preview-notes").dataset.reserve = carryNote;
  showFire();
  $("form-error").textContent = " ";
  if (!state.picked) return;
  const target = document.querySelector("input[name=target]:checked")?.value || state.picked.agent;
  const help = argsHelp(target);
  $("args-hint").textContent = help.hint;
  $("args").placeholder = help.placeholder;
  if (state.job && (state.job.status === "pending-activation" || state.sessionMissing || !canEdit(state.job))) {
    const job = state.job;
    $("preview").textContent = planPreview({ ...job, command: job.command || job.preview, timed: $("use-when").checked });
    $("preview-note").textContent = job.carry ? carryNote : job.note || "";
    showFire(job.fireAt);
    return;
  }
  const quotaError = quotaValidation();
  if (quotaError) {
    $("form-error").textContent = quotaError;
    return;
  }
  if (!$("use-when").checked && !$("use-quota").checked) return;
  const picked = state.picked;
  previewTimer = setTimeout(async () => {
    if (revision !== previewRevision || state.picked !== picked) return;
    $("preview").textContent = previewLoading;
    const body = formBody();
    try {
      const view = await api("/api/preview", { method: "POST", body: JSON.stringify(body) });
      if (revision !== previewRevision || state.picked !== picked) return;
      $("preview").textContent = view.fireError ? "-" : planPreview({ ...view, timed: body.when !== "none" });
      $("preview-note").textContent = view.note || "";
      showFire(view.fireAt, view.fireError);
      $("form-error").textContent = view.fireError || " ";
    } catch (err) {
      if (revision !== previewRevision || state.picked !== picked) return;
      $("preview").textContent = "-";
      $("preview-note").textContent = "";
      $("form-error").textContent = err.message || " ";
    }
  }, 250);
}

function waitText(w) {
  if (!w) return "";
  if (typeof w === "string") return `额度 ${w}`;
  const op = w.op === "or" ? "任一" : "全部";
  const names = (w.gates || []).map((g) => `${g.account} ${g.window}`).join("、");
  return `额度${op}：${names}`;
}

let selectionRevision = 0;
async function openJob(job) {
  const revision = ++selectionRevision;
  const matches = (s) => s.agent === job.agent && s.id === job.sessionId;
  let session = state.sessions.find(matches);
  if (!session) {
    try {
      const body = await api("/api/sessions?limit=1000");
      if (revision !== selectionRevision) return;
      state.sessions = body.sessions || [];
      state.sessionLimit = 1000;
      session = state.sessions.find(matches);
    } catch {
      if (revision !== selectionRevision) return;
    }
  }
  state.agent = job.agent;
  $("q").value = "";
  const index = state.sessions.filter((s) => s.agent === job.agent).findIndex(matches);
  state.page = index < 0 ? 1 : Math.floor(index / pageSize()) + 1;
  closeMenu();
  renderAgentButton();
  renderAgentMenu();
  pick(session || { agent: job.agent, id: job.sessionId, title: job.title, cwd: job.cwd }, job, !session);
  $("sessions").querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
}

function markJob() {
  for (const button of $("jobs").querySelectorAll(".job-open")) {
    button.setAttribute("aria-pressed", String(button.dataset.id === state.job?.id));
  }
}

const deletingJobs = new Set();
const activatingJobs = new Set();

function showSavedJob(job) {
  ++jobsRevision;
  state.jobs = [job, ...state.jobs.filter((item) => item.id !== job.id)];
  $("jobs-filter").value = "all";
  state.jobsPage = 1;
  renderJobs();
  $("jobs").scrollTop = 0;
  $("jobs").querySelector(".job-open")?.scrollIntoView({ block: "nearest" });
}

async function activateSavedJob(job) {
  if (activatingJobs.has(job.id)) return;
  activatingJobs.add(job.id);
  showSavedJob(job);
  syncGates();
  try {
    // The first frame renders the saved row; acknowledge only on the following frame.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const { job: active } = await api(`/api/jobs/${encodeURIComponent(job.id)}/activate`, {
      method: "POST", body: JSON.stringify({ activation: job.activation }),
    });
    state.jobs = state.jobs.map((item) => item.id === job.id ? active : item);
    if (state.job?.id === job.id) {
      state.job = active;
      renderPickedStatus();
      refreshPreview();
    }
    if (active.status === "failed") throw new Error(active.error || "计划校验失败");
    return active;
  } catch (err) {
    $("jobs-state").textContent = `自动校验或调度未确认：${err.message}。将自动读取状态并重试。`;
    throw err;
  } finally {
    ++jobsRevision;
    activatingJobs.delete(job.id);
    // Preserve the error message while restoring controls.
    const message = $("jobs-state").textContent;
    renderJobs();
    $("jobs-state").textContent = message;
    syncGates();
  }
}

function renderJobs() {
  const list = $("jobs");
  const focusedId = document.activeElement?.closest(".job-open")?.dataset.id;
  const focusedLogId = document.activeElement?.closest(".job-log-summary")?.dataset.id;
  const logs = new Map([...list.querySelectorAll(".job-log")].map((el) => [el.dataset.id, el]));
  list.replaceChildren();
  const filter = $("jobs-filter").value;
  const jobs = [state.localSave, ...state.jobs].filter(Boolean).filter((job) => filter === "done" ? job.status === "done"
    : filter === "pending" ? job.status !== "done" : true);
  const size = Number($("jobs-page-size").value) || 10;
  const pages = Math.max(1, Math.ceil(jobs.length / size));
  state.jobsPage = Math.max(1, Math.min(state.jobsPage, pages));
  $("jobs-state").textContent = jobs.length ? `${jobs.length} 条计划` : "没有符合条件的计划。";
  $("jobs-page").textContent = `${state.jobsPage}/${pages}`;
  $("jobs-prev").disabled = state.jobsPage === 1;
  $("jobs-next").disabled = state.jobsPage === pages;
  for (const job of jobs.slice((state.jobsPage - 1) * size, state.jobsPage * size)) {
    const li = document.createElement("li");
    li.className = "job";
    if (job === state.localSave) {
      const message = document.createElement("p");
      message.setAttribute("role", "status");
      message.textContent = job.error
        ? `保存未确认 · ${job.title}：${job.error}。重试将核对同一请求。`
        : `正在保存（尚未确认入队） · ${job.title}`;
      li.append(message);
      if (job.error) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = "重试保存";
        retry.disabled = state.saving;
        retry.addEventListener("click", job.retry);
        li.append(retry);
      }
      list.append(li);
      continue;
    }
    const title = document.createElement("strong");
    title.className = "job-title";
    const titleText = document.createElement("span");
    titleText.className = "clamp";
    titleText.textContent = `${statusLabels[job.status] || job.status} · ${job.title || job.sessionId}`;
    title.append(statusIcon(job.status), titleText);
    const meta = document.createElement("small");
    meta.className = "secondary";
    const who = job.target ? `交给 ${official(job.target)}` : official(job.agent);
    const fire = job.fireAt ? new Date(job.fireAt).toLocaleString() : "";
    const quota = waitText(job.wait);
    const prompt = job.prompt ? ` · ${job.prompt.slice(0, 40)}` : "";
    meta.textContent = `${who}${quota ? ` · ${quota}` : ""} · ${fire}${prompt}`;
    const open = document.createElement("button");
    open.type = "button";
    open.className = "session job-open";
    open.dataset.id = job.id;
    open.addEventListener("click", () => {
      open.focus({ preventScroll: true });
      open.scrollIntoView({ block: "nearest" });
      return openJob(job);
    });
    open.append(title, meta);
    li.append(open);
    if (job.preview || job.command) {
      const code = document.createElement("code");
      code.className = "job-command secondary";
      code.textContent = `计划命令:\n${job.command || job.preview}`;
      open.append(code);
    }
    if (job.error) {
      const err = document.createElement("span");
      err.className = "error";
      err.textContent = job.error;
      li.append(err);
    }
    const details = logs.get(job.id) || document.createElement("details");
    details.className = "job-log";
    details.dataset.id = job.id;
    let summary = details.querySelector(".job-log-summary");
    if (!summary) {
      summary = document.createElement("summary");
      summary.className = "job-log-summary";
      summary.dataset.id = job.id;
      details.append(summary);
    }
    const entries = Array.isArray(job.log) ? job.log : [];
    summary.textContent = `日志（${entries.length}）`;
    const content = JSON.stringify(entries);
    if (details.dataset.content !== content) {
      const history = document.createElement("div");
      history.className = "job-log-entries";
      if (!entries.length) {
        const note = document.createElement("p");
        note.textContent = "暂无日志";
        history.append(note);
      }
      for (const entry of entries) {
        const row = document.createElement("p");
        const text = String(entry);
        const match = /^(\d{4}-\d{2}-\d{2}T\S+) (.*)$/s.exec(text);
        const date = match && new Date(match[1]);
        if (date && Number.isFinite(date.getTime())) {
          const time = document.createElement("time");
          time.dateTime = match[1];
          time.textContent = date.toLocaleString();
          const message = document.createElement("span");
          message.textContent = match[2];
          row.append(time, message);
        } else row.textContent = text;
        history.append(row);
      }
      details.replaceChildren(summary, history);
      details.dataset.content = content;
    }
    li.append(details);
    const actions = document.createElement("div");
    actions.className = "job-actions";
    if (canEdit(job) || job.status === "running") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ghost job-cancel";
      const text = document.createElement("span");
      text.textContent = "取消";
      btn.append(statusIcon("cancelled"), text);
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
      actions.append(btn);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ghost job-delete";
    remove.dataset.id = job.id;
    const deleteIcon = document.createElement("img");
    deleteIcon.src = "./action-delete.svg";
    deleteIcon.alt = "";
    const deleteText = document.createElement("span");
    deleteText.textContent = "删除";
    remove.append(deleteIcon, deleteText);
    remove.disabled = deletingJobs.has(job.id);
    remove.addEventListener("click", async () => {
      if (deletingJobs.has(job.id)) return;
      deletingJobs.add(job.id);
      remove.disabled = true;
      try {
        await api(`/api/jobs/${encodeURIComponent(job.id)}`, { method: "DELETE" });
        ++jobsRevision;
        ++selectionRevision;
        state.jobs = state.jobs.filter((item) => item.id !== job.id);
        if (state.job?.id === job.id) clearPick();
        renderJobs();
        $("jobs-filter").focus();
        await loadJobs();
      } catch (err) {
        $("jobs-state").textContent = `删除失败：${err.message}`;
      } finally {
        deletingJobs.delete(job.id);
        remove.disabled = false;
        for (const button of $("jobs").querySelectorAll(".job-delete")) {
          if (button.dataset.id === job.id) button.disabled = false;
        }
        if (remove.isConnected) remove.focus();
      }
    });
    actions.append(remove);
    li.append(actions);
    list.append(li);
    if (job.id === focusedId) open.focus({ preventScroll: true });
    if (job.id === focusedLogId) summary.focus({ preventScroll: true });
  }
  markJob();
}

let jobsRevision = 0;
async function loadJobs() {
  if (state.saving || activatingJobs.size) return;
  const revision = ++jobsRevision;
  try {
    const { jobs = [] } = await api("/api/jobs");
    if (revision !== jobsRevision) return;
    if (JSON.stringify(jobs) !== JSON.stringify(state.jobs) || $("jobs-state").dataset.loaded !== "true") {
      state.jobs = jobs;
      $("jobs-state").dataset.loaded = "true";
      renderJobs();
    }
    const current = state.job && jobs.find((j) => j.id === state.job.id);
    if (state.job && !current) clearPick();
    if (current && current.status !== state.job.status) {
      if (!canEdit(current)) {
        pick(state.picked, current, state.sessionMissing);
      } else {
        state.job = { ...state.job, status: current.status };
        renderPickedStatus();
        syncGates();
      }
    }
    for (const job of jobs.filter((job) => job.status === "pending-activation")) {
      await activateSavedJob(job).catch(() => {});
    }
  } catch (err) {
    if (revision !== jobsRevision) return;
    $("jobs-state").dataset.loaded = "false";
    $("jobs-state").textContent = `读取计划失败：${err.message}`;
  }
}

let allRevision = 0;
async function loadAll() {
  const revision = ++allRevision;
  state.quotaLoading = true;
  syncGates();
  refreshPreview();
  $("list-state").textContent = "正在读取会话…";
  try {
    const [sessions, agents, quotas] = await Promise.all([
      api(`/api/sessions?limit=${state.sessionLimit}`),
      api("/api/agents").catch(() => ({ agents: [] })),
      api("/api/quotas").catch((err) => ({ quotas: [], error: err.message })),
    ]);
    if (revision !== allRevision) return;
    state.sessions = sessions.sessions || [];
    state.agents = agents.agents || [];
    state.quotas = quotas.quotas || [];
    state.quotaError = quotas.error || "";
    state.quotaLoading = false;
    const ranked = counts();
    if (!ranked.some(([id]) => id === state.agent)) state.agent = ranked[0]?.[0] || "";
    $("list-state").textContent = state.sessions.length ? "" : "magpie sessions 没有返回会话。";
    renderAgentButton();
    renderAgentMenu();
    renderSessions();
    renderQuotas();
    if (state.picked && !state.job) {
      const still = state.sessions.find((s) => s.agent === state.picked.agent && s.id === state.picked.id);
      if (still) pick(still);
    }
  } catch (err) {
    if (revision !== allRevision) return;
    $("list-state").textContent = err.message;
    state.quotaError = err.message;
  } finally {
    if (revision === allRevision) {
      state.quotaLoading = false;
      syncGates();
      refreshPreview();
    }
  }
}

for (const [id, selector] of [["sessions", ".session"], ["jobs", ".job-open"]]) {
  $(id).addEventListener("keydown", (ev) => {
    if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp") return;
    if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    const button = ev.target.closest(selector);
    if (!button) return;
    const items = [...$(id).querySelectorAll(selector)];
    const index = items.indexOf(button);
    if (index < 0) return;
    ev.preventDefault();
    const next = Math.max(0, Math.min(items.length - 1, index + (ev.key === "ArrowDown" ? 1 : -1)));
    if (next === index) return;
    items[next].click();
  });
}

for (const id of ["h", "m", "s"]) {
  const input = $(id);
  const normalize = () => {
    if (input.value === "" || !Number.isFinite(Number(input.value)) || Number(input.value) < 0) input.value = "0";
  };
  input.addEventListener("input", normalize);
  input.addEventListener("blur", () => {
    normalize();
    input.value = String(Math.floor(Number(input.value)));
    showFire();
    refreshPreview();
  });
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
for (const id of ["jobs-filter", "jobs-page-size"]) {
  $(id).addEventListener("change", () => {
    state.jobsPage = 1;
    renderJobs();
    $("jobs").scrollTop = 0;
  });
}
for (const [id, delta] of [["jobs-prev", -1], ["jobs-next", 1]]) {
  $(id).addEventListener("click", () => {
    state.jobsPage += delta;
    renderJobs();
    $("jobs").scrollTop = 0;
  });
}
$("reload").addEventListener("click", () => { loadAll(); loadJobs(); });
$("exit-edit").addEventListener("click", () => {
  if (state.sessionMissing) clearPick();
  else pick(state.picked);
  ($("form").hidden ? $("agent-btn") : $("picked-title")).focus();
});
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
$("form").addEventListener("change", (ev) => {
  if (String(ev.target?.id || "").startsWith("use-")) syncGates();
  if (ev.target?.name === "when") syncWhen();
  showFire();
  refreshPreview();
});
$("form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  syncGates();
  const error = quotaValidation();
  if (error) $("form-error").textContent = error;
  if ($("plan").disabled) return;
  const body = { ...formBody(), requestId: crypto.randomUUID(), deferValidation: true };
  await savePlan(body, state.job, selectionRevision, state.picked.title || state.picked.id);
});

async function savePlan(body, job, revision, title) {
  if (state.saving) return;
  state.saving = true;
  state.localSave = { title, retry: () => savePlan(body, job, revision, title) };
  ++jobsRevision;
  $("jobs-filter").value = "all";
  state.jobsPage = 1;
  renderJobs();
  $("jobs").scrollTop = 0;
  syncGates();
  clearTimeout(previewTimer);
  previewRevision++;
  $("form-error").textContent = "";
  $("save-state").hidden = true;
  try {
    // Paint the honest local placeholder before any backend validation starts.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const path = job ? `/api/jobs/${encodeURIComponent(job.id)}` : "/api/jobs";
    const { job: saved } = await api(path, { method: "POST", body: JSON.stringify(body) });
    state.localSave = null;
    if (revision === selectionRevision) {
      pick(state.picked, saved);
      revision = selectionRevision;
      $("save-state").textContent = "计划已保存，待自动校验。";
      $("save-state").hidden = false;
      $("save-state").focus();
    }
    await activateSavedJob(saved);
    if (revision === selectionRevision) $("save-state").textContent = job ? "已覆盖并排入计划。" : "已排入计划。";
  } catch (err) {
    if (state.localSave) {
      state.localSave.error = err.message;
      renderJobs();
    }
    if (revision === selectionRevision) $("form-error").textContent = err.message;
  } finally {
    state.saving = false;
    if (state.localSave) renderJobs();
    syncGates();
  }
}

syncWhen();
showFire();
syncGates();
loadAll();
loadJobs();
setInterval(loadJobs, 3000);
