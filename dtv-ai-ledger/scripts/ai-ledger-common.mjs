/**
 * Shared fingerprinting for the AI ledger.
 *
 * Both the recorder and the reporter must agree exactly on how a line is
 * normalized and hashed — any drift between them silently attributes every AI
 * line to the human, so the logic lives here rather than being duplicated.
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";

/** Lines shorter than this (after normalizing) are too common to attribute safely. */
export const MIN_SIGNIFICANT_CHARS = 10;

/**
 * Git notes ref used to publish per-commit ledger entries so they survive
 * push/fetch (unlike <git-dir>/ai-ledger.jsonl, which is a plain local file).
 * Shared by ai-ledger-note-commit.mjs, ai-ledger-note-remap-squash.mjs, and
 * ai-ledger-report.mjs's --from-notes mode.
 */
export const NOTES_REF = "refs/notes/ai-ledger";

/**
 * Reduce a line to a formatting-insensitive fingerprint.
 *
 * Formatters rewrite code without changing authorship, so quote style, spacing
 * and trailing punctuation are all discarded: a Biome pass over an AI-written
 * line must not transfer that line to the human. What survives is the token
 * content itself, so a genuine rewrite still breaks the match.
 */
export const normalize = (line) =>
  line
    .replace(/['`]/g, '"')
    .replace(/\s+/g, "")
    .replace(/[;,]+$/, "");

export const isSignificant = (normalized) => normalized.length >= MIN_SIGNIFICANT_CHARS;

export const hash = (normalized) => createHash("sha256").update(normalized).digest("hex").slice(0, 16);

/** Resolve 8.3 short names, symlinks and junctions. Falls back to the input if the path is gone. */
const canonical = (target) => {
  try {
    return realpathSync.native(target);
  } catch {
    return target;
  }
};

/**
 * Repo-relative, forward-slashed path for a file, or "" if it sits outside the repo.
 *
 * The naive `path.relative(repoRoot, absolute)` breaks whenever the two sides describe the same
 * location in different forms -- a Windows 8.3 short name (RAGHAV~1 vs RaghavendraReddyBoll), a
 * differing drive-letter case, a junction. It emits a "../../.." traversal instead of a repo path,
 * and because ai-ledger-note-commit.mjs matches these strings against `git diff-tree --name-only`,
 * nothing ever matches: no note is written, the entries pile up in the pending buffer, and the
 * pull request silently reports 0% AI. Canonicalising both sides first is what prevents that.
 */
export const relativeToRepo = (repoRoot, absolutePath) => {
  const root = canonical(repoRoot).replace(/[\\/]+$/, "");
  const absolute = canonical(absolutePath);

  let relative = path.relative(root, absolute);

  // Still escaping the repo: retry case-insensitively, which catches the drive-letter and
  // mixed-case cases that realpath alone leaves in place on Windows.
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    const prefix = `${root.toLowerCase()}${path.sep}`;
    const altPrefix = `${root.toLowerCase()}/`;
    const lower = absolute.toLowerCase();
    if (lower.startsWith(prefix) || lower.startsWith(altPrefix)) relative = absolute.slice(root.length + 1);
    else return ""; // Genuinely outside the repo -- not ours to record.
  }

  return relative.split(path.sep).join("/");
};
