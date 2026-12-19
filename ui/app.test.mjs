import assert from "node:assert/strict";
import fs from "node:fs";
import { webcrypto } from "node:crypto";
import vm from "node:vm";
import test from "node:test";
import { argsHelp, carryNote, localTimestamp, planPreview, previewLoading } from "../lib/schedule.mjs";

function page({ token = "old-token", href = "http://127.0.0.1:3488/?theme=light" } = {}) {
  const elements = new Map();
  const formHandlers = new Map();
  let focused;
  const makeElement = (tag = "div") => ({
    tagName: tag.toUpperCase(), value: "", textContent: "", hidden: false, dataset: {}, children: [], handlers: {},
    get src() { return this.source ? new URL(this.source, href).pathname : ""; },
    set src(value) { this.source = value; },
    addEventListener(type, handler) { this.handlers[type] = handler; },
    append(...children) { children.forEach(child => { child.parentElement = this; }); this.children.push(...children); },
    replaceChildren(...children) { this.children = []; this.append(...children); },
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    focus() { focused = this; }, scrollIntoView(options) { this.scrolled = options; },
    click() { return this.handlers.click?.({ target: this }); },
    matches(selector) {
      if (selector.startsWith(".")) return (this.className || "").split(" ").includes(selector.slice(1));
      if (selector === "input:checked") return this.tagName === "INPUT" && this.checked;
      if (selector === '[aria-pressed="true"]') return this.attributes["aria-pressed"] === "true";
      return false;
    },
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); },
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0]; },
  });
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      ...makeElement(),
      addEventListener(type, handler) {
        this.handlers[type] = handler;
        if (id === "form") formHandlers.set(type, handler);
      },
    });
    return elements.get(id);
  };
  const target = { value: "" };
  const radios = {
    when: [{ name: "when", value: "delay", checked: true }, { name: "when", value: "clock" }],
    op: [{ name: "op", value: "and", checked: true }, { name: "op", value: "or" }],
  };
  const timers = new Map();
  const requests = [];
  const frames = [];
  let timerId = 0;
  const navigations = [];
  const context = vm.createContext({
    crypto: webcrypto, TextEncoder, AbortSignal, __SR_TOKEN: token,
    argsHelp, carryNote, localTimestamp, planPreview, previewLoading, URLSearchParams, URL,
    location: { href, search: new URL(href).search, replace(url) { navigations.push(String(url)); } },
    window: { confirm: () => { throw new Error("sandbox blocks native confirm"); } },
    document: {
      documentElement: { dataset: {} },
      get activeElement() { return focused; },
      createElement: makeElement,
      getElementById: element, addEventListener() {},
      querySelector(selector) {
        const name = /name=(\w+)/.exec(selector)?.[1];
        if (name === "target") return target;
        return radios[name]?.find((r) => r.checked) || null;
      },
      querySelectorAll: (selector) => radios[/name=(\w+)/.exec(selector)?.[1]] || [],
    },
    requestAnimationFrame(callback) { frames.push(callback); },
    setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    fetch(path, options) {
      const url = new URL(path, href);
      return new Promise((resolve, reject) => requests.push({
        path: url.pathname + url.search, method: options?.method, body: options?.body ? JSON.parse(options.body) : undefined, reject,
        resolve: (body, status = 200) => resolve({ ok: status >= 200 && status < 300, status, json: async () => body }),
      }));
    },
  });
  // Run the actual UI functions without startup polling or a live server.
  const source = fs.readFileSync(new URL("./app.js", import.meta.url), "utf8")
    .replace(/^import .*\n/, "");
  vm.runInContext(source.slice(0, source.lastIndexOf("\nsyncWhen();")), context);
  vm.runInContext('state.picked = { agent: "claude", id: "original" };', context);
  element("args").value = "--test value";
  element("use-when").checked = true;
  return {
    element, requests, navigations, focused: () => focused,
    frame: () => frames.shift()(),
    evaluate: (script) => vm.runInContext(script, context),
    refresh: () => vm.runInContext("refreshPreview()", context),
    select(value) {
      target.value = value;
      formHandlers.get("change")({ target: { name: "target", value } });
    },
    deselect: () => vm.runInContext("state.picked = null; refreshPreview()", context),
    fire() {
      const [id, callback] = [...timers.entries()].at(-1);
      timers.delete(id);
      return callback();
    },
  };
}

test("page assets, module imports, icons and API calls retain the service proxy path", async () => {
  const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const script = fs.readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(match => match[1]);
  assets.push(script.match(/^import .* from "([^"]+)"/)[1]);
  for (const prefix of ["/", "/_magpie/service/test/"]) {
    const href = `https://example.test${prefix}?theme=dark`;
    assert.deepEqual(assets.map(asset => new URL(asset, href).pathname),
      ["app.css", "app.js", "schedule.mjs"].map(file => prefix + file));
    const p = page({ href });
    p.evaluate("state.agents = [{ id: 'claude', icon: 'claude.svg' }]");
    assert.equal(p.evaluate("iconEl('claude').src"), prefix + "icons/claude.svg");
    for (const [status, file] of Object.entries({ done: "done", cancelled: "cancelled", failed: "failed", scheduled: "clock" })) {
      assert.equal(p.evaluate(`statusIcon('${status}').src`), prefix + `status-${file}.svg`);
    }
    p.evaluate("state.jobs = [{ id: 'one', status: 'scheduled' }]; renderJobs()");
    assert.equal(p.element("jobs").querySelector(".job-delete").children[0].src, prefix + "action-delete.svg");
    const sessions = p.evaluate('api("/api/sessions?limit=300")');
    assert.equal(p.requests[0].path, prefix + "api/sessions?limit=300");
    p.requests[0].resolve({ sessions: [{ id: "visible-session" }] });
    assert.equal((await sessions).sessions[0].id, "visible-session");
  }
});

