import { Database } from "bun:sqlite";
import { mkdirSync, realpathSync, statSync } from "fs";
import { appendFile } from "fs/promises";
import { homedir } from "os";
import { isAbsolute, join, resolve } from "path";
import type { BenchmarkPathOptions } from "./benchmarkConfig.js";
import {
  defaultAdvisorDataDir,
  resolveBenchmarkPaths,
} from "./benchmarkConfig.js";
import {
  MIN_ADVISOR_INTELLIGENCE_ADVANTAGE,
  advisorIntelligenceAdvantage,
  buildBenchmarkEvidence,
  shouldSkipForBenchmarkAdvantage,
  type EvidenceBenchmarks,
  type EvidenceModels,
} from "./benchmarkEvidence.js";
import type { MatchStatus } from "./benchmarkMatch.js";
import {
  createBenchmarkStore,
  type BenchmarkFileSystem,
  type BenchmarkStore,
  type BenchmarkView,
} from "./benchmarkStore.js";
import {
  normalizeModelID,
  resolveAdvisorProfile,
  resolveRequesterProfile,
  type AdvisorProfile,
  type RequesterProfile,
} from "./modelProfiles.js";
import { loadSessionParts, withPartContent } from "./sessionParts.js";
import {
  runTypeSafeGate,
  type GateClient,
  type GateDecision,
  type GateMetrics,
} from "./typesafeGate.js";
import {
  TYPESAFE_DEFAULTS,
  buildDecisionState,
  normalizeTypeSafeOptions,
  resolveTypeSafeConfig,
  type NormalizedTypeSafeOptions,
  type TypeSafeConfig,
  type TypeSafeOptions,
  type TypeSafeSettings,
} from "./typesafeState.js";

const DB_PATH = join(homedir(), ".local/share/opencode/opencode.db");
const METRICS_PATH = join(
  homedir(),
  ".local/share/opencode/ocAdvisor-metrics.jsonl",
);
const ADVISOR_PROVIDER = "anthropic";
const ADVISOR_MODEL = "claude-fable-5-2";
const ADVISOR_VARIANT = "xhigh";
// Gateway provider used when the configured Anthropic advisor is
// unavailable (see callAdvisor). Same model, different route.
const ADVISOR_FALLBACK_PROVIDER = "opencode";
const ADVISOR_SESSION_TITLE = "advisor";
// Sessions created before the ocAdvisor → advisor rename keep working: title
// discovery accepts both, and the storage key below is unchanged.
const LEGACY_ADVISOR_SESSION_TITLE = "ocAdvisor";
const ADVISOR_STORAGE_KEY = "advisorSessionID";
const ADVISOR_TIMEOUT_MS = 300_000;
// Effort levels the agent may request per call when `agentEffort: true`
// (subset of the model's catalog variants; validated per consultation).
const AGENT_EFFORT_DEFAULTS = ["high", "xhigh", "max"];
// Prefix of the self-consultation notice. The full message names the
// configured advisor model; history parsing matches this prefix so the
// classifier never depends on the model name.
const SELF_CONSULT_PREFIX =
  "advisor is disabled: the current model is already the advisor model";

// The advisor model is configurable via plugin options in opencode.json
// (`{ "package": "...", "options": { "model": "anthropic/claude-fable-5-2#xhigh" } }`)
// or, for symlink/auto-discovered installs that cannot receive options,
// via environment variables (OCADVISOR_MODEL, OCADVISOR_PROVIDER,
// OCADVISOR_VARIANT, OCADVISOR_TIMEOUT_MS, OCADVISOR_MAX_TRANSCRIPT_CHARS,
// OCADVISOR_AGENT_EFFORT, OCADVISOR_BENCHMARKS_PATH,
// OCADVISOR_BENCHMARK_MAPPINGS_PATH, OCADVISOR_BENCHMARKS_MATCH_ANY_PROVIDER).
// Defaults: anthropic/claude-fable-5-2#xhigh, with one opencode retry when the
// Anthropic route is unavailable.
interface AdvisorConfig {
  provider: string;
  model: string;
  variant: string | undefined;
  timeoutMs: number;
  maxTranscriptChars: number;
  agentEffort: string[] | null;
  // Exact caller `provider/model` IDs that must not see or invoke advisor.
  // Matching ignores effort variants. Empty means no configured exclusions;
  // the advisor self-consultation guard still applies.
  disabledForModels: string[];
  // Explicit benchmark file locations. Each field falls back to its
  // environment variable, then the shared data-directory default; empty
  // means fully default.
  benchmarks: BenchmarkPathOptions;
  // Optional TypeSafe preflight. `typesafeSource` is the normalized plugin
  // option; `typesafe`/`typesafeSettings` hold the resolved runtime view
  // (enabled only when the SDK's own TYPESAFE_API_KEY is present).
  typesafeSource: NormalizedTypeSafeOptions;
  typesafe: TypeSafeConfig;
  typesafeSettings: TypeSafeSettings | null;
}

const DEFAULT_ADVISOR_CONFIG: AdvisorConfig = {
  provider: ADVISOR_PROVIDER,
  model: ADVISOR_MODEL,
  variant: ADVISOR_VARIANT,
  timeoutMs: ADVISOR_TIMEOUT_MS,
  maxTranscriptChars: 0,
  agentEffort: null,
  disabledForModels: [],
  benchmarks: {},
  typesafeSource: { disabled: false, overrides: {} },
  typesafe: { enabled: false, settings: null, keyPresent: false },
  typesafeSettings: null,
};

interface AdvisorConfigSource {
  model?: unknown;
  provider?: unknown;
  variant?: unknown;
  timeoutMs?: unknown;
  timeout_ms?: unknown;
  maxTranscriptChars?: unknown;
  max_transcript_chars?: unknown;
  agentEffort?: unknown;
  agent_effort?: unknown;
  disabledForModels?: unknown;
  benchmarks?: unknown;
  typesafe?: unknown;
}

function normalizeVariant(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const text = String(value).trim();
  if (!text || text.toLowerCase() === "none") return undefined;
  return text;
}

function dedupeEfforts(items: string[]): string[] | null {
  const seen = new Set<string>();
  for (const item of items) {
    const text = item.trim();
    if (text) seen.add(text);
  }
  return seen.size > 0 ? [...seen] : null;
}

// `true` enables the default levels, `false`/`null` disables the feature,
// and an array or comma-separated string sets an explicit allow-list.
// Returns undefined for unrecognized types so the caller keeps the base.
function normalizeAgentEffort(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value === true) return [...AGENT_EFFORT_DEFAULTS];
  if (value === false) return null;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return null;
    const lowered = text.toLowerCase();
    if (lowered === "true") return [...AGENT_EFFORT_DEFAULTS];
    if (lowered === "false" || lowered === "none") return null;
    return dedupeEfforts(text.split(","));
  }
  if (Array.isArray(value)) {
    return dedupeEfforts(
      value
        .filter((entry): entry is string => typeof entry === "string")
        .flatMap((entry) => entry.split(",")),
    );
  }
  return undefined;
}

// Exact `provider/model` IDs. A string is split on commas; blanks are
// dropped. `undefined` means "not set" so a later source can keep the
// previous list. An empty array or whitespace-only string clears it.
function normalizeDisabledForModels(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const entries = typeof value === "string" ? value.split(",") : value;
  if (
    !Array.isArray(entries) ||
    entries.some((entry) => typeof entry !== "string")
  ) {
    throw new Error(
      "disabledForModels must be a string array or comma-separated string.",
    );
  }
  const refs = entries.map((entry: string) => entry.trim()).filter(Boolean);
  for (const ref of refs) {
    const slash = ref.indexOf("/");
    if (
      slash <= 0 ||
      slash === ref.length - 1 ||
      ref.endsWith("/") ||
      ref.includes("//") ||
      /[\s#*?]/u.test(ref)
    ) {
      throw new Error(
        "disabledForModels requires exact provider/model IDs without variants or wildcards.",
      );
    }
  }
  return [...new Set(refs)];
}

// `{ path, mappingsPath, matchAnyProvider }`. `undefined`/`null` means
// "not set"; blank entries are dropped; unknown keys are ignored. Invalid
// explicit values throw so misconfiguration fails fast at setup instead of
// silently degrading to default benchmark data.
function parseBooleanOption(name: string, value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lowered = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(lowered)) return true;
    if (["false", "0", "no", "off", ""].includes(lowered)) return false;
  }
  throw new Error(`benchmarks.${name} must be true or false.`);
}

function normalizeBenchmarks(value: unknown): BenchmarkPathOptions | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("benchmarks must be an object with path options.");
  }
  const raw = value as Record<string, unknown>;
  const out: BenchmarkPathOptions = {};
  for (const key of ["path", "mappingsPath"] as const) {
    const entry = raw[key];
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== "string") {
      throw new Error(`benchmarks.${key} must be an absolute path.`);
    }
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (!isAbsolute(trimmed)) {
      throw new Error(`benchmarks.${key} must be an absolute path.`);
    }
    out[key] = trimmed;
  }
  if (raw.matchAnyProvider !== undefined && raw.matchAnyProvider !== null) {
    out.matchAnyProvider = parseBooleanOption(
      "matchAnyProvider",
      raw.matchAnyProvider,
    );
  }
  return out;
}

function toBoundedInt(value: unknown, min: number): number | undefined {
  const raw =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : NaN;
  return Number.isFinite(raw) && raw >= min ? Math.floor(raw) : undefined;
}

// Splits a "provider/model#variant" reference. All three parts are optional;
// a bare "claude-opus-5" (no slash) is treated as a model id.
function parseModelRef(ref: string): {
  provider?: string;
  model?: string;
  variant?: string;
} {
  const out: { provider?: string; model?: string; variant?: string } = {};
  let rest = ref.trim();
  if (!rest) return out;
  const hash = rest.indexOf("#");
  if (hash >= 0) {
    const variant = rest.slice(hash + 1).trim();
    if (variant) out.variant = variant;
    rest = rest.slice(0, hash).trim();
  }
  const slash = rest.indexOf("/");
  if (slash >= 0) {
    const provider = rest.slice(0, slash).trim();
    const model = rest.slice(slash + 1).trim();
    if (provider) out.provider = provider;
    if (model) out.model = model;
  } else if (rest) {
    out.model = rest;
  }
  return out;
}

