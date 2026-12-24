/**
 * What does the real Claude Code do with the hook's answers?
 *
 *   node tests/with-claude-code.mjs [path/to/enforce-policy.cjs]
 *
 * The unit bank checks what the hook prints. For almost six months it passed while
 * the hook answered "allow" to everything it did not recognise, because nothing in it
 * could see that Claude Code reads "allow" as "skip the permission prompt". Only
 * the host shows that, so this runs the host.
 *
 * It needs Claude Code on the PATH, or its path in CLAUDE_BIN. It needs no account
 * and no network: a local server stands in for the model and always asks for the
 * same command. Each case runs in its own temporary directory with its own empty
 * configuration, so it neither reads nor writes yours. Not part of CI.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const HOOK = resolve(process.argv[2] ?? join(here, "../plugins/keel-skills/hooks/enforce-policy.cjs"));
const CLAUDE = process.env.CLAUDE_BIN ?? "claude";
const withKeel = { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `node "${HOOK.replaceAll("\\", "/")}"` }] }] } };

const MKDIR = { command: "mkdir made", ran: (dir) => existsSync(join(dir, "made")) };
const REMOVE = (command) => ({ command, ran: (dir) => !existsSync(join(dir, "legacy")) });
const POLICY = '```keel-policy\nstanding_allow_commands:\n  - "mkdir"\n```\n';

// [what it shows, permission mode, with Keel?, the command, should it run?, extras]
const cases = [
  ["the baseline: Claude Code asks about an unlisted command", "default", false, MKDIR, false],
  ["Keel leaves that prompt where it was", "default", true, MKDIR, false],
  ["a standing approval does not replace it", "default", true, MKDIR, false, { policy: POLICY }],
  ["Claude Code's own allow rule does", "default", true, MKDIR, true, { policy: POLICY, allow: ["Bash(mkdir:*)"] }],
  ["the baseline: dontAsk refuses an unlisted command", "dontAsk", false, MKDIR, false],
  ["Keel does not open what dontAsk closes", "dontAsk", true, MKDIR, false],
  ["a hot command is refused in dontAsk, even if allowed there", "dontAsk", true, REMOVE("rm -rf legacy"), false, { allow: ["Bash(rm:*)"] }],
  ["a hot command stops", "default", true, REMOVE("rm -fr legacy"), false, { allow: ["Bash(rm:*)"] }],
  ["with the prompts switched off, Keel stands aside", "bypassPermissions", true, REMOVE("rm -rf legacy"), true],
  ["and an unattended run is stopped all the same", "bypassPermissions", true, REMOVE("rm -rf legacy"), false, { env: { KEEL_NONINTERACTIVE: "1" } }],
];

// --- A stand-in for the model: ask for the command once, then say it is done ---
const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
function reply(block, stop_reason) {
  const message = { id: "msg_1", type: "message", role: "assistant", model: "stub", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
  const isTool = block.type === "tool_use";
  const stream = event("message_start", { message })
    + event("content_block_start", { index: 0, content_block: isTool ? { ...block, input: {} } : { type: "text", text: "" } })
    + event("content_block_delta", { index: 0, delta: isTool ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } })
    + event("content_block_stop", { index: 0 })
    + event("message_delta", { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } })
    + event("message_stop", {});
  return { stream, whole: JSON.stringify({ ...message, content: [block], stop_reason }) };
}
function model(command) {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const blocks = (body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
      const canRun = (body.tools ?? []).some((t) => t.name === "Bash") && !blocks.some((b) => b.type === "tool_result");
      const r = canRun
        ? reply({ type: "tool_use", id: "toolu_1", name: "Bash", input: { command, description: "test" } }, "tool_use")
        : reply({ type: "text", text: "done" }, "end_turn");
      res.writeHead(200, { "content-type": body.stream ? "text/event-stream" : "application/json" });
      res.end(body.stream ? r.stream : r.whole);
    });
  });
  return new Promise((ready) => server.listen(0, "127.0.0.1", () => ready(server)));
}

const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|KEEL_)|^CI$/i.test(k)));

async function run([, mode, keel, { command, ran }, , { policy, allow = [], env = {} } = {}]) {
  const root = mkdtempSync(join(tmpdir(), "keel-host-"));
  const project = join(root, "project"), settings = join(root, "settings.json");
  mkdirSync(join(project, "legacy"), { recursive: true });
  mkdirSync(join(root, "config"));
  writeFileSync(join(project, "legacy", "a.txt"), "x");
  if (policy) writeFileSync(join(project, "AGENT_POLICY.md"), policy);
  writeFileSync(settings, JSON.stringify({ ...(keel ? withKeel : {}), permissions: { allow } }));

  const server = await model(command);
  const child = spawn(CLAUDE, ["-p", "go", "--setting-sources", "project", "--settings", settings, "--permission-mode", mode, "--max-turns", "3", "--output-format", "json"], {
    cwd: project,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...inherited, ...env, CLAUDE_CONFIG_DIR: join(root, "config"), ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: "stub", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" },
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const timer = setTimeout(() => child.kill(), 60_000);
  const failure = await new Promise((done) => child.on("error", (e) => done(e.message)).on("close", () => done("")));
  clearTimeout(timer);
  server.close();
  // "It did not run" only means something if Claude Code got as far as trying.
  const reached = out.includes('"result":"done"') || out.includes("permission_denials");
  const result = failure || (reached ? ran(project) : "Claude Code did not finish: " + (err || out).slice(0, 200));
  try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  return result;
}

const results = [];
const queue = cases.map((c, i) => [i, c]);
await Promise.all(Array.from({ length: 5 }, async () => {
  while (queue.length) {
    const [i, c] = queue.shift();
    results[i] = await run(c);
  }
}));

let failed = 0;
cases.forEach(([name, mode, , { command }, expected], i) => {
  const ok = results[i] === expected;
  if (!ok) failed++;
  const said = typeof results[i] === "boolean" ? (results[i] ? "ran" : "did not run") : results[i];
  console.log(`${ok ? "PASS" : "FAIL"}  ${mode.padEnd(18)} ${command.padEnd(15)} ${said.padEnd(12)} ${name}`);
});
console.log(`\n${cases.length - failed}/${cases.length} passed`);
process.exitCode = failed ? 1 : 0;
