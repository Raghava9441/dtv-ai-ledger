#!/usr/bin/env node
/**
 * Computes a merged PR's AI-contribution percentage from ai-ledger line attribution and writes it to
 * the Jira "AI Contribution (%)" field.
 *
 * Percentage source: `dtv-ai-ledger/scripts/ai-ledger-report.mjs <range> --from-notes --json`, the
 * SAME file the Claude Code plugin installs as a hook. It reads the `refs/notes/ai-ledger` ref that
 * the plugin writes per commit on a developer's machine. Notes are a real pushable git object, so a
 * fresh clone reproduces the same numbers once the ref is fetched -- which is what makes this
 * computable in CI at all, with no binary to install on the runner.
 *
 * The single-copy layout is deliberate. This script and the recorder MUST agree byte for byte on the
 * normalise/hash rules; ai-ledger-common.mjs says what drift costs -- every AI line silently
 * attributed to the human, a wrong number that looks healthy. Two copies in two repositories is
 * exactly how that drift happens, so the action reaches sideways into the plugin rather than
 * vendoring its own copy.
 *
 * MUST be given the original pre-merge range, never the merged commit:
 *   - a squashed commit is a new SHA with no note -> nothing can be attributed
 *   - a true merge commit introduces no authored lines -> the range adds nothing
 * Both cases would silently yield 0%. The guards below reject them rather than writing a wrong value.
 *
 * Usage:
 *   node compute-and-update.mjs --pr 499 [--dry-run]
 *   node compute-and-update.mjs --ticket MEW-1234 --base <sha> --head <sha> [--dry-run]
 *
 * With --pr the ticket key, base and head are all resolved from the pull request, so the local
 * command matches what CI does rather than approximating it. Explicit flags override the lookup.
 *
 * Env:
 *   JIRA_BASE_URL    default https://directv-it.atlassian.net
 *   JIRA_EMAIL       service account email (never a personal token in CI)
 *   JIRA_API_TOKEN   service account API token
 *   AI_FIELD_ID      default customfield_18814
 *   ALLOW_PARTIAL    "true" to warn instead of abort when some commits lack an attribution note
 */

import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Reaches into the plugin's scripts, not a copy of them -- see the header.
import { NOTES_REF } from "../../dtv-ai-ledger/scripts/ai-ledger-common.mjs";

const ROUND_TO = 5; // the Jira field is a single-select with 5% steps, not a number field

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

// Reject unknown flags rather than ignoring them. Silently ignoring one is dangerous here: typing
// `--dry` instead of `--dry-run` would read as "not a dry run" and perform a real Jira write when a
// preview was intended. Failing loudly costs a retype; guessing costs a wrong value on a ticket.
const KNOWN_FLAGS = new Set(["--pr", "--ticket", "--base", "--head", "--dry-run"]);
const unknownFlags = process.argv.slice(2).filter((a) => a.startsWith("--") && !KNOWN_FLAGS.has(a));
if (unknownFlags.length > 0) {
  console.error(`::error::Unknown option(s): ${unknownFlags.join(", ")}`);
  console.error(`Did you mean --dry-run? Valid options: ${[...KNOWN_FLAGS].join(", ")}`);
  process.exit(1);
}

const DRY_RUN = process.argv.includes("--dry-run");
const PR = arg("pr");

const JIRA_BASE_URL = (process.env.JIRA_BASE_URL ?? "https://directv-it.atlassian.net").replace(/\/+$/, "");
const AI_FIELD_ID = process.env.AI_FIELD_ID ?? "customfield_18814";
const ALLOW_PARTIAL = process.env.ALLOW_PARTIAL === "true";

// Set once a throwaway worktree exists, so every exit path removes it.
let pendingWorktree = null;

function fail(message) {
  console.error(`::error::${message}`);
  cleanupWorktree(pendingWorktree);
  process.exit(1);
}

function notice(message) {
  console.log(`::notice::${message}`);
}