test("bridge navigation preserves the service directory and query without waiting for port options", async () => {
  const source = fs.readFileSync(new URL("../page/boot.js", import.meta.url), "utf8");
  for (const service of ["https://example.test/_magpie/service/test", "https://example.test/_magpie/service/test/?route=fixture"]) {
    const navigations = [];
    let optionReads = 0;
    await vm.runInNewContext(source, {
      URL, URLSearchParams,
      window: { magpie: { ready: Promise.resolve({ dark: true }), service,
        options: { get() { optionReads++; return {}; } } } },
      location: { replace(url) { navigations.push(url); } },
      setInterval() {},
    });
    const expected = new URL(service);
    expected.pathname = "/_magpie/service/test/";
    expected.searchParams.set("theme", "dark");
    assert.deepEqual(navigations, [expected.href]);
    assert.equal(optionReads, 0);
  }
});

test("saved quota summaries keep users without live quota data", () => {
  const p = page();
  const text = p.evaluate(`waitText({ op: 'or', gates: [
    { account: 'codex/alice / Team', window: '5 hours' },
    { account: 'codex/bob', window: '5 hours' }
  ] })`);
  assert.equal(text, "额度任一：codex/alice / Team 5 hours、codex/bob 5 hours");
  assert.equal(p.evaluate("waitText('codex/alice')"), "额度 codex/alice");
});

test("logs show local timestamps, empty history and keep expansion and focus on polling", async () => {
  const p = page();
  p.evaluate("state.jobs = [{ id: 'one', status: 'scheduled' }]; renderJobs()");
  const details = p.element("jobs").querySelector(".job-log");
  const summary = details.querySelector(".job-log-summary");
  assert.equal(details.tagName, "DETAILS");
  assert.equal(summary.tagName, "SUMMARY");
  assert.equal(details.children[1].children[0].textContent, "暂无日志");
  details.open = true;
  summary.focus();
  const loading = p.evaluate("loadJobs()");
  p.requests[0].resolve({ jobs: [{ id: "one", status: "waiting-quota", log: ["2026-12-03T10:00:00.000Z 额度判断 <script>literal</script>", "legacy entry"] }] });
  await loading;
  assert.equal(p.element("jobs").querySelector(".job-log"), details);
  assert.equal(details.open, true);
  assert.equal(p.focused(), summary);
  assert.equal(summary.textContent, "日志（2）");
  const rows = details.children[1].children;
  assert.equal(rows[0].children[0].tagName, "TIME");
  assert.equal(rows[0].children[0].dateTime, "2026-12-03T10:00:00.000Z");
  assert.equal(rows[0].children[1].textContent, "额度判断 <script>literal</script>");
  assert.equal(rows[1].textContent, "legacy entry");
  assert.equal(rows.length, 2);
});

test("saving renders the returned plan before dispatch and ignores stale polling", async () => {
  const p = page();
  p.element("jobs-filter").value = "done";
  p.evaluate("state.jobsPage = 9");
  const stale = p.evaluate("loadJobs()");
  const saving = p.element("form").handlers.submit({ preventDefault() {} });
  await p.element("form").handlers.submit({ preventDefault() {} });
  assert.equal(p.requests.length, 1, "no POST before placeholder paint");
  assert.match(p.element("jobs").children[0].children[0].textContent, /正在保存（尚未确认入队）/);
  assert.equal(p.element("jobs-filter").value, "all");
  assert.equal(p.element("jobs-page").textContent, "1/1");
  p.frame(); p.frame();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.requests.length, 2);
  const saved = { id: "new", agent: "claude", sessionId: "original", title: "New plan", status: "pending-activation", activation: "version", timing: { when: "delay", h: 0, m: 0, s: 0 } };
  p.requests[1].resolve({ job: saved });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.element("jobs").querySelector(".job-open").dataset.id, "new");
  assert.equal(p.element("jobs-filter").value, "all");
  assert.equal(p.element("jobs-page").textContent, "1/1");
  assert.match(p.element("save-state").textContent, /待自动校验/);
  assert.equal(p.requests[1].body.deferValidation, true);
  p.requests[0].resolve({ jobs: [] });
  await stale;
  await p.evaluate("loadJobs()");
  assert.equal(p.element("jobs").children.length, 1);
  p.frame();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.requests.length, 2);
  p.frame();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.requests[2].path, "/api/jobs/new/activate");
  assert.equal(p.requests[2].body.activation, "version");
  p.requests[2].reject(new Error("offline"));
  await saving;
  assert.equal(p.evaluate("state.saving"), false);
  assert.match(p.element("jobs-state").textContent, /调度未确认.*offline/);
  assert.notEqual(p.element("save-state").textContent, "已排入计划。");
  assert.equal(p.element("jobs").querySelector(".job-activate"), undefined);
  const retry = p.evaluate("loadJobs()");
  p.requests[3].resolve({ jobs: [saved] });
  await new Promise(resolve => setImmediate(resolve));
  await p.evaluate("loadJobs()");
  p.frame(); p.frame();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.requests.length, 5);
  p.requests[4].resolve({ job: { ...saved, status: "scheduled" } });
  await retry;
  assert.equal(p.element("jobs").querySelector(".job-activate"), undefined);
  assert.equal(p.evaluate("state.job.status"), "scheduled");
});

