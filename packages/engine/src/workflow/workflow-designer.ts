/** Compiles guided workflow v2.1 templates and diagnoses candidate topology without execution. */
import type { WorkflowsWorkflowV21, WorkflowsWorkflowV21DefsNode } from "@rae/contracts";
import { resolveExecutionTier, validateExecutionProfile } from "./execution-profile.js";
import { FINDING_SCHEMA, validateWorkflow, type WorkflowContract } from "./workflow-contract.js";

type TemplateId =
  | "single-agent-verification"
  | "maker-checker-repair"
  | "parallel-review-quorum"
  | "mapped-work"
  | "bounded-until-dry-loop";

interface TemplateOptions {
  workflow_id?: string;
  revision?: number;
  title?: string;
  max_concurrency?: number;
  max_repair_rounds?: number;
  max_attempts_per_node?: number;
  max_dynamic_instances?: number;
  max_pipeline_depth?: number;
  max_map_items?: number;
  max_iterations?: number;
  quorum_threshold?: number;
}

type TemplateBudgets = Required<
  Pick<NonNullable<WorkflowsWorkflowV21["budgets"]>, keyof typeof DEFAULT_BUDGETS>
>;
interface TemplateIdentity {
  schema_version: "2.1.0";
  workflow_id: string;
  revision: number;
  title: string;
  budgets: TemplateBudgets;
}

interface WorkflowDiagnostic {
  kind: string;
  message: string;
  node_id?: string;
}

interface AnalyzerNode extends Partial<WorkflowsWorkflowV21DefsNode> {
  id: string;
}

interface AnalyzerEdge {
  from?: unknown;
  to?: unknown;
  type?: unknown;
}

interface AnalyzerWorkflow {
  nodes?: unknown;
  edges?: unknown;
  entry_node?: unknown;
  terminal_node?: unknown;
  budgets?: unknown;
}

