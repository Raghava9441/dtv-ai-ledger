#!/usr/bin/env node
/**
 * PostToolUse hook — record the lines Claude Code actually authored.
 *
 * Appends one JSON record per authored line to <git-dir>/ai-ledger.jsonl.
 * Only lines present in the tool payload are claimed; we never snapshot a whole
 * file, which is the failure mode that makes git-ai report 100% AI.
 *
 * Also bootstraps core.hooksPath once per clone (see bootstrapGitHooks), so that a
 * teammate who only ever pulled still gets the git hooks that publish and push notes.
 *
 * Exits 0 unconditionally — a ledger problem must never break a tool call.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hash, isSignificant, normalize, relativeToRepo } from "./ai-ledger-common.mjs";

/** Tracked hook directory that core.hooksPath must point at. Mirrors tools/ai-ledger/install-hooks.mjs. */
const HOOKS_DIR = ".githooks";

const split = (value) => String(value ?? "").split(/\r?\n/);

const git = (args, cwd) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

/**
 * Lines in `next` that are not accounted for by `previous`, comparing as a
 * multiset. Claude routinely repeats surrounding context inside new_string, and
 * without this subtraction those untouched lines would be claimed as AI-written.
 */
const multisetSubtract = (next, previous) => {
  const remaining = new Map();
  for (const line of previous) remaining.set(line, (remaining.get(line) ?? 0) + 1);

  const added = [];
  for (const line of next) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) remaining.set(line, count - 1);
    else added.push(line);
  }
  return added;
};

const authoredLines = (toolName, input) => {
  switch (toolName) {
    case "Write":
      // The whole file is the payload, so lines that already existed are dropped
      // via the PreToolUse snapshot (see consumeSnapshot). Without that, a Write
      // over existing content would claim the human's lines too.
      return split(input.content);
    case "Edit":
      return multisetSubtract(split(input.new_string), split(input.old_string));
    case "MultiEdit":
      return (input.edits ?? []).flatMap((edit) => multisetSubtract(split(edit.new_string), split(edit.old_string)));
    case "NotebookEdit":
      return split(input.new_source);
    default:
      return [];
  }
};

/**
 * Point this clone's git hooks at .githooks/, once, if nothing has yet.
 *
 * A teammate who pulls the branch gets the Claude Code hooks immediately -- those are read
 * from the repo's own .claude/settings.json -- but NOT the git hooks, because core.hooksPath
 * is per-clone config that a pull cannot set. The result is a clone that records every AI
 * line to the ledger and never writes a note or pushes one: the data piles up locally, CI
 * sees nothing, and the pull request reports 0% while the machine looks perfectly healthy.
 * `yarn install` fixes it through the prepare script, but relying on everyone running it is
 * not a mechanism, and the failure is silent.
 *
 * So the component that always arrives bootstraps the one that doesn't.
 *
 * The sentinel makes this a once-per-clone action rather than a check on every edit, which
 * keeps the cost off the hot path and -- more importantly -- means someone who deliberately
 * runs `git config --unset core.hooksPath` stays unset instead of being overridden on their
 * next keystroke.
 */
/** Marks a .git/hooks file as ours, so an existing hook belonging to someone else is never replaced. */
const SHIM_MARKER = "# ai-ledger-plugin-shim";

/** File in the git dir holding the plugin's current install path. */
const ROOT_POINTER = "ai-ledger-plugin-root";

/**
 * Keeps the pointer file current when running from a plugin.
 *
 * CLAUDE_PLUGIN_ROOT changes every time the plugin updates, so the shims below must not hardcode
 * it -- they read this file instead, and only this one line has to be refreshed. Runs on every
 * invocation rather than once, because an update can happen at any time, and it is a single
 * comparison when nothing has moved.
 */
