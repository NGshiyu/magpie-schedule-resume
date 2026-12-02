const $ = (id) => document.getElementById(id);
const state = { sessions: [], quotas: [], jobs: [], picked: null, theme: "" };

const params = new URLSearchParams(location.search);
if (params.get("theme") === "dark" || params.get("theme") === "light") {
  document.documentElement.dataset.theme = params.get("theme");
}

function when(iso) {
  const t = Date.parse(iso);
  if (!t) return "";
  const sec = Math.round((Date.now() - t) / 1000);
  if (sec < 60) return "刚刚";
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟前`;
  if (sec < 86400) return `${Math.round(sec / 3600)} 小时前`;
  return `${Math.round(sec / 86400)} 天前`;
}

async function api(path, opts) {
  const res = await fetch(path, {
    ...opts,
    headers: { "content-type": "application/json", ...(opts?.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function formBody() {
  const target = document.querySelector("input[name=target]:checked")?.value || "";
  return {
    agent: state.picked.agent,
    id: state.picked.id,
    h: $("h").value,
    m: $("m").value,
    s: $("s").value,
    at: $("at").value,
    wait: $("use-quota").checked ? $("quota").value : "",
    target,
    args: $("args").value,
  };
}

function renderGroups() {
  const q = $("q").value.trim().toLowerCase();
  const box = $("groups");
  box.replaceChildren();
  const groups = new Map();
  for (const s of state.sessions) {
    const title = String(s.title || "");
    if (q && !title.toLowerCase().includes(q)) continue;
    const key = s.agent || "unknown";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  if (!state.sessions.length) return;
  if (!groups.size) {
    $("list-state").textContent = "没有标题对得上的会话。";
    return;
  }
  $("list-state").textContent = `${[...groups.values()].reduce((n, a) => n + a.length, 0)} 条`;
  for (const [agent, rows] of groups) {
    const details = document.createElement("details");
    details.open = true;
    const summary = document.createElement("summary");
    summary.textContent = `${agent} · ${rows.length}`;
    details.append(summary);
    for (const s of rows) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "session";
      btn.setAttribute("aria-pressed", state.picked?.id === s.id && state.picked?.agent === s.agent ? "true" : "false");
      const title = document.createElement("span");
      title.textContent = s.title || s.id;
      const meta = document.createElement("small");
      const folder = String(s.cwd || "").split("/").filter(Boolean).pop() || "";
      meta.textContent = `${when(s.last)} · ${folder}`;
      btn.append(title, meta);
      btn.addEventListener("click", () => pick(s));
      details.append(btn);
    }
    box.append(details);
  }
}

function pick(s) {
  state.picked = s;
  $("empty").hidden = true;
  $("form").hidden = false;
  $("picked-title").textContent = s.title || s.id;
  $("picked-meta").textContent = `${s.agent} · ${s.cwd || "没有目录"}`;
  const agents = $("agents");
  agents.replaceChildren();
  const choices = [{ agent: "", label: `原会话（${s.agent}）` }].concat(
    (s.carry || []).map((c) => ({
      agent: c.agent,
      label: c.convert ? `${c.agent}（转换后新会话）` : `${c.agent}（原文件继续）`,
    })),
  );
  for (const c of choices) {
    const label = document.createElement("label");
    label.className = "agent-pick";
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "target";
    input.value = c.agent;
    if (!c.agent) input.checked = true;
    input.addEventListener("change", refreshPreview);
    label.append(input, document.createTextNode(c.label));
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
  renderGroups();
  refreshPreview();
}

let previewTimer = 0;
function refreshPreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    if (!state.picked) return;
    try {
      const view = await api("/api/preview", { method: "POST", body: JSON.stringify(formBody()) });
      const whenAt = new Date(view.fireAt);
      const line = view.command || view.note || "";
      $("preview").textContent = `${whenAt.toLocaleString()} 开始。${view.note ? `${view.note} ` : ""}${line}`;
      $("form-error").textContent = "";
    } catch (err) {
      $("preview").textContent = "";
      $("form-error").textContent = err.message;
    }
  }, 250);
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
    const who = job.target ? `交给 ${job.target}` : `原会话 ${job.agent}`;
    const fire = job.fireAt ? new Date(job.fireAt).toLocaleString() : "";
    meta.textContent = `${who}${job.wait ? ` · 额度 ${job.wait}` : ""} · ${fire}`;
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
          $("form-error").textContent = err.message;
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
    const sessions = await api("/api/sessions?limit=300");
    state.sessions = sessions.sessions || [];
    $("list-state").textContent = state.sessions.length ? "" : "magpie sessions 没有返回会话。";
    renderGroups();
    const quotas = await api("/api/quotas").catch((err) => ({ quotas: [], error: err.message }));
    state.quotas = quotas.quotas || [];
    const select = $("quota");
    select.replaceChildren();
    if (!state.quotas.length) {
      const opt = document.createElement("option");
      opt.textContent = quotas.error || "没有读到额度";
      opt.value = "";
      select.append(opt);
    } else {
      for (const q of state.quotas) {
        const opt = document.createElement("option");
        opt.value = q.id;
        opt.textContent = q.label;
        select.append(opt);
      }
    }
    await loadJobs();
  } catch (err) {
    $("list-state").textContent = err.message;
  }
}

$("q").addEventListener("input", renderGroups);
$("reload").addEventListener("click", loadAll);
for (const id of ["h", "m", "s", "at", "args", "quota"]) {
  $(id).addEventListener("input", refreshPreview);
  $(id).addEventListener("change", refreshPreview);
}
$("use-quota").addEventListener("change", () => {
  $("quota").disabled = !$("use-quota").checked;
  refreshPreview();
});
$("form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = $("plan");
  btn.disabled = true;
  $("form-error").textContent = "";
  try {
    await api("/api/jobs", { method: "POST", body: JSON.stringify(formBody()) });
    await loadJobs();
  } catch (err) {
    $("form-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

loadAll();
setInterval(() => loadJobs().catch(() => {}), 3000);