function warn(message) {
  console.log(`::warning::${message}`);
}

function git(args, allowFail = false) {
  try {
    return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if (allowFail) return "";
    throw error;
  }
}

// Jira's own rule for a project key: starts with a letter, then letters or digits, 2-10 characters.
// Digits in the project part are allowed (EL2-123 is a valid key), and the issue number is any
// length -- EL-1 and EL-123456 are both real.
//
// Uppercase-only is deliberate. A case-insensitive [A-Za-z]+-[0-9]+ matches noise that occurs in
// real branch names here: "revert-408" out of revert-408-MEW-7169-..., "release-26" out of
// claude/port-release-26.09.09-to-future.
//
// This can afford to be generous because every match is now checked against Jira before use, so a
// false positive costs one 404 rather than a percentage written to something that is not a ticket.
const KEY_RE = /\b[A-Z][A-Z0-9]{1,9}-[0-9]+/g;

// No project prefix is hardcoded. Which project owns this repository changes -- MEW today, something
// else tomorrow -- and a hardcoded prefix silently resolves to the wrong team's story when it does:
// a pull request on an EL-1234 branch whose body happened to mention MEW-7899 would have written the
// percentage onto MEW-7899 and reported success. Candidates are gathered from every source and then
// checked against Jira, so the issue tracker decides what is a real ticket rather than a regex.

// Identifiers shaped exactly like a Jira key but which are not one. Seen for real: a PR titled
// "NO-JIRA: clear Snyk PR-check blockers" mentioned CVE-2026, which matched and would have been
// written to as if it were an issue.
const NOT_A_TICKET_RE = /^(CVE|CWE|RFC|UTF|SHA|TLS|AES|RSA|ISO|HTTP)-/;

// Work tracked outside Jira: there is no field to update, so skip quietly rather than warn.
const NON_JIRA_RE = /NO-?JIRA|^chore|\bH1[ -][0-9]{5,}|\bINC[0-9]{5,}/i;

/** Every plausible Jira key in a string, with look-alike identifiers removed. */
function keysIn(text) {
  return [...String(text ?? "").matchAll(KEY_RE)].map((m) => m[0]).filter((k) => !NOT_A_TICKET_RE.test(k));
}

const jiraAuth = () => {
  const { JIRA_EMAIL, JIRA_API_TOKEN } = process.env;
  if (!JIRA_EMAIL || !JIRA_API_TOKEN) return "";
  return `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString("base64")}`;
};

const existsCache = new Map();

/**
 * Does this key name a real Jira issue?
 *
 * Returns null -- "cannot tell" -- rather than false when there are no credentials, when the request
 * fails, or on any status other than 200/404. A transient 503 must not be read as "no such issue",
 * which would silently move the write to whichever candidate answered next.
 */
async function jiraIssueExists(key) {
  if (existsCache.has(key)) return existsCache.get(key);

  const auth = jiraAuth();
  if (!auth) return null;

  let result = null;
  try {
    // `fields=` asks for no fields at all: this is an existence check, and the issue body is both
    // irrelevant and potentially large.
    const response = await fetch(`${JIRA_BASE_URL}/rest/api/3/issue/${encodeURIComponent(key)}?fields=`, {
      headers: { Authorization: auth, Accept: "application/json" },
    });
    if (response.status === 200) result = true;
    else if (response.status === 404) result = false;
    else if (response.status === 401 || response.status === 403) {
      warn(`Jira returned ${response.status} checking ${key} -- the token may have expired. Falling back to source order.`);
    }
  } catch {
    // Offline or DNS failure -- treat as "cannot tell".
  }

  existsCache.set(key, result);
  return result;
}

