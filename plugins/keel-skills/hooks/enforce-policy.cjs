/**
 * enforce-policy.cjs — Keel Skills PreToolUse enforcement hook.
 * ----------------------------------------------------------------------------
 * The "hard" counterpart to inject-policy.cjs. Where inject-policy.cjs only
 * injects an AGENT_POLICY.md into context (soft), this hook inspects each tool
 * call BEFORE it runs. A hot one gets `ask` — the request for a green light, an
 * explicit human approval prompt — or `deny` where no prompt can reach anyone.
 * Everything else gets silence.
 *
 * KEEL NEVER APPROVES (SPEC §8.1.6). To Claude Code, `permissionDecision:
 * "allow"` does not mean "no objection". It means "skip the permission prompt".
 * Through 0.7.2 this hook returned it for everything it had no rule about, so
 * installing a brake switched off the one that was already there: in the default
 * mode every unlisted command ran unasked, and in `dontAsk`, the mode that
 * refuses whatever was not approved beforehand, so did everything. Exiting with
 * no output is what leaves the host's own permission flow in charge.
 *
 * That holds for standing approvals too. They clear Keel's brake and nothing
 * else: a policy travels with its repository, and a file that could approve
 * would let any cloned project hand itself permissions.
 *
 * TWO LAYERS, DEFENSE IN DEPTH. This hook does NOT re-implement the interpretive
 * four-step check (SPEC §3) — that stays the model's job via the
 * authorization-protocol skill. The hook enforces only the *concrete, mechanical*
 * subset of a policy: hot paths (globs) and hot commands (patterns). The skill
 * reasons; the hook backstops.
 *
 * NOT A SECURITY BOUNDARY. A determined or jailbroken model can evade
 * command-pattern matching (e.g. `g=push; git $g`). This catches accidents,
 * drift, and hallucinated actions — it raises assurance a lot — but real
 * isolation needs scoped credentials and a sandbox. Say so in your docs.
 *
 * COMPOUND COMMANDS. A shell command is classified per *segment*, split on the
 * operators that chain commands (`&&`, `||`, `;`, `|`, `&`, newline, `$(…)`,
 * `<(…)`, backticks). This is load-bearing, not cosmetic: matching a standing
 * allowance against the whole string let `npm run build && git push --force`
 * through as "covered by standing approval". A standing allowance now clears
 * only the segment it matches, and one hot segment makes the whole call hot.
 * Corollary: a pattern must not itself contain a shell operator — it would
 * never match.
 *
 * DECISION CONTRACT (Claude Code PreToolUse):
 *   stdin  = JSON { tool_name, tool_input, cwd, permission_mode, ... }
 *   stdout = for a hot action, JSON { hookSpecificOutput: {
 *              hookEventName: "PreToolUse",
 *              permissionDecision: "ask" | "deny",
 *              permissionDecisionReason: string } }
 *            for anything else, nothing.
 *
 * POLICY BLOCK. Reads an optional fenced ```keel-policy block from the project's
 * AGENT_POLICY.md (the prose stays for the model; this block is for the hook).
 * Flat lists only, so the parser stays dependency-free. See SPEC §7 and the
 * template at templates/AGENT_POLICY.template.md.
 *
 * POLICY RESOLUTION (SPEC §7.2). A file-writing tool resolves the nearest
 * AGENT_POLICY.md above its target, falling back to the session root. A
 * command or MCP call has no file target, so it resolves the same way using
 * the session's live cwd as the target directory — Claude Code tracks `cd`
 * (CwdChanged), so a session that has navigated into a subproject gets that
 * subproject's own policy read instead of only the session root's. Residual
 * gap: a `cd` inside the same compound command is invisible (the hook sees
 * the previous call's cwd), and an MCP call's cwd is a proxy, not a real
 * target — most MCP tools have no filesystem locality of their own.
 *
 * Headless (KEEL_NONINTERACTIVE=1 or CI) and `dontAsk`: `ask` cannot be answered,
 * so a hot action degrades to `deny`.
 */