function applyAdvisorConfigSource(
  base: AdvisorConfig,
  src: AdvisorConfigSource | null | undefined,
  env: Record<string, string | undefined> = process.env,
): AdvisorConfig {
  if (!src || typeof src !== "object") return base;
  const next: AdvisorConfig = { ...base };
  if (typeof src.model === "string" && src.model.trim()) {
    const parsed = parseModelRef(src.model);
    if (parsed.provider) next.provider = parsed.provider;
    if (parsed.model) next.model = parsed.model;
    if (parsed.variant !== undefined) {
      next.variant = normalizeVariant(parsed.variant);
    }
  }
  if (typeof src.provider === "string" && src.provider.trim()) {
    next.provider = src.provider.trim();
  }
  // An explicit `variant` (including null / "none") overrides the pin.
  if (src.variant !== undefined) {
    next.variant = normalizeVariant(src.variant);
  }
  const agentEffort = src.agentEffort ?? src.agent_effort;
  if (agentEffort !== undefined) {
    const normalized = normalizeAgentEffort(agentEffort);
    if (normalized !== undefined) next.agentEffort = normalized;
  }
  const disabledForModels = normalizeDisabledForModels(src.disabledForModels);
  if (disabledForModels !== undefined) {
    next.disabledForModels = disabledForModels;
  }
  // Benchmark paths merge per field so a plugin option can override one
  // location while the other still falls back to the environment default.
  const benchmarks = normalizeBenchmarks(src.benchmarks);
  if (benchmarks !== undefined) {
    next.benchmarks = { ...next.benchmarks, ...benchmarks };
  }
  const timeout = toBoundedInt(src.timeoutMs ?? src.timeout_ms, 1);
  if (timeout !== undefined) next.timeoutMs = timeout;
  const cap = toBoundedInt(
    src.maxTranscriptChars ?? src.max_transcript_chars,
    0,
  );
  if (cap !== undefined) next.maxTranscriptChars = cap;
  if (src.typesafe !== undefined) {
    const normalized = normalizeTypeSafeOptions(src.typesafe);
    if ("error" in normalized) {
      throw new Error(normalized.error);
    }
    next.typesafeSource = normalized;
  }
  next.typesafe = resolveTypeSafeConfig(next.typesafeSource, env);
  next.typesafeSettings = next.typesafe.settings;
  return next;
}

function envAdvisorConfigSource(
  env: Record<string, string | undefined> = process.env,
): AdvisorConfigSource {
  return {
    model: env.OCADVISOR_MODEL,
    provider: env.OCADVISOR_PROVIDER,
    variant: env.OCADVISOR_VARIANT,
    timeoutMs: env.OCADVISOR_TIMEOUT_MS,
    maxTranscriptChars: env.OCADVISOR_MAX_TRANSCRIPT_CHARS,
    agentEffort: env.OCADVISOR_AGENT_EFFORT,
    disabledForModels: env.OCADVISOR_DISABLED_FOR_MODELS,
    benchmarks:
      env.OCADVISOR_BENCHMARKS_PATH === undefined &&
      env.OCADVISOR_BENCHMARK_MAPPINGS_PATH === undefined &&
      env.OCADVISOR_BENCHMARKS_MATCH_ANY_PROVIDER === undefined
        ? undefined
        : {
            path: env.OCADVISOR_BENCHMARKS_PATH,
            mappingsPath: env.OCADVISOR_BENCHMARK_MAPPINGS_PATH,
            ...(env.OCADVISOR_BENCHMARKS_MATCH_ANY_PROVIDER !== undefined
              ? {
                  matchAnyProvider: env.OCADVISOR_BENCHMARKS_MATCH_ANY_PROVIDER,
                }
              : {}),
          },
  };
}

// Precedence (low to high): built-in defaults, environment variables,
// plugin options from opencode.json.
function resolveAdvisorConfig(
  options?: Record<string, unknown> | null,
  env: Record<string, string | undefined> = process.env,
): AdvisorConfig {
  let config = applyAdvisorConfigSource(
    DEFAULT_ADVISOR_CONFIG,
    envAdvisorConfigSource(env),
    env,
  );
  config = applyAdvisorConfigSource(
    config,
    options as AdvisorConfigSource,
    env,
  );
  // Resolved view always states the matching policy, so downstream code
  // never has to invent the documented default.
  return {
    ...config,
    benchmarks: {
      ...config.benchmarks,
      matchAnyProvider: config.benchmarks.matchAnyProvider ?? false,
    },
  };
}

const SYSTEM_BASE = `You are a senior advisor reviewing a coding agent's work. You have the full session transcript.
Respond in 500-750 words with structured analysis and enumerated steps. Be direct and actionable.
You cannot call tools: answer in plain text from this prompt alone, and name what the agent should check when the transcript does not show it.`;

const SYSTEM_PROMPTS: Record<string, string> = {
  general: `${SYSTEM_BASE}
You are a senior software engineer. Analyze the conversation, identify issues, misunderstandings, or missed opportunities. Suggest corrections and improvements. If the agent is on the right track, confirm and suggest optimizations.`,
  review: `${SYSTEM_BASE}
You are a code reviewer. Focus on correctness, edge cases, security vulnerabilities, performance issues, and adherence to best practices. Evaluate the code changes in context of the broader codebase patterns visible in the transcript.`,
  plan: `${SYSTEM_BASE}
You are a software architect. Evaluate the current approach and plan. Identify risks, suggest alternatives, flag missing considerations. Assess whether the scope is appropriate and dependencies are accounted for.`,
  debug: `${SYSTEM_BASE}
You are a debugger. Analyze error patterns, stack traces, and failed attempts in the transcript. Identify root causes, explain why previous fixes didn't work, and propose targeted solutions.`,
};

// The first line names the configured advisor so the calling agent knows
// which model it is consulting.
function baseToolDescription(config: AdvisorConfig): string {
  return `Consult a senior advisor model (${config.provider}/${config.model}) with your full session transcript — including parent sessions for subagents — for high-quality analysis.

Use advisor when an independent perspective could improve the approach, help resolve a problem, or strengthen an implementation review.

On substantial work, consider consulting before committing to an approach, when progress stalls, or before completing meaningful changes. Additional consultations are welcome as the work evolves — particularly when new evidence appears, the approach changes, or another concern needs review.

Ask a concrete, focused question. Avoid repeating settled questions without new context. Straightforward tasks usually need no consultation.

Rules:
- Always pass a concrete "question" naming the decision or artifact under review.
- Reconcile an advisor conflict with primary-source evidence via one "followup" call stating both sides.
- Give the advice serious weight. A passing self-test alone is not counter-evidence; primary-source evidence (the file says X) is. Clear factual corrections do not need another confirmation call.
- When TypeSafe screening is enabled, a clearly unnecessary consultation returns a skip notice instead of advice, and an omitted effort may be chosen for you.

Args: "mode" (general, review, plan, debug), "trigger" (before_approach, stuck, pre_complete, followup, other), "question" (concrete question focusing the advisor).
`;
}

const TOOL_DESCRIPTION = baseToolDescription(DEFAULT_ADVISOR_CONFIG);

// When `agentEffort` is enabled the tool advertises an optional `effort`
// argument; otherwise the description is exactly the base description.
function buildToolDescription(
  config: AdvisorConfig = DEFAULT_ADVISOR_CONFIG,
): string {
  const base = baseToolDescription(config);
  if (!config.agentEffort || config.agentEffort.length === 0) {
    return base;
  }
  return (
    base +
    `Optional "effort" (one of: ${config.agentEffort.join(", ")}): reasoning effort for this consultation; omit to use the configured variant.\n`
  );
}

const CHECKPOINT_INSTRUCTION = `[advisor] Consult advisor when an independent perspective would improve the approach, help resolve a problem, or strengthen review. Use useful checkpoints during substantial work; additional consultations are welcome when evidence, approach, or concerns change. Ask a concrete question and avoid repeating settled questions without new context.`;

const ADVISOR_TRIGGERS = [
  "before_approach",
  "stuck",
  "pre_complete",
  "followup",
  "other",
] as const;
type AdvisorTrigger = (typeof ADVISOR_TRIGGERS)[number];

type AdvisorOutcome =
  | "advisor_response"
  | "skipped_self"
  | "skipped_model"
  | "skipped_typesafe"
  | "skipped_benchmark"
  | "error"
  | "no_transcript"
  | "no_session";

interface GateRecord {
  status: "bypass" | "skip" | "proceed" | "fallback" | "cancelled";
  reason: string;
  model: string | null;
  neededProbability: number | null;
  suggestedEffort: string | null;
  effortConfidence: number | null;
  effectiveEffort: string | null;
  effortSource: "caller" | "typesafe" | "config" | null;
  latencyMs: number;
  stateBytes: number;
  truncated: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
}

interface AdvisorMetrics {
  ts: string;
  sessionId: string | null;
  callerModel: string | null;
  callerAgent: string | null;
  directory: string | null;
  mode: string;
  trigger: AdvisorTrigger;
  questionChars: number;
  effort: string | null;
  outcome: AdvisorOutcome;
  errorType: string | null;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  transcriptChars: number;
  priorConsultations: number;
  via: string;
  gate?: GateRecord;
  benchmarks?: BenchmarkMetricsSummary;
  // Provider route that served (or attempted) the generation (`opencode`
  // when the Anthropic fallback fired). Present on generated responses and
  // on failures past the support check; older rows and earlier outcomes
  // omit it.
  advisorProvider?: string;
}

// Compact benchmark evidence for the metrics log. Older rows omit the
// whole field; reports must treat it as optional.
interface BenchmarkMetricsSummary {
  source: "user" | "seed" | "unavailable";
  contentHash: string | null;
  fetchedAt: string | null;
  hashVerified: boolean;
  requester: string | null;
  requesterMatch: MatchStatus | null;
  advisorPolicy: string | null;
  advisorMatch: MatchStatus | null;
  intelligenceAdvantage: number | null;
  minimumAdvisorAdvantage: number;
  finalEffort: string | null;
  finalMatch: MatchStatus | null;
}

const ADVISOR_INPUT_SCHEMA = {
  type: "object",
  properties: {
    mode: {
      type: "string",
      enum: ["general", "review", "plan", "debug"],
      description: "Advisory mode: general, review, plan, or debug",
    },
    trigger: {
      type: "string",
      enum: ["before_approach", "stuck", "pre_complete", "followup", "other"],
      description:
        "Why you are consulting now: before_approach, stuck, pre_complete, followup, or other",
    },
    question: {
      type: "string",
      description:
        "Concrete question naming the decision or artifact under review",
    },
  },
};

// When `agentEffort` is enabled the schema gains an optional `effort`
// argument restricted to the allowed levels.
function buildAdvisorInputSchema(
  config: AdvisorConfig = DEFAULT_ADVISOR_CONFIG,
) {
  if (!config.agentEffort || config.agentEffort.length === 0) {
    return ADVISOR_INPUT_SCHEMA;
  }
  return {
    ...ADVISOR_INPUT_SCHEMA,
    properties: {
      ...ADVISOR_INPUT_SCHEMA.properties,
      effort: {
        type: "string",
        enum: [...config.agentEffort],
        description:
          "Reasoning effort for this consultation (omit to use the configured variant)",
      },
    },
  };
}

interface SessionRow {
  id: string;
  parent_id: string | null;
  title: string;
  directory: string;
}

interface MessageRow {
  id: string;
  data: string;
  time_created: number;
}

interface PartRow {
  data: string;
  time_created: number;
}

interface SessionMessageRow {
  id?: string;
  type: string;
  data: string;
}

interface SessionModel {
  id?: string;
  modelID?: string;
  providerID?: string;
  provider?: string;
  variant?: string;
}

interface SessionInfo {
  model: SessionModel | null;
  agent: string | null;
  directory: string | null;
  parentId: string | null;
}

