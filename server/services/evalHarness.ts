/**
 * Deterministic eval helpers: chunk matching, recall@k, run aggregation.
 * The CLI runner lives in script/run_eval.ts.
 */

import type {
  ChunkMatcher,
  EvalCase,
  EvalCaseResult,
  EvalCaseTokens,
  EvalRunReport,
  EvalRunSummary,
  EvalTokenCounts,
  RetrievedChunkEval,
} from "@shared/evalTypes";
import type { VectorDoc } from "./vectorStoreService";
import { cosineSimilarity } from "./geminiClient";
import { stepTokensFromUsage } from "./queryTelemetry";
import type { LLMUsageMetadata } from "./llmAdapter";

export function tokensFromUsage(
  usage?: LLMUsageMetadata,
): EvalTokenCounts | undefined {
  return stepTokensFromUsage(usage);
}

function emptyTokens(): EvalTokenCounts {
  return { prompt: 0, completion: 0, total: 0 };
}

export function addTokenCounts(
  a: EvalTokenCounts | undefined,
  b: EvalTokenCounts | undefined,
): EvalTokenCounts {
  return {
    prompt: (a?.prompt ?? 0) + (b?.prompt ?? 0),
    completion: (a?.completion ?? 0) + (b?.completion ?? 0),
    total: (a?.total ?? 0) + (b?.total ?? 0),
  };
}

export function buildCaseTokens(steps: {
  embedding?: EvalTokenCounts;
  intent?: EvalTokenCounts;
  synthesis?: EvalTokenCounts;
  judge?: EvalTokenCounts;
}): EvalCaseTokens | undefined {
  const byStep: NonNullable<EvalCaseTokens["byStep"]> = {};
  if (steps.embedding) byStep.embedding = steps.embedding;
  if (steps.intent) byStep.intent = steps.intent;
  if (steps.synthesis) byStep.synthesis = steps.synthesis;
  if (steps.judge) byStep.judge = steps.judge;
  if (Object.keys(byStep).length === 0) return undefined;

  const total = Object.values(byStep).reduce(
    (acc, step) => addTokenCounts(acc, step),
    emptyTokens(),
  );
  return { total, byStep };
}

export const EVAL_DEFAULT_K = 5;

export interface RankedChunk extends VectorDoc {
  similarity: number;
}

export function chunkStableKey(doc: {
  id?: number;
  metadata?: Record<string, unknown> | null;
}): string {
  const meta = doc.metadata ?? {};
  const source = String(meta.source ?? "");
  const section = String(meta.section ?? "");
  const company = String(meta.company ?? "");
  const chunkIndex =
    typeof meta.chunkIndex === "number" ? meta.chunkIndex : meta.chunkIndex ?? "";
  return `${source}|${section}|${company}|${chunkIndex}`;
}

export function matcherMatchesChunk(
  matcher: ChunkMatcher,
  doc: { content: string; metadata?: Record<string, unknown> | null },
): boolean {
  const meta = doc.metadata ?? {};
  if (matcher.section != null) {
    if (String(meta.section ?? "").toLowerCase() !== matcher.section.toLowerCase()) {
      return false;
    }
  }
  if (matcher.company != null) {
    if (String(meta.company ?? "").toLowerCase() !== matcher.company.toLowerCase()) {
      return false;
    }
  }
  if (matcher.source != null) {
    if (String(meta.source ?? "").toLowerCase() !== matcher.source.toLowerCase()) {
      return false;
    }
  }
  if (matcher.contentIncludes != null) {
    if (!doc.content.toLowerCase().includes(matcher.contentIncludes.toLowerCase())) {
      return false;
    }
  }
  return (
    matcher.section != null ||
    matcher.company != null ||
    matcher.source != null ||
    matcher.contentIncludes != null
  );
}