/**
 * Resolves a PR into { ticket, base, head } without the caller naming any of them.
 *
 * The ticket key is searched across four sources in priority order. Measured over the last 60
 * merged PRs in this repo, no single source is sufficient:
 *   branch name 55% | PR title 83% | PR body 77% | any of them 93%
 * The 7% with no key anywhere were genuinely ticketless. Keying off the branch name alone -- the
 * obvious approach -- would silently miss nearly half of all stories.
 *
 * base/head come from the PR's recorded SHAs, not its branches: after a merge the source branch is
 * usually deleted, and the merged commit carries no usable attribution (a squash is a fresh SHA with
 * no note, a merge commit authors no new lines). refs/pull/<n>/head still resolves either way.
 */
async function resolvePr(spec) {
  const urlMatch = spec.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  const number = urlMatch?.[3] ?? spec.match(/\/pull\/(\d+)/)?.[1] ?? spec.match(/^#?(\d+)$/)?.[1];
  if (!number) fail(`Could not read a PR number from "${spec}". Pass a number or a .../pull/<n> URL.`);

  // A URL naming a different repository is the one case worth catching early. Attribution lives in
  // the notes and objects of the repo it was written in, so another repo's PR cannot be measured from
  // this clone no matter what gh returns -- the commits simply are not here. Without this check the
  // number alone gets looked up locally, which fails with a confusing "could not resolve to a
  // PullRequest" even though the PR exists.
  if (urlMatch) {
    const wanted = `${urlMatch[1]}/${urlMatch[2]}`;
    const here = (() => {
      try {
        return JSON.parse(execFileSync("gh", ["repo", "view", "--json", "nameWithOwner"], { encoding: "utf8" })).nameWithOwner;
      } catch {
        return "";
      }
    })();
    if (here && wanted.toLowerCase() !== here.toLowerCase()) {
      fail(
        `That PR is in ${wanted}, but this is a clone of ${here}.\n` +
          "Attribution is stored in each repository's own git notes, so a PR can only be measured from " +
          "a clone of the repository it belongs to.\n" +
          `Run this from a clone of ${wanted}.`
      );
    }
  }

  let info;
  try {
    info = JSON.parse(
      execFileSync("gh", ["pr", "view", number, "--json", "baseRefOid,headRefOid,headRefName,title,body,number,url,state,comments"], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      })
    );
  } catch (error) {
    fail(`gh pr view ${number} failed. Is the GitHub CLI authenticated for this repo?\n${error.message}`);
  }

  git(["fetch", "--no-tags", "origin", `refs/pull/${number}/head`], true);

  // Never force-fetch notes: on a developer machine the local ref is usually ahead, holding
  // attribution for unpushed commits, and overwriting it makes those commits read as unattributed.
  if (git(["rev-parse", "--verify", "--quiet", NOTES_REF], true).trim() === "") {
    git(["fetch", "--no-tags", "origin", `${NOTES_REF}:${NOTES_REF}`], true);
  }

  console.log(`PR #${info.number} (${info.state}) ${info.title}`);
  console.log(`  branch ${info.headRefName}`);

  // Opt-out is checked FIRST, before looking for a key. Checking it afterwards means a look-alike
  // identifier hides it: a PR titled "NO-JIRA: clear Snyk blockers" mentioned CVE-2026, a key was
  // "found", and the opt-out never ran.
  if (NON_JIRA_RE.test(`${info.title} ${info.headRefName}`)) {
    notice("PR is marked as tracked outside Jira -- nothing to update.");
    process.exit(0);
  }

  const commitSubjects = git(["log", "--format=%s", `${info.baseRefOid}..${info.headRefOid}`], true);
  const comments = (info.comments ?? []).map((c) => c.body ?? "").join("\n");

  // Ordered by how strongly each place implies "this pull request IS that ticket". A branch named
  // for a key is the strongest claim; a key mentioned in a comment is the weakest, and is usually a
  // reference to someone else's work rather than ownership.
  const sources = [
    ["branch name", info.headRefName],
    ["PR title", info.title],
    ["commit message", commitSubjects],
    ["PR body", info.body],
    ["PR comment", comments],
  ];

  // Every candidate, de-duplicated, keeping the strongest source each key was seen in.
  const candidates = [];
  for (const [label, text] of sources) {
    for (const key of keysIn(text)) {
      if (!candidates.some((c) => c.key === key)) candidates.push({ key, source: label });
    }
  }

  if (candidates.length > 0) {
    console.log(`  candidate key(s): ${candidates.map((c) => `${c.key} (${c.source})`).join(", ")}`);
  }

  // Ask Jira which of them is real, strongest source first. This is what lets the project prefix
  // change without a code edit: nothing here knows or cares whether the repo's work is filed under
  // MEW, EL or anything else.
  let ticket = "";
  let source = "";
  let couldCheck = false;
  for (const candidate of candidates) {
    const exists = await jiraIssueExists(candidate.key);
    if (exists !== null) couldCheck = true;
    if (exists === true) {
      ticket = candidate.key;
      source = `${candidate.source}, confirmed in Jira`;
      break;
    }
    if (exists === false) console.log(`  ${candidate.key} is not an issue in Jira -- skipping`);
  }

  // Fall back to source order ONLY when Jira could not be consulted at all -- no credentials, or the
  // request failed. This keeps --dry-run usable on a developer's machine without a service account.
  // When Jira answered and said no such issue, that answer stands: guessing a key it has already
  // rejected is how a percentage lands on the wrong team's story.
  if (!ticket && !couldCheck && candidates.length > 0) {
    const first = candidates[0];
    ticket = first.key;
    source = `${first.source}, UNVERIFIED (Jira not checked)`;
  }

  // A missing key is not fatal. The measurement stands on its own -- only the Jira write needs a
  // ticket -- so report the percentage and skip the update rather than abandoning the run.
  if (!ticket) {
    warn(
      candidates.length === 0
        ? "No Jira key found in the branch name, PR title, commit messages, PR body or comments. " +
            "The percentage is still reported below; nothing will be written to Jira. Put the key in " +
            "the PR title, or pass --ticket, to record it."
        : `None of the candidate key(s) ${candidates.map((c) => c.key).join(", ")} exist in Jira. ` +
            "The percentage is still reported below; nothing will be written. Check the key, or pass --ticket."
    );
  } else {
    console.log(`  ticket ${ticket} (resolved from: ${source})`);
  }

  // `git diff <range>`, and the notes walk behind it, resolve against the CURRENTLY CHECKED-OUT
  // branch, and fail when the range sits on a different line of history.
  // Fetching the PR ref does not help, and nor does creating a local ref
  // for it -- only the checked-out branch counts.
  //
  // Rather than making the caller switch branches, measure from a throwaway worktree detached at the
  // PR head. `--no-checkout` materialises no files, so this costs nothing and cannot disturb the
  // caller's working tree or lose uncommitted work. It is created next to the repo rather than under
  // the system temp dir because Windows path limits break `git worktree add` on deep paths.
  const headReachable = (() => {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", info.headRefOid, "HEAD"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();

  if (headReachable) return { ticket, base: info.baseRefOid, head: info.headRefOid, cwd: undefined };

  const repoRoot = git(["rev-parse", "--show-toplevel"], true).trim();
  const worktree = join(dirname(repoRoot), `.gitai-wt-${process.pid}`);
  try {
    execFileSync("git", ["worktree", "add", "--quiet", "--no-checkout", "--detach", worktree, info.headRefOid], {
      stdio: "ignore",
    });
  } catch (error) {
    fail(
      `PR #${number}'s commits are not on the checked-out branch, and a temporary worktree could not ` +
        `be created to read them: ${error.message}\n` +
        `Work around it with:  git checkout ${info.headRefName}`
    );
  }

  console.log(`  (measuring from a temporary worktree; checked-out branch untouched)`);
  return { ticket, base: info.baseRefOid, head: info.headRefOid, cwd: worktree, worktree };
}

/** Removes the throwaway worktree. Safe to call when none was created. */
function cleanupWorktree(path) {
  if (!path) return;
  try {
    execFileSync("git", ["worktree", "remove", "--force", path], { stdio: "ignore" });
  } catch {
    // Best effort -- a leftover empty dir is harmless, and `git worktree prune` reclaims it.
  }
}

const pr = PR ? await resolvePr(PR) : null;
pendingWorktree = pr?.worktree ?? null;

// Covers the dry-run early exit and any unexpected throw, as well as the normal end of the run.
process.on("exit", () => cleanupWorktree(pendingWorktree));

// Explicit flags always win, so a wrong lookup can be overridden without editing the PR.
const TICKET = arg("ticket", pr?.ticket);
const BASE = arg("base", pr?.base);
const HEAD = arg("head", pr?.head);

// Only the range is required. A ticket is needed to write to Jira, not to measure.
if (!BASE || !HEAD) {
  fail(
    "Need either:\n" +
      "  --pr <number|url>                       (resolves ticket, base and head from the PR)\n" +
      "  --ticket MEW-#### --base <sha> --head <sha>\n" +
      "Tip for a local branch: git merge-base HEAD origin/devdeploy/future"
  );
}

// ---------------------------------------------------------------- 1. read attribution

// Attribution comes from refs/notes/ai-ledger, written by the Claude Code plugin's post-commit hook
// on the developer's machine. Reading it needs plain git -- no binary to install on the runner, and
// nothing for a developer to install either.
//
// The reporter is reused rather than reimplemented: it already owns the normalise/hash rules and the
// neighbour-anchoring for structural lines, and any second implementation of those would drift. The
// common.mjs header is explicit that recorder and reporter must agree exactly.
//
// Resolved relative to THIS file, so it works both from a checkout of this repository and from the
// runner's _actions cache, where GitHub clones the whole repository and GITHUB_ACTION_PATH points at
// actions/compute inside it. It is NOT relative to the caller's workspace.
const REPORTER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dtv-ai-ledger", "scripts", "ai-ledger-report.mjs");

let raw;
try {
  raw = execFileSync(process.execPath, [REPORTER, `${BASE}..${HEAD}`, "--from-notes", "--json"], {
    encoding: "utf8",
    cwd: pr?.cwd,
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (error) {
  fail(`ai-ledger-report failed for ${BASE}..${HEAD}: ${error.message}`);
}

let stats;
try {
  stats = JSON.parse(raw);
} catch {
  fail(`ai-ledger-report returned unparseable JSON: ${raw.slice(0, 300)}`);
}

const ai = stats.ai ?? 0;
const human = stats.human ?? 0;
// Significant lines in a file the ledger has no data for at all -- genuinely unknown authorship,
// deliberately NOT folded into `human`.
const unknown = stats.unmeasured ?? 0;
// Structural lines with no significant neighbour to anchor against; unattributable either way.
const unanchored = stats.trivial ?? 0;
const added = ai + human + unknown + unanchored;
const coverage = stats.coverage_percent ?? 0;
const noteCoverage = stats.commit_coverage ?? null;

console.log(`Range ${BASE}..${HEAD}`);
console.log(`  added=${added} ai=${ai} human=${human} unknown=${unknown} unanchored=${unanchored}`);
if (noteCoverage) console.log(`  notes present on ${noteCoverage.withNotes}/${noteCoverage.total} commit(s) in range`);

// ---------------------------------------------------------------- 2. guards
// Each of these corresponds to a failure mode reproduced during MEW-7490 validation. A green job
// that writes a confidently wrong number is worse than a job that refuses to write.

if (added === 0) {
  fail("The range added 0 lines. This is the signature of a merge commit or an empty range. Pass the pre-merge base..head range.");
}

if (ai + human === 0) {
  fail(
    `None of the ${added} added lines could be attributed. This is the signature of notes that were ` +
      "never fetched, attribution lost to a squash or rebase merge, or an author whose machine never " +
      "recorded any -- refusing to report 0%."
  );
}

// Notes missing from some commits in the range means the figure is computed over partial history:
// a developer whose clone was not recording, or work committed before the hooks arrived.
if (noteCoverage && noteCoverage.withNotes < noteCoverage.total) {
  const missing = noteCoverage.total - noteCoverage.withNotes;
  const message =
    `${missing} of ${noteCoverage.total} commit(s) in the range carry no attribution note; ` +
    "the percentage is computed over partial data.";
  if (ALLOW_PARTIAL) warn(message);
  else fail(`${message} Set ALLOW_PARTIAL=true to report anyway.`);
}

// Significant lines in files the ledger knows nothing about. Not fatal -- they are excluded from the
// percentage rather than guessed at -- but a low coverage figure makes the number less defensible.
if (unknown > 0) {
  warn(`${unknown} significant line(s) had no ledger data and are excluded (ledger coverage ${coverage}%). Treat as lower confidence.`);
}

// ---------------------------------------------------------------- 3. percentage

// Taken from the reporter rather than recomputed. `added` counts every line the range touched,
// including ones the reporter deliberately leaves out of its denominator; dividing by it here would
// publish a different number to the one `ai-ledger-report.mjs` prints for the same range, and the
// two figures disagreeing is worse than either being imperfect.
const rawPercent = stats.ai_percent ?? 0;
const rounded = Math.min(100, Math.max(0, Math.round(rawPercent / ROUND_TO) * ROUND_TO));
notice(`AI contribution: ${rawPercent.toFixed(1)}% -> rounded ${rounded}%${TICKET ? ` (ticket ${TICKET})` : " (no ticket resolved)"}`);

// ---------------------------------------------------------------- 4. Jira

// The figure is reported above. With no ticket there is nothing to update, so finish successfully
// rather than treating a missing key as a failed run.
if (!TICKET) {
  console.log(`No ticket to update -- reported ${rounded}%, wrote nothing to Jira.`);
  process.exit(0);
}

if (DRY_RUN) {
  console.log(`[dry-run] would set ${TICKET} ${AI_FIELD_ID} = "${rounded}%"`);
  process.exit(0);
}

const { JIRA_EMAIL, JIRA_API_TOKEN } = process.env;
if (!JIRA_EMAIL || !JIRA_API_TOKEN) fail("JIRA_EMAIL and JIRA_API_TOKEN must be set (use a service account, not a personal token).");

const authHeader = `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString("base64")}`;

// Resolve the option id from the field's own allowed values rather than assuming ids are sequential.
// The field is a single-select, so the write must reference a valid option id, not a float.
const metaResponse = await fetch(`${JIRA_BASE_URL}/rest/api/3/issue/${TICKET}/editmeta`, {
  headers: { Authorization: authHeader, Accept: "application/json" },
});

if (!metaResponse.ok) fail(`Could not read editmeta for ${TICKET}: HTTP ${metaResponse.status}`);

const meta = await metaResponse.json();
const field = meta.fields?.[AI_FIELD_ID];
if (!field) fail(`${AI_FIELD_ID} is not editable on ${TICKET} (missing from editmeta) -- check the field is on this issue type's screen.`);

const allowed = field.allowedValues ?? [];
const option = allowed.find((value) => String(value.value).trim() === `${rounded}%`);
if (!option) {
  fail(`No option "${rounded}%" on ${AI_FIELD_ID}. Available: ${allowed.map((v) => v.value).join(", ")}`);
}

const updateResponse = await fetch(`${JIRA_BASE_URL}/rest/api/3/issue/${TICKET}`, {
  method: "PUT",
  headers: { Authorization: authHeader, "Content-Type": "application/json" },
  body: JSON.stringify({ fields: { [AI_FIELD_ID]: { id: option.id } } }),
});

if (updateResponse.status !== 204) {
  const body = await updateResponse.text();
  fail(`Jira update failed: HTTP ${updateResponse.status} ${body.slice(0, 300)}`);
}

notice(`Updated ${TICKET}: AI Contribution (%) = ${rounded}% (option id ${option.id})`);