"use strict";

const fs = require("fs");
const path = require("path");

// --- Defaults from SPEC §4. A policy MAY refine these but MUST NOT remove a
// --- category, so these stay in effect even with a minimal (or absent) policy.
const DEFAULT_HOT_COMMANDS = [
  "git push",
  "git commit",          // spec lists commit as outward; gate it, see note below
  "git reset --hard",
  "rm -rf",              // however it is written, on any shell: see deletesTree
  "drop table",
  "drop database",
  "truncate",
  "vercel deploy",
  "vercel --prod",
  "supabase db push",
  "migrate",
  "npm publish",
];
// Note on fatigue: `git commit` gating is faithful to SPEC §4 but noisy for some
// workflows. The designed pressure valve is to add `git commit` to
// standing_allow_commands in your AGENT_POLICY.md — an explicit, recorded choice.

// MCP tool name substrings that are outward/irreversible by nature.
const DEFAULT_HOT_MCP = [
  "deploy", "execute_sql", "apply_migration", "create_post", "delete",
  "send", "publish", "merge_branch", "create_short_link", "charge",
];

const READONLY_TOOLS = new Set([
  "Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "NotebookRead", "TodoWrite",
]);

const FILE_WRITE_TOOLS = new Set([
  "Write", "Edit", "MultiEdit", "NotebookEdit",
]);

// Every tool that runs a command line. Until 0.8.0 only `Bash` was read, so on
// Windows the same `git push` went through the PowerShell tool unseen.
const COMMAND_TOOLS = new Set(["Bash", "PowerShell", "Monitor"]);

const INSPECTION_COMMANDS = /^(\S+[/\\])?(grep|rg|findstr|echo|cat|head|tail|less|more|type|select-string|get-content|gc)\b/i;

function isInspection(seg) {
  return INSPECTION_COMMANDS.test(seg);
}

// --- Reading a command -------------------------------------------------------

// Words that only carry the command after them. Judging `sudo rm -rf x`,
// `xargs rm -rf` or `bash -c 'rm -rf x'` by its first word sees the carrier and
// misses the cargo, so behind one of these every watched program counts.
const CARRIERS = new Set([
  "sudo", "doas", "env", "nohup", "nice", "ionice", "time", "timeout", "command",
  "exec", "builtin", "setsid", "stdbuf", "xargs", "find",
  "bash", "sh", "zsh", "dash", "ksh", "fish",
  "pwsh", "powershell", "cmd", "start", "start-process", "iex", "invoke-expression",
  "foreach-object", "foreach", "%", "invoke-command", "icm",
]);
const REMOVERS = new Set(["rm", "ri", "remove-item", "rmdir", "rd", "del", "erase"]);

