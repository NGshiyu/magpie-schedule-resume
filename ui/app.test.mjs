import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import { argsHelp, clockMillis, delaySeconds } from "../lib/schedule.mjs";

function page() {
  const elements = new Map();
  const formHandlers = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, {
      value: "", textContent: "", hidden: false, dataset: {},
      addEventListener(type, handler) {
        if (id === "form") formHandlers.set(type, handler);
      },
      querySelectorAll: () => [],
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
    document: {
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
        path, body: JSON.parse(options.body), reject,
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
