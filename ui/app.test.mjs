import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { argsHelp, clockMillis, delaySeconds } from "../lib/schedule.mjs";

function page() {
  const elements = new Map();
  const formHandlers = new Map();
  const makeElement = () => ({
    value: "", textContent: "", hidden: false, dataset: {}, children: [], handlers: {},
    addEventListener(type, handler) { this.handlers[type] = handler; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    setAttribute() {}, focus() {}, querySelectorAll: () => [],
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
  let timerId = 0;
  const context = vm.createContext({
    argsHelp, clockMillis, delaySeconds, URLSearchParams, URL, location: { search: "" },
    window: { confirm: () => true },
    document: {
      createElement: makeElement,
      getElementById: element, addEventListener() {},
      querySelector(selector) {
        const name = /name=(\w+)/.exec(selector)?.[1];
        if (name === "target") return target;
        return radios[name]?.find((r) => r.checked) || null;
      },
      querySelectorAll: (selector) => radios[/name=(\w+)/.exec(selector)?.[1]] || [],
    },
    setTimeout(callback) { timers.set(++timerId, callback); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    fetch(path, options) {
      return new Promise((resolve, reject) => requests.push({
        path, method: options?.method, body: options?.body ? JSON.parse(options.body) : undefined, reject,
        resolve: (body) => resolve({ ok: true, json: async () => body }),
      }));
    },
  });
  // Run the actual UI functions without startup polling or a live server.
  const source = fs.readFileSync(new URL("./app.js", import.meta.url), "utf8")
    .replace(/^import .*\n/, "");
  vm.runInContext(source.slice(0, source.lastIndexOf("\nsyncWhen();")), context);
  vm.runInContext('state.picked = { agent: "claude", id: "original" };', context);
  element("args").value = "--test value";
  return {
    element, requests,
    evaluate: (script) => vm.runInContext(script, context),
    refresh: () => vm.runInContext("refreshPreview()", context),
    select(value) {
      target.value = value;
      formHandlers.get("change")({ target: { name: "target", value } });
    },
    deselect: () => vm.runInContext("state.picked = null", context),
    fire() {
      const [id, callback] = [...timers.entries()].at(-1);
      timers.delete(id);
      return callback();
    },
  };
}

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
  assert.equal(first.children[2].textContent, "计划命令：claude --resume 0");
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

test("plan deletion handles cancellation, failure and success", async () => {
  const p = page();
  p.evaluate("state.jobs = [{ id: 'one', status: 'done', title: 'One' }]; renderJobs();");
  const remove = p.element("jobs").children[0].children.at(-1);
  p.evaluate("window.confirm = () => false;");
  await remove.handlers.click();
  assert.equal(p.requests.length, 0);
  p.evaluate("window.confirm = () => true;");
  const failed = remove.handlers.click();
  assert.equal(p.requests[0].method, "DELETE");
  p.requests[0].reject(new Error("disk unavailable"));
  await failed;
  assert.match(p.element("jobs-state").textContent, /删除失败/);
  assert.equal(p.element("jobs").children.length, 1);
  const success = remove.handlers.click();
  p.requests[1].resolve({});
  // Let deletion finish and its list refresh start.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p.requests[2].path, "/api/jobs");
  p.requests[2].resolve({ jobs: [] });
  await success;
  assert.equal(p.element("jobs").children.length, 0);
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
    assert.equal(p.element("preview").hidden, true);
    const current = p.fire();
    assert.equal(p.requests[1].body.target, "codex");
    assert.equal(p.requests[1].body.agent, "claude");
    assert.equal(p.requests[1].body.args, "--test value");
    p.requests[1].resolve({ command: "codex resume '--test' 'value' sid" });
    await current;
    if (failOld) p.requests[0].reject(new Error("stale error"));
    else p.requests[0].resolve({ command: "stale command", fireError: "stale error" });
    await old;
    assert.equal(p.element("preview").textContent, "codex resume '--test' 'value' sid");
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
    assert.equal(p.element("preview").hidden, true);
    assert.notEqual(p.element("preview").textContent, "stale command");
  }
});