test("loading legacy pending plans displays each before automatic dispatch", async () => {
  const p = page();
  p.element("jobs-filter").value = "done";
  const jobs = ["one", "two"].map(id => ({ id, status: "pending-activation", activation: id }));
  const loading = p.evaluate("loadJobs()");
  p.requests[0].resolve({ jobs });
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < jobs.length; i++) {
    assert.equal(p.element("jobs").querySelector(".job-open").dataset.id, jobs[i].id);
    assert.equal(p.element("jobs").querySelector(".job-activate"), undefined);
    assert.equal(p.requests.length, i + 1);
    p.frame();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.requests.length, i + 1);
    p.frame();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(p.requests[i + 1].path, `/api/jobs/${jobs[i].id}/activate`);
    p.requests[i + 1].resolve({ job: { ...jobs[i], status: "scheduled" } });
    await new Promise(resolve => setImmediate(resolve));
  }
  await loading;
  assert.equal(p.evaluate("activatingJobs.size"), 0);
  assert.equal(p.evaluate("state.jobs.every(job => job.status === 'scheduled')"), true);
});

test("activation retry renders the completed command and invalidates pending previews", async () => {
  const p = page();
  p.refresh();
  const preview = p.fire();
  p.evaluate(`pick(state.picked, { id: 'one', status: 'pending-activation', activation: 'v',
    preview: 'claude --resume <新会话>', carry: true, timing: { when: 'delay', h: 0, m: 0, s: 0 } });`);
  const activating = p.evaluate("activateSavedJob(state.job)");
  p.frame(); p.frame();
  await new Promise(resolve => setImmediate(resolve));
  const done = { id: "one", status: "done", activation: "v", command: "claude --resume actual", carry: true };
  p.requests[1].resolve({ job: done });
  await activating;
  assert.match(p.element("preview").textContent, /claude --resume actual/);
  p.requests[0].resolve({ command: "claude --resume <新会话>" });
  await preview;
  const polling = p.evaluate("loadJobs()");
  p.requests[2].resolve({ jobs: [done] });
  await polling;
  assert.match(p.element("preview").textContent, /claude --resume actual/);
  assert.doesNotMatch(p.element("preview").textContent, /<新会话>/);
});

test("successful saves reset saving without depending on a follow-up list request", async () => {
  const p = page();
  const saving = p.element("form").handlers.submit({ preventDefault() {} });
  p.frame(); p.frame();
  await new Promise(resolve => setImmediate(resolve));
  const saved = { id: "new", status: "pending-activation", activation: "v", timing: { when: "delay", h: 0, m: 0, s: 0 } };
  p.requests[0].resolve({ job: saved });
  await new Promise(resolve => setImmediate(resolve));
  p.frame(); p.frame();
  await new Promise(resolve => setImmediate(resolve));
  p.requests[1].resolve({ job: { ...saved, status: "scheduled" } });
  await saving;
  assert.equal(p.requests.length, 2);
  assert.equal(p.evaluate("state.saving"), false);
  assert.equal(p.element("save-state").textContent, "已排入计划。");
  assert.equal(p.element("plan").disabled, false);
});

test("saving placeholder survives slow validation, polling and retry", async (t) => {
  const p = page();
  const start = performance.now();
  const saving = p.element("form").handlers.submit({ preventDefault() {} });
  const appeared = performance.now() - start;
  assert.match(p.element("jobs").children[0].children[0].textContent, /正在保存/);
  assert.equal(p.requests.length, 0);
  p.frame(); p.frame();
  await new Promise(resolve => setImmediate(resolve));
  const first = p.requests[0].body;
  await new Promise(resolve => setTimeout(resolve, 200));
  await p.evaluate("loadJobs()");
  assert.equal(p.requests.length, 1);
  assert.match(p.element("jobs").children[0].children[0].textContent, /尚未确认入队/);
  p.requests[0].reject(new Error("offline"));
  await saving;
  assert.match(p.element("jobs").children[0].children[0].textContent, /保存未确认.*offline/);
  const poll = p.evaluate("loadJobs()");
  p.requests[1].resolve({ jobs: [] });
  await poll;
  const retry = p.element("jobs").children[0].children[1].click();
  p.frame(); p.frame();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(p.requests[2].body, first);
  p.requests[2].resolve({ job: { id: "retried", status: "pending-activation", activation: "v" } });
  await new Promise(resolve => setImmediate(resolve));
  p.frame(); p.frame();
  await new Promise(resolve => setImmediate(resolve));
  p.requests[3].resolve({ job: { id: "retried", status: "scheduled" } });
  await retry;
  assert.equal(p.evaluate("state.localSave"), null);
  assert.equal(p.element("jobs").children.length, 1);
  t.diagnostic(`local placeholder=${appeared.toFixed(1)}ms; unconfirmed network held for 200ms`);
});