interface V2PluginContext {
  tool?: { transform?: Function };
  session?: {
    hook?: Function;
    create?: Function;
    get?: Function;
    list?: Function;
    switchModel?: Function;
    move?: Function;
    update?: Function;
    generate?: Function;
  };
  catalog?: {
    provider?: { get?: Function; list?: Function };
    model?: { list?: Function };
  };
  // Documented V2 discovery domains; preferred over the legacy catalog
  // namespace above when both exist.
  model?: { list?: Function };
  provider?: { get?: Function; list?: Function };
  integration?: { connection?: { active?: Function } };
  storage?: { get?: Function; set?: Function };
  // Test seam: inject a gate client and environment without touching the
  // SDK or the host process environment, and point session/metrics reads at
  // a fixture instead of production state.
  __advisorTest?: {
    gateClient?: GateClient;
    gateEnv?: Record<string, string | undefined>;
    gateFetch?: typeof fetch;
    dbPath?: string;
    metricsPath?: string;
    sessionDirectory?: string;
    profileSink?: (profiles: {
      requester: RequesterProfile;
      advisor: AdvisorProfile;
    }) => void;
    benchmarkStoreOptions?: {
      env?: Record<string, string | undefined>;
      fs?: BenchmarkFileSystem;
      seedSnapshotPath?: string;
      seedMappingsPath?: string;
      maxBytes?: number;
    };
  };
}

function openDb(
  runtime?: V2PluginContext | null,
): InstanceType<typeof Database> {
  return new Database(runtime?.__advisorTest?.dbPath ?? DB_PATH, {
    readonly: true,
  });
}

function tableExists(db: InstanceType<typeof Database>, name: string): boolean {
  const row = db
    .query(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(name) as { ok?: number } | null;
  return Boolean(row);
}

function parseModelJson(raw: string | null | undefined): SessionModel | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed as SessionModel;
  } catch {}
  return null;
}

// True when the caller already runs the configured advisor model, on any
// provider route and at any effort variant: asking would be
// self-consultation. The provider is intentionally ignored — the same model
// behind another route is still the same advisor.
function isAdvisorModel(
  model:
    | {
        providerID?: string;
        provider?: string;
        id?: string;
        modelID?: string;
        variant?: string;
      }
    | null
    | undefined,
  config: AdvisorConfig,
): boolean {
  if (!model) return false;
  const id = String(model.id || model.modelID || "");
  if (!id.trim()) return false;
  return normalizeModelID(id) === normalizeModelID(config.model);
}

type AdvisorDisabledReason = {
  outcome: "skipped_self" | "skipped_model";
  message: string;
};

function advisorDisabledReason(
  model:
    | {
        providerID?: string;
        provider?: string;
        id?: string;
        modelID?: string;
        variant?: string;
      }
    | null
    | undefined,
  config: AdvisorConfig,
): AdvisorDisabledReason | null {
  if (isAdvisorModel(model, config)) {
    return {
      outcome: "skipped_self",
      message: `${SELF_CONSULT_PREFIX} (${config.provider}/${config.model}).`,
    };
  }
  const provider = model?.providerID || model?.provider;
  const id = model?.id || model?.modelID;
  if (!provider || !id) return null;
  const ref = `${provider}/${id}`;
  if (!config.disabledForModels.includes(ref)) return null;
  return {
    outcome: "skipped_model",
    message: `advisor is disabled (model opt-out): ${ref} is listed in disabledForModels.`,
  };
}

function inferTrigger(
  mode: string | undefined,
  trigger: string | undefined,
): AdvisorTrigger {
  if (trigger && (ADVISOR_TRIGGERS as readonly string[]).includes(trigger)) {
    return trigger as AdvisorTrigger;
  }
  switch ((mode || "general").toLowerCase()) {
    case "plan":
      return "before_approach";
    case "debug":
      return "stuck";
    case "review":
      return "pre_complete";
    default:
      return "other";
  }
}

// Validates a per-call effort request against the plugin's allow-list.
// Returns undefined when the agent omitted it or the feature is disabled
// (a stray value is ignored then, since the schema never advertised it).
function resolveRequestedEffort(
  config: AdvisorConfig,
  value: unknown,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  const allowed = config.agentEffort;
  if (!allowed || allowed.length === 0) return undefined;
  if (!allowed.includes(text)) {
    throw new Error(
      `Effort "${text}" is not allowed (allowed: ${allowed.join(", ")}).`,
    );
  }
  return text;
}

function classifyAdvisorError(message: string): string {
  const text = message.toLowerCase();
  if (
    text.includes("credit balance is too low") ||
    text.includes("insufficient")
  ) {
    return "insufficient_credit";
  }
  if (text.includes("rate_limit") || text.includes(" 429")) {
    return "rate_limit";
  }
  if (text.includes("not a variant of") || text.includes("is not allowed")) {
    return "invalid_effort";
  }
  if (
    text.includes("failed to parse json") ||
    text.includes("unexpected token")
  ) {
    return "json_parse";
  }
  if (text.includes("aborted") || text.includes("abort")) {
    return "aborted";
  }
  if (text.includes("timeout") || text.includes("timed out")) {
    return "timeout";
  }
  if (
    text.includes(" 401") ||
    text.includes("unauthorized") ||
    text.includes("invalid x-api-key") ||
    text.includes("authentication") ||
    text.includes("no anthropic connection") ||
    text.includes("connection configured") ||
    text.includes("not connected") ||
    text.includes("needs authentication") ||
    text.includes("missing credential")
  ) {
    return "auth";
  }
  if (
    text.includes("model unavailable") ||
    text.includes("model not found") ||
    (text.includes("model") &&
      (text.includes("not enabled") || text.includes("disabled")))
  ) {
    return "model_unavailable";
  }
  if (
    text.includes("provider") &&
    (text.includes("unavailable") ||
      text.includes("disabled") ||
      text.includes("not found") ||
      text.includes("service unavailable"))
  ) {
    return "provider_unavailable";
  }
  if (text.includes("no transcript")) return "no_transcript";
  if (text.includes("no session")) return "no_session";
  return "api_error";
}

// Tags a generation failure with the serving route so error rows name it.
// Returns the same error for rethrowing; non-Error values pass through.
// The assignment itself is guarded: a frozen rejection must never replace
// the original error with a TypeError.
function withAdvisorProvider(err: unknown, provider: string): unknown {
  if (err instanceof Error) {
    try {
      (err as Error & { advisorProvider?: string }).advisorProvider = provider;
    } catch {}
  }
  return err;
}

function errorAdvisorProvider(err: unknown): string | undefined {
  if (err instanceof Error) {
    const provider = (err as { advisorProvider?: unknown }).advisorProvider;
    if (typeof provider === "string" && provider) return provider;
  }
  return undefined;
}

function callerLabel(model: SessionModel | null): string | null {
  if (!model) return null;
  const provider = model.providerID || model.provider || "unknown";
  const id = model.id || model.modelID || "unknown";
  return `${provider}/${id}`;
}

function getSessionInfo(
  db: InstanceType<typeof Database>,
  sessionId: string,
): SessionInfo | null {
  for (const table of ["session_v2", "session"]) {
    if (!tableExists(db, table)) continue;
    try {
      const row = db
        .query<
          {
            model: string | null;
            agent: string | null;
            directory: string | null;
            parent_id: string | null;
          },
          [string]
        >(
          `SELECT model, agent, directory, parent_id FROM ${table} WHERE id = ?`,
        )
        .get(sessionId);
      if (row) {
        return {
          model: parseModelJson(row.model),
          agent: row.agent ?? null,
          directory: row.directory ?? null,
          parentId: row.parent_id ?? null,
        };
      }
    } catch {}
  }
  return null;
}

function collectSessionChain(
  db: InstanceType<typeof Database>,
  sessionId: string,
): string[] {
  const chain: string[] = [];
  const visited = new Set<string>();
  let current: string | null = sessionId;
  while (current && !visited.has(current) && chain.length < 10) {
    visited.add(current);
    chain.push(current);
    current = getSessionInfo(db, current)?.parentId ?? null;
  }
  return chain;
}

function isTerminalToolStatus(status: unknown): boolean {
  return status === "completed" || status === "error";
}

// Matches the current "advisor" tool name and the pre-rename "ocAdvisor"
// name so history counting and the context hook keep working across the
// rename. Normalization mirrors the hook: lowercase, letters only.
function isAdvisorToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const normalized = name.toLowerCase().replace(/[^a-z]/g, "");
  return normalized === "advisor" || normalized === "ocadvisor";
}

function countPriorAdvisorCalls(
  db: InstanceType<typeof Database>,
  sessionId: string,
): { count: number; modes: string[]; questions: string[] } {
  const callIds = new Set<string>();
  const modes: string[] = [];
  const questions: string[] = [];
  const record = (input: Record<string, any> | undefined) => {
    modes.push(String(input?.mode || "general"));
    if (typeof input?.question === "string" && input.question.trim()) {
      questions.push(input.question);
    }
  };
  try {
    for (const sid of collectSessionChain(db, sessionId)) {
      if (tableExists(db, "session_message")) {
        const rows = db
          .query<{ id: string; data: string }, [string]>(
            "SELECT id, data FROM session_message WHERE session_id = ? AND type = 'assistant'",
          )
          .all(sid);
        const parts = loadSessionParts(db, sid, { toolsOnly: true });
        for (const row of rows) {
          let data: Record<string, any>;
          try {
            data = withPartContent(JSON.parse(row.data), parts.get(row.id));
          } catch {
            continue;
          }
          for (const block of data.content || []) {
            if (!block || typeof block !== "object") continue;
            if (block.type !== "tool") continue;
            const name = String(block.name || block.tool || "");
            const state = block.state || {};
            if (!isTerminalToolStatus(state.status)) continue;
            const nested = state.metadata?.toolCalls || [];
            if (isAdvisorToolName(name)) {
              const cid = String(block.id || block.callID || row.id);
              if (!callIds.has(cid)) {
                callIds.add(cid);
                record(state.input);
              }
            }
            nested.forEach((call: Record<string, any>, index: number) => {
              if (isAdvisorToolName(call.tool || call.name)) {
                const cid = `${block.id || row.id}#${index}`;
                if (!callIds.has(cid)) {
                  callIds.add(cid);
                  record(call.input);
                }
              }
            });
          }
        }
      }
      if (tableExists(db, "part")) {
        const rows = db
          .query<{ data: string }, [string]>(
            "SELECT data FROM part WHERE session_id = ? AND json_extract(data, '$.type') = 'tool'",
          )
          .all(sid);
        for (const row of rows) {
          let block: Record<string, any>;
          try {
            block = JSON.parse(row.data);
          } catch {
            continue;
          }
          const name = String(block.tool || block.name || "");
          if (!isAdvisorToolName(name)) continue;
          if (!isTerminalToolStatus(block.state?.status)) continue;
          const cid = String(block.callID || block.id || "");
          if (!cid || callIds.has(cid)) continue;
          callIds.add(cid);
          record(block.state?.input);
        }
      }
    }
  } catch {}
  return { count: callIds.size, modes, questions };
}

async function logAdvisorMetrics(
  runtime: V2PluginContext | null | undefined,
  metrics: AdvisorMetrics,
): Promise<void> {
  try {
    const path = runtime?.__advisorTest?.metricsPath ?? METRICS_PATH;
    await appendFile(path, JSON.stringify(metrics) + "\n", "utf-8");
  } catch {
    // Metrics must never break the advisor call.
  }
}

