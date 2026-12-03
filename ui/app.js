import { argsHelp, clockMillis, delaySeconds } from "/schedule.mjs";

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
  page: 1,
  jobsPage: 1,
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
    btn.addEventListener("click", () => pick(s));
    box.append(btn);
  }
}

const statusLabels = {
  scheduled: "等待时刻", "waiting-quota": "等待额度", running: "正在打开",
  done: "已打开终端", failed: "失败", cancelled: "已取消",
};

function statusIcon(status) {
  const img = document.createElement("img");
  img.src = status === "done" ? "/status-done.svg"
    : status === "cancelled" ? "/status-cancelled.svg"
    : status === "failed" ? "/status-failed.svg" : "/status-clock.svg";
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

function canEdit(job) {
  return job.status === "scheduled" || job.status === "waiting-quota";
}

function syncGates() {
  const { job, sessionMissing, saving } = state;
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
  btn.disabled = locked || saving || (!timed && !$("use-quota").checked);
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
  for (const [id, fallback] of [["h", 2], ["m", 0], ["s", 0]]) $(id).value = String(saved?.[id] ?? fallback);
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

function showFire() {
  const timing = timingFields();
  const line = $("fire-line");
  line.textContent = " ";
  if (timing.when === "none") return;
  try {
    const t = state.job && state.timingKey === JSON.stringify(timing) ? state.job.fireAt
      : timing.when === "clock" ? clockMillis(timing.date, timing.hour, timing.minute, timing.ap)
        : Date.now() + delaySeconds(timing.h, timing.m, timing.s) * 1000;
    const date = new Date(t);
    line.textContent = Number.isFinite(date.getTime()) ? `${date.toLocaleString()} 开始` : "定时无效";
  } catch (err) {
    line.textContent = err.message;
  }
}

function formBody() {
  const use = $("use-quota").checked;
  const gates = use ? selectedGates() : [];
  const timing = timingFields();
  const legacy = use && !gates.length && typeof state.job?.wait === "string";
  return {
    ...timing,
    agent: state.picked.agent,
    id: state.picked.id,
    jobId: state.job?.id,
    keepTime: Boolean(state.job && state.timingKey === JSON.stringify(timing)),
    waitOn: use && !legacy,
    wait: legacy ? state.job.wait : undefined,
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
  $("preview-note").hidden = true;
  $("form-error").textContent = " ";
  if (!state.picked) return;
  const target = document.querySelector("input[name=target]:checked")?.value || state.picked.agent;
  const help = argsHelp(target);
  $("args-hint").textContent = help.hint;
  $("args").placeholder = help.placeholder;
  if (state.job && (state.sessionMissing || !canEdit(state.job))) {
    $("preview").textContent = state.job.command || state.job.preview || "-";
    $("cmd-label").textContent = "计划命令:";
    return;
  }
  $("cmd-label").textContent = state.job ? "计划命令:" : "将执行";
  if (!$("use-when").checked && !$("use-quota").checked) return;
  const picked = state.picked;
  previewTimer = setTimeout(async () => {
    if (revision !== previewRevision || state.picked !== picked) return;
    const body = formBody();
    try {
      const view = await api("/api/preview", { method: "POST", body: JSON.stringify(body) });
      if (revision !== previewRevision || state.picked !== picked) return;
      const command = view.fireError ? "" : view.command || "";
      $("preview").textContent = command || "-";
      $("preview-note").textContent = view.note || "";
      $("preview-note").hidden = !$("preview-note").textContent;
      $("form-error").textContent = view.fireError || " ";
    } catch (err) {
      if (revision !== previewRevision || state.picked !== picked) return;
      $("preview").textContent = "-";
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
  $("picked-title").focus();
}

function markJob() {
  for (const button of $("jobs").querySelectorAll(".job-open")) {
    button.setAttribute("aria-pressed", String(button.dataset.id === state.job?.id));
  }
}

const deletingJobs = new Set();

function renderJobs() {
  const list = $("jobs");
  list.replaceChildren();
  const filter = $("jobs-filter").value;
  const jobs = state.jobs.filter((job) => filter === "done" ? job.status === "done"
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
    open.addEventListener("click", () => openJob(job));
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
    const actions = document.createElement("div");
    actions.className = "job-actions";
    if (job.status === "scheduled" || job.status === "waiting-quota" || job.status === "running") {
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
    deleteIcon.src = "/action-delete.svg";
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
  }
  markJob();
}

let jobsRevision = 0;
async function loadJobs() {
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
  } catch (err) {
    if (revision !== jobsRevision) return;
    $("jobs-state").dataset.loaded = "false";
    $("jobs-state").textContent = `读取计划失败：${err.message}`;
  }
}

async function loadAll() {
  $("list-state").textContent = "正在读取会话…";
  try {
    const [sessions, agents, quotas] = await Promise.all([
      api(`/api/sessions?limit=${state.sessionLimit}`),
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
    if (state.picked && !state.job) {
      const still = state.sessions.find((s) => s.agent === state.picked.agent && s.id === state.picked.id);
      if (still) pick(still);
    }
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
  if ($("plan").disabled) return;
  const revision = selectionRevision;
  const job = state.job;
  state.saving = true;
  syncGates();
  clearTimeout(previewTimer);
  previewRevision++;
  $("form-error").textContent = "";
  $("save-state").hidden = true;
  try {
    const path = job ? `/api/jobs/${encodeURIComponent(job.id)}` : "/api/jobs";
    const { job: saved } = await api(path, { method: "POST", body: JSON.stringify(formBody()) });
    if (revision === selectionRevision) {
      if (job) pick(state.picked, saved);
      $("save-state").textContent = job ? "已覆盖此计划。" : "已排入计划。";
      $("save-state").hidden = false;
      $("save-state").focus();
    }
    await loadJobs();
  } catch (err) {
    if (revision === selectionRevision) $("form-error").textContent = err.message;
  } finally {
    state.saving = false;
    syncGates();
  }
});

syncWhen();
showFire();
syncGates();
loadAll();
loadJobs();
setInterval(loadJobs, 3000);