test("plans filter and paginate with commands inside their main button", () => {
  const p = page();
  p.evaluate(`state.jobs = Array.from({ length: 23 }, (_, i) => ({
    id: String(i), title: 'Plan ' + i, agent: 'claude', status: i < 12 ? 'done' : 'scheduled',
    preview: 'claude --resume ' + i
  })); renderJobs();`);
  assert.equal(p.element("jobs").children.length, 10);
  assert.equal(p.element("jobs-page").textContent, "1/3");
  const first = p.element("jobs").children[0].children[0];
  assert.equal(first.children[0].children[0].src, "/status-done.svg");
  assert.equal(first.children[0].children[0].alt, "");
  assert.equal(first.children[2].textContent, "计划命令:\nclaude --resume 0");
  assert.equal(first.children[2].className, "job-command secondary");
  assert.equal(first.children[0].children[1].className, "clamp");
  p.element("jobs-next").handlers.click();
  p.element("jobs-next").handlers.click();
  assert.equal(p.element("jobs").children.length, 3);
  p.element("jobs-filter").value = "pending";
  p.element("jobs-filter").handlers.change();
  assert.equal(p.element("jobs-page").textContent, "1/2");
  assert.equal(p.element("jobs").children[0].children[0].children[0].children[0].src, "/status-clock.svg");
  p.element("jobs-next").handlers.click();
  p.evaluate("state.jobs.pop(); renderJobs();");
  assert.equal(p.element("jobs-page").textContent, "1/1");
  p.element("jobs-filter").value = "done";
  p.element("jobs-filter").handlers.change();
  assert.equal(p.element("jobs-state").textContent, "12 条计划");
  p.element("jobs-page-size").value = "20";
  p.element("jobs-page-size").handlers.change();
  assert.equal(p.element("jobs").children.length, 12);
  p.evaluate("state.jobs = []; renderJobs();");
  assert.equal(p.element("jobs").children.length, 0);
  assert.equal(p.element("jobs-next").disabled, true);
});

test("plan deletion is immediate, blocks duplicates, retries failures and ignores stale lists", async () => {
  const p = page();
  p.evaluate("state.jobs = [{ id: 'one', status: 'done', title: 'One' }]; renderJobs();");
  const remove = p.element("jobs").children[0].children.at(-1).children.at(-1);
  const failed = remove.handlers.click();
  await remove.handlers.click();
  p.evaluate("renderJobs()");
  const replacement = p.element("jobs").children[0].children.at(-1).children.at(-1);
  assert.equal(replacement.disabled, true);
  await replacement.handlers.click();
  assert.equal(p.requests.length, 1);
  assert.equal(p.requests[0].method, "DELETE");
  assert.equal(p.element("jobs").children.length, 1);
  p.requests[0].reject(new Error("disk unavailable"));
  await failed;
  assert.match(p.element("jobs-state").textContent, /删除失败/);
  assert.equal(remove.disabled, false);
  assert.equal(replacement.disabled, false);
  const stale = p.evaluate("loadJobs()");
  const success = replacement.handlers.click();
  p.requests[2].resolve({});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p.requests[3].path, "/api/jobs");
  assert.equal(p.element("jobs").children.length, 0);
  p.requests[1].resolve({ jobs: [{ id: "one", status: "done" }] });
  await stale;
  assert.equal(p.element("jobs").children.length, 0);
  p.requests[3].resolve({ jobs: [] });
  await success;
  assert.equal(p.element("jobs").children.length, 0);
});

test("deleted plans cannot reopen from a pending session lookup", async () => {
  const p = page();
  p.evaluate("state.jobs = [{ id: 'one', agent: 'claude', sessionId: 'source', status: 'done' }]; renderJobs();");
  const opening = p.element("jobs").children[0].children[0].handlers.click();
  const deleting = p.element("jobs").children[0].children.at(-1).children.at(-1).handlers.click();
  p.requests[1].resolve({});
  await new Promise(resolve => setImmediate(resolve));
  p.requests[0].resolve({ sessions: [{ agent: "claude", id: "source" }] });
  await opening;
  assert.equal(p.evaluate("state.job"), null);
  assert.equal(p.element("jobs").children.length, 0);
  p.requests[2].resolve({ jobs: [] });
  await deleting;
});

test("plan status icons distinguish cancellation and failure without losing status text", () => {
  const p = page();
  p.evaluate(`state.jobs = ['scheduled', 'waiting-quota', 'running', 'done', 'cancelled', 'failed', 'future'].map(status => ({ id: status, status, title: 'Plan' })); renderJobs();`);
  const titles = p.element("jobs").children.map(li => li.children[0].children[0]);
  assert.deepEqual(titles.map(title => title.children[0].src), [
    '/status-clock.svg', '/status-clock.svg', '/status-clock.svg', '/status-done.svg',
    '/status-cancelled.svg', '/status-failed.svg', '/status-clock.svg',
  ]);
  assert.deepEqual(titles.map(title => title.children[1].textContent), [
    '等待时刻 · Plan', '等待额度 · Plan', '正在打开 · Plan', '已打开终端 · Plan',
    '已取消 · Plan', '失败 · Plan', 'future · Plan',
  ]);
});