/** Fraction of gold expectations matched by at least one of the top-k chunks. */
export function recallAtK(
  expected: ChunkMatcher[],
  retrieved: Array<{ content: string; metadata?: Record<string, unknown> | null }>,
): { recall: number; matchedCount: number; matchedIndexes: number[]; missing: ChunkMatcher[] } {
  if (expected.length === 0) {
    return { recall: 1, matchedCount: 0, matchedIndexes: [], missing: [] };
  }

  const matchedIndexes: number[] = [];
  const missing: ChunkMatcher[] = [];

  expected.forEach((matcher, index) => {
    const hit = retrieved.some((doc) => matcherMatchesChunk(matcher, doc));
    if (hit) matchedIndexes.push(index);
    else missing.push(matcher);
  });

  return {
    recall: matchedIndexes.length / expected.length,
    matchedCount: matchedIndexes.length,
    matchedIndexes,
    missing,
  };
}

export function rankChunksBySimilarity(
  embedding: number[],
  documents: VectorDoc[],
  topK: number = EVAL_DEFAULT_K,
): RankedChunk[] {
  return documents
    .map((doc) => ({
      ...doc,
      similarity: doc.embedding.length ? cosineSimilarity(embedding, doc.embedding) : 0,
    }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, topK);
}

export function toRetrievedChunkEval(
  ranked: RankedChunk[],
  expected: ChunkMatcher[],
): RetrievedChunkEval[] {
  return ranked.map((doc) => {
    const meta = (doc.metadata ?? {}) as Record<string, unknown>;
    const matchedExpectationIndexes = expected
      .map((matcher, index) => (matcherMatchesChunk(matcher, doc) ? index : -1))
      .filter((index) => index >= 0);

    return {
      id: doc.id,
      score: Number(doc.similarity.toFixed(4)),
      section: meta.section != null ? String(meta.section) : undefined,
      company: meta.company != null ? String(meta.company) : undefined,
      source: meta.source != null ? String(meta.source) : undefined,
      chunkIndex: typeof meta.chunkIndex === "number" ? meta.chunkIndex : undefined,
      key: chunkStableKey(doc),
      contentPreview: doc.content.slice(0, 120),
      matchedExpectationIndexes,
    };
  });
}

export function scoreCaseRetrieval(params: {
  evalCase: EvalCase;
  ranked: RankedChunk[];
  relevanceScore: number;
  durationMs: number;
  intentLabel?: string;
}): EvalCaseResult {
  const { evalCase, ranked, relevanceScore, durationMs, intentLabel } = params;
  const { recall, matchedCount, missing } = recallAtK(evalCase.expected, ranked);
  const intentOk =
    evalCase.expectedIntent != null && intentLabel != null
      ? evalCase.expectedIntent === intentLabel
      : undefined;

  return {
    id: evalCase.id,
    question: evalCase.question,
    recallAtK: Number(recall.toFixed(4)),
    hitAtK: matchedCount > 0 || evalCase.expected.length === 0,
    expectedCount: evalCase.expected.length,
    matchedCount,
    relevanceScore: Number(relevanceScore.toFixed(4)),
    retrieved: toRetrievedChunkEval(ranked, evalCase.expected),
    missingExpectations: missing,
    intentLabel,
    intentOk,
    durationMs,
  };
}

export function aggregateEvalSummary(cases: EvalCaseResult[]): EvalRunSummary {
  const n = cases.length || 1;
  const meanRecallAtK =
    cases.reduce((sum, c) => sum + c.recallAtK, 0) / n;
  const hitRateAtK = cases.filter((c) => c.hitAtK).length / n;
  const meanRelevanceScore =
    cases.reduce((sum, c) => sum + c.relevanceScore, 0) / n;

  const withJudge = cases.filter((c) => c.judgeOk !== undefined);
  const judgePassRate =
    withJudge.length > 0
      ? withJudge.filter((c) => c.judgeOk).length / withJudge.length
      : undefined;

  const withIntent = cases.filter((c) => c.intentOk !== undefined);
  const intentPassRate =
    withIntent.length > 0
      ? withIntent.filter((c) => c.intentOk).length / withIntent.length
      : undefined;

  const verdictCounts: Record<string, number> = {};
  for (const c of cases) {
    if (!c.judgeVerdict) continue;
    verdictCounts[c.judgeVerdict] = (verdictCounts[c.judgeVerdict] ?? 0) + 1;
  }

  let tokensTotal = emptyTokens();
  const tokensByStep: NonNullable<
    NonNullable<EvalRunSummary["tokens"]>["byStep"]
  > = {};
  let anyTokens = false;
  for (const c of cases) {
    if (!c.tokens) continue;
    anyTokens = true;
    tokensTotal = addTokenCounts(tokensTotal, c.tokens.total);
    const steps = c.tokens.byStep ?? {};
    for (const key of ["embedding", "intent", "synthesis", "judge"] as const) {
      if (!steps[key]) continue;
      tokensByStep[key] = addTokenCounts(tokensByStep[key], steps[key]);
    }
  }

  return {
    caseCount: cases.length,
    meanRecallAtK: Number(meanRecallAtK.toFixed(4)),
    hitRateAtK: Number(hitRateAtK.toFixed(4)),
    meanRelevanceScore: Number(meanRelevanceScore.toFixed(4)),
    judgePassRate:
      judgePassRate !== undefined ? Number(judgePassRate.toFixed(4)) : undefined,
    intentPassRate:
      intentPassRate !== undefined ? Number(intentPassRate.toFixed(4)) : undefined,
    verdictCounts:
      Object.keys(verdictCounts).length > 0 ? verdictCounts : undefined,
    tokens: anyTokens
      ? {
          total: tokensTotal,
          byStep:
            Object.keys(tokensByStep).length > 0 ? tokensByStep : undefined,
        }
      : undefined,
  };
}

export function formatEvalSummaryLine(report: EvalRunReport): string {
  const s = report.summary;
  const parts = [
    `${report.goldName}`,
    `n=${s.caseCount}`,
    `recall@${report.k}=${s.meanRecallAtK.toFixed(3)}`,
    `hit@${report.k}=${s.hitRateAtK.toFixed(3)}`,
    `rel=${s.meanRelevanceScore.toFixed(3)}`,
  ];
  if (s.judgePassRate !== undefined) {
    parts.push(`judgePass=${s.judgePassRate.toFixed(3)}`);
  }
  if (s.intentPassRate !== undefined) {
    parts.push(`intentPass=${s.intentPassRate.toFixed(3)}`);
  }
  if (s.tokens) {
    parts.push(`tokens=${s.tokens.total.total}`);
    parts.push(
      `prompt=${s.tokens.total.prompt}`,
      `completion=${s.tokens.total.completion}`,
    );
  }
  return parts.join("  ");
}

/** Delta line vs a prior run (same gold + k preferred). */
export function formatEvalDelta(
  current: EvalRunReport,
  previous: EvalRunReport | null,
): string | null {
  if (!previous) return null;
  const dRecall = current.summary.meanRecallAtK - previous.summary.meanRecallAtK;
  const dHit = current.summary.hitRateAtK - previous.summary.hitRateAtK;
  const parts = [
    `vs ${previous.createdAt.slice(0, 19)} (${previous.gitSha ?? "no-sha"})`,
    `Δrecall@${current.k}=${signed(dRecall)}`,
    `Δhit=${signed(dHit)}`,
  ];
  if (
    current.summary.judgePassRate !== undefined &&
    previous.summary.judgePassRate !== undefined
  ) {
    parts.push(
      `ΔjudgePass=${signed(
        current.summary.judgePassRate - previous.summary.judgePassRate,
      )}`,
    );
  }
  if (current.summary.tokens && previous.summary.tokens) {
    const dTok =
      current.summary.tokens.total.total - previous.summary.tokens.total.total;
    parts.push(`Δtokens=${dTok > 0 ? `+${dTok}` : String(dTok)}`);
  }
  return parts.join("  ");
}

function signed(n: number): string {
  const v = n.toFixed(3);
  return n > 0 ? `+${v}` : v;
}