// Flattens a gate decision into the additive metrics record. A bypassed gate
// reports `bypass` so reports can separate bypass, skip, fallback, and
// allowed proceed without inferring from other fields.
function gateRecordFrom(decision: GateDecision): GateRecord {
  if (decision.status === "disabled") {
    return {
      status: "bypass",
      reason: "disabled",
      model: null,
      neededProbability: null,
      suggestedEffort: null,
      effortConfidence: null,
      effectiveEffort: null,
      effortSource: null,
      latencyMs: 0,
      stateBytes: 0,
      truncated: false,
      inputTokens: null,
      outputTokens: null,
    };
  }
  const metrics = decision.metrics;
  return {
    status: decision.status,
    reason: decision.reason,
    model: metrics.model,
    neededProbability: metrics.neededProbability,
    suggestedEffort: metrics.suggestedEffort,
    effortConfidence: metrics.effortConfidence,
    effectiveEffort:
      decision.status === "proceed" ? decision.effectiveEffort : null,
    effortSource: decision.status === "proceed" ? decision.effortSource : null,
    latencyMs: metrics.latencyMs,
    stateBytes: metrics.stateBytes,
    truncated: metrics.truncated,
    inputTokens: metrics.inputTokens,
    outputTokens: metrics.outputTokens,
  };
}

// Human-readable gate summary for the tool output. A bypassed gate contributes
// nothing, so keyless or disabled installs keep the plain footer.
export function gateSummary(
  gate: GateRecord | null | undefined,
): string | null {
  if (!gate || gate.status === "bypass") return null;
  const parts: string[] = [];
  if (gate.neededProbability !== null) {
    parts.push(`need=${gate.neededProbability.toFixed(2)}`);
  }
  if (gate.effectiveEffort) {
    parts.push(
      gate.effortSource === "typesafe"
        ? `effort=${gate.effectiveEffort} (gate)`
        : `effort=${gate.effectiveEffort}`,
    );
  }
  switch (gate.status) {
    case "skip":
      parts.push("decision=skip", gate.reason);
      break;
    case "fallback":
      parts.push("decision=fallback", gate.reason);
      break;
    default:
      parts.push("decision=proceed");
      break;
  }
  return `gate: ${parts.join(", ")}`;
}

function getSession(
  db: InstanceType<typeof Database>,
  sessionId: string,
): SessionRow | null {
  return db
    .query<SessionRow, [string]>(
      "SELECT id, parent_id, title, directory FROM session WHERE id = ?",
    )
    .get(sessionId);
}

function getSessionV2(
  db: InstanceType<typeof Database>,
  sessionId: string,
): SessionRow | null {
  return db
    .query<SessionRow, [string]>(
      "SELECT id, parent_id, title, directory FROM session_v2 WHERE id = ?",
    )
    .get(sessionId);
}

function getMessages(
  db: InstanceType<typeof Database>,
  sessionId: string,
): MessageRow[] {
  return db
    .query<MessageRow, [string]>(
      "SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created ASC",
    )
    .all(sessionId);
}

function getParts(
  db: InstanceType<typeof Database>,
  messageId: string,
): PartRow[] {
  return db
    .query<PartRow, [string]>(
      "SELECT data, time_created FROM part WHERE message_id = ? ORDER BY time_created ASC",
    )
    .all(messageId);
}

function getSessionMessages(
  db: InstanceType<typeof Database>,
  sessionId: string,
): SessionMessageRow[] {
  return db
    .query<SessionMessageRow, [string]>(
      "SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC",
    )
    .all(sessionId);
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) + "\n... (truncated)" : value;
}

function stringifyUnknown(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

// OpenCode 2.4 records tool output as content blocks; join their text instead
// of serializing the array.
function toolOutputText(output: unknown): string | null {
  if (!output) return null;
  if (Array.isArray(output)) {
    const texts = output.map((block) =>
      block && typeof block === "object" && typeof block.text === "string"
        ? block.text
        : stringifyUnknown(block),
    );
    const joined = texts.join("\n");
    return joined.trim() ? joined : null;
  }
  return stringifyUnknown(output);
}

function formatPartContent(part: Record<string, any>): string | null {
  switch (part.type) {
    case "text":
      return part.text || null;
    case "tool": {
      const name = part.tool || part.name || "unknown";
      const status = part.state?.status || "unknown";
      const lines: string[] = [`[Tool: ${name}] (${status})`];
      if (part.state?.input) {
        lines.push(
          `Input: ${truncate(stringifyUnknown(part.state.input), 2000)}`,
        );
      }
      const output = toolOutputText(part.state?.output ?? part.state?.content);
      if (output) lines.push(`Output: ${truncate(output, 3000)}`);
      const error = part.state?.error;
      if (error) {
        lines.push(
          `Error: ${typeof error === "object" && typeof error.message === "string" ? error.message : stringifyUnknown(error)}`,
        );
      }
      return lines.join("\n");
    }
    case "compaction":
      return `[Context compaction occurred${part.auto ? " (auto)" : " (manual)"}]`;
    default:
      return null;
  }
}

function formatV2Content(block: Record<string, any>): string | null {
  switch (block.type) {
    case "text":
      return block.text || null;
    case "reasoning":
      return null;
    case "tool":
      return formatPartContent({
        type: "tool",
        tool: block.name || block.tool,
        state: block.state,
      });
    default:
      return typeof block.text === "string" && block.text ? block.text : null;
  }
}

function formatV2Message(
  type: string,
  data: Record<string, any>,
): string | null {
  if (type === "user") {
    const text = typeof data.text === "string" ? data.text : "";
    return text ? `## User\n${text}` : null;
  }
  if (type === "assistant") {
    const agent = data.agent ? ` (agent: ${data.agent})` : "";
    const modelId = data.model?.id || data.model?.modelID;
    const model = modelId ? ` [${modelId}]` : "";
    const parts: string[] = [];
    for (const block of data.content || []) {
      if (!block || typeof block !== "object") continue;
      const content = formatV2Content(block);
      if (content) parts.push(content);
    }
    if (parts.length === 0) return null;
    return `## Assistant${agent}${model}\n${parts.join("\n\n")}`;
  }
  if (type === "compaction") {
    const auto = data.reason === "auto" || data.auto;
    const summary =
      typeof data.summary === "string" && data.summary
        ? `\n${truncate(data.summary, 2000)}`
        : "";
    return `[Context compaction occurred${auto ? " (auto)" : " (manual)"}]${summary}`;
  }
  if (type === "synthetic" && typeof data.text === "string" && data.text) {
    return `## Synthetic\n${truncate(data.text, 3000)}`;
  }
  if (type === "system" && typeof data.text === "string" && data.text) {
    return `## System\n${truncate(data.text, 2000)}`;
  }
  return null;
}

function buildTranscriptV1(
  db: InstanceType<typeof Database>,
  sessionId: string,
  visited = new Set<string>(),
): string {
  if (visited.has(sessionId)) return "";
  visited.add(sessionId);

  const session = getSession(db, sessionId);
  if (!session) return "";

  const sections: string[] = [];

  if (session.parent_id && !visited.has(session.parent_id)) {
    const parentTranscript = buildTranscriptV1(db, session.parent_id, visited);
    if (parentTranscript) {
      sections.push(
        `═══ Parent Session: ${getSession(db, session.parent_id)?.title || session.parent_id} ═══\n`,
        parentTranscript,
        `\n═══ Current Subagent Session: ${session.title} ═══\n`,
      );
    }
  }

  const messages = getMessages(db, sessionId);
  for (const msg of messages) {
    let msgData: Record<string, any>;
    try {
      msgData = JSON.parse(msg.data);
    } catch {
      continue;
    }

    const role = msgData.role === "assistant" ? "Assistant" : "User";
    const agent = msgData.agent ? ` (agent: ${msgData.agent})` : "";
    const model = msgData.model?.modelID ? ` [${msgData.model.modelID}]` : "";

    const parts = getParts(db, msg.id);
    const partTexts: string[] = [];
    for (const part of parts) {
      let partData: Record<string, any>;
      try {
        partData = JSON.parse(part.data);
      } catch {
        continue;
      }
      const content = formatPartContent(partData);
      if (content) partTexts.push(content);
    }

    if (partTexts.length > 0) {
      sections.push(`## ${role}${agent}${model}\n${partTexts.join("\n\n")}`);
    }
  }

  return sections.join("\n\n");
}

function buildTranscriptV2(
  db: InstanceType<typeof Database>,
  sessionId: string,
  visited = new Set<string>(),
): string {
  if (visited.has(sessionId)) return "";
  visited.add(sessionId);

  const session = getSessionV2(db, sessionId);
  if (!session) return "";

  const sections: string[] = [];

  if (session.parent_id && !visited.has(session.parent_id)) {
    const parentTranscript = buildTranscriptV2(db, session.parent_id, visited);
    if (parentTranscript) {
      sections.push(
        `═══ Parent Session: ${getSessionV2(db, session.parent_id)?.title || session.parent_id} ═══\n`,
        parentTranscript,
        `\n═══ Current Subagent Session: ${session.title} ═══\n`,
      );
    }
  }

  const parts = loadSessionParts(db, sessionId);
  let assistantMessages = 0;
  let readableAssistantMessages = 0;
  for (const msg of getSessionMessages(db, sessionId)) {
    let data: Record<string, any>;
    try {
      data = JSON.parse(msg.data);
    } catch {
      continue;
    }
    if (msg.id) data = withPartContent(data, parts.get(msg.id));
    const formatted = formatV2Message(msg.type, data);
    if (msg.type === "assistant") {
      assistantMessages++;
      if (formatted) readableAssistantMessages++;
    }
    if (formatted) sections.push(formatted);
  }
  // A storage change once hid every assistant block without an error; say
  // so instead of letting the advisor treat a thin transcript as complete.
  if (assistantMessages > 0 && readableAssistantMessages === 0) {
    console.log(
      `[advisor] session=${sessionId}: none of ${assistantMessages} assistant messages had readable content`,
    );
    sections.push(
      `[Transcript incomplete: none of this session's ${assistantMessages} assistant messages could be read. Do not assume the agent did nothing.]`,
    );
  }

  return sections.join("\n\n");
}

function buildTranscript(
  db: InstanceType<typeof Database>,
  sessionId: string,
): string {
  if (tableExists(db, "session_message")) {
    const row = db
      .query("SELECT 1 AS ok FROM session_message WHERE session_id = ? LIMIT 1")
      .get(sessionId) as { ok?: number } | null;
    if (row) return buildTranscriptV2(db, sessionId);
  }
  return buildTranscriptV1(db, sessionId);
}

function buildAdvisorPrompt(
  systemPrompt: string,
  transcript: string,
  question: string | undefined,
  priorNote: string | null,
): string {
  const body = priorNote ? `${transcript}\n\n---\n${priorNote}` : transcript;
  const task = question
    ? `Specific question: ${question}`
    : "Please analyze the above session and provide your advisory guidance.";
  return `${systemPrompt}\n\nHere is the full session transcript:\n\n${body}\n\n---\n\n${task}`;
}

function unwrapData<T>(value: T | { data: T } | null | undefined): T | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value === "object" &&
    "data" in (value as Record<string, unknown>)
  ) {
    return (value as { data: T }).data ?? null;
  }
  return value as T;
}