test("picked status follows polling without losing edits and clears on exit", async () => {
  const p = page();
  p.evaluate(`state.agents = [{ id: 'claude', name: 'Claude', icon: 'claude.svg' }];
    pick({ agent: 'claude', id: 'source' }, { id: 'one', status: 'scheduled', preview: 'resume' });`);
  assert.equal(p.element("picked-status").children[0].alt, "等待时刻");
  assert.equal(p.element("picked-icon").children[0].src, "/icons/claude.svg");
  assert.equal(p.element("cmd-label").textContent, "计划");
  p.element("args").value = "--unsaved";
  for (const status of ["waiting-quota", "done", "failed", "cancelled"]) {
    const loading = p.evaluate("loadJobs()");
    p.requests.at(-1).resolve({ jobs: [{ id: "one", status, preview: "resume" }] });
    await loading;
    const expected = { "waiting-quota": "等待额度", done: "已打开终端", failed: "失败", cancelled: "已取消" };
    assert.equal(p.element("picked-status").children[0].alt, expected[status]);
    if (status === "waiting-quota") assert.equal(p.element("args").value, "--unsaved");
    assert.equal(p.element("picked-icon").children[0].src, "/icons/claude.svg");
  }
  p.element("exit-edit").handlers.click();
  assert.equal(p.element("picked-status").hidden, true);
  assert.equal(p.element("picked-status").children.length, 0);
  p.evaluate(`pick(state.picked, { id: 'one', status: 'done' }); clearPick();`);
  assert.equal(p.element("picked-status").children.length, 0);
});

test("agent choices keep names compact and unavailable choices accessible", () => {
  const p = page();
  p.evaluate(`state.agents = [{ id: 'claude', name: 'Claude', icon: 'claude.svg' }];
    pick({ agent: 'claude', id: 'source', carry: [{ agent: 'codex' }] },
      { id: 'one', status: 'scheduled', target: 'missing' });`);
  const choices = p.element("agents").children;
  assert.deepEqual(choices.map(label => label.children.at(-1).textContent), ["Claude", "codex", "missing"]);
  assert.equal(choices[0].children[0].className, "live");
  assert.equal(choices[0].children[1].attributes["aria-label"], "Claude，原会话智能体");
  assert.equal(choices[0].children[2].src, "/icons/claude.svg");
  assert.equal(choices[2].children[0].disabled, true);
  assert.equal(choices[2].children[0].attributes["aria-label"], "missing，不可接管");
  assert.equal(choices[2].children[0].attributes["aria-describedby"], "agents-hint");
});

test("cancel keeps action icons, reports failure and leaves only right-side deletion on success", async () => {
  const p = page();
  p.evaluate(`state.jobs = [{ id: 'one', status: 'scheduled' }]; renderJobs();`);
  const actions = p.element("jobs").children[0].children.at(-1);
  assert.equal(actions.className, "job-actions");
  const [cancel, remove] = actions.children;
  assert.equal(cancel.className, "ghost job-cancel");
  assert.equal(cancel.children[0].src, "/status-cancelled.svg");
  assert.equal(cancel.children[1].textContent, "取消");
  assert.equal(remove.className, "ghost job-delete");
  assert.equal(remove.children[0].src, "/action-delete.svg");
  assert.equal(remove.children[1].textContent, "删除");
  const failed = cancel.handlers.click();
  assert.equal(p.requests[0].path, "/api/jobs/one/cancel");
  assert.equal(p.requests[0].method, "POST");
  p.requests[0].reject(new Error("cancel failed"));
  await failed;
  assert.equal(cancel.disabled, false);
  assert.equal(p.element("jobs-state").textContent, "cancel failed");
  const success = cancel.handlers.click();
  p.requests[1].resolve({});
  await new Promise(resolve => setImmediate(resolve));
  p.requests[2].resolve({ jobs: [{ id: "one", status: "cancelled" }] });
  await success;
  const remaining = p.element("jobs").children[0].children.at(-1).children;
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].className, "ghost job-delete");
});

test("target changes update help and placeholder without replacing entered args", () => {
  const p = page();
  for (const target of ["", "codex", "grok", "stepcode", "unknown", ""]) {
    p.select(target);
    const help = argsHelp(target || "claude");
    assert.equal(p.element("args-hint").textContent, help.hint);
    assert.equal(p.element("args").placeholder, help.placeholder);
    assert.equal(p.element("args").value, "--test value");
  }
});

test("late preview successes and errors cannot overwrite the current target", async () => {
  for (const failOld of [false, true]) {
    const p = page();
    p.refresh();
    const old = p.fire();
    p.select("codex");
    assert.equal(p.element("preview").hidden, false);
    assert.equal(p.element("preview").textContent, "-");
    const current = p.fire();
    assert.equal(p.requests[1].body.target, "codex");
    assert.equal(p.requests[1].body.agent, "claude");
    assert.equal(p.requests[1].body.args, "--test value");
    p.requests[1].resolve({ command: "codex resume '--test' 'value' sid" });
    await current;
    if (failOld) p.requests[0].reject(new Error("stale error"));
    else p.requests[0].resolve({ command: "stale command", fireError: "stale error" });
    await old;
    assert.equal(p.element("preview").textContent, "将执行 codex resume '--test' 'value' sid");
    assert.equal(p.element("preview").hidden, false);
    assert.equal(p.element("form-error").textContent, " ");
  }
});