interface TopologyGraph {
  nodes: AnalyzerNode[];
  ids: Set<string>;
  outgoing: Map<string, string[]>;
  incoming: Map<string, string[]>;
  diagnostics: WorkflowDiagnostic[];
  reachable?: Set<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const DEFAULT_BUDGETS = Object.freeze({
  max_concurrency: 4,
  max_repair_rounds: 3,
  max_attempts_per_node: 2,
  max_dynamic_instances: 32,
  max_pipeline_depth: 4,
  max_map_items: 16,
});

const TEMPLATE_DETAILS = Object.freeze([
  {
    id: "single-agent-verification",
    title: "Single agent with verification",
    description: "One bounded read-only agent followed by a required verification gate.",
  },
  {
    id: "maker-checker-repair",
    title: "Maker-checker repair",
    description: "A guarded writer and independent checker inside a bounded repair loop.",
  },
  {
    id: "parallel-review-quorum",
    title: "Parallel review quorum",
    description: "Independent review lanes converge only after a configured quorum succeeds.",
  },
  {
    id: "mapped-work",
    title: "Mapped work with one writer",
    description: "Bounded item mapping informs one checkpointed, serialized writer.",
  },
  {
    id: "bounded-until-dry-loop",
    title: "Bounded until-dry discovery",
    description: "Deduplicated discovery repeats only to a declared iteration bound or until dry.",
  },
]);

function integerOption(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`template option must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function templateBudgets(options: TemplateOptions = {}): TemplateBudgets {
  return {
    max_concurrency: integerOption(options.max_concurrency, DEFAULT_BUDGETS.max_concurrency, 1, 4),
    max_repair_rounds: integerOption(
      options.max_repair_rounds,
      DEFAULT_BUDGETS.max_repair_rounds,
      0,
      5,
    ),
    max_attempts_per_node: integerOption(
      options.max_attempts_per_node,
      DEFAULT_BUDGETS.max_attempts_per_node,
      1,
      3,
    ),
    max_dynamic_instances: integerOption(
      options.max_dynamic_instances,
      DEFAULT_BUDGETS.max_dynamic_instances,
      1,
      128,
    ),
    max_pipeline_depth: integerOption(
      options.max_pipeline_depth,
      DEFAULT_BUDGETS.max_pipeline_depth,
      1,
      4,
    ),
    max_map_items: integerOption(options.max_map_items, DEFAULT_BUDGETS.max_map_items, 1, 32),
  };
}

function workflowIdentity(templateId: TemplateId, options: TemplateOptions): TemplateIdentity {
  const detail = TEMPLATE_DETAILS.find(({ id }) => id === templateId);
  const workflowId = options.workflow_id ?? templateId;
  if (typeof workflowId !== "string" || !/^[a-z][a-z0-9-]{2,63}$/.test(workflowId)) {
    throw new Error("template workflow_id must be a valid workflow identifier");
  }
  return {
    schema_version: "2.1.0",
    workflow_id: workflowId,
    revision: integerOption(options.revision, 1, 1, Number.MAX_SAFE_INTEGER),
    title: options.title ?? detail?.title ?? templateId,
    budgets: templateBudgets(options),
  };
}

function singleAgentVerification(identity: TemplateIdentity): WorkflowsWorkflowV21 {
  return {
    ...identity,
    entry_node: "work",
    terminal_node: "complete",
    nodes: [
      {
        id: "work",
        kind: "agent",
        access: "read",
        tier: "standard",
        guidance: "Perform the bounded task and report evidence.",
      },
      {
        id: "verify",
        kind: "gate",
        access: "control",
        guidance: "Reject missing or blocking verification evidence.",
        verification: true,
      },
      {
        id: "complete",
        kind: "terminal",
        access: "control",
        guidance: "Record verified completion.",
      },
    ],
    edges: [
      { from: "work", to: "verify", type: "artifact", artifact: "work-result" },
      { from: "verify", to: "complete", type: "condition", condition: "success" },
    ],
  };
}

const OWNERSHIP_PLAN_CONTRACT = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "findings", "file_ownership", "documentation"],
  properties: {
    summary: { type: "string", maxLength: 8000 },
    findings: { type: "array", maxItems: 256, items: FINDING_SCHEMA },
    file_ownership: {
      type: "array",
      minItems: 1,
      maxItems: 4096,
      uniqueItems: true,
      items: { type: "string", minLength: 1, maxLength: 4096 },
    },
    documentation: {
      type: "object",
      additionalProperties: false,
      required: ["required", "paths", "rationale"],
      properties: {
        required: { type: "boolean" },
        paths: {
          type: "array",
          maxItems: 128,
          uniqueItems: true,
          items: { type: "string", minLength: 1, maxLength: 4096 },
        },
        rationale: { type: "string", minLength: 1, maxLength: 4000 },
      },
    },
  },
};

function makerCheckerRepair(
  identity: TemplateIdentity,
  options: TemplateOptions,
): WorkflowsWorkflowV21 {
  const iterations = integerOption(options.max_iterations, 3, 1, 5);
  return {
    ...identity,
    payload_contracts: { "ownership-plan": OWNERSHIP_PLAN_CONTRACT },
    entry_node: "plan",
    terminal_node: "complete",
    nodes: [
      {
        id: "plan",
        kind: "agent",
        access: "read",
        tier: "judgment",
        guidance: "Produce an ownership-bounded repair plan and verification criteria.",
        payload_contract: "ownership-plan",
        ownership_plan: true,
      },
      {
        id: "mutation-checkpoint",
        kind: "checkpoint",
        access: "control",
        guidance: "Require the configured human mutation decision.",
        mutation_checkpoint: true,
      },
      {
        id: "repair-loop",
        kind: "loop",
        access: "control",
        guidance: "Bound maker-checker repair iterations.",
        loop: {
          mode: "bounded",
          max_iterations: iterations,
          members: ["make", "check", "verify"],
        },
      },
      {
        id: "make",
        kind: "agent",
        access: "write",
        tier: "judgment",
        guidance: "Apply only the approved, plan-owned repair.",
      },
      {
        id: "check",
        kind: "agent",
        access: "read",
        tier: "standard",
        guidance: "Independently check the repair and report blocking findings.",
      },
      {
        id: "verify",
        kind: "gate",
        access: "control",
        guidance: "Require a passing checker result before completion.",
        verification: true,
      },
      {
        id: "complete",
        kind: "terminal",
        access: "control",
        guidance: "Record verified repair completion.",
      },
    ],
    edges: [
      { from: "plan", to: "mutation-checkpoint", type: "sequence" },
      { from: "mutation-checkpoint", to: "repair-loop", type: "sequence" },
      { from: "repair-loop", to: "make", type: "sequence" },
      { from: "make", to: "check", type: "artifact", artifact: "repair-result" },
      { from: "check", to: "verify", type: "artifact", artifact: "checker-findings" },
      { from: "verify", to: "make", type: "loop-back", condition: "failure" },
      { from: "verify", to: "complete", type: "condition", condition: "success" },
    ],
  };
}

function parallelReviewQuorum(
  identity: TemplateIdentity,
  options: TemplateOptions,
): WorkflowsWorkflowV21 {
  const threshold = integerOption(options.quorum_threshold, 2, 1, 3);
  return {
    ...identity,
    entry_node: "brief",
    terminal_node: "complete",
    nodes: [
      {
        id: "brief",
        kind: "agent",
        access: "read",
        tier: "standard",
        guidance: "Extract reviewable claims and required evidence.",
      },
      {
        id: "contracts",
        kind: "agent",
        access: "read",
        tier: "judgment",
        guidance: "Review public, persistence, and compatibility contracts.",
        failure_handling: { mode: "collect", max_failures: 1 },
      },
      {
        id: "safety",
        kind: "agent",
        access: "read",
        tier: "judgment",
        guidance: "Review safety boundaries and failure containment.",
        failure_handling: { mode: "collect", max_failures: 1 },
      },
      {
        id: "tests",
        kind: "agent",
        access: "read",
        tier: "standard",
        guidance: "Review verification coverage and evidence quality.",
        failure_handling: { mode: "collect", max_failures: 1 },
      },
      {
        id: "review-quorum",
        kind: "join",
        access: "control",
        guidance: "Require the configured number of successful independent reviews.",
        join: "quorum",
        quorum: { threshold },
      },
      {
        id: "verify",
        kind: "gate",
        access: "control",
        guidance: "Reject blocking quorum findings.",
        verification: true,
      },
      {
        id: "complete",
        kind: "terminal",
        access: "control",
        guidance: "Record reviewed completion.",
      },
    ],
    edges: [
      { from: "brief", to: "contracts", type: "artifact", artifact: "review-brief" },
      { from: "brief", to: "safety", type: "artifact", artifact: "review-brief" },
      { from: "brief", to: "tests", type: "artifact", artifact: "review-brief" },
      { from: "contracts", to: "review-quorum", type: "artifact", artifact: "review-findings" },
      { from: "safety", to: "review-quorum", type: "artifact", artifact: "review-findings" },
      { from: "tests", to: "review-quorum", type: "artifact", artifact: "review-findings" },
      { from: "review-quorum", to: "verify", type: "sequence" },
      { from: "verify", to: "complete", type: "condition", condition: "success" },
    ],
  };
}

function mappedWork(identity: TemplateIdentity, options: TemplateOptions): WorkflowsWorkflowV21 {
  const maxItems = integerOption(options.max_map_items, identity.budgets.max_map_items, 1, 32);
  return {
    ...identity,
    payload_contracts: { "ownership-plan": OWNERSHIP_PLAN_CONTRACT },
    entry_node: "inventory",
    terminal_node: "complete",
    nodes: [
      {
        id: "inventory",
        kind: "agent",
        access: "read",
        tier: "economy",
        guidance: "Return bounded work items with stable item_id fields.",
      },
      {
        id: "analyze-item",
        kind: "map",
        access: "read",
        tier: "standard",
        guidance: "Analyze one mapped work item, its affected contracts, and verification needs.",
        map: { source_pointer: "/items", stable_key_pointer: "/item_id", max_items: maxItems },
      },
      {
        id: "plan",
        kind: "agent",
        access: "read",
        tier: "judgment",
        guidance: "Produce one ownership plan for the serialized writer.",
        payload_contract: "ownership-plan",
        ownership_plan: true,
      },
      {
        id: "mutation-checkpoint",
        kind: "checkpoint",
        access: "control",
        guidance: "Require the configured human mutation decision.",
        mutation_checkpoint: true,
      },
      {
        id: "apply",
        kind: "agent",
        access: "write",
        tier: "judgment",
        guidance: "Apply only the plan-owned work and capture verification evidence.",
      },
      {
        id: "verify",
        kind: "gate",
        access: "control",
        guidance: "Reject missing or blocking work verification evidence.",
        verification: true,
      },
      {
        id: "complete",
        kind: "terminal",
        access: "control",
        guidance: "Record verified mapped-work completion.",
      },
    ],
    edges: [
      { from: "inventory", to: "analyze-item", type: "artifact", artifact: "work-items" },
      { from: "analyze-item", to: "plan", type: "artifact", artifact: "item-analysis" },
      { from: "plan", to: "mutation-checkpoint", type: "sequence" },
      { from: "mutation-checkpoint", to: "apply", type: "sequence" },
      { from: "apply", to: "verify", type: "artifact", artifact: "work-result" },
      { from: "verify", to: "complete", type: "condition", condition: "success" },
    ],
  };
}

function boundedUntilDryLoop(
  identity: TemplateIdentity,
  options: TemplateOptions,
): WorkflowsWorkflowV21 {
  const iterations = integerOption(options.max_iterations, 5, 1, 5);
  return {
    ...identity,
    entry_node: "discovery-loop",
    terminal_node: "complete",
    nodes: [
      {
        id: "discovery-loop",
        kind: "loop",
        access: "control",
        guidance: "Track globally seen discovery keys and stop on dry output.",
        loop: {
          mode: "until-dry",
          max_iterations: iterations,
          members: ["discover", "assess"],
          source_pointer: "/items",
          stable_key_pointer: "/id",
        },
      },
      {
        id: "discover",
        kind: "agent",
        access: "read",
        tier: "standard",
        guidance:
          "Return bounded candidate items with stable id fields, excluding previously seen keys.",
      },
      {
        id: "assess",
        kind: "agent",
        access: "read",
        tier: "judgment",
        guidance:
          "Assess the round and return the next bounded candidate set. Return an empty items array when dry.",
      },
      {
        id: "verify",
        kind: "gate",
        access: "control",
        guidance: "Require converged discovery evidence before completion.",
        verification: true,
      },
      {
        id: "complete",
        kind: "terminal",
        access: "control",
        guidance: "Record verified discovery completion.",
      },
    ],
    edges: [
      { from: "discovery-loop", to: "discover", type: "sequence" },
      { from: "discover", to: "assess", type: "artifact", artifact: "round-findings" },
      { from: "assess", to: "discover", type: "loop-back" },
      { from: "assess", to: "verify", type: "artifact", artifact: "converged-findings" },
      { from: "verify", to: "complete", type: "condition", condition: "success" },
    ],
  };
}

type TemplateCompiler = (
  identity: TemplateIdentity,
  options: TemplateOptions,
) => WorkflowsWorkflowV21;
const COMPILERS = new Map<TemplateId, TemplateCompiler>([
  ["single-agent-verification", singleAgentVerification],
  ["maker-checker-repair", makerCheckerRepair],
  ["parallel-review-quorum", parallelReviewQuorum],
  ["mapped-work", mappedWork],
  ["bounded-until-dry-loop", boundedUntilDryLoop],
]);

/** Lists the fixed, data-only templates available to an operator. */
export function listWorkflowTemplates() {
  return TEMPLATE_DETAILS.map((template) => ({ ...template }));
}

/** Compiles one guided template to an ordinary, validated workflow v2.1 object. */
export function compileWorkflowTemplate(
  templateId: string,
  options: TemplateOptions = {},
): WorkflowContract {
  const compiler = COMPILERS.get(templateId as TemplateId);
  if (!compiler) throw new Error("unknown workflow template");
  const workflow = compiler(workflowIdentity(templateId as TemplateId, options), options);
  return validateWorkflow(workflow);
}

function diagnostic(
  kind: string,
  message: string,
  nodeId: string | null = null,
): WorkflowDiagnostic {
  return nodeId ? { kind, message, node_id: nodeId } : { kind, message };
}

function workflowNodes(value: AnalyzerWorkflow): AnalyzerNode[] {
  if (!Array.isArray(value.nodes)) return [];
  return value.nodes.filter(
    (node): node is AnalyzerNode => isRecord(node) && typeof node.id === "string",
  );
}

function topologyGraph(value: AnalyzerWorkflow): TopologyGraph {
  const nodes = workflowNodes(value);
  const ids = new Set(nodes.map(({ id }) => id));
  const outgoing = new Map([...ids].map((id) => [id, []]));
  const incoming = new Map([...ids].map((id) => [id, []]));
  const diagnostics: WorkflowDiagnostic[] = [];
  return { nodes, ids, outgoing, incoming, diagnostics };
}

function addTopologyEdges(value: AnalyzerWorkflow, graph: TopologyGraph): void {
  const { ids, outgoing, incoming, diagnostics } = graph;
  for (const candidate of Array.isArray(value.edges) ? value.edges : []) {
    if (!isRecord(candidate)) {
      diagnostics.push(diagnostic("topology", "edge must be an object"));
      continue;
    }
    const edge = candidate as AnalyzerEdge;
    if (
      typeof edge.from !== "string" ||
      typeof edge.to !== "string" ||
      !ids.has(edge.from) ||
      !ids.has(edge.to)
    ) {
      diagnostics.push(
        diagnostic(
          "topology",
          `edge ${edge.from ?? "missing"} -> ${edge.to ?? "missing"} references an unknown node`,
        ),
      );
      continue;
    }
    // Context edges only carry data, so like loop-backs they never order or enable a node.
    if (edge.type === "loop-back" || edge.type === "context") continue;
    outgoing.get(edge.from as string)?.push(edge.to as string);
    incoming.get(edge.to as string)?.push(edge.from as string);
  }
}

function reachableNodes(value: AnalyzerWorkflow, graph: TopologyGraph): Set<string> {
  const { ids, outgoing, diagnostics } = graph;
  const reachable = new Set<string>();
  if (typeof value.entry_node === "string" && ids.has(value.entry_node)) {
    const stack = [value.entry_node];
    while (stack.length) {
      const current = stack.pop();
      if (current === undefined) continue;
      if (reachable.has(current)) continue;
      reachable.add(current);
      stack.push(...(outgoing.get(current) ?? []));
    }
  } else {
    diagnostics.push(diagnostic("topology", "entry node is missing or unknown"));
  }
  return reachable;
}

function addEndpointDiagnostics(value: AnalyzerWorkflow, graph: TopologyGraph): void {
  const { ids, incoming, outgoing, diagnostics } = graph;
  if (typeof value?.terminal_node !== "string" || !ids.has(value.terminal_node)) {
    diagnostics.push(diagnostic("topology", "terminal node is missing or unknown"));
  }
  if (typeof value?.entry_node === "string" && (incoming.get(value.entry_node) ?? []).length) {
    diagnostics.push(diagnostic("topology", "entry node has predecessors", value.entry_node));
  }
  if (
    typeof value?.terminal_node === "string" &&
    (outgoing.get(value.terminal_node) ?? []).length
  ) {
    diagnostics.push(diagnostic("topology", "terminal node has successors", value.terminal_node));
  }
}

function addCycleDiagnostics(graph: TopologyGraph): void {
  const { ids, outgoing, diagnostics } = graph;
  const active = new Set<string>();
  const complete = new Set<string>();
  function visit(id: string): void {
    if (active.has(id)) {
      diagnostics.push(diagnostic("topology", `unbounded cycle includes ${id}`, id));
      return;
    }
    if (complete.has(id)) return;
    active.add(id);
    for (const next of outgoing.get(id) ?? []) visit(next);
    active.delete(id);
    complete.add(id);
  }
  for (const id of ids) visit(id);
}

function topology(value: AnalyzerWorkflow): TopologyGraph & { reachable: Set<string> } {
  const graph = topologyGraph(value);
  if (graph.ids.size !== graph.nodes.length) {
    graph.diagnostics.push(diagnostic("topology", "node ids must be unique"));
  }
  addTopologyEdges(value, graph);
  const reachable = reachableNodes(value, graph);
  addEndpointDiagnostics(value, graph);
  addCycleDiagnostics(graph);
  return { ...graph, reachable };
}

function dominators(value: AnalyzerWorkflow, graph: TopologyGraph): Map<string, Set<string>> {
  const all = new Set(graph.ids);
  const result = new Map(
    [...graph.ids].map((id) => [id, id === value?.entry_node ? new Set([id]) : new Set(all)]),
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of graph.ids) {
      if (id === value?.entry_node) continue;
      const parents = graph.incoming.get(id) ?? [];
      const intersection = new Set(all);
      for (const parent of parents) {
        for (const entry of intersection) {
          if (!result.get(parent)?.has(entry)) intersection.delete(entry);
        }
      }
      const next = new Set([id, ...intersection]);
      const prior = result.get(id) ?? new Set<string>();
      if (next.size !== prior.size || [...next].some((entry) => !prior.has(entry))) {
        result.set(id, next);
        changed = true;
      }
    }
  }
  return result;
}

interface VerificationReport {
  required: boolean;
  node_ids: string[];
  terminal_dominated: boolean;
  diagnostics: string[];
}

function verificationReport(
  value: AnalyzerWorkflow,
  graph: TopologyGraph,
  dominatorMap: Map<string, Set<string>>,
): VerificationReport {
  const verificationIds = graph.nodes
    .filter((node) => node.verification === true)
    .map(({ id }) => id);
  const terminalId = value?.terminal_node;
  const terminalDominated =
    typeof terminalId === "string" && graph.ids.has(terminalId)
      ? verificationIds.some((id) => dominatorMap.get(terminalId)?.has(id))
      : false;
  const diagnostics: string[] = [];
  if (!verificationIds.length) diagnostics.push("workflow declares no verification node");
  if (!terminalDominated) diagnostics.push("terminal paths are not dominated by verification");
  return {
    required: !terminalDominated,
    node_ids: verificationIds,
    terminal_dominated: terminalDominated,
    diagnostics,
  };
}

function unsafeWriters(
  graph: TopologyGraph & { reachable: Set<string> },
  dominatorMap: Map<string, Set<string>>,
  verification: VerificationReport,
): Array<{ node_id: string; reasons: string[] }> {
  const ownership = new Set(
    graph.nodes.filter((node) => node.ownership_plan === true).map(({ id }) => id),
  );
  const checkpoints = new Set(
    graph.nodes.filter((node) => node.mutation_checkpoint === true).map(({ id }) => id),
  );
  return graph.nodes
    .filter((node) => node.access === "write")
    .map((writer) => {
      const dominates = dominatorMap.get(writer.id) ?? new Set();
      const reasons: string[] = [];
      if (!graph.reachable.has(writer.id)) reasons.push("writer is unreachable from entry");
      if (![...ownership].some((id) => dominates.has(id)))
        reasons.push("missing ownership-plan dominance");
      if (![...checkpoints].some((id) => dominates.has(id)))
        reasons.push("missing mutation-checkpoint dominance");
      if (verification.required) reasons.push("terminal path is not verification-dominated");
      return reasons.length ? { node_id: writer.id, reasons } : null;
    })
    .filter((entry): entry is { node_id: string; reasons: string[] } => entry !== null);
}

function workflowBudgetEstimate(value: AnalyzerWorkflow): {
  attemptsPerNode: number;
  dynamicLimit: number;
  mapDefault: number;
  concurrencyBound: number;
} {
  const budgets = isRecord(value.budgets) ? value.budgets : {};
  // The fallbacks are what the schedulers use when a workflow leaves a budget out.
  const budgetInteger = (key: string, fallback: number): number =>
    Number.isInteger(budgets[key]) ? (budgets[key] as number) : fallback;
  return {
    attemptsPerNode: budgetInteger("max_attempts_per_node", 3),
    dynamicLimit: budgetInteger("max_dynamic_instances", 128),
    mapDefault: budgetInteger("max_map_items", 32),
    concurrencyBound: budgetInteger("max_concurrency", 4),
  };
}

function loopIterationLimits(nodes: AnalyzerNode[]): Map<string, number> {
  const loopIterations = new Map<string, number>();
  for (const loop of nodes.filter((node) => node.kind === "loop")) {
    const configuredIterations = loop.loop?.max_iterations;
    const iterations = Number.isInteger(configuredIterations)
      ? (configuredIterations as number)
      : 1;
    for (const member of loop.loop?.members ?? []) loopIterations.set(member, iterations);
  }
  return loopIterations;
}

function instanceEstimate(
  nodes: AnalyzerNode[],
  loopIterations: Map<string, number>,
  mapDefault: number,
): { dynamicInstances: number; logicalInstances: number } {
  let dynamicInstances = 0;
  let logicalInstances = 0;
  for (const node of nodes) {
    const iterations = loopIterations.get(node.id) ?? 1;
    const mapped = node.kind === "map" ? (node.map?.max_items ?? mapDefault) : 1;
    logicalInstances += iterations * mapped;
    if (node.kind === "map") dynamicInstances += iterations * mapped;
  }
  return { dynamicInstances, logicalInstances };
}

function estimates(value: AnalyzerWorkflow, graph: TopologyGraph): Record<string, number> {
  const { attemptsPerNode, dynamicLimit, mapDefault, concurrencyBound } =
    workflowBudgetEstimate(value);
  const instances = instanceEstimate(graph.nodes, loopIterationLimits(graph.nodes), mapDefault);
  return {
    estimated_max_attempts: instances.logicalInstances * attemptsPerNode,
    estimated_dynamic_instances: Math.min(instances.dynamicInstances, dynamicLimit),
    dynamic_instance_limit: dynamicLimit,
    concurrency_bound: concurrencyBound,
  };
}

function executionRoutes(
  value: AnalyzerWorkflow,
  executionProfile: unknown,
  diagnostics: WorkflowDiagnostic[],
): Array<Record<string, unknown>> {
  if (!executionProfile) return [];
  let profile: ReturnType<typeof validateExecutionProfile>;
  try {
    profile = validateExecutionProfile(executionProfile);
  } catch (error) {
    diagnostics.push(
      diagnostic("execution-profile", error instanceof Error ? error.message : String(error)),
    );
    return [];
  }
  return workflowNodes(value)
    .filter((node) => node.kind === "agent" || node.kind === "map")
    .map((node) => ({
      node_id: node.id,
      ...resolveExecutionTier(profile, node.tier ?? "standard", node.id),
    }));
}

/** Diagnoses a workflow candidate without executing, drafting, or mutating a registry. */
export function analyzeWorkflow(
  value: unknown,
  options: { execution_profile?: unknown; executionProfile?: unknown } = {},
): Record<string, unknown> {
  const schemaDiagnostics: WorkflowDiagnostic[] = [];
  try {
    validateWorkflow(value);
  } catch (error) {
    schemaDiagnostics.push(
      diagnostic("schema", error instanceof Error ? error.message : String(error)),
    );
  }
  const candidate = isRecord(value) ? (value as AnalyzerWorkflow) : {};
  const graph = topology(candidate);
  const dominatorMap = dominators(candidate, graph);
  const missingVerification = verificationReport(candidate, graph, dominatorMap);
  const executionDiagnostics: WorkflowDiagnostic[] = [];
  const estimatesResult = estimates(candidate, graph);
  return {
    valid: schemaDiagnostics.length === 0 && graph.diagnostics.length === 0,
    schema_diagnostics: schemaDiagnostics,
    topology_diagnostics: graph.diagnostics,
    unreachable_nodes: graph.nodes.filter(({ id }) => !graph.reachable.has(id)).map(({ id }) => id),
    unsafe_writer_paths: unsafeWriters(graph, dominatorMap, missingVerification),
    missing_verification: missingVerification,
    ...estimatesResult,
    execution_routes: executionRoutes(
      candidate,
      options.execution_profile ?? options.executionProfile,
      executionDiagnostics,
    ),
    execution_profile_diagnostics: executionDiagnostics,
    monetary_cost: { status: "unavailable" },
  };
}