function extractGeneratedText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.text === "string") return record.text;
  return extractGeneratedText(record.data);
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${ms} ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface CatalogModelRef {
  providerID?: string;
  id?: string;
  modelID?: string;
  enabled?: boolean;
  status?: string;
  variants?: Array<{ id?: string }>;
}

function isProviderUsable(
  provider: { activation?: string } | null | undefined,
): boolean {
  if (!provider) return false;
  return provider.activation !== "disabled";
}

function findAdvisorModel(
  models: CatalogModelRef[] | null | undefined,
  config: AdvisorConfig = DEFAULT_ADVISOR_CONFIG,
): CatalogModelRef | null {
  if (!Array.isArray(models)) return null;
  for (const model of models) {
    if (!model || typeof model !== "object") continue;
    if (model.providerID !== config.provider) continue;
    if (model.id !== config.model && model.modelID !== config.model) continue;
    if (model.enabled === false) continue;
    return model;
  }
  return null;
}

function resolveAdvisorVariant(
  model: CatalogModelRef | null | undefined,
  config: AdvisorConfig = DEFAULT_ADVISOR_CONFIG,
  requestedVariant?: string,
): string | undefined {
  // An agent-requested effort must be a real variant of the model; unlike
  // the configured default it never silently falls back.
  if (requestedVariant !== undefined) {
    if (!model || !Array.isArray(model.variants)) return requestedVariant;
    const ids = model.variants.map((variant) => variant?.id);
    if (!ids.includes(requestedVariant)) {
      const available =
        ids.filter((id): id is string => !!id).join(", ") || "none";
      throw new Error(
        `Effort "${requestedVariant}" is not a variant of ${config.provider}/${config.model} (available: ${available}).`,
      );
    }
    return requestedVariant;
  }
  if (config.variant === undefined) return undefined;
  if (!model || !Array.isArray(model.variants)) return config.variant;
  const ids = model.variants.map((variant) => variant?.id);
  return ids.includes(config.variant) ? config.variant : undefined;
}

// Effort levels the gate may choose: plugin-allowed candidates intersected
// with the model's live variants. Unknown discovery yields no candidates,
// which keeps the configured effort and omits automatic effort selection.
function resolveSupportedEfforts(
  model: CatalogModelRef | null | undefined,
  config: AdvisorConfig,
): string[] {
  const allowed =
    config.agentEffort && config.agentEffort.length > 0
      ? config.agentEffort
      : null;
  if (!allowed || !model || !Array.isArray(model.variants)) return [];
  const variants = new Set(
    model.variants
      .map((variant) => variant?.id)
      .filter((id): id is string => !!id),
  );
  return allowed.filter((effort) => variants.has(effort));
}

function hasAdvisorConnection(connection: unknown): boolean {
  if (connection === null || connection === undefined) return false;
  if (typeof connection === "object" && !Array.isArray(connection)) {
    const record = connection as Record<string, unknown>;
    if (record.active === false || record.available === false) return false;
    if (record.status === "disconnected" || record.status === "expired") {
      return false;
    }
  }
  return true;
}

// Discovery namespaces: the documented V2 `model`/`provider` domains win,
// the legacy `catalog` namespace stays for older servers and fixtures.
// Calls stay in method form so any receiver-bound implementation keeps
// working.
function discoveryModelApi(
  runtime: V2PluginContext,
): { list: Function } | null {
  if (runtime.model && typeof runtime.model.list === "function") {
    return runtime.model as { list: Function };
  }
  if (
    runtime.catalog?.model &&
    typeof runtime.catalog.model.list === "function"
  ) {
    return runtime.catalog.model as { list: Function };
  }
  return null;
}

function discoveryProviderApi(
  runtime: V2PluginContext,
): { get: Function } | null {
  if (runtime.provider && typeof runtime.provider.get === "function") {
    return runtime.provider as { get: Function };
  }
  if (
    runtime.catalog?.provider &&
    typeof runtime.catalog.provider.get === "function"
  ) {
    return runtime.catalog.provider as { get: Function };
  }
  return null;
}

// Shared by support checks and the effort gate; null means discovery is
// unavailable or the configured model was not found.
async function findAdvisorCatalogModel(
  runtime: V2PluginContext,
  config: AdvisorConfig,
): Promise<CatalogModelRef | null> {
  const api = discoveryModelApi(runtime);
  if (!api) return null;
  try {
    const models = unwrapData(
      (await api.list()) as CatalogModelRef[] | { data: CatalogModelRef[] },
    );
    return findAdvisorModel(models, config);
  } catch {
    return null;
  }
}

type AdvisorSupport =
  | { supported: true; variant: string | undefined }
  | { supported: false; reason: string };