test("a restored plan preserves its start unless the timing changes", () => {
  const p = page();
  for (const timing of [null, { when: "delay", h: 9000, m: 60, s: 5 },
    { when: "clock", date: "2030-01-01", hour: 4, minute: 45, ap: "pm" }]) {
    p.evaluate(`state.job = { id: "old-job", timing: ${JSON.stringify(timing)}, fireAt: Date.now() };
      state.timingKey = JSON.stringify(restoreTiming(state.job));`);
    const body = p.evaluate("formBody()");
    assert.equal(body.keepTime, true);
    assert.equal(body.jobId, "old-job");
    assert.equal(body.when, timing?.when || "none");
    if (timing?.when === "delay") {
      assert.equal(body.h, "9000");
      assert.equal(body.m, "60");
      p.element("m").value = "59";
      assert.equal(p.evaluate("formBody().keepTime"), false);
    }
  }
});

test("preview invalidation happens before debounce and after deselection", async () => {
  for (const deselect of [false, true]) {
    const p = page();
    p.refresh();
    const old = p.fire();
    if (deselect) p.deselect();
    else p.select("codex");
    p.requests[0].resolve({ command: "stale command" });
    await old;
    assert.equal(p.element("preview").hidden, false);
    assert.equal(p.element("preview").textContent, "-");
    assert.notEqual(p.element("preview").textContent, "stale command");
  }
});

test("preview stays reserved for loading, invalid conditions, unavailable commands and errors", async () => {
  const p = page();
  for (const view of [{ command: "resume", fireError: "invalid time" }, { note: "unavailable" }, null]) {
    p.refresh();
    assert.equal(p.element("preview").textContent, "-");
    assert.equal(p.element("preview").hidden, false);
    assert.equal(p.element("cmd-label").hidden, false);
    const pending = p.fire();
    if (view) p.requests.at(-1).resolve(view);
    else p.requests.at(-1).reject(new Error("network failed"));
    await pending;
    assert.equal(p.element("preview").textContent, "-");
    assert.equal(p.element("preview").hidden, false);
  }
  p.refresh();
  const stale = p.fire();
  p.element("use-when").checked = false;
  p.refresh();
  p.requests.at(-1).resolve({ command: "stale" });
  await stale;
  assert.equal(p.element("preview").textContent, "-");
  assert.equal(p.element("form-error").textContent, " ");
  assert.equal(p.requests.length, 4);
});

test("finished plan details retain the saved command despite an old preview", async () => {
  const p = page();
  p.refresh();
  const old = p.fire();
  p.evaluate("pick(state.picked, { id: 'one', status: 'done', command: 'saved command', preview: 'saved preview' })");
  p.requests[0].resolve({ command: "stale" });
  await old;
  assert.equal(p.element("preview").textContent, "将执行 saved command");
  assert.equal(p.element("preview").hidden, false);
  p.evaluate("pick(state.picked, { id: 'one', status: 'cancelled', preview: 'saved preview' })");
  assert.equal(p.element("preview").textContent, "将执行 saved preview");
  p.evaluate(`pick(state.picked, { id: 'legacy', status: 'done', command: 'saved command', carry: true,
    wait: 'codex/account', fireAt: new Date(2026, 10, 4, 15, 6, 7).getTime(), createdAt: '2026-11-01T00:00:00Z' })`);
  assert.match(p.element("preview").textContent, /2026-11-04 15:06:07/);
  assert.match(p.element("preview").textContent, /在使用 "magpie quota wait 'codex\/account' --quiet" 命令等待额度恢复之后/);
  assert.match(p.element("preview").textContent, /在由 magpie 转换原会话为接管会话之后/);
  assert.match(p.element("preview").textContent, /将执行 saved command/);
  assert.equal(p.element("preview-note").textContent, carryNote);
  assert.equal(p.requests.length, 1);
  p.evaluate("pick(state.picked, { id: 'one', status: 'failed' })");
  assert.equal(p.element("preview").textContent, "-");
});

test("preview shares server time and reserves notes across conversion, loading and errors", async () => {
  const p = page();
  const fireAt = new Date(2026, 10, 4, 15, 6, 7).getTime();
  for (const carry of [true, false]) {
    p.refresh();
    assert.equal(p.element("preview-note").hidden, false);
    assert.equal(p.element("preview-notes").dataset.reserve, carryNote);
    const pending = p.fire();
    p.requests.at(-1).resolve({ command: "resume", carry, note: carry ? carryNote : "", fireAt });
    await pending;
    assert.match(p.element("preview").textContent, /2026-11-04 15:06:07/);
    assert.equal(p.element("fire-line").textContent, "2026-11-04 15:06:07 开始");
    assert.equal(p.element("preview-note").textContent, carry ? carryNote : "");
  }
  p.refresh();
  const pending = p.fire();
  assert.equal(p.element("preview").textContent, previewLoading);
  p.requests.at(-1).reject(new Error("offline"));
  await pending;
  assert.equal(p.element("preview-note").hidden, false);
  assert.equal(p.element("preview-notes").dataset.reserve, carryNote);
});

