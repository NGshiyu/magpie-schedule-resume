import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import test, { after } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const previousHome = process.env.HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "schedule-unit-test-"));
process.env.HOME = home;
const { bindWhenFree, commandFor, startServer } = await import("./server.mjs");
after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});
import {
  agentRun,
  argsHelp,
  appendPrompt,
  assertFireAt,
  delaySeconds,
  gatesOpen,
  insertArgs,
  clockMillis,
  hour24,
  parseGates,
  previewCommand,
  resolveFireAt,
  terminalScript,
  tokenize,
} from "./schedule.mjs";

const now = new Date(2026, 11, 2, 12, 0, 0, 0).getTime();

test("countdown and clock take the later instant", () => {
  const clock = "2026-12-02T12:30";
  const local = new Date(2026, 11, 2, 12, 30, 0, 0).getTime();
  assert.equal(resolveFireAt(now, 10 * 60, null), now + 600_000);
  assert.equal(resolveFireAt(now, 0, clock), local);
  assert.equal(resolveFireAt(now, 90 * 60, clock), now + 90 * 60 * 1000);
  assert.equal(resolveFireAt(now, 10 * 60, clock), local);
  assert.throws(() => resolveFireAt(now, 0, "2026-12-02T11:00"), /已过/);
});

test("12-hour clock maps AM and PM", () => {
  assert.equal(hour24(12, "am"), 0);
  assert.equal(hour24("12", "PM"), 12);
  assert.equal(hour24(1, "am"), 1);
  assert.equal(hour24(1, "pm"), 13);
  assert.equal(hour24(11, "pm"), 23);
  assert.throws(() => hour24(0, "am"), /1 到 12/);
  assert.throws(() => hour24(13, "pm"), /1 到 12/);
  const afternoon = new Date(2026, 11, 2, 13, 5, 0, 0).getTime();
  assert.equal(clockMillis("2026-12-02", 1, 5, "pm"), afternoon);
  assert.equal(clockMillis("2026-12-02", 12, 0, "am"), new Date(2026, 11, 2, 0, 0, 0, 0).getTime());
  assert.throws(() => clockMillis("2026-02-31", 1, 0, "am"), /无效/);
});

test("delay units add", () => {
  assert.equal(delaySeconds(1, 2, 3), 3723);
  assert.equal(delaySeconds("", 0, 0), 0);
  assert.equal(delaySeconds(100001, 60, 60), 100001 * 3600 + 3660);
  for (const parts of [[-1, 0, 0], [1.5, 0, 0], [0, 61, 0], [0, 0, 61], [Infinity, 0, 0]]) {
    assert.throws(() => delaySeconds(...parts), /整数/);
  }
});

test("args land where each agent reads them", () => {
  const line = "cd '/tmp/a b' && claude --resume abc";
  assert.equal(
    insertArgs(line, "claude", tokenize("--permission-mode acceptEdits")),
    "cd '/tmp/a b' && claude '--permission-mode' 'acceptEdits' --resume abc",
  );
  assert.equal(
    insertArgs("cd '/w' && codex resume abc", "codex", tokenize("-c model_reasoning_effort=high")),
    "cd '/w' && codex resume '-c' 'model_reasoning_effort=high' abc",
  );
  assert.equal(
    insertArgs("cd '/w' && grok --resume abc", "grok", tokenize("--model grok-4")),
    "cd '/w' && grok '--model' 'grok-4' --resume abc",
  );
  assert.equal(agentRun("opencode", "abc", tokenize("--port 1")), "opencode '--port' '1' --session abc");
});

test("argument hints show only the verified Codex example", () => {
  assert.equal(argsHelp("codex").placeholder, "-c model_reasoning_effort=low");
  assert.match(argsHelp("codex").hint, /小写 -c \/ --config 改配置；大写 -C \/ --cd 指定目录/);
  assert.match(argsHelp("codex").hint, /下划线，不是字母 L/);
  for (const agent of ["claude", "grok", "opencode", "pi", "stepcode", "cline", "qoder", "qoder-cn", "codebuddy", "omp", "droid", "kimi", "agy", "cursor"]) {
    assert.match(argsHelp(agent).hint, /暂无已核验示例/);
    assert.match(argsHelp(agent).placeholder, /^填写 /);
  }
});

