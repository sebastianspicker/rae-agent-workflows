---
status: experimental
owner: tools
last_reviewed: 2026-10-07
source_of_truth: ../../../tools/repo-hygiene/coauthor-trailer-cleaner/README.md
evidence_links: ../claims/evidence-index.md
---

# Repo Hygiene CLI

## Included surface

- `tools/repo-hygiene/coauthor-trailer-cleaner/src/cli.ts`
- umbrella wrapper: `npm run rae -- hygiene coauthor-cleaner ...`

## Purpose

Coauthor trailer cleaner `3.0.0` is a focused history-rewrite utility for
removing configured `Co-authored-by` trailer identities from one or more Git
repositories.

## Current command contract

- default target: `Cursor <cursoragent@cursor.com>`
- generic override: repeat `--target "Name <email>"`
- config-based override: top-level `targets` array in JSON config
- repo inputs: positional URL/path pairs, `--repos-file`, or `--config`
- safety modes: a dry run is the default; `--apply` performs the rewrite.
  `--validate-only` checks inputs only, and `--no-push` (the default) keeps the
  rewrite local

The cleaner rewrites only a private ref pinned to the captured OID, keeps
recovery data when concurrent state changes, and compare-and-swap verifies the
final atomic cleanup. Recovery refs live under
`refs/coauthor-trailer-cleaner/recovery/<suffix>`, and refs that still
contain rewritten commits are listed after a run. Push is opt-in; the backup is
pushed only with `--allow-backup-push` or when pushing is enabled. Pushing is
enabled by `--push`, and also by `defaults.noPush: false` in a config file.

`--apply` is refused when the checkout has GitHub remotes and none matches the
given URL. After a local rewrite of a branch with a matching upstream, the
cleaner prints the leased push command and the command that restores the branch
from the recovery ref.

## Verification smoke path

```bash
npm run rae -- hygiene coauthor-cleaner --help
```

## Thesis validation

This is a narrow destructive utility, documented on purpose. Maintenance-only
tools should stay explicit and separate from the core runtime architecture.

## Related dossiers

- [CLM-005 narrow utilities outside core runtime](../claims/evidence-index.md#clm-005)

## Interpretation limits

- focused tooling lowers category confusion, but destructive operations still
  require strong local safeguards and review

## Source note

- [Conway 1968](../claims/bibliography.md#src-conway-1968)
- [Brooks no silver bullet](../claims/bibliography.md#src-brooks-no-silver-bullet)
- [Bainbridge automation](../claims/bibliography.md#src-bainbridge-automation)
- [NIST GenAI Profile](../claims/bibliography.md#src-nist-genai-profile)
- [IEEE 1012](../claims/bibliography.md#src-ieee-1012)
- [Anthropic effective agents](../claims/bibliography.md#src-anthropic-effective-agents)
- [Diataxis](../claims/bibliography.md#src-diataxis)