test("plan description orders time, real quota checks, conversion and launch", () => {
  const fireAt = new Date(2026, 10, 4, 15, 6, 7).getTime();
  const base = { command: "codex resume saved", fireAt, timed: true };
  assert.equal(planPreview(base), "在 2026-11-04 15:06:07（本地时间）之后\n将执行 codex resume saved");
  for (const op of ["and", "or"]) {
    const wait = { op, gates: [{ account: "codex/a", window: "Weekly" }, { account: "codex/b", window: "5 hours" }] };
    const text = planPreview({ ...base, wait, carry: true, agent: "pi", sessionId: "sid1", target: "opencode" });
    assert.ok(text.indexOf("2026-11-04") < text.indexOf("magpie quota --json"));
    assert.match(text, new RegExp(op === "or" ? "任一.*OR" : "全部.*AND"));
    assert.match(text, /codex\/a \/ Weekly、codex\/b \/ 5 hours/);
    assert.ok(text.indexOf("额度恢复之后") < text.indexOf("转换"));
    assert.ok(text.indexOf("转换") < text.indexOf("将执行"));
    assert.match(text, /在由 magpie 转换原会话 pi\/sid1 为 opencode 接管会话之后/);
    assert.doesNotMatch(planPreview({ ...base, timed: false, wait }), /本地时间/);
  }
  assert.equal(
    planPreview({ command: "saved", wait: "a'b" }),
    "在使用 \"magpie quota wait 'a'\\''b' --quiet\" 命令等待额度恢复之后\n将执行 saved",
  );
  assert.equal(planPreview({}), "-");
  assert.match(planPreview({ carry: true }), /在由 magpie 转换原会话为接管会话之后/);
  assert.match(planPreview({ carry: true }), /将执行 转换返回的启动命令/);
});