test("shell metacharacters are refused", () => {
  assert.throws(() => tokenize("ok; rm -rf /"), /参数/);
  assert.throws(() => tokenize("$(whoami)"), /参数/);
});

test("preview uses resume, native carry, or a convert sketch", () => {
  const session = {
    agent: "grok",
    cwd: "/work",
    resume: "cd '/work' && grok --resume sid",
    carry: [
      { agent: "omp", command: "cd '/work' && omp --fork /tmp/s.jsonl" },
      { agent: "claude", convert: true },
    ],
  };
  assert.equal(previewCommand(session, "", tokenize("--foo")).command, "cd '/work' && grok '--foo' --resume sid");
  assert.equal(previewCommand(session, "omp", tokenize("--foo")).command, "cd '/work' && omp '--foo' --fork /tmp/s.jsonl");
  const converted = previewCommand(session, "claude", tokenize("--verbose"));
  assert.equal(converted.carry, true);
  assert.match(converted.command, /claude '--verbose' --resume <新会话>/);
});

test("target args match hints, previews and execution for every supported agent", async () => {
  const agents = {
    claude: ["claude", "--resume"], codex: ["codex", "resume"],
    opencode: ["opencode", "--session"], pi: ["pi", "--session"],
    stepcode: ["step", "--session"], cline: ["cline", "--id"],
    qoder: ["qodercli", "--resume"], "qoder-cn": ["qoderclicn", "--resume"],
    grok: ["grok", "--resume"], codebuddy: ["codebuddy", "--resume"],
    omp: ["omp", "--resume"], droid: ["droid", "--resume"],
    kimi: ["kimi", "--session"], agy: ["agy", "--conversation"],
    cursor: ["cursor-agent", "--resume"],
  };
  for (const [target, [bin, flag]] of Object.entries(agents)) {
    const { hint, placeholder } = argsHelp(target);
    const args = tokenize(placeholder.startsWith("填写") ? "--test value" : placeholder);
    const extra = args.map((s) => `'${s}'`).join(" ");
    const expected = target === "codex" ? `${bin} ${flag} ${extra} sid` : `${bin} ${extra} ${flag} sid`;
    const command = `${bin} ${flag} sid`;
    assert.ok(hint.includes(bin));
    assert.ok(hint.includes(flag));
    if (placeholder.startsWith("填写")) assert.ok(placeholder.includes(bin));
    assert.equal(agentRun(target, "sid", args), expected);
    const source = { agent: "source", id: "original", carry: [{ agent: target, command }] };
    assert.equal(previewCommand(source, target, args).command, expected);
    assert.equal(await commandFor({ target, args }, source), expected);
    const direct = { agent: target, resume: command };
    assert.equal(previewCommand(direct, "", args).command, expected);
    assert.equal(await commandFor({ args }, direct), expected);
    source.carry = [{ agent: target, convert: true }];
    assert.equal(previewCommand(source, target, args).command, expected.replace("sid", "<新会话>"));
    assert.equal(await commandFor({ target, args }, source, async (...input) => {
      assert.deepEqual(input, ["source", "original", target]);
      return { command };
    }), expected);
  }
  assert.equal(agentRun("unknown", "sid"), null);
  assert.equal(agentRun("claude", "bad;id"), null);
  assert.match(argsHelp("unknown").hint, /末尾/);
  assert.equal(insertArgs("unknown resume sid", "unknown", ["--test"]), "unknown resume sid '--test'");
  assert.equal(insertArgs("other resume sid", "constructor", ["--test"]), "other resume sid '--test'");
  await assert.rejects(commandFor({ target: "absent", args: [] }, { agent: "source" }), /carry/);
});

test("applescript escapes quotes", () => {
  assert.equal(
    terminalScript(`cd '/a' && echo "x"`),
    `tell application "Terminal" to do script "cd '/a' && echo \\"x\\""`,
  );
});