const syncPluginRoot = (gitDir, pluginRoot) => {
  const pointer = path.join(gitDir, ROOT_POINTER);
  try {
    if (readFileSync(pointer, "utf8").trim() === pluginRoot) return;
  } catch {
    // Absent or unreadable -- fall through and write it.
  }
  try {
    writeFileSync(pointer, pluginRoot);
  } catch {
    // A read-only git dir is not worth failing an edit over.
  }
};

/**
 * Installs the shims a plugin needs, because a plugin cannot ship a .githooks directory.
 *
 * Writing into .git/hooks directly, rather than setting core.hooksPath, leaves that setting free
 * for whatever else the team uses it for, and keeps the plugin self-contained: no file has to
 * exist in the repository being measured.
 */
const installPluginShims = (gitDir, pluginRoot) => {
  // core.hooksPath, when set, makes git ignore .git/hooks entirely -- the shims would be written
  // and silently never run.
  const hooksPath = git(["config", "--get", "core.hooksPath"], gitDir);
  if (hooksPath) {
    process.stderr.write(
      `[ai-ledger] core.hooksPath is "${hooksPath}", so git ignores .git/hooks and attribution notes ` +
        "will not be written. Unset it, or add the plugin's scripts to that directory.\n"
    );
    return;
  }

  const hooks = [
    ["post-commit", "ai-ledger-note-commit.mjs", ""],
    ["pre-push", "", 'if git rev-parse --verify --quiet refs/notes/ai-ledger >/dev/null 2>&1; then\n  AI_LEDGER_NOTE_PUSH_IN_PROGRESS=1 git push "$1" refs/notes/ai-ledger:refs/notes/ai-ledger 2>&1 || true\nfi'],
  ];

  for (const [name, script, extra] of hooks) {
    const target = path.join(gitDir, "hooks", name);
    if (existsSync(target)) {
      let existing = "";
      try {
        existing = readFileSync(target, "utf8");
      } catch {
        continue;
      }
      // Someone else's hook. Replacing it would silently disable their tooling.
      if (!existing.includes(SHIM_MARKER)) {
        process.stderr.write(`[ai-ledger] ${name} already exists and is not ours -- leaving it alone.\n`);
        continue;
      }
    }

    const body = script
      ? `ROOT=$(cat "$(git rev-parse --git-dir)/${ROOT_POINTER}" 2>/dev/null)\n[ -n "$ROOT" ] || exit 0\nnode "$ROOT/scripts/${script}" 2>/dev/null`
      : "";

    try {
      writeFileSync(
        target,
        `#!/bin/sh\n${SHIM_MARKER} -- installed by the dtv-ai-ledger Claude Code plugin.\n` +
          "# Reads the plugin's location from the pointer file so a plugin update does not strand it.\n" +
          `${['[ -n "$AI_LEDGER_NOTE_PUSH_IN_PROGRESS" ] && exit 0', body, extra].filter(Boolean).join("\n")}\nexit 0\n`,
        { mode: 0o755 }
      );
    } catch {
      // Permission trouble in .git/hooks is not worth failing an edit over.
    }
  }

  process.stderr.write("[ai-ledger] installed attribution git hooks in this clone (.git/hooks)\n");
};

/**
 * Makes this clone publish and push attribution notes, once.
 *
 * Two deployment shapes, one implementation. Shipped inside a repository, the hooks live in a
 * tracked .githooks directory and core.hooksPath points at them. Shipped as a plugin, no such
 * directory exists -- CLAUDE_PLUGIN_ROOT is set instead, and shims go into .git/hooks.
 *
 * Either way this is needed because a git hook cannot be delivered by cloning: .git is never
 * cloned, and a plugin install touches no repository at all. Without it a clone records every AI
 * line locally and publishes none of it -- CI sees nothing and the pull request reports 0% while
 * the machine looks healthy.
 */
