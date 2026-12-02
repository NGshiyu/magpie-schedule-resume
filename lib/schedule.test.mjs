import assert from "node:assert/strict";
import test from "node:test";
import {
  agentRun,
  delaySeconds,
  insertArgs,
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

test("delay units add", () => {
  assert.equal(delaySeconds(1, 2, 3), 3723);
  assert.equal(delaySeconds("", 0, 0), 0);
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
  assert.match(previewCommand(session, "omp", []).command, /omp --fork/);
  const converted = previewCommand(session, "claude", tokenize("--verbose"));
  assert.equal(converted.carry, true);
  assert.match(converted.command, /claude '--verbose' --resume <新会话>/);
});

test("applescript escapes quotes", () => {
  assert.equal(
    terminalScript(`cd '/a' && echo "x"`),
    `tell application "Terminal" to do script "cd '/a' && echo \\"x\\""`,
  );
});
