/**
 * Eval harness types — gold cases + persisted run reports.
 * Chunk IDs are unstable across re-prep; gold uses metadata matchers instead.
 */

import type { JudgeVerdict } from "./judgeVerdict";
import type { IntentLabel } from "./queryIntent";

/** Match a retrieved chunk if every specified field agrees. */
export interface ChunkMatcher {
  section?: string;
  company?: string;
  /** Case-insensitive substring of chunk content */
  contentIncludes?: string;
  source?: string;
}

export interface EvalCase {
  id: string;
  question: string;
  /** Gold chunks that should appear in top-k (recall@k denominator). */
  expected: ChunkMatcher[];
  expectedIntent?: IntentLabel;
  /** Optional: expected shadow-judge verdict when synthesis runs. */
  expectedJudgeVerdict?: JudgeVerdict;
  notes?: string;
}

export interface EvalGoldFile {
  name: string;
  description?: string;
  k: number;
  cases: EvalCase[];
}

export interface RetrievedChunkEval {
  id: number;
  score: number;
  section?: string;
  company?: string;
  source?: string;
  chunkIndex?: number;
  /** Stable display key for traces */
  key: string;
  contentPreview: string;
  matchedExpectationIndexes: number[];
}

/** Per-step / total token counts (Gemini usageMetadata normalized). */
export interface EvalTokenCounts {
  prompt: number;
  completion: number;
  total: number;
}

export interface EvalCaseTokens {
  /** Sum across steps for this case */
  total: EvalTokenCounts;
  byStep?: {
    embedding?: EvalTokenCounts;
    intent?: EvalTokenCounts;
    synthesis?: EvalTokenCounts;
    judge?: EvalTokenCounts;
  };
}

export interface EvalCaseResult {
  id: string;
  question: string;
  recallAtK: number;
  hitAtK: boolean;
  expectedCount: number;
  matchedCount: number;
  relevanceScore: number;
  retrieved: RetrievedChunkEval[];
  missingExpectations: ChunkMatcher[];
  intentLabel?: string;
  intentOk?: boolean;
  answerPreview?: string;
  judgeVerdict?: JudgeVerdict;
  judgeConfidence?: number;
  judgeRationale?: string;
  judgeOk?: boolean;
  tokens?: EvalCaseTokens;
  durationMs: number;
  error?: string;
}

export interface EvalRunSummary {
  caseCount: number;
  meanRecallAtK: number;
  hitRateAtK: number;
  meanRelevanceScore: number;
  judgePassRate?: number;
  intentPassRate?: number;
  verdictCounts?: Record<string, number>;
  /** Aggregated tokens across all cases */
  tokens?: {
    total: EvalTokenCounts;
    byStep?: {
      embedding?: EvalTokenCounts;
      intent?: EvalTokenCounts;
      synthesis?: EvalTokenCounts;
      judge?: EvalTokenCounts;
    };
  };
}

export interface EvalRunReport {
  version: 1;
  goldName: string;
  goldPath: string;
  k: number;
  createdAt: string;
  gitSha: string | null;
  model: {
    embedding: string;
    synthesis: string;
    judge: string;
  };
  mode: "retrieval_only" | "full";
  provider: string;
  location?: string;
  summary: EvalRunSummary;
  cases: EvalCaseResult[];
}