const bootstrapGitHooks = (gitDir, repoRoot) => {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (pluginRoot) syncPluginRoot(gitDir, pluginRoot);

  const sentinel = path.join(gitDir, "ai-ledger-hooks-bootstrapped");
  if (existsSync(sentinel)) return;

  try {
    writeFileSync(sentinel, String(Math.floor(Date.now() / 1000)));
  } catch {
    return; // Cannot mark it done, so don't act -- better than retrying on every single edit.
  }

  if (pluginRoot) {
    installPluginShims(gitDir, pluginRoot);
    return;
  }

  // Repo-shipped: only meaningful in a checkout that actually carries the hooks.
  if (!existsSync(path.join(repoRoot, HOOKS_DIR))) return;

  const current = git(["config", "--get", "core.hooksPath"], repoRoot);
  if (current === HOOKS_DIR) return;

  if (current) {
    // Another tool owns hooks here. Clobbering it would silently disable whatever it set up.
    process.stderr.write(
      `[ai-ledger] core.hooksPath is "${current}"; leaving it alone. Attribution notes will not be written. ` +
        `To enable them, merge ${HOOKS_DIR}/ into "${current}".\n`
    );
    return;
  }

  git(["config", "core.hooksPath", HOOKS_DIR], repoRoot);
  // Announced rather than done invisibly: this changes the clone's git configuration.
  process.stderr.write(`[ai-ledger] enabled attribution git hooks in this clone (core.hooksPath=${HOOKS_DIR})\n`);
};

/** Hashes present in the file before this Write, recorded by the PreToolUse hook. */
const consumeSnapshot = (gitDir, relative) => {
  const snapshotPath = path.join(gitDir, "ai-ledger-pre.json");
  let snapshots = {};
  try {
    snapshots = JSON.parse(readFileSync(snapshotPath, "utf8"));
  } catch {
    return new Set();
  }

  const hashes = new Set(snapshots[relative] ?? []);
  delete snapshots[relative];
  try {
    writeFileSync(snapshotPath, JSON.stringify(snapshots));
  } catch {
    // Leaving a stale entry only risks under-claiming, so this is safe to ignore.
  }
  return hashes;
};

const main = () => {
  const raw = readFileSync(0, "utf8");
  if (!raw.trim()) return;

  const payload = JSON.parse(raw);
  const input = payload.tool_input ?? {};
  const filePath = input.file_path ?? input.notebook_path;
  if (!filePath) return;

  const authored = authoredLines(payload.tool_name, input).map(normalize).filter(isSignificant);
  if (authored.length === 0) return;

  const cwd = payload.cwd ?? process.cwd();
  const gitDir = git(["rev-parse", "--absolute-git-dir"], cwd);
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  if (!gitDir || !repoRoot) return;

  // A pull delivers the Claude Code hooks but cannot set core.hooksPath, so do it here before
  // anything is recorded -- otherwise this clone's first commits would have no note written.
  bootstrapGitHooks(gitDir, repoRoot);

  // Marks when this repo started being tracked. Files changed after this point
  // with no AI entries are genuinely human-written, rather than merely unknown.
  const epochPath = path.join(gitDir, "ai-ledger-epoch");
  try {
    readFileSync(epochPath, "utf8");
  } catch {
    writeFileSync(epochPath, String(Math.floor(Date.now() / 1000)));
  }

  const relative = relativeToRepo(repoRoot, path.resolve(cwd, filePath));
  if (!relative) return; // Edited outside this repo -- nothing to attribute here.

  const preExisting = payload.tool_name === "Write" ? consumeSnapshot(gitDir, relative) : new Set();
  const claimed = authored.map(hash).filter((h) => !preExisting.has(h));
  if (claimed.length === 0) return;

  const session = payload.session_id ?? "unknown";
  const timestamp = Math.floor(Date.now() / 1000);

  const records = claimed.map((h) => JSON.stringify({ h, f: relative, s: session, t: timestamp }));
  appendFileSync(path.join(gitDir, "ai-ledger.jsonl"), `${records.join("\n")}\n`);
};

try {
  main();
} catch {
  // Intentionally silent: a hook that throws would interrupt Claude's tool call.
}
process.exit(0);
