#!/usr/bin/env node
/**
 * Checks that AI attribution is actually being recorded in the repository you run this from.
 *
 * Every failure mode in this system is SILENT by design -- the hooks swallow their own errors so
 * they can never block a tool call, a commit or a push. The cost of that is a clone which records
 * nothing and looks perfectly healthy, surfacing weeks later as a pull request reporting 0%. This
 * is how a developer finds out instead.
 *
 * Unlike the repo-shipped version, this resolves the repository from the CURRENT DIRECTORY rather
 * than from its own location: installed as a plugin the script lives outside any repository, and
 * the question being asked is always "is THIS clone recording?".
 *
 * Usage:  cd <your repo> && node <plugin>/scripts/doctor.mjs
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const git = (args) => {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

const results = [];
const check = (label, ok, detail, fix) => results.push({ label, ok, detail, fix });

const gitDir = git(["rev-parse", "--absolute-git-dir"]);
if (!gitDir) {
  console.log("\nai-ledger doctor\n\nNot inside a git repository. Run this from the repo you want to check.\n");
  process.exit(1);
}

// 1. Is the plugin's own location recorded? Written by the recorder on its first run, and kept
//    current afterwards, so the git hooks can find the scripts after a plugin update moves them.
const pointerPath = path.join(gitDir, "ai-ledger-plugin-root");
let pluginRoot = "";
try {
  pluginRoot = readFileSync(pointerPath, "utf8").trim();
} catch {
  /* absent */
}
const rootOk = Boolean(pluginRoot) && existsSync(path.join(pluginRoot, "scripts", "ai-ledger-record.mjs"));
check(
  "Plugin location known",
  rootOk,
  pluginRoot ? (rootOk ? pluginRoot : `recorded as ${pluginRoot}, but no scripts there`) : "not recorded yet",
  "make one edit with Claude Code in this repo, then re-run"
);

// 2. core.hooksPath, when set, makes git ignore .git/hooks -- where the plugin installs its shims.
const hooksPath = git(["config", "--get", "core.hooksPath"]);
check(
  "git hooks reachable",
  hooksPath === "",
  hooksPath ? `core.hooksPath=${hooksPath} -- git ignores .git/hooks, so notes are never written` : "core.hooksPath unset",
  `git config --unset core.hooksPath   (or add the plugin's scripts to ${hooksPath || "that directory"})`
);

// 3. The shims themselves. An existing hook belonging to another tool is left alone by design, so
//    a missing one here means someone else owns it, not that installation failed.
const shims = ["post-commit", "pre-push"].map((name) => {
  const file = path.join(gitDir, "hooks", name);
  let ours = false;
  try {
    ours = readFileSync(file, "utf8").includes("ai-ledger-plugin-shim");
  } catch {
    /* absent */
  }
  return { name, ours, exists: existsSync(file) };
});
const missing = shims.filter((s) => !s.ours);
check(
  "git hooks installed",
  missing.length === 0,
  missing.length === 0
    ? "post-commit, pre-push"
    : missing.map((s) => `${s.name} ${s.exists ? "exists but belongs to another tool" : "missing"}`).join("; "),
  "make one edit with Claude Code in this repo, then re-run"
);

// 4. Has anything been recorded? Not a failure on a fresh clone, but it is the difference between
//    "configured" and "proven to work".
const ledgerPath = path.join(gitDir, "ai-ledger.jsonl");
const ledgerLines = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).length : 0;
check(
  "Ledger has entries",
  ledgerLines > 0,
  ledgerLines ? `${ledgerLines} recorded line(s)` : "empty -- no Claude Code edits recorded in this clone yet",
  "make an edit with Claude Code, then re-run"
);

// 5. Notes locally, and whether they have travelled.
const localNotes = git(["rev-parse", "--verify", "--quiet", "refs/notes/ai-ledger"]);
check("Local notes ref", Boolean(localNotes), localNotes ? localNotes.slice(0, 8) : "none yet -- written by post-commit on your next commit", "commit something Claude Code edited");

const remoteNotes = (git(["ls-remote", "origin", "refs/notes/ai-ledger"]).split(/\s+/)[0] ?? "").trim();
check("Notes pushed to origin", Boolean(remoteNotes), remoteNotes ? remoteNotes.slice(0, 8) : "not on origin yet", "git push   (pre-push sends the notes ref)");

// ---------------------------------------------------------------- report

console.log("\nai-ledger doctor  (plugin)\n");
for (const r of results) {
  console.log(`[${r.ok ? "  ok  " : " FAIL "}] ${r.label.padEnd(24)} ${r.detail}`);
  if (!r.ok) console.log(`${" ".repeat(9)}fix: ${r.fix}`);
}

// Only the first three decide whether recording can work at all. The rest describe how far the
// data has travelled, and are expected to be empty on a clone that has not been used yet.
const blocking = results.slice(0, 3).filter((r) => !r.ok);
console.log("");
if (blocking.length === 0) {
  console.log("Recording is configured correctly.");
  if (!results[3].ok) console.log("Nothing recorded yet -- make an edit with Claude Code to confirm end to end.");
  process.exit(0);
}
console.log(`${blocking.length} blocking problem(s): attribution is NOT being recorded in this clone.`);
process.exit(1);