test("bind retries only while the port is taken", async () => {
  let n = 0;
  const server = await bindWhenFree(async () => {
    n += 1;
    if (n === 1) throw Object.assign(new Error("busy"), { code: "EADDRINUSE" });
    return { listening: true };
  }, 0);
  assert.equal(n, 2);
  assert.equal(server.listening, true);
  await assert.rejects(
    bindWhenFree(async () => {
      throw Object.assign(new Error("nope"), { code: "EACCES" });
    }, 1),
    /nope/,
  );
});

test("startServer binds after the port is released", async () => {
  const hold = net.createServer();
  await new Promise((resolve) => hold.listen(0, "127.0.0.1", resolve));
  const { port } = hold.address();
  const pending = startServer({ port, restoreJobs: false });
  setTimeout(() => hold.close(), 200);
  const info = await pending;
  assert.equal(info.port, port);
  const page = await fetch(`http://127.0.0.1:${port}/`);
  const token = (await page.text()).match(/__SR_TOKEN="([a-f0-9]+)"/)[1];
  const res = await fetch(`http://127.0.0.1:${port}/api/jobs`, { headers: { "x-sr-token": token } });
  assert.equal(res.status, 200);
  await new Promise((resolve) => info.server.close(resolve));
});

function ask(port, method, p, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: p, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        acao: res.headers["access-control-allow-origin"] || "",
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("sandboxed page can load the module and call the api", async () => {
  const info = await startServer({ port: 0, restoreJobs: false });
  try {
    const html = await ask(info.port, "GET", "/", { origin: "null" });
    assert.equal(html.status, 200);
    assert.equal(html.acao, "");
    const token = html.body.match(/__SR_TOKEN="([a-f0-9]+)"/)[1];
    assert.notEqual(token, "__SR_TOKEN_VALUE__");

    const js = await ask(info.port, "GET", "/app.js", { origin: "null" });
    assert.equal(js.status, 200);
    assert.equal(js.acao, "null");
    const shared = await ask(info.port, "GET", "/schedule.mjs", { origin: "null" });
    assert.equal(shared.status, 200);
    assert.equal(shared.acao, "null");
    assert.match(shared.body, /export function argsHelp/);
    for (const file of ["/action-delete.svg", "/status-clock.svg", "/status-done.svg", "/status-cancelled.svg", "/status-failed.svg", "/session-origin.svg"]) {
      const icon = await ask(info.port, "GET", file, { origin: "null" });
      assert.equal(icon.status, 200);
      assert.equal(icon.acao, "null");
      assert.match(icon.body, /<svg/);
      assert.doesNotMatch(icon.body, /<script|onload=/i);
    }

    const pre = await ask(info.port, "OPTIONS", "/api/jobs", {
      origin: "null",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, x-sr-token",
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.acao, "null");

    const open = await ask(info.port, "GET", "/api/jobs", { origin: "null" });
    assert.equal(open.status, 403);

    const jobs = await ask(info.port, "GET", "/api/jobs", { origin: "null", "x-sr-token": token });
    assert.equal(jobs.status, 200);

    const evil = await ask(info.port, "GET", "/api/jobs", { origin: "https://evil.example", "x-sr-token": token });
    assert.equal(evil.status, 403);
    assert.equal(evil.acao, "");
  } finally {
    await new Promise((resolve) => info.server.close(resolve));
  }
});

test("prompt is the first message for each handover agent", () => {
  assert.equal(appendPrompt("claude --resume abc", "hello", "claude"), "claude --resume abc 'hello'");
  assert.equal(appendPrompt("codex resume abc", "hello", "codex"), "codex resume abc 'hello'");
  assert.equal(appendPrompt("grok --resume abc", "hello", "grok"), "grok --resume abc 'hello'");
  assert.equal(appendPrompt("pi --session abc", "hello", "pi"), "pi --session abc 'hello'");
  assert.equal(appendPrompt("omp --resume abc", "hello", "omp"), "omp --resume abc 'hello'");
  assert.equal(appendPrompt("opencode --session abc", "hello", "opencode"), "opencode --session abc --prompt 'hello'");
  assert.equal(appendPrompt("agy --conversation abc", "hello", "agy"), "agy --conversation abc --prompt-interactive 'hello'");
  assert.equal(appendPrompt("claude --resume abc", "it's", "claude"), "claude --resume abc 'it'\\''s'");
  assert.equal(appendPrompt("claude --resume abc", "  ", "claude"), "claude --resume abc");
  assert.throws(() => appendPrompt("x", "a\nb", "claude"), /换行/);
});

test("quota gates are and or or", () => {
  const rows = [{ id: "codex/a", windows: [{ name: "5 hours", remaining: 0 }, { name: "Weekly", remaining: 80 }] }];
  const gates = [{ account: "codex/a", window: "5 hours" }, { account: "codex/a", window: "Weekly" }];
  assert.equal(gatesOpen(rows, { op: "and", gates }), false);
  assert.equal(gatesOpen(rows, { op: "or", gates }), true);
  const known = [{ id: "codex/a", windows: [{ name: "Weekly" }] }];
  assert.deepEqual(
    parseGates({ waitOn: true, op: "or", gates: [{ account: "codex/a", window: "Weekly" }] }, known),
    { op: "or", gates: [{ account: "codex/a", window: "Weekly" }] },
  );
  assert.equal(parseGates({ waitOn: false, gates: [{ account: "x", window: "y" }] }, known), null);
  assert.throws(() => parseGates({ waitOn: true, gates: [] }, known), /没有选窗口/);
  assert.throws(() => parseGates({ waitOn: true, gates: [gates[1]] }, [{ ...known[0], error: "expired" }]), /额度读取失败/);
  assert.throws(() => parseGates({ waitOn: true, gates: [{ account: "codex/a", window: "nope" }] }, known), /不在列表/);
});

test("quota gates accept exact account IDs with plan labels and reject invalid targets", () => {
  const account = "codex/example@example.com · Team";
  const gate = { account, window: "Weekly" };
  const known = [{ id: account, windows: [{ name: "Weekly", remaining: 50 }] }];
  const spec = parseGates({ waitOn: true, gates: [gate] }, known);
  assert.deepEqual(spec, { op: "and", gates: [gate] });
  assert.equal(gatesOpen(known, spec), true);
  assert.throws(() => parseGates({ waitOn: true, gates: [{ ...gate, account: "codex/other · Team" }] }, known), /不在列表/);
  for (const account of [null, 123, {}, "", "codex/a\n", "codex/a\0"]) {
    assert.throws(() => parseGates({ waitOn: true, gates: [{ ...gate, account }] }, known), /额度目标无效/);
  }
});

test("quota gates fail closed for unknown, stale and non-finite readings", () => {
  const gates = [{ account: "codex/a", window: "5 hours" }, { account: "codex/a", window: "7 days" }];
  for (const remaining of [undefined, null, "1", true, NaN, Infinity, -Infinity, 0, -1]) {
    const rows = [{ id: "codex/a", windows: [{ name: "5 hours", remaining }, { name: "7 days", remaining: 1 }] }];
    assert.equal(gatesOpen(rows, { op: "and", gates }), false);
    assert.equal(gatesOpen(rows, { op: "or", gates }), true);
    assert.equal(gatesOpen(rows, { op: "or", gates: [gates[0]] }), false);
  }
  for (const rows of [[], [{ id: "codex/b", windows: [{ name: "5 hours", remaining: 1 }] }],
    [{ id: "codex/a", windows: [{ name: "5 Hours", remaining: 1 }] }],
    [{ id: "codex/a", error: "failed", windows: [{ name: "5 hours", remaining: 1 }] }],
    [{ id: "codex/a", windows: [{ name: "5 hours", remaining: 100, text: true, display: "Unknown" }] }],
  ]) {
    for (const op of ["and", "or"]) assert.equal(gatesOpen(rows, { op, gates: [gates[0]] }), false);
  }
  for (const op of ["and", "or"]) {
    assert.equal(gatesOpen([], { op, gates: [] }), false);
    assert.equal(gatesOpen([{ id: "codex/a", windows: [{ name: "5 hours", remaining: 0.01 }] }], { op, gates: [gates[0]] }), true);
  }
});

test("one fireAt rejects the past and the far future", () => {
  assert.equal(assertFireAt(now, now + 1000), now + 1000);
  assert.throws(() => assertFireAt(now, now - 10_000), /已过/);
  assert.throws(() => assertFireAt(now, now + 400 * 24 * 3600 * 1000), /366/);
});
