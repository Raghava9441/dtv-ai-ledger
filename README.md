# dtv-ai-ledger

Measures how much of a pull request was written by Claude Code, and writes the figure to the Jira
**AI Contribution (%)** field — replacing a developer's manual estimate with something derived from
what actually happened.

Nothing is installed on a developer machine and nothing is committed to a product repository.

---

## Why this repository exists separately

The work splits in two, and the halves have opposite constraints:

| | Where it must run | What it needs in a product repo |
|---|---|---|
| **Capture** — which lines did Claude Code author? | The developer's machine. A commit records what a line says, never who typed it, so this cannot be recovered later or centralised. | **Nothing.** A Claude Code plugin, installed once per developer. |
| **Compute** — turn that into a percentage and write it to Jira | Anywhere with the repo and the notes ref. | **Four lines of YAML**, calling this repo. |

Both halves share the normalise/hash rules in `ai-ledger-common.mjs`. That file's own header is blunt
about the consequence of drift: recorder and reporter disagreeing **silently attributes every AI line
to the human** — a wrong number that looks perfectly healthy. Keeping both halves in one repository,
reading one copy of those scripts, is the whole point of this layout.

---

## Layout

```
.claude-plugin/marketplace.json     Claude Code marketplace manifest (repo root = the marketplace)
dtv-ai-ledger/                      THE PLUGIN (capture half)
├── .claude-plugin/plugin.json
├── hooks/hooks.json                PreToolUse + PostToolUse, via ${CLAUDE_PLUGIN_ROOT}
└── scripts/                        the single source of truth for all attribution logic
    ├── ai-ledger-common.mjs            normalise / hash / significance  <- shared by both halves
    ├── ai-ledger-presnapshot.mjs       captures file state before a Write
    ├── ai-ledger-record.mjs            PostToolUse: records AI-authored lines to .git/ai-ledger.jsonl
    ├── ai-ledger-note-commit.mjs       post-commit: ledger -> refs/notes/ai-ledger
    ├── ai-ledger-note-remap-squash.mjs keeps notes attached across a squash
    ├── ai-ledger-report.mjs            scores a commit range  <- also used by CI
    └── doctor.mjs                      diagnoses a clone that is silently recording nothing
actions/compute/                    COMPOSITE ACTION (compute half)
├── action.yml
└── compute-and-update.mjs          resolves the ticket, computes the %, writes to Jira
.github/workflows/
└── ai-contribution.yml             reusable workflow wrapping the action
```

---

## Using it: capture (per developer, once)

Install the plugin in Claude Code from this repository's marketplace. After that every Claude Code
edit in **any** repository is recorded, the post-commit hook writes it to `refs/notes/ai-ledger`, and
pre-push publishes that ref to the remote. Git does not push notes on its own, which is why the
plugin installs those git-hook shims itself.

Confirm a clone is actually recording — every failure mode here is silent by design, because a hook
must never block a commit:

```bash
node /path/to/dtv-ai-ledger/dtv-ai-ledger/scripts/doctor.mjs
```

---

## Using it: compute (per repository, four lines)

```yaml
# .github/workflows/ai-contribution.yml
on:
  pull_request:
    types: [closed]

jobs:
  ai:
    uses: Raghava9441/dtv-ai-ledger/.github/workflows/ai-contribution.yml@v1
    secrets: inherit
```

That is the entire consumer-side footprint. No script to vendor, no logic to keep in sync.

`secrets: inherit` passes `JIRA_SERVICE_ACCOUNT_EMAIL` and `JIRA_SERVICE_ACCOUNT_TOKEN` through. Pass
them explicitly instead if the consumer names them differently.

### Backfill or dry-run a single PR

```yaml
on:
  workflow_dispatch:
    inputs:
      pr: { description: "PR number", required: true }

jobs:
  ai:
    uses: Raghava9441/dtv-ai-ledger/.github/workflows/ai-contribution.yml@v1
    with:
      pr: ${{ inputs.pr }}
      dry-run: true
    secrets: inherit
```

### Calling the action directly

If a repository would rather own its own job:

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 0 }       # required -- a shallow clone measures as 0%
- uses: Raghava9441/dtv-ai-ledger/actions/compute@v1
  with:
    pr: ${{ github.event.pull_request.number }}
    github-token: ${{ secrets.GITHUB_TOKEN }}
    jira-email: ${{ secrets.JIRA_SERVICE_ACCOUNT_EMAIL }}
    jira-api-token: ${{ secrets.JIRA_SERVICE_ACCOUNT_TOKEN }}
```

### Running it locally

From the product repository you want to measure, pointing at a clone of this one:

```bash
node /path/to/dtv-ai-ledger/actions/compute/compute-and-update.mjs --pr 560 --dry-run
```

Same code path CI uses, so a disputed number can be reproduced on a laptop rather than through a
push-and-wait cycle.

---

## Setup required before any of this resolves

**This repository → Settings → Actions → General → Access** must allow access from repositories in
the organization. Without it every `uses:` fails to resolve before a single step runs, and the error
does not mention permissions.

Needed in each consuming repository (or at org level): `JIRA_SERVICE_ACCOUNT_EMAIL` and
`JIRA_SERVICE_ACCOUNT_TOKEN`. **A service account, not a personal token** — the Jira write is
attributed to whoever owns the credential.

---

## Why a composite action rather than only a reusable workflow

A reusable workflow gives the caller the workflow *file* and nothing else. An `actions/checkout`
inside it runs in the caller's context and checks out the **caller's** repository, so
`compute-and-update.mjs` is never on disk. There is a documented escape — checking out
`${{ job.workflow_repository }}` — but it needs a token to clone a private repository, and those
`job.workflow_*` properties are unavailable on GitHub Enterprise Server.

GitHub clones an action's whole repository onto the runner itself and sets `GITHUB_ACTION_PATH`, so
the composite action reaches its sibling scripts with no extra checkout, no PAT and no secret. The
reusable workflow is kept as a thin shell on top, purely so consumers get the four-line version.

---

## What this does not do

- **It does not create attribution.** If a PR's author had no plugin recording, there is nothing in
  the notes; the script refuses to report a figure rather than publishing a confident 0%.
- **It will not measure a squashed or merge commit.** A squash is a new SHA with no note, and a merge
  commit introduces no authored lines — both would silently read as 0%, so both are rejected.
- **There are no automated tests in this repository yet.** The logic has been exercised end to end by
  hand across two repositories, and three real defects were found that way, but that is not the same
  as a suite. Treat the number as reviewable, not authoritative, until that gap is closed.

---

## Not on GitHub Actions?

The compute half is ordinary Node and `git`; none of it depends on Actions. A Jenkins stage that
shallow-clones this repository and runs `compute-and-update.mjs` works identically — it just costs
one stage per repository instead of four lines, because Jenkins has no equivalent of `uses:`.
