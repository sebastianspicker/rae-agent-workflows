---
status: stable
owner: core
last_reviewed: 2026-12-25
source_of_truth: README.md
evidence_links: reference/claims/evidence-index.md
---

# RAE documentation

RAE runs an agent-written change through a fixed workflow in its own Git
worktree. It records the evidence, checks it at gates, and stops where a person
has to decide. Everything runs on your machine; RAE never commits to your branch,
pushes or deploys.

## Run a change

For developers who want an agent to change their own repository.

1. Install and check the tools with the [README](https://github.com/sebastianspicker/rae-agent-workflows/blob/main/README.md).
2. Follow [Autonomous code change](tutorials/autonomous-code-change.md) from the
   first command to the decision and the report.
3. Read [Choose an execution model](how-to/choose-an-execution-model.md) before
   you change providers, checkpoints or workflows.
4. Keep the [engine runbook](how-to/engine-runbook.md) at hand to stop, resume,
   recover or clean up a run.

## Run an experiment

For researchers who compare agent workflows on fixed tasks.

1. Read [Experimental method](explanation/science/experimental-method.md) for the
   design, the statistics and what they cannot show.
2. Follow [Run an experiment](how-to/run-an-experiment.md) from the preregistered
   design to the exported evidence.
3. Check the [limitations](explanation/science/limitations.md) and
   [threats to validity](explanation/science/threats-to-validity.md) before you
   report a result.

## Understand the system

- [Project scope](explanation/overview/project-scope.md)
- [Architecture](ARCHITECTURE.md) and [system overview](reference/architecture/system-overview.md)
- [Repository map](reference/repo-map.md)
- [Safety boundaries](reference/invariants/safety-boundaries.md)

The rest of this page lists the maintained pages by type.

## Tutorials

- [Graph engineering with RAE](tutorials/graph-engineering-with-rae.md)
- [First pipeline](tutorials/first-pipeline.md)
- [Autonomous code change](tutorials/autonomous-code-change.md)
- [First Ralph run](tutorials/first-ralph-run.md)
- [First profile installation](tutorials/first-profile-install.md)

## How-to guides

- [Engine runbook](how-to/engine-runbook.md)
- [Write a contract](how-to/write-a-contract.md)
- [Add a tool](how-to/add-a-tool.md)
- [Publish a sanitized profile](how-to/publish-a-sanitized-profile.md)
- [Run an experiment](how-to/run-an-experiment.md)

## Reference

- [Umbrella CLI](reference/cli/umbrella.md)
- [Orchestration CLI](reference/cli/orchestration.md)
- [Ralph CLI](reference/cli/ralph.md)
- [Repository hygiene CLI](reference/cli/repo-hygiene.md)
- [Module boundaries](reference/architecture/module-boundaries.md)
- [Artifact schemas](reference/contracts/artifact-schemas.md)
- [Execution profile 3.0](reference/contracts/execution-profile-v3.md)
- [Experiment contracts](reference/contracts/experiments-v1.md)
- [Local graph and memory](reference/contracts/graph-memory.md)
- [Workflow 2.0 and 2.1](reference/contracts/workflow-v2.md)
- [Workflow 2.2](reference/contracts/workflow-v2.2.md)
- [Quality gates](reference/contracts/quality-gates.md)
- [Safety boundaries](reference/invariants/safety-boundaries.md)
- [Terminology](reference/terminology.md)
- [Assumptions register](reference/claims/assumptions-register.md)
- [DR-001: In-repository experiment layer](reference/decisions/dr-001-experiment-layer.md)
- [DR-002: Research integrity and report v2](reference/decisions/dr-002-research-integrity.md)
- [DR-003: Durable experiment execution and evidence](reference/decisions/dr-003-durable-experiment-execution.md)

Package-owned command details:

- [Workflow engine](https://github.com/sebastianspicker/rae-agent-workflows/blob/main/packages/engine/README.md)
- [Ralph package](https://github.com/sebastianspicker/rae-agent-workflows/blob/main/packages/ralph/README.md)
- [Co-author trailer cleaner](https://github.com/sebastianspicker/rae-agent-workflows/blob/main/tools/repo-hygiene/coauthor-trailer-cleaner/README.md)

## Explanation

- [Decision tree](explanation/overview/decision-tree.md)
- [Contracts and gates](explanation/science/contracts-and-gates.md)
- [Experimental method](explanation/science/experimental-method.md)
- [Limitations](explanation/science/limitations.md)
- [Threats to validity](explanation/science/threats-to-validity.md)

## Governance

- [Documentation policy](governance/documentation-policy.md)
- [Citation policy](governance/citation-policy.md)
- [Source quality policy](governance/source-quality-policy.md)
- [Release criteria](governance/release-criteria.md)
- [Review checklists](governance/review-checklists.md)

Repository-level contribution, security, support, and governance information
is in
[CONTRIBUTING.md](https://github.com/sebastianspicker/rae-agent-workflows/blob/main/CONTRIBUTING.md),
[SECURITY.md](https://github.com/sebastianspicker/rae-agent-workflows/blob/main/SECURITY.md),
[SUPPORT.md](https://github.com/sebastianspicker/rae-agent-workflows/blob/main/SUPPORT.md), and
[GOVERNANCE.md](https://github.com/sebastianspicker/rae-agent-workflows/blob/main/GOVERNANCE.md).

## Source note

- [Diataxis](reference/claims/bibliography.md#src-diataxis)
- [NIST GenAI Profile](reference/claims/bibliography.md#src-nist-genai-profile)
- [IEEE 1012](reference/claims/bibliography.md#src-ieee-1012)