// The programs one segment runs, each as [name, ...arguments]. A name loses its
// directory and its `.exe`: `/bin/rm` reads as `rm`, `C:\Git\bin\git.exe` as `git`.
function programsIn(seg) {
  // What can stand before the program: `(`, `{`, `!`, a keyword, `CI=1`, `$out =`.
  let rest = seg;
  for (let before; before !== rest; ) {
    before = rest;
    rest = rest
      .replace(/^[({!\s]+/, "")
      .replace(/^(if|then|elif|else|while|until|do|try|catch|finally)(\s+|(?=\{))/, "")
      .replace(/^[a-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)(\s+|$)/, "")
      .replace(/^\$[\w:]+\s*=\s*/, "");
  }
  const words = rest
    .replace(/^(["'])(.*?)\1/, (_, quote, text) => text.replace(/\s/g, "_")) // "C:\Program Files\…"
    .split(/\s+/)
    .map((w) => w.replace(/^["'\\]+|["']+$/g, ""))
    .filter(Boolean);
  if (!words.length) return [];

  const nameOf = (w) => w.split(/[/\\]/).pop().replace(/\.(exe|cmd|bat)$/, "");
  const programs = [[nameOf(words[0]), ...words.slice(1)]];
  if (CARRIERS.has(programs[0][0])) {
    for (let i = 1; i < words.length; i++) {
      const name = nameOf(words[i]);
      if (name === "git" || REMOVERS.has(name)) programs.push([name, ...words.slice(i + 1)]);
    }
  }
  return programs;
}

const GIT_OPTIONS_WITH_A_VALUE = new Set([
  "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source",
]); // `-C` arrives lowercased, so `-c` stands for both

function gitSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    if (GIT_OPTIONS_WITH_A_VALUE.has(args[i])) { i++; continue; }
    if (!args[i].startsWith("-")) return args[i];
  }
  return null;
}

// Does this delete a folder and everything in it? Matching the text `rm -rf` caught
// one spelling and let `rm -fr`, `rm -r -f` and `rm --recursive --force` through.
// What makes it a tree is the recursion, so that is what is looked for: without a
// terminal to ask on, `rm -r` prompts for nothing and `-f` changes nothing.
function deletesTree([name, ...args], powershell) {
  if (!REMOVERS.has(name)) return false;
  const end = args.indexOf("--"); // what follows is a file name, even `-r`
  const flags = (end < 0 ? args : args.slice(0, end))
    .filter((a) => /^[-/]/.test(a))
    .map((a) => a.replace(/:.*$/, "")); // -Recurse:$true
  // Both shells take any unambiguous beginning of a long option.
  const has = (option, shortest) => flags.some((f) => f.length >= shortest && option.startsWith(f));

  if (powershell || name === "ri" || name === "remove-item") {
    if (has("-recurse", 2)) return true;
  }
  if (name === "rm") return has("--recursive", 3) || flags.some((f) => /^-[dfiprvwx]*r[dfiprvwx]*$/.test(f));
  return flags.some((f) => /^\/{1,2}s(\/|$)/.test(f)); // rd /s, and //s from Git Bash
}

function commandMatches(seg, pattern, powershell) {
  const p = pattern.toLowerCase().trim();
  const s = seg.toLowerCase().trim();

  if (p === "rm -rf" || p === "rm -fr") {
    const programs = programsIn(s);
    const inPowerShell = powershell || (programs.length > 0 && /^(pwsh|powershell)$/.test(programs[0][0]));
    return programs.some((program) => deletesTree(program, inPowerShell));
  }

  if (p.startsWith("git ")) {
    const [, sub, ...rest] = p.split(/\s+/);
    return programsIn(s).some(([name, ...args]) =>
      name === "git" && gitSubcommand(args) === sub && rest.every((word) => args.join(" ").includes(word)));
  }

  return s.includes(p);
}

// `ask` is a brake only if somebody can answer it, so what a hot action gets
// depends on whether a request for approval can reach someone. Conflating these
// cases is what has broken this hook before:
//
//   ask       It can: `default`, `acceptEdits`, `plan`, `auto`, and any mode this
//             version does not know.
//   deny      It cannot. Either nobody is there (CI, a scheduled run), or the mode
//             is `dontAsk` — which, despite the name, does not wave things
//             through: it refuses whatever was not approved beforehand. 0.7.2 read
//             it as a second name for bypass and opened what it had closed.
//   bypassed  Somebody is there and switched the prompts off on purpose
//             (`bypassPermissions`). Asking would defeat that choice and refusing
//             would wedge the session, so Keel records the action and stays out of
//             the way. In that mode the reasoning layer is the brake that is left.
const HEADLESS_ENV =
  truthy(process.env.KEEL_NONINTERACTIVE) || truthy(process.env.CI);

let CLOSED_BY = HEADLESS_ENV ? "a headless run" : "";
let HOT_VERDICT = CLOSED_BY ? "deny" : "ask";
let RAW_MODE = "";

main();

function main() {
  let input;
  try {
    input = JSON.parse(readStdin());
  } catch {
    // Malformed hook input is the harness's contract, not the user's action.
    // Fail open so the workflow never wedges; this is a backstop layer. Open means
    // out of the way, not approving: the host still applies its own permissions.
    return stayOut();
  }

  const toolName = input.tool_name || "";
  const toolInput = input.tool_input || {};
  const projectDir =
    process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();

  // Is there a channel an approval could come back through?
  RAW_MODE = String(input.permission_mode || "");
  const mode = RAW_MODE.toLowerCase();
  if (!CLOSED_BY && mode === "dontask") CLOSED_BY = "`dontAsk` mode";
  HOT_VERDICT = CLOSED_BY ? "deny" : (mode === "bypasspermissions" ? "bypassed" : "ask");

  // Rule 1 — a read-only tool is never hot. Whether it may read *this* file or
  // fetch *that* address is the host's question, and it stays the host's.
  if (READONLY_TOOLS.has(toolName)) return stayOut();

  const policy = loadPolicy(projectDir);
  // Live session cwd — tracks `cd` (Claude Code fires CwdChanged when it
  // changes), so a session that has navigated into a subproject reports that
  // subproject's directory here, not the directory it opened in. Commands and
  // MCP calls carry no file target of their own (SPEC §7.2); this is what
  // stands in for one.
  const cwd = input.cwd || projectDir;

  try {
    if (COMMAND_TOOLS.has(toolName)) {
      return classifyCommand(String(toolInput.command || ""), policy, projectDir, cwd, toolName);
    }
    if (FILE_WRITE_TOOLS.has(toolName)) {
      return classifyPath(String(toolInput.file_path || toolInput.notebook_path || ""), policy, projectDir, toolName);
    }
    if (toolName.startsWith("mcp__")) {
      return classifyMcp(toolName, policy, projectDir, cwd);
    }
  } catch (e) {
    // Any internal error: fail open, but record it loudly.
    return stayOut(projectDir, { tool: toolName, rule: "error:" + e.message });
  }

  // Rule 4 — otherwise defer to the model + the host's own permission system.
  return stayOut();
}

// --- The two answers ---------------------------------------------------------

// Hot. Record it, and then ask, refuse, or — with the prompts switched off by
// choice — leave it to the host.
function brake(dir, record, why) {
  audit(dir, { ...record, verdict: HOT_VERDICT });
  if (HOT_VERDICT === "bypassed") return stayOut();
  return decide(HOT_VERDICT, reasonHot(why));
}

// Not hot, or cleared by a standing approval. There is no third answer: an
// explicit "allow" would skip the host's prompt, and that is not Keel's to skip.
function stayOut(dir, record) {
  if (record) audit(dir, { ...record, verdict: "none" });
  process.exit(0);
}

// --- Classifiers -------------------------------------------------------------

function classifyCommand(command, policy, projectDir, cwd, toolName) {
  const powershell = toolName === "PowerShell";
  // A command carries no file target, but the live cwd is itself a directory —
  // resolve the governing policy from it exactly as classifyPath resolves one
  // from a file's parent (SPEC §7.2).
  const layers = buildLayers(path.resolve(projectDir, cwd || projectDir), projectDir, policy);
  const auditDir = layers[0].dir;
  let covered = null;

  // Each chained command is judged on its own. Within a segment a standing
  // approval still wins over a hot pattern — that is the documented pressure
  // valve (e.g. allowing `git commit`) — but it cannot vouch for its neighbours.
  for (const seg of segments(command, powershell)) {
    if (isInspection(seg)) continue;
    for (const layer of layers) {
      const tag = layer.scope === "session" ? "" : " [" + layer.scope + "]";

      const allow = layer.policy.standing_allow_commands.find((a) => commandMatches(seg, a, powershell));
      if (allow) { covered = covered || allow; break; }

      const hot = [...DEFAULT_HOT_COMMANDS, ...layer.policy.hot_commands];
      const pat = hot.find((p) => commandMatches(seg, p, powershell));
      if (pat) {
        return brake(auditDir, { tool: toolName, input: digest(command), policy: layer.scope, rule: "hot_command:" + pat },
          "command matches hot pattern `" + pat + "`" + tag);
      }
    }
  }

  return stayOut(auditDir, { tool: toolName, input: digest(command), rule: covered ? "standing_allow:" + covered : "no_match" });
}

// Split a shell command into the individual commands it chains, normalized for
// matching. Quoting is deliberately ignored: a split inside a quoted string can
// only ever produce a *stricter* verdict, never a laxer one, which is the right
// way for a backstop to be wrong.
function segments(command, powershell) {
  return command
    .toLowerCase()
    .replace(powershell ? /`\r?\n/g : /\\\r?\n/g, " ") // a continued line is one command
    .split(/&&|\|\||[;&|\n\r]|[$<>]\(|`|\)/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function classifyPath(filePath, policy, projectDir, toolName) {
  if (!filePath) return stayOut();

  // A session is often opened above the project being edited — a workspace of
  // several repos, a monorepo. Resolving the policy from the session directory
  // alone means a subproject's own AGENT_POLICY.md is never read, and its globs
  // would not match anyway: it writes `plugins/**`, the session sees
  // `some/nested/path/plugins/**`.
  //
  // So the policy that governs a write is the nearest one **above the file**,
  // and its globs are matched against a path relative to *its* root. The
  // session-root policy stays as the fallback for what the nearest one does not
  // mention — a subproject can only loosen a rule by declaring a standing
  // allowance, never by merely existing.
  // Resolve to absolute **once**, against the session root, before comparing to
  // anything. A relative tool path is relative to the session root, so
  // re-resolving it against each layer's directory would nest it a second time
  // (`sub/lib/x` under `<root>/sub` becomes `<root>/sub/sub/lib/x`). That is the
  // same defect 0.6.0 fixed in the checks script: a relative path resolved
  // against the wrong base is correct only while the two bases coincide, which
  // is exactly what stops being true the moment a subproject is involved.
  const abs = path.resolve(projectDir, filePath);

  const layers = buildLayers(path.dirname(abs), projectDir, policy);
  const auditDir = layers[0].dir;

  for (const layer of layers) {
    const rel = toRel(abs, layer.dir);
    const tag = layer.scope === "session" ? "" : " [" + layer.scope + "]";

    for (const allow of layer.policy.standing_allow_paths) {
      if (globMatch(allow, rel)) {
        return stayOut(auditDir, { tool: toolName, input: rel, policy: layer.scope, rule: "standing_allow_path:" + allow });
      }
    }

    for (const pat of layer.policy.hot_paths) {
      if (globMatch(pat, rel)) {
        return brake(auditDir, { tool: toolName, input: rel, policy: layer.scope, rule: "hot_path:" + pat },
          "writes to hot path `" + rel + "` (matches `" + pat + "`)" + tag);
      }
    }
  }

  return stayOut(auditDir, { tool: toolName, input: toRel(abs, projectDir), rule: "no_match" });
}

// Nearest directory at or above `startDir` that carries an AGENT_POLICY.md,
// bounded by the session root.
function findPolicyDir(startDir, sessionRoot) {
  let dir;
  try {
    dir = path.resolve(startDir);
  } catch {
    return null;
  }
  const root = path.resolve(sessionRoot);
  if (!(dir === root || dir.startsWith(root + path.sep))) return null;

  while (true) {
    if (fs.existsSync(path.join(dir, "AGENT_POLICY.md"))) return dir;
    if (dir === root) return null;
    const up = path.dirname(dir);
    if (up === dir) return null; // filesystem root; stop rather than loop
    dir = up;
  }
}

// Walks upwards looking for an AGENT_POLICY.md in ancestor directories.
function findNearestAncestorPolicyDir(startDir) {
  let dir;
  try {
    dir = path.resolve(startDir);
  } catch {
    return null;
  }
  while (true) {
    if (fs.existsSync(path.join(dir, "AGENT_POLICY.md"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

function findGlobalPolicyDir() {
  try {
    const os = require("os");
    const globalPolicy = path.join(os.homedir(), ".claude", "AGENT_POLICY.md");
    if (fs.existsSync(globalPolicy)) return path.join(os.homedir(), ".claude");
  } catch {}
  return null;
}

// Nearest policy above `startDir`, plus session-root and ancestor workspace policies.
function buildLayers(startDir, projectDir, sessionPolicy) {
  const root = path.resolve(projectDir);
  const layers = [];
  const seenDirs = new Set();

  const nearDir = findPolicyDir(startDir, root);
  if (nearDir && nearDir !== root) {
    layers.push({ dir: nearDir, policy: loadPolicy(nearDir), scope: "project" });
    seenDirs.add(nearDir);
  }

  if (fs.existsSync(path.join(root, "AGENT_POLICY.md"))) {
    if (!seenDirs.has(root)) {
      layers.push({ dir: root, policy: sessionPolicy, scope: "session" });
      seenDirs.add(root);
    }
  }

  const parentDir = path.dirname(root);
  if (parentDir !== root) {
    const ancestorDir = findNearestAncestorPolicyDir(parentDir);
    if (ancestorDir && !seenDirs.has(ancestorDir)) {
      layers.push({ dir: ancestorDir, policy: loadPolicy(ancestorDir), scope: "workspace" });
      seenDirs.add(ancestorDir);
    }
  }

  const globalDir = findGlobalPolicyDir();
  if (globalDir && !seenDirs.has(globalDir)) {
    layers.push({ dir: globalDir, policy: loadPolicy(globalDir), scope: "global" });
    seenDirs.add(globalDir);
  }

  if (layers.length === 0) {
    layers.push({ dir: root, policy: sessionPolicy, scope: "session" });
  }

  return layers;
}

function classifyMcp(toolName, policy, projectDir, cwd) {
  const lower = toolName.toLowerCase();
  // MCP calls carry no file target either. cwd is a weaker proxy here than for
  // a shell command — most MCP tools have no filesystem locality of their own
  // — but it still lets a subproject a session has `cd`'d into declare its own
  // hot_mcp / standing_allow_mcp rather than being governed only by the root.
  const layers = buildLayers(path.resolve(projectDir, cwd || projectDir), projectDir, policy);
  const auditDir = layers[0].dir;

  for (const layer of layers) {
    // The default list matches on substrings, so it over-catches by design
    // (`delete_cache` reads as hot). `standing_allow_mcp` is how a project
    // says "this specific tool is fine here" without losing the category.
    for (const allow of layer.policy.standing_allow_mcp) {
      if (lower.includes(allow.toLowerCase())) {
        return stayOut(auditDir, { tool: toolName, policy: layer.scope, rule: "standing_allow_mcp:" + allow });
      }
    }

    const hot = [...DEFAULT_HOT_MCP, ...layer.policy.hot_mcp];
    for (const sub of hot) {
      if (lower.includes(sub.toLowerCase())) {
        return brake(auditDir, { tool: toolName, policy: layer.scope, rule: "hot_mcp:" + sub },
          "MCP tool `" + toolName + "` is outward/irreversible");
      }
    }
  }
  return stayOut(auditDir, { tool: toolName, rule: "no_match" });
}

// --- Policy loading ----------------------------------------------------------

function loadPolicy(projectDir) {
  const empty = {
    hot_paths: [], hot_commands: [], hot_mcp: [],
    standing_allow_commands: [], standing_allow_paths: [], standing_allow_mcp: [],
  };
  let text;
  try {
    text = fs.readFileSync(path.join(projectDir, "AGENT_POLICY.md"), "utf8");
  } catch {
    return empty;
  }
  const m = text.match(/```keel-policy\s*\n([\s\S]*?)```/);
  if (!m) return empty;
  return parseFlatLists(m[1], empty);
}

// Deliberately tiny flat-list parser: `key:` then `  - "value"` lines. No nesting,
// no YAML dependency. Anything fancier is ignored rather than mis-parsed.
function parseFlatLists(block, base) {
  const out = { ...base };
  let key = null;
  for (const raw of block.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const keyMatch = line.match(/^([a-z_]+):\s*$/);
    if (keyMatch) { key = keyMatch[1]; if (!out[key]) out[key] = []; continue; }
    const itemMatch = line.match(/^\s*-\s*(.+?)\s*$/);
    if (itemMatch && key && out[key]) {
      out[key].push(unquote(itemMatch[1]));
    }
  }
  return out;
}

// --- Helpers -----------------------------------------------------------------

function decide(permissionDecision, permissionDecisionReason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
      permissionDecisionReason,
    },
  }));
  process.exit(0);
}

// A blocked action has to say how to get unblocked. A `deny` cannot be answered
// in the moment, so a message that only announces the block leaves the reader
// with no move except turning the hook off — which is the worst outcome
// available to a guardrail.
function reasonHot(why) {
  if (!CLOSED_BY) return "keel: needs a green light (explicit approval) — " + why;
  return (
    "keel: BLOCKED — " + why +
    ". No approval prompt can reach a human here (" + CLOSED_BY + "), so the green light cannot be given. To proceed: declare " +
    "it under standing_allow_* in AGENT_POLICY.md and allow it in Claude Code's own permissions, or re-run with permission prompts enabled."
  );
}

// `dir` is the governing layer's directory (nearest resolved policy, or the
// session root when none is nearer) — not always the session root. The audit
// trail lands next to the policy that actually decided, not wherever the
// session happened to open.
//
// `permission_mode` and whether it read as a closed channel are attached to
// EVERY line, not just hot ones: the question "did the mode itself change
// between two identical-looking calls" can only be answered by comparing
// consecutive lines, including the ones either side of a denied one.
//
// `verdict` is `ask`, `deny`, `bypassed` (hot, with the prompts switched off by
// choice) or `none` (Keel had nothing to say and the host decided).
function audit(dir, record) {
  try {
    const keelDir = path.join(dir, ".keel");
    fs.mkdirSync(keelDir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      permission_mode: RAW_MODE,
      channel_closed: Boolean(CLOSED_BY),
      ...record,
    }) + "\n";
    fs.appendFileSync(path.join(keelDir, "audit.jsonl"), line);
  } catch {
    // Logging must never block an action. Swallow.
  }
}

function toRel(filePath, projectDir) {
  let abs;
  try { abs = path.resolve(projectDir, filePath); } catch { abs = filePath; }
  let rel = path.relative(projectDir, abs);
  return rel.split(path.sep).join("/"); // normalize Windows backslashes
}

// Minimal glob: `**` = any chars incl. `/`; `*` = any chars except `/`.
function globMatch(pattern, value) {
  const re = "^" + pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, " ")
    .replace(/\*/g, "[^/]*")
    .replace(/ /g, ".*") + "$";
  return new RegExp(re).test(value);
}

function unquote(s) {
  return s.replace(/^["']/, "").replace(/["']$/, "").trim();
}

function digest(s) {
  return s.length > 200 ? s.slice(0, 197) + "..." : s;
}

function truthy(v) {
  return v != null && v !== "" && v !== "0" && String(v).toLowerCase() !== "false";
}

function readStdin() {
  try { return fs.readFileSync(0, "utf8"); } catch { return ""; }
}
