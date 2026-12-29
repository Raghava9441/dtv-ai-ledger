#!/usr/bin/env node
/**
 * PreToolUse hook — snapshot a file's existing lines before Write replaces it.
 *
 * Write sends the whole file as its payload, so without a "before" picture the
 * recorder would claim every line, including ones the human wrote. Edit does not
 * need this: it subtracts old_string instead.
 *
 * Exits 0 unconditionally — a snapshot problem must never block a tool call.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { hash, isSignificant, normalize, relativeToRepo } from "./ai-ledger-common.mjs";

const git = (args, cwd) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

const main = () => {
  const raw = readFileSync(0, "utf8");
  if (!raw.trim()) return;

  const payload = JSON.parse(raw);
  if (payload.tool_name !== "Write") return;

  const filePath = payload.tool_input?.file_path;
  if (!filePath) return;

  const cwd = payload.cwd ?? process.cwd();
  const gitDir = git(["rev-parse", "--absolute-git-dir"], cwd);
  const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
  if (!gitDir || !repoRoot) return;

  const absolute = path.resolve(cwd, filePath);
  let existing = "";
  try {
    existing = readFileSync(absolute, "utf8");
  } catch {
    return; // New file — nothing pre-existing, so the whole payload is genuinely authored.
  }

  const hashes = existing.split(/\r?\n/).map(normalize).filter(isSignificant).map(hash);
  if (hashes.length === 0) return;

  const relative = relativeToRepo(repoRoot, absolute);
  if (!relative) return; // Outside this repo -- the recorder will skip it too.

  const snapshotPath = path.join(gitDir, "ai-ledger-pre.json");

  let snapshots = {};
  try {
    snapshots = JSON.parse(readFileSync(snapshotPath, "utf8"));
  } catch {
    // No prior snapshot file, or it is unreadable — start fresh.
  }
  snapshots[relative] = hashes;
  writeFileSync(snapshotPath, JSON.stringify(snapshots));
};

try {
  main();
} catch {
  // Intentionally silent: a hook that throws would interrupt Claude's tool call.
}
process.exit(0);
