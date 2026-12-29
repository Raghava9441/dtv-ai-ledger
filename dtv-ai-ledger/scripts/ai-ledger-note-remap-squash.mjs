#!/usr/bin/env node
/**
 * Reattaches ai-ledger attribution to a squash/rebase merge commit.
 *
 * A squash merge creates a brand-new commit SHA that never had a chance to
 * get a note (the post-commit hook only fires on the machine that made the
 * ORIGINAL commits, and those commits' notes stay attached to their own,
 * now-unreachable-from-base SHAs). This script recovers the original commits
 * from the still-known pre-squash range, merges their ledger entries, and
 * writes ONE new note on the squash commit.
 *
 * Usage:
 *   node ai-ledger-note-remap-squash.mjs <squash-commit> <original-range>
 *
 * Example (what a GitHub Action would run post-merge):
 *   node ai-ledger-note-remap-squash.mjs "$MERGE_COMMIT_SHA" "$BASE_SHA..$PR_HEAD_SHA"
 *
 * Exits 0 even when nothing is found -- the caller decides whether a missing
 * note is fatal (it should not block the merge either way).
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NOTES_REF } from "./ai-ledger-common.mjs";

const git = (args) => {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

const [, , squashCommit, originalRange] = process.argv;

if (!squashCommit || !originalRange) {
  console.error("Usage: node ai-ledger-note-remap-squash.mjs <squash-commit> <original-range>");
  process.exit(1);
}

const commits = git(["rev-list", "--reverse", originalRange]).split(/\r?\n/).filter(Boolean);

if (commits.length === 0) {
  console.log(`No original commits found in range ${originalRange} -- nothing to remap.`);
  process.exit(0);
}

const allEntries = [];
let notesFound = 0;

for (const commit of commits) {
  const raw = git(["notes", "--ref", NOTES_REF, "show", commit]);
  if (!raw) continue;
  notesFound += 1;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.entries)) allEntries.push(...parsed.entries);
  } catch {
    console.error(`Skipping unparsable note on ${commit}`);
  }
}

console.log(`Found notes on ${notesFound}/${commits.length} original commits, ${allEntries.length} total entries.`);

if (allEntries.length === 0) {
  console.log("No entries to attach -- leaving the squash commit without a note.");
  process.exit(0);
}

const note = JSON.stringify({ commit: squashCommit, remapped_from: commits, entries: allEntries });

const tmpDir = mkdtempSync(path.join(tmpdir(), "ai-ledger-note-"));
const notePath = path.join(tmpDir, "note.json");
try {
  writeFileSync(notePath, note);
  git(["notes", "--ref", NOTES_REF, "add", "-f", "-F", notePath, squashCommit]);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`Wrote remapped note on ${squashCommit}.`);