async function checkAdvisorSupport(
  runtime: V2PluginContext,
  config: AdvisorConfig = DEFAULT_ADVISOR_CONFIG,
  requestedVariant?: string,
): Promise<AdvisorSupport> {
  const providerApi = discoveryProviderApi(runtime);
  if (providerApi) {
    let provider: { activation?: string } | null = null;
    try {
      provider = unwrapData(
        (await providerApi.get({
          providerID: config.provider,
        })) as { activation?: string } | { data: { activation?: string } },
      );
    } catch (err) {
      return {
        supported: false,
        reason: `Provider ${config.provider} unavailable in OpenCode: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!isProviderUsable(provider)) {
      return {
        supported: false,
        reason: `Advisor provider is disabled or unavailable in OpenCode (provider: ${config.provider}).`,
      };
    }
  }

  let variant: string | undefined = requestedVariant ?? config.variant;
  const modelApi = discoveryModelApi(runtime);
  if (modelApi) {
    let models: CatalogModelRef[] | null = null;
    try {
      models = unwrapData(
        (await modelApi.list()) as
          CatalogModelRef[] | { data: CatalogModelRef[] },
      );
    } catch (err) {
      return {
        supported: false,
        reason: `Could not list OpenCode models: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const model = findAdvisorModel(models, config);
    if (!model) {
      return {
        supported: false,
        reason: `Model unavailable: ${config.provider}/${config.model}`,
      };
    }
    try {
      variant = resolveAdvisorVariant(model, config, requestedVariant);
    } catch (err) {
      return {
        supported: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (typeof runtime.integration?.connection?.active === "function") {
    let connection: unknown = null;
    try {
      connection = await runtime.integration.connection.active(config.provider);
    } catch (err) {
      return {
        supported: false,
        reason: `Could not check the ${config.provider} connection in OpenCode: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!hasAdvisorConnection(connection)) {
      return {
        supported: false,
        reason: `No ${config.provider} connection configured in OpenCode (sign in or connect an API key first).`,
      };
    }
  }

  return { supported: true, variant };
}

let cachedAdvisorSessionId: string | null = null;
// Last variant pinned by this process (tri-state: unknown until a session
// is pinned or reports its variant).
let cachedAdvisorVariant: string | undefined;
let cachedAdvisorVariantKnown = false;
let advisorQueue: Promise<unknown> = Promise.resolve();
// Sessions this process already denied tools on.
const advisorPermissionsApplied = new Set<string>();

function resetAdvisorSessionCache(): void {
  cachedAdvisorSessionId = null;
  cachedAdvisorVariant = undefined;
  cachedAdvisorVariantKnown = false;
  advisorPermissionsApplied.clear();
}

function enqueueAdvisor<T>(task: () => Promise<T>): Promise<T> {
  const next = advisorQueue.then(task, task);
  advisorQueue = next.catch(() => {});
  return next;
}

function readSessionId(value: unknown): string | null {
  const session = unwrapData(
    value as { id?: string } | { data: { id?: string } },
  );
  return typeof session?.id === "string" ? session.id : null;
}

function readSessionList(value: unknown): Array<Record<string, unknown>> {
  const list = unwrapData(value as unknown[] | { data: unknown[] });
  return Array.isArray(list)
    ? list.filter(
        (entry): entry is Record<string, unknown> =>
          !!entry && typeof entry === "object",
      )
    : [];
}

async function readStoredAdvisorSessionId(
  runtime: V2PluginContext,
): Promise<string | null> {
  if (typeof runtime.storage?.get !== "function") return null;
  try {
    const stored = await runtime.storage.get(ADVISOR_STORAGE_KEY);
    return typeof stored === "string" && stored.startsWith("ses")
      ? stored
      : null;
  } catch {
    return null;
  }
}

async function storeAdvisorSessionId(
  runtime: V2PluginContext,
  sessionId: string,
): Promise<void> {
  if (typeof runtime.storage?.set !== "function") return;
  try {
    await runtime.storage.set(ADVISOR_STORAGE_KEY, sessionId);
  } catch {}
}

async function getAdvisorSession(
  runtime: V2PluginContext,
  sessionId: string,
): Promise<Record<string, unknown> | null> {
  if (typeof runtime.session?.get !== "function") return null;
  try {
    const session = unwrapData(
      (await runtime.session.get({ sessionID: sessionId })) as
        Record<string, unknown> | { data: Record<string, unknown> },
    );
    return session && typeof session === "object" ? session : null;
  } catch {
    return null;
  }
}

function advisorSessionNeedsModel(
  session: Record<string, unknown> | null,
  variant: string | undefined,
  allowCacheFallback: boolean,
  config: AdvisorConfig = DEFAULT_ADVISOR_CONFIG,
): boolean {
  if (!session) return true;
  const model = session.model as
    | {
        providerID?: string;
        id?: string;
        modelID?: string;
        variant?: string;
      }
    | undefined;
  if (!model || typeof model !== "object") return true;
  const provider = String(model.providerID || "").toLowerCase();
  const id = String(model.id || model.modelID || "").toLowerCase();
  if (
    provider !== config.provider.toLowerCase() ||
    id !== config.model.toLowerCase()
  ) {
    return true;
  }
  // Re-pin when the requested effort differs from the session's variant. The
  // session payload may not report a variant; then fall back to the last
  // pinned value — but only for the session it was pinned on.
  if (typeof model.variant === "string" && model.variant) {
    return model.variant !== variant;
  }
  if (allowCacheFallback && cachedAdvisorVariantKnown) {
    return cachedAdvisorVariant !== variant;
  }
  return false;
}

// Records the variant a reused session reports so later requests for a
// different effort re-pin even when a future payload omits it.
function syncCachedAdvisorVariant(
  session: Record<string, unknown> | null,
): void {
  const model = (session as { model?: { variant?: unknown } } | null)?.model;
  if (
    model &&
    typeof model === "object" &&
    typeof model.variant === "string" &&
    model.variant
  ) {
    cachedAdvisorVariant = model.variant;
    cachedAdvisorVariantKnown = true;
  }
}

async function switchAdvisorSessionModel(
  runtime: V2PluginContext,
  sessionId: string,
  variant: string | undefined,
  config: AdvisorConfig = DEFAULT_ADVISOR_CONFIG,
): Promise<void> {
  if (typeof runtime.session?.switchModel !== "function") {
    throw new Error(
      "OpenCode runtime cannot switch the advisor session model (session.switchModel unavailable).",
    );
  }
  const model: { providerID: string; id: string; variant?: string } = {
    providerID: config.provider,
    id: config.model,
  };
  if (variant) model.variant = variant;
  await runtime.session.switchModel({ sessionID: sessionId, model });
}

// The shared advisor session lives in a directory the plugin owns. A session
// created without a location inherits the caller's directory, and every
// generation fails once that directory is gone (a removed worktree broke all
// consultations until the session was moved).
function prepareAdvisorSessionDirectory(runtime: V2PluginContext): string {
  const directory =
    runtime.__advisorTest?.sessionDirectory ??
    join(defaultAdvisorDataDir(), "session");
  try {
    mkdirSync(directory, { recursive: true });
  } catch (err) {
    throw new Error(
      `Could not prepare the advisor session directory ${directory}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return directory;
}

function sessionLocationDirectory(
  session: Record<string, unknown>,
): string | null {
  const location = session.location as { directory?: unknown } | undefined;
  if (
    location &&
    typeof location === "object" &&
    typeof location.directory === "string" &&
    location.directory
  ) {
    return location.directory;
  }
  return typeof session.directory === "string" && session.directory
    ? session.directory
    : null;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isMissingDirectoryError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /directory not found|directorynotfound|location not found/i.test(
    message,
  );
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// Returns the session ready for generation, or null when it cannot be used.
// Only a session in the plugin-owned directory is reused as is. One whose
// directory is gone is moved there (the server applies that immediately);
// one in another live project is replaced instead, because moving it would
// queue the move and wake that session. Payloads without a location are
// trusted. `repair` is off for sessions found only by title: those may be
// someone else's, so they are adopted only when already in the plugin
// directory and never moved.
async function usableAdvisorSession(
  runtime: V2PluginContext,
  sessionId: string,
  session: Record<string, unknown>,
  repair = true,
): Promise<Record<string, unknown> | null> {
  const directory = sessionLocationDirectory(session);
  if (!directory) return session;
  const target = prepareAdvisorSessionDirectory(runtime);
  if (canonicalPath(directory) === canonicalPath(target)) return session;
  if (!repair || isDirectory(directory)) return null;
  if (typeof runtime.session?.move !== "function") return null;
  try {
    await runtime.session.move({ sessionID: sessionId, directory: target });
  } catch (err) {
    console.log(
      `[advisor] could not move session ${sessionId} out of missing ${directory}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  const moved = await getAdvisorSession(runtime, sessionId);
  if (!moved) return null;
  const movedDirectory = sessionLocationDirectory(moved);
  if (
    movedDirectory &&
    canonicalPath(movedDirectory) !== canonicalPath(target)
  ) {
    return null;
  }
  console.log(
    `[advisor] moved session ${sessionId} from missing ${directory} to ${target}`,
  );
  return moved;
}

// Consultations are text-only. Generation returns only text, so a tool call
// came back as an empty response. Denying every tool also drops the tool
// definitions (about 37k tokens) from each request.
const ADVISOR_SESSION_PERMISSIONS = [
  { action: "*", resource: "*", effect: "deny" },
];

function hasAdvisorPermissions(session: Record<string, unknown>): boolean {
  const rules = session.permissions;
  if (!Array.isArray(rules) || rules.length !== 1) return false;
  const rule = rules[0] as Record<string, unknown> | null;
  return (
    !!rule &&
    rule.action === "*" &&
    rule.resource === "*" &&
    rule.effect === "deny"
  );
}

async function ensureAdvisorPermissions(
  runtime: V2PluginContext,
  sessionId: string,
  session: Record<string, unknown>,
): Promise<void> {
  if (hasAdvisorPermissions(session)) return;
  // A runtime whose payload never reports permissions would otherwise get
  // the same update on every consultation.
  if (advisorPermissionsApplied.has(sessionId)) return;
  if (typeof runtime.session?.update !== "function") return;
  try {
    await runtime.session.update({
      sessionID: sessionId,
      permissions: ADVISOR_SESSION_PERMISSIONS,
    });
    advisorPermissionsApplied.add(sessionId);
  } catch (err) {
    // The prompt also says tools are unavailable; a failed update must not
    // block the consultation.
    console.log(
      `[advisor] could not deny tools on session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function adoptAdvisorSession(
  runtime: V2PluginContext,
  sessionId: string,
  session: Record<string, unknown>,
  variant: string | undefined,
  config: AdvisorConfig,
): Promise<void> {
  await ensureAdvisorPermissions(runtime, sessionId, session);
  if (
    advisorSessionNeedsModel(
      session,
      variant,
      sessionId === cachedAdvisorSessionId,
      config,
    )
  ) {
    await switchAdvisorSessionModel(runtime, sessionId, variant, config);
    cachedAdvisorVariant = variant;
    cachedAdvisorVariantKnown = true;
  } else {
    syncCachedAdvisorVariant(session);
  }
  cachedAdvisorSessionId = sessionId;
}

async function ensureAdvisorSession(
  runtime: V2PluginContext,
  variant: string | undefined,
  config: AdvisorConfig = DEFAULT_ADVISOR_CONFIG,
): Promise<string> {
  const tried = new Set<string>();
  const candidates: Array<string | null> = [
    cachedAdvisorSessionId,
    await readStoredAdvisorSessionId(runtime),
  ];
  for (const candidate of candidates) {
    if (!candidate || tried.has(candidate)) continue;
    tried.add(candidate);
    const session = await getAdvisorSession(runtime, candidate);
    if (!session) continue;
    const usable = await usableAdvisorSession(runtime, candidate, session);
    if (!usable) continue;
    await adoptAdvisorSession(runtime, candidate, usable, variant, config);
    return candidate;
  }

  if (typeof runtime.session?.list === "function") {
    try {
      const sessions = readSessionList(await runtime.session.list());
      for (const existing of sessions) {
        if (
          existing.title !== ADVISOR_SESSION_TITLE &&
          existing.title !== LEGACY_ADVISOR_SESSION_TITLE
        ) {
          continue;
        }
        const existingId = typeof existing.id === "string" ? existing.id : null;
        if (!existingId || tried.has(existingId)) continue;
        tried.add(existingId);
        const usable = await usableAdvisorSession(
          runtime,
          existingId,
          existing,
          false,
        );
        if (!usable) continue;
        await adoptAdvisorSession(runtime, existingId, usable, variant, config);
        await storeAdvisorSessionId(runtime, existingId);
        return existingId;
      }
    } catch {}
  }

  if (typeof runtime.session?.create !== "function") {
    throw new Error(
      "OpenCode runtime cannot create the advisor session (session.create unavailable).",
    );
  }
  const created = await runtime.session.create({
    title: ADVISOR_SESSION_TITLE,
    location: { directory: prepareAdvisorSessionDirectory(runtime) },
    permissions: ADVISOR_SESSION_PERMISSIONS,
  });
  const sessionId = readSessionId(created);
  if (!sessionId) {
    throw new Error("OpenCode did not return an advisor session id.");
  }
  await switchAdvisorSessionModel(runtime, sessionId, variant, config);
  cachedAdvisorSessionId = sessionId;
  cachedAdvisorVariant = variant;
  cachedAdvisorVariantKnown = true;
  await storeAdvisorSessionId(runtime, sessionId);
  return sessionId;
}

async function callAdvisor(opts: {
  runtime: V2PluginContext | null | undefined;
  systemPrompt: string;
  transcript: string;
  question: string | undefined;
  priorNote: string | null;
  effort?: string;
  signal?: AbortSignal;
  config?: AdvisorConfig;
}): Promise<{
  text: string;
  inputTokens: null;
  outputTokens: null;
  variant: string | undefined;
  provider: string;
}> {
  const runtime = opts.runtime;
  const config = opts.config ?? DEFAULT_ADVISOR_CONFIG;
  if (typeof runtime?.session?.generate !== "function") {
    throw new Error(
      "advisor requires the OpenCode V2 plugin runtime (session.generate unavailable).",
    );
  }

  // Anthropic first, opencode on retry: when the configured Anthropic
  // advisor is unavailable (provider off, model missing, no connection), one
  // attempt through the opencode gateway keeps consultations working. A
  // failed fallback reports both reasons with the primary first, so error
  // classification still matches the configured route. Gate evidence was
  // built from the primary config; the anthropic/ and opencode/ bindings
  // point at the same Artificial Analysis records, so the scores still apply.
  let activeConfig = config;
  let support = await checkAdvisorSupport(runtime, config, opts.effort);
  if (
    !support.supported &&
    config.provider.toLowerCase() === ADVISOR_PROVIDER
  ) {
    const primaryReason = support.reason;
    const fallbackConfig = { ...config, provider: ADVISOR_FALLBACK_PROVIDER };
    let fallback: AdvisorSupport;
    try {
      fallback = await checkAdvisorSupport(
        runtime,
        fallbackConfig,
        opts.effort,
      );
    } catch (err) {
      fallback = {
        supported: false,
        reason: `fallback check failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (fallback.supported) {
      console.log(
        `[advisor] anthropic route unavailable (${primaryReason}); using ${fallbackConfig.provider}/${fallbackConfig.model}`,
      );
      activeConfig = fallbackConfig;
      support = fallback;
    } else {
      console.log(
        `[advisor] anthropic route unavailable (${primaryReason}); fallback ${fallbackConfig.provider} also failed (${fallback.reason})`,
      );
      const combined: AdvisorSupport = {
        supported: false,
        reason: `${primaryReason} (fallback ${fallbackConfig.provider}: ${fallback.reason})`,
      };
      support = combined;
    }
  }
  if (!support.supported) {
    throw new Error(support.reason);
  }

  const prompt = buildAdvisorPrompt(
    opts.systemPrompt,
    opts.transcript,
    opts.question,
    opts.priorNote,
  );
  const generate = runtime.session.generate.bind(runtime.session);
  // The timeout wraps only the generation, not the time spent waiting in the
  // queue behind other advisor calls — otherwise a backlog guarantees timeouts.
  // Failures past this point carry the serving route so error rows name it.
  let text: string;
  try {
    text = await enqueueAdvisor(() =>
      withTimeout(
        (async () => {
          let sessionId = await ensureAdvisorSession(
            runtime,
            support.variant,
            activeConfig,
          );
          const startedAt = Date.now();
          const run = async () => {
            const request = { sessionID: sessionId, prompt };
            const result = opts.signal
              ? await generate(request, { signal: opts.signal })
              : await generate(request);
            return extractGeneratedText(result);
          };
          let output: string | null;
          try {
            output = await run();
          } catch (err) {
            // The session's directory can vanish between the location check
            // and the generation; repair the session and try once more.
            if (opts.signal?.aborted || !isMissingDirectoryError(err))
              throw err;
            console.log(
              `[advisor] session=${sessionId} directory missing during generation; repairing and retrying once`,
            );
            sessionId = await ensureAdvisorSession(
              runtime,
              support.variant,
              activeConfig,
            );
            output = await run();
          }
          // A generation can come back without text (transient provider
          // behavior, e.g. a reasoning-only response with adaptive thinking).
          // Retry once while most of the timeout budget remains; never retry
          // after a caller cancellation.
          if (!output?.trim() && !opts.signal?.aborted) {
            const elapsed = Date.now() - startedAt;
            if (elapsed < activeConfig.timeoutMs / 2) {
              console.log(
                `[advisor] empty generation; retrying once (session=${sessionId} elapsedMs=${elapsed})`,
              );
              output = await run();
            }
          }
          if (!output?.trim()) {
            throw new Error("Advisor returned an empty response.");
          }
          return output;
        })(),
        activeConfig.timeoutMs,
        "Advisor generation",
      ),
    );
  } catch (err) {
    throw withAdvisorProvider(err, activeConfig.provider);
  }

  const modelLabel = support.variant
    ? `${activeConfig.provider}/${activeConfig.model} (effort=${support.variant})`
    : `${activeConfig.provider}/${activeConfig.model}`;
  return {
    text: `${text}\n\n---\n_advisor via OpenCode: ${modelLabel} (token usage unavailable via session generation)_`,
    inputTokens: null,
    outputTokens: null,
    variant: support.variant,
    provider: activeConfig.provider,
  };
}

// Benchmark stores live for the process, keyed by resolved user paths (and
// test seed overrides), so every consultation observes CLI refreshes
// without re-reading unchanged files. Tests reset between cases.
const benchmarkStores = new Map<string, BenchmarkStore>();

function resetBenchmarkStores(): void {
  benchmarkStores.clear();
}

function benchmarkStoreKey(
  snapshotPath: string,
  mappingsPath: string,
  matchAnyProvider: boolean,
  seedSnapshotPath?: string,
  seedMappingsPath?: string,
): string {
  return [
    snapshotPath,
    mappingsPath,
    matchAnyProvider ? "any-provider" : "strict-provider",
    seedSnapshotPath ?? "",
    seedMappingsPath ?? "",
  ].join("\n");
}

interface LoadedBenchmarkEvidence {
  view: BenchmarkView;
  evidence: { models: EvidenceModels; benchmarks: EvidenceBenchmarks };
}

// Loads one consistent benchmark view and assembles gate evidence from it.
// Any failure (bad paths, unreadable files, unexpected errors) yields null
// and the consultation proceeds without benchmark enrichment.
async function loadBenchmarkEvidence(
  runtime: V2PluginContext | null | undefined,
  config: AdvisorConfig,
  requester: RequesterProfile,
  advisor: AdvisorProfile,
): Promise<LoadedBenchmarkEvidence | null> {
  try {
    const testOpts = runtime?.__advisorTest?.benchmarkStoreOptions;
    const paths = resolveBenchmarkPaths(
      config.benchmarks,
      testOpts?.env ?? process.env,
    );
    if ("error" in paths) return null;
    const key = benchmarkStoreKey(
      paths.snapshotPath,
      paths.mappingsPath,
      config.benchmarks.matchAnyProvider ?? false,
      testOpts?.seedSnapshotPath,
      testOpts?.seedMappingsPath,
    );
    let store = benchmarkStores.get(key);
    if (!store) {
      store = await createBenchmarkStore({
        snapshotPath: paths.snapshotPath,
        mappingsPath: paths.mappingsPath,
        seedSnapshotPath: testOpts?.seedSnapshotPath,
        seedMappingsPath: testOpts?.seedMappingsPath,
        fs: testOpts?.fs,
        maxBytes: testOpts?.maxBytes,
        matchAnyProvider: config.benchmarks.matchAnyProvider ?? false,
      });
      benchmarkStores.set(key, store);
    }
    const view = await store.view();
    return {
      view,
      evidence: buildBenchmarkEvidence({ requester, advisor, view }),
    };
  } catch {
    return null;
  }
}

function summarizeBenchmarkEvidence(
  loaded: LoadedBenchmarkEvidence | null,
  finalEffort: string | null,
): BenchmarkMetricsSummary | undefined {
  if (!loaded) return undefined;
  const { view, evidence } = loaded;
  const { requester, advisor } = evidence.models;
  const policy = advisor.policy;
  const finalMatch =
    finalEffort === null
      ? null
      : view.matcher.match({
          providerID: advisor.providerID,
          modelID: advisor.modelID,
          variant: finalEffort,
        }).status;
  return {
    source: evidence.benchmarks.source,
    contentHash: evidence.benchmarks.contentHash,
    fetchedAt: evidence.benchmarks.fetchedAt,
    hashVerified: evidence.benchmarks.hashVerified,
    requester:
      requester.providerID && requester.modelID
        ? `${requester.providerID}/${requester.modelID}${requester.variant ? `#${requester.variant}` : ""} (${requester.provenance})`
        : null,
    requesterMatch: evidence.benchmarks.requesterMatch.status,
    advisorPolicy:
      policy.kind === "pinned"
        ? `pinned:${policy.effort}`
        : policy.kind === "candidates"
          ? `candidates:${policy.candidates.join(",")}>${policy.fallback ?? "none"}`
          : `fixed:${policy.effort ?? "none"}`,
    advisorMatch: evidence.benchmarks.advisorDefaultMatch.status,
    intelligenceAdvantage: advisorIntelligenceAdvantage(evidence.benchmarks),
    minimumAdvisorAdvantage: MIN_ADVISOR_INTELLIGENCE_ADVANTAGE,
    finalEffort,
    finalMatch,
  };
}

async function runAdvisor(opts: {
  runtime: V2PluginContext | null | undefined;
  sessionId?: string;
  mode?: string;
  trigger?: string;
  question?: string;
  effort?: unknown;
  signal?: AbortSignal;
  callerAgent?: string;
  callerDirectory?: string;
  callerMessageID?: string;
  callerCallID?: string;
  config?: AdvisorConfig;
}): Promise<string> {
  const started = Date.now();
  const config = opts.config ?? DEFAULT_ADVISOR_CONFIG;
  const mode = opts.mode || "general";
  const trigger = inferTrigger(opts.mode, opts.trigger);
  const sessionId = opts.sessionId;
  const questionChars = opts.question?.length ?? 0;

  if (!sessionId) {
    await logAdvisorMetrics(opts.runtime, {
      ts: new Date().toISOString(),
      sessionId: null,
      callerModel: null,
      callerAgent: opts.callerAgent || null,
      directory: opts.callerDirectory || null,
      mode,
      trigger,
      questionChars,
      effort: null,
      outcome: "no_session",
      errorType: "no_session",
      latencyMs: Date.now() - started,
      inputTokens: null,
      outputTokens: null,
      transcriptChars: 0,
      priorConsultations: 0,
      via: "opencode-session",
    });
    throw new Error(
      "advisor requires a valid OpenCode session context (no session ID available).",
    );
  }

  let db: InstanceType<typeof Database> | null = null;
  try {
    db = openDb(opts.runtime);
    const info = getSessionInfo(db, sessionId);
    const callerModel = callerLabel(info?.model ?? null);
    const callerAgent = opts.callerAgent || info?.agent || null;
    const directory = opts.callerDirectory || info?.directory || null;

    const disabled = advisorDisabledReason(info?.model, config);
    if (disabled) {
      await logAdvisorMetrics(opts.runtime, {
        ts: new Date().toISOString(),
        sessionId,
        callerModel,
        callerAgent,
        directory,
        mode,
        trigger,
        questionChars,
        effort: null,
        outcome: disabled.outcome,
        errorType: null,
        latencyMs: Date.now() - started,
        inputTokens: null,
        outputTokens: null,
        transcriptChars: 0,
        priorConsultations: 0,
        via: "opencode-session",
      });
      console.log(
        `[advisor] session=${sessionId} mode=${mode} outcome=${disabled.outcome}`,
      );
      return disabled.message;
    }

    let transcript = buildTranscript(db, sessionId);
    if (!transcript?.trim()) {
      await logAdvisorMetrics(opts.runtime, {
        ts: new Date().toISOString(),
        sessionId,
        callerModel,
        callerAgent,
        directory,
        mode,
        trigger,
        questionChars,
        effort: null,
        outcome: "no_transcript",
        errorType: "no_transcript",
        latencyMs: Date.now() - started,
        inputTokens: null,
        outputTokens: null,
        transcriptChars: 0,
        priorConsultations: 0,
        via: "opencode-session",
      });
      throw new Error(`No transcript found for session ${sessionId}.`);
    }

    // Cap oversized transcripts, keeping the most recent tail. Large
    // transcripts drive advisor latency and can blow the generation timeout.
    if (
      config.maxTranscriptChars > 0 &&
      transcript.length > config.maxTranscriptChars
    ) {
      transcript =
        "... (older transcript trimmed to fit maxTranscriptChars) ...\n\n" +
        transcript.slice(-config.maxTranscriptChars);
    }

    // Invocation-correct requester identity for benchmark matching: the
    // model that produced this tool call, resolved after the early guards
    // so skipped calls pay for no extra reads.
    const requesterProfile = resolveRequesterProfile(db, {
      sessionId,
      messageID: opts.callerMessageID,
      callID: opts.callerCallID,
      sessionModel: info?.model ?? null,
    });

    const prior = countPriorAdvisorCalls(db, sessionId);
    const priorNote =
      prior.count > 0
        ? `Note: this session chain already has ${prior.count} recorded advisor consultation(s) (modes: ${prior.modes.join(", ") || "unknown"}). Focus on what is new since then; do not repeat settled advice unless new evidence changes it.`
        : null;

    const systemPrompt = SYSTEM_PROMPTS[mode] || SYSTEM_PROMPTS.general;
    let requestedEffort: string | undefined;
    let effectiveEffort: string | undefined;
    let gateRecord: GateRecord | undefined;
    let benchmarkLoaded: LoadedBenchmarkEvidence | null = null;
    try {
      requestedEffort = resolveRequestedEffort(config, opts.effort);

      // Resolve the advisor effort policy before either screening layer. The
      // benchmark prefilter uses the caller's pinned effort, or the configured
      // default/fallback when Jev may select an effort later.
      const typeSafeEnabled =
        config.typesafe.keyPresent && !config.typesafeSource.disabled;
      let gateDecision: GateDecision | null = null;
      let advisorProfile: AdvisorProfile | null = null;
      let supportedEfforts: string[] = [];
      const catalogModel = await findAdvisorCatalogModel(
        opts.runtime as V2PluginContext,
        config,
      );
      if (typeSafeEnabled) {
        supportedEfforts = resolveSupportedEfforts(catalogModel, config);
        advisorProfile = resolveAdvisorProfile({
          providerID: config.provider,
          modelID: config.model,
          requestedEffort,
          supportedEfforts,
          defaultEffort:
            requestedEffort ??
            resolveAdvisorVariant(catalogModel, config) ??
            null,
        });
      }

      advisorProfile ??= resolveAdvisorProfile({
        providerID: config.provider,
        modelID: config.model,
        requestedEffort,
        supportedEfforts: [],
        defaultEffort: resolveAdvisorVariant(catalogModel, config) ?? null,
      });
      opts.runtime?.__advisorTest?.profileSink?.({
        requester: requesterProfile,
        advisor: advisorProfile,
      });

      // The score rule is deterministic and applies with or without TypeSafe.
      // Missing or incomparable evidence falls through to the ordinary gate.
      benchmarkLoaded = await loadBenchmarkEvidence(
        opts.runtime,
        config,
        requesterProfile,
        advisorProfile,
      );
      if (
        // A null requester variant conflates an unset effort with an unknown
        // one. Fail open rather than auto-skipping from an ambiguous match.
        requesterProfile.variant !== null &&
        shouldSkipForBenchmarkAdvantage(
          benchmarkLoaded?.evidence.benchmarks ?? null,
        )
      ) {
        const advantage = advisorIntelligenceAdvantage(
          benchmarkLoaded!.evidence.benchmarks,
        )!;
        const latencyMs = Date.now() - started;
        await logAdvisorMetrics(opts.runtime, {
          ts: new Date().toISOString(),
          sessionId,
          callerModel,
          callerAgent,
          directory,
          mode,
          trigger,
          questionChars,
          effort: null,
          outcome: "skipped_benchmark",
          errorType: null,
          latencyMs,
          inputTokens: null,
          outputTokens: null,
          transcriptChars: transcript.length,
          priorConsultations: prior.count,
          via: "opencode-session",
          benchmarks: summarizeBenchmarkEvidence(benchmarkLoaded, null),
        });
        console.log(
          `[advisor] session=${sessionId} mode=${mode} trigger=${trigger} outcome=skipped_benchmark advantage=${advantage} latencyMs=${latencyMs}`,
        );
        return (
          `advisor consultation skipped (benchmark): the advisor's Artificial Analysis Intelligence Index advantage is ${advantage} points, below the required ${MIN_ADVISOR_INTELLIGENCE_ADVANTAGE}. ` +
          `No advisor consultation is needed for this model pairing. Do not retry unless the model, effort, or benchmark data changes.`
        );
      }

      // Optional TypeSafe preflight: one bounded request decides whether this
      // consultation is worth the expensive generation and, when the caller
      // did not pin an effort, which supported effort fits. Gate failures
      // fall back to the ordinary behavior and never fail the call.
      if (typeSafeEnabled) {
        const gateSettings = config.typesafe.settings ?? TYPESAFE_DEFAULTS;
        gateDecision = await runTypeSafeGate({
          state: buildDecisionState(db, sessionId, {
            question: opts.question ?? null,
            mode,
            trigger,
            explicitEffort: requestedEffort ?? null,
            caller: callerModel,
            directory,
            priorConsultations: prior.count,
            priorModes: prior.modes,
            priorQuestions: prior.questions,
            supportedEfforts,
            defaultEffort: requestedEffort ?? config.variant ?? null,
            maxStateBytes: gateSettings.maxStateBytes,
            models: benchmarkLoaded?.evidence.models ?? null,
            benchmarks: benchmarkLoaded?.evidence.benchmarks ?? null,
            formatMessage: formatV2Message,
          }),
          input: {
            mode,
            trigger,
            question: opts.question ?? null,
            explicitEffort: requestedEffort ?? null,
            supportedEfforts,
            defaultEffort: requestedEffort ?? config.variant ?? null,
          },
          settings: gateSettings,
          keyPresent: config.typesafe.keyPresent,
          client: opts.runtime?.__advisorTest?.gateClient,
          env: opts.runtime?.__advisorTest?.gateEnv,
          fetchImpl: opts.runtime?.__advisorTest?.gateFetch,
          signal: opts.signal,
        });
        gateRecord = gateRecordFrom(gateDecision);
      }

      if (gateDecision?.status === "skip") {
        const latencyMs = Date.now() - started;
        await logAdvisorMetrics(opts.runtime, {
          ts: new Date().toISOString(),
          sessionId,
          callerModel,
          callerAgent,
          directory,
          mode,
          trigger,
          questionChars,
          effort: null,
          outcome: "skipped_typesafe",
          errorType: null,
          latencyMs,
          inputTokens: null,
          outputTokens: null,
          transcriptChars: transcript.length,
          priorConsultations: prior.count,
          via: "opencode-session",
          gate: gateRecord,
          benchmarks: summarizeBenchmarkEvidence(benchmarkLoaded, null),
        });
        console.log(
          `[advisor] session=${sessionId} mode=${mode} trigger=${trigger} outcome=skipped_typesafe needed=${gateDecision.metrics.neededProbability ?? "n/a"} latencyMs=${latencyMs}`,
        );
        const skipNote = gateSummary(gateRecord);
        return (
          `advisor consultation skipped (typesafe): the request did not need an advisor at this point` +
          `${gateDecision.metrics.neededProbability !== null ? ` (need probability ${gateDecision.metrics.neededProbability.toFixed(2)})` : ""}. ` +
          `Ask again with a concrete unresolved question if the situation changes.` +
          (skipNote ? `\n_${skipNote}_` : "")
        );
      }

      effectiveEffort =
        gateDecision?.status === "proceed" && gateDecision.effectiveEffort
          ? gateDecision.effectiveEffort
          : requestedEffort;
      const result = await callAdvisor({
        runtime: opts.runtime,
        systemPrompt,
        transcript,
        question: opts.question,
        priorNote,
        effort: effectiveEffort,
        signal: opts.signal,
        config,
      });
      const latencyMs = Date.now() - started;
      await logAdvisorMetrics(opts.runtime, {
        ts: new Date().toISOString(),
        sessionId,
        callerModel,
        callerAgent,
        directory,
        mode,
        trigger,
        questionChars,
        effort: result.variant ?? null,
        outcome: "advisor_response",
        errorType: null,
        latencyMs,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        transcriptChars: transcript.length,
        priorConsultations: prior.count,
        via: "opencode-session",
        gate: gateRecord,
        benchmarks: summarizeBenchmarkEvidence(
          benchmarkLoaded,
          result.variant ?? effectiveEffort ?? requestedEffort ?? null,
        ),
        advisorProvider: result.provider,
      });
      console.log(
        `[advisor] session=${sessionId} mode=${mode} trigger=${trigger} outcome=advisor_response latencyMs=${latencyMs}`,
      );
      const gateNote = gateSummary(gateRecord);
      return (
        result.text +
        `\n\n_advisor consultation #${prior.count + 1} in this session chain (trigger=${trigger})_` +
        (gateNote ? `\n_${gateNote}_` : "")
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const errorType = classifyAdvisorError(message);
      const latencyMs = Date.now() - started;
      await logAdvisorMetrics(opts.runtime, {
        ts: new Date().toISOString(),
        sessionId,
        callerModel,
        callerAgent,
        directory,
        mode,
        trigger,
        questionChars,
        effort: effectiveEffort ?? requestedEffort ?? null,
        outcome: "error",
        errorType,
        latencyMs,
        inputTokens: null,
        outputTokens: null,
        transcriptChars: transcript.length,
        priorConsultations: prior.count,
        via: "opencode-session",
        gate: gateRecord,
        benchmarks: summarizeBenchmarkEvidence(
          benchmarkLoaded,
          effectiveEffort ?? requestedEffort ?? null,
        ),
        advisorProvider: errorAdvisorProvider(err),
      });
      console.log(
        `[advisor] session=${sessionId} mode=${mode} trigger=${trigger} outcome=error errorType=${errorType} latencyMs=${latencyMs}`,
      );
      throw new Error(`advisor failed (${errorType}): ${message}`);
    }
  } finally {
    db?.close();
  }
}

export async function setupOcAdvisorV2(
  ctx: V2PluginContext,
): Promise<(() => void) | void> {
  const registrations: Array<{ dispose?: () => Promise<void> | void }> = [];
  const advisorConfig = resolveAdvisorConfig(
    (ctx as { options?: Record<string, unknown> }).options,
  );

  if (typeof ctx.tool?.transform === "function") {
    const reg = await ctx.tool.transform(
      (draft: { add: (tool: unknown) => void }) => {
        draft.add({
          name: "advisor",
          description: buildToolDescription(advisorConfig),
          input: buildAdvisorInputSchema(advisorConfig),
          // Register as a direct tool, not a Code Mode tool. OpenCode 2 only
          // exposes tools with `codemode: false` to the model directly; every
          // other tool is reachable solely through `execute`, whose tool log
          // records just the nested call's input and hides the script output
          // on success — so the advisor's answer never appeared in the TUI.
          // A direct call renders as the input fields (mode, trigger,
          // question) followed by `output:` with the answer, and it also
          // avoids Code Mode's output-size truncation.
          options: { codemode: false },
          async execute(
            input: {
              mode?: string;
              trigger?: string;
              question?: string;
              effort?: string;
            },
            context: {
              sessionID?: string;
              sessionId?: string;
              agent?: string;
              directory?: string;
              abort?: AbortSignal;
              messageID?: string;
              id?: string;
            },
          ) {
            const text = await runAdvisor({
              runtime: ctx,
              sessionId: context.sessionID ?? context.sessionId,
              mode: input?.mode,
              trigger: input?.trigger,
              question: input?.question,
              effort: input?.effort,
              signal: context.abort,
              callerAgent: context.agent,
              callerDirectory: context.directory,
              callerMessageID: context.messageID,
              callerCallID: context.id,
              config: advisorConfig,
            });
            return { content: text };
          },
        });
      },
    );
    if (reg) registrations.push(reg);
  }

  if (typeof ctx.session?.hook === "function") {
    const reg = await ctx.session.hook(
      "context",
      (event: {
        model?: { providerID?: string; id?: string; modelID?: string };
        tools?: Record<string, { description: string; input: unknown }>;
        system?: Array<{ type: "text"; text: string }>;
      }) => {
        if (!event.tools) return;
        // `event.tools` lists the direct tools available to this request.
        // OpenCode drops entries a hook adds for tools it did not register,
        // so the hook can only hide the tool (advisor-model or opted-out sessions),
        // never add it. The checkpoint instruction is injected only when
        // the tool is actually available, e.g. not when a permission rule
        // removed it.
        const disabled = advisorDisabledReason(event.model, advisorConfig);
        let available = false;
        for (const key of Object.keys(event.tools)) {
          if (!isAdvisorToolName(key)) {
            continue;
          }
          if (disabled) {
            delete event.tools[key];
          } else {
            available = true;
          }
        }
        if (!available || !Array.isArray(event.system)) return;
        event.system.push({ type: "text", text: CHECKPOINT_INSTRUCTION });
      },
    );
    if (reg) registrations.push(reg);
  }

  return () => {
    for (const reg of registrations) {
      try {
        reg.dispose?.();
      } catch {}
    }
  };
}

const plugin = {
  // Plugin id intentionally unchanged by the ocAdvisor → advisor rename:
  // plugin storage (the pinned advisor session id) is scoped to it.
  id: "oc-advisor",
  setup: setupOcAdvisorV2,
};

export const OcAdvisorPluginV2 = plugin;
export default plugin;

// Named exports for unit tests (bun test). The plugin entrypoint is the
// default export above.
export {
  ADVISOR_TRIGGERS,
  CHECKPOINT_INSTRUCTION,
  DEFAULT_ADVISOR_CONFIG,
  TOOL_DESCRIPTION,
  buildAdvisorInputSchema,
  buildAdvisorPrompt,
  buildToolDescription,
  checkAdvisorSupport,
  classifyAdvisorError,
  ensureAdvisorSession,
  extractGeneratedText,
  findAdvisorModel,
  hasAdvisorConnection,
  advisorDisabledReason,
  inferTrigger,
  isAdvisorToolName,
  isAdvisorModel,
  isProviderUsable,
  parseModelRef,
  resolveAdvisorConfig,
  resolveAdvisorVariant,
  resolveRequestedEffort,
  resolveSupportedEfforts,
  resetAdvisorSessionCache,
  resetBenchmarkStores,
  unwrapData,
  withTimeout,
  formatV2Message,
  runAdvisor,
};
export type {
  AdvisorConfig,
  AdvisorOutcome,
  AdvisorTrigger,
  BenchmarkMetricsSummary,
  LoadedBenchmarkEvidence,
  V2PluginContext,
  TypeSafeOptions,
};