test("markup and styles keep preview visible, primary exit and compact touch actions", () => {
  const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const css = fs.readFileSync(new URL("./app.css", import.meta.url), "utf8");
  assert.match(html, /<pre id="preview" class="preview">-<\/pre>/);
  assert.match(html, /<button type="button" class="primary" id="exit-edit"/);
  assert.doesNotMatch(html, /<dialog/);
  assert.match(css, /\.conditions > \.block > h2 \{ font-size: 18px/);
  assert.match(css, /h2 \{ font-size: 15px/);
  assert.match(css, /button\[type="submit"\], button\.primary \{/);
  assert.match(css, /button\.ghost \{\s+min-height: 44px/);
  assert.match(css, /\.job-cancel \{[^}]*justify-self: start/);
  assert.match(css, /\.job-delete \{[^}]*justify-self: end/);
  assert.match(css, /\.form-actions \{[^}]*flex-wrap: wrap; gap: 10px/);
  assert.match(css, /\.job-actions button::before \{[^}]*inset: 6px 0/);
  assert.match(css, /#preview-notes::before \{ content: attr\(data-reserve\); visibility: hidden/);
  assert.match(html, /<p id="preview-note"><\/p>/);
});

test("countdown defaults and clearing stay zero without rewriting valid edits", () => {
  const p = page();
  const html = fs.readFileSync(new URL("./index.html", import.meta.url), "utf8");
  p.evaluate("restoreTiming(null)");
  for (const id of ["h", "m", "s"]) {
    assert.match(html, new RegExp(`id="${id}"[^>]*min="0"[^>]*value="0"`));
    const input = p.element(id);
    assert.equal(input.value, "0");
    for (const value of ["", "-2", "NaN"]) {
      input.value = value;
      input.handlers.input();
      assert.equal(input.value, "0");
    }
    input.value = "012";
    input.handlers.input();
    assert.equal(input.value, "012");
    input.handlers.blur();
    assert.equal(input.value, "12");
  }
});

test("list arrows select adjacent rows, retain focus, and ignore unrelated controls", async () => {
  const p = page();
  p.evaluate(`state.agent = 'claude';
    state.sessions = ['a', 'b', 'c'].map(id => ({ agent: 'claude', id }));
    state.jobs = state.sessions.map(s => ({ id: s.id, sessionId: s.id, agent: s.agent, status: 'scheduled' }));
    renderSessions(); renderJobs();`);
  for (const [id, selector] of [["sessions", ".session"], ["jobs", ".job-open"]]) {
    const list = p.element(id);
    const key = (target, name) => {
      let prevented = false;
      list.handlers.keydown({ target, key: name, preventDefault() { prevented = true; } });
      return prevented;
    };
    const first = list.querySelectorAll(selector)[0];
    await first.click();
    assert.equal(p.focused(), list.querySelectorAll(selector)[0], "click keeps focus in its column");
    assert.equal(p.focused().scrolled.block, "nearest");
    assert.equal(key(p.focused(), "ArrowDown"), true);
    assert.equal(p.evaluate(id === "jobs" ? "state.job.id" : "state.picked.id"), "b");
    assert.equal(p.focused(), list.querySelectorAll(selector)[1]);
    key(p.focused(), "ArrowUp");
    assert.equal(p.evaluate("state.picked.id"), "a");
    key(p.focused(), "ArrowUp");
    assert.equal(p.evaluate("state.picked.id"), "a");
    assert.equal(key(p.element("prompt"), "ArrowDown"), false);
    if (id === "jobs") assert.equal(key(list.querySelectorAll(".job-delete")[0], "ArrowDown"), false);
  }
  assert.equal(p.requests.length, 0);
});

test("token reload recovers successive restarts, coalesces failures and never replays writes", async () => {
  let href = "http://127.0.0.1:3488/?theme=dark&sr=1#plans";
  for (const token of ["generation-one", "generation-two", "generation-three"]) {
    const p = page({ token, href });
    const calls = [p.evaluate('api("/api/jobs", { method: "POST", body: "{}" })'), p.evaluate('api("/api/jobs")')];
    const checked = calls.map(call => assert.rejects(call, /口令不对/));
    p.requests.forEach(request => request.resolve({ error: "口令不对" }, 403));
    await Promise.all(checked);
    assert.equal(p.requests.length, 2, "POST is never replayed");
    assert.equal(p.navigations.length, 1);
    href = p.navigations[0];
    assert.equal(new URL(href).searchParams.get("theme"), "dark");
    assert.equal(new URL(href).hash, "#plans");
    assert.ok(!href.includes(token));
    const stale = page({ token, href });
    const rejected = assert.rejects(stale.evaluate('api("/api/jobs")'), /口令不对/);
    stale.requests[0].resolve({ error: "口令不对" }, 403);
    await rejected;
    assert.equal(stale.navigations.length, 0, "same token cannot reload forever");
  }
  const p = page();
  const forbidden = assert.rejects(p.evaluate('api("/api/jobs")'), /只接受本机页面/);
  p.requests[0].resolve({ error: "只接受本机页面" }, 403);
  await forbidden;
  assert.equal(p.navigations.length, 0);
});

test("plan polling retains list focus; late lookups do not steal form focus", async () => {
  const p = page();
  p.evaluate(`state.jobs = [{ id: 'one', agent: 'claude', sessionId: 'missing', status: 'scheduled' }]; renderJobs();`);
  const opening = p.element("jobs").querySelector(".job-open").click();
  p.evaluate("renderJobs()");
  assert.equal(p.focused(), p.element("jobs").querySelector(".job-open"));
  p.element("prompt").focus();
  p.requests[0].resolve({ sessions: [] });
  await opening;
  assert.equal(p.focused(), p.element("prompt"));
});

test("quota validation blocks loading, failures, stale gates and legacy saves", async () => {
  const p = page();
  p.element("use-quota").checked = true;
  const check = (pattern) => {
    p.evaluate("syncGates(); refreshPreview()");
    assert.equal(p.element("plan").disabled, true);
    assert.match(p.element("form-error").textContent, pattern);
  };
  check(/正在读取额度/);
  p.evaluate("state.quotaLoading = false; state.quotaError = 'offline'");
  check(/读取额度失败.*offline/);
  p.evaluate("state.quotaError = ''");
  check(/至少一个有效额度窗口/);
  p.evaluate(`state.quotas = [{ id: 'a', label: 'A', windows: [{ name: 'Weekly' }] }];
    renderQuotas([{ account: 'a', window: 'Weekly' }]); syncGates();`);
  assert.equal(p.element("plan").disabled, false);
  const option = p.element("quotas").children[1];
  option.click();
  assert.equal(p.element("plan").disabled, true);
  assert.match(p.element("form-error").textContent, /至少一个有效额度窗口/);
  option.click();
  assert.equal(p.element("plan").disabled, false);
  const checkbox = option.children[0];
  checkbox.checked = false;
  option.handlers.click({ target: checkbox });
  assert.equal(p.element("plan").disabled, true);
  assert.match(p.element("form-error").textContent, /至少一个有效额度窗口/);
  option.click();
  p.evaluate("state.quotas[0].error = 'unavailable'");
  check(/已不可用/);
  p.evaluate("state.quotas = []; renderQuotas()");
  check(/已不可用/);
  p.evaluate(`pick(state.picked, { id: 'old', status: 'scheduled', wait: 'legacy/account' });`);
  check(/至少一个有效额度窗口/);
  assert.equal(p.evaluate("formBody().wait"), undefined);
  assert.equal(p.evaluate("formBody().waitOn"), true);
  p.element("plan").disabled = false;
  await p.element("form").handlers.submit({ preventDefault() {} });
  assert.equal(p.requests.length, 0);
  p.element("use-quota").checked = false;
  p.element("use-when").checked = true;
  p.evaluate("syncGates(); refreshPreview()");
  assert.equal(p.element("plan").disabled, false);
});

test("quota reload disables old selections immediately and fails closed", async () => {
  const p = page();
  p.element("use-quota").checked = true;
  p.evaluate(`state.quotaLoading = false;
    state.quotas = [{ id: 'a', label: 'A', windows: [{ name: 'Weekly' }] }];
    renderQuotas([{ account: 'a', window: 'Weekly' }]);`);
  assert.equal(p.element("plan").disabled, false);
  const pending = p.evaluate("loadAll()");
  assert.equal(p.element("plan").disabled, true);
  assert.match(p.element("form-error").textContent, /正在读取额度/);
  p.requests.find(r => r.path.startsWith('/api/sessions')).resolve({ sessions: [] });
  p.requests.find(r => r.path === '/api/agents').resolve({ agents: [] });
  p.requests.find(r => r.path === '/api/quotas').reject(new Error('offline'));
  await pending;
  assert.equal(p.element("plan").disabled, true);
  assert.match(p.element("form-error").textContent, /读取额度失败.*offline/);
});
