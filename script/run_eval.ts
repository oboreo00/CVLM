/**
 * CVLM eval harness — retrieval recall@k (+ optional synthesis/judge).
 *
 * Usage:
 *   npm run eval                 # full: retrieve + synthesize + judge
 *   npm run eval:retrieval       # retrieval + intent only (cheap)
 *   npx tsx --env-file=.env script/run_eval.ts --gold evals/gold/core-v1.json
 *
 * Writes evals/runs/<iso>-<sha>.json and prints Δ vs previous run.
 */

import "dotenv/config";
import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import { performance } from "perf_hooks";
import { GeminiAdapter } from "../server/services/geminiAdapter";
import { withLLMRetries } from "../server/services/llmRetries";
import { AI_MODELS } from "../server/services/aiConfig";
import {
  getVectorStore,
  syncDocsFromDiskAndReloadVectorStore,
} from "../server/services/vectorStoreService";
import { filterSearchableVectorDocs } from "../server/services/prepBot";
import {
  formatLocalContext,
  buildLocalRagPrompt,
  getQuestionRelevanceScore,
} from "../server/services/queryAnalyzer";
import { classifyQueryIntent } from "../server/services/queryIntentClassifier";
import { getAnswer } from "../server/services/geminiClient";
import { runAnswerJudge } from "../server/services/queryAnswerJudge";
import {
  EVAL_DEFAULT_K,
  aggregateEvalSummary,
  buildCaseTokens,
  formatEvalDelta,
  formatEvalSummaryLine,
  rankChunksBySimilarity,
  scoreCaseRetrieval,
  tokensFromUsage,
} from "../server/services/evalHarness";
import type { EvalCaseResult, EvalGoldFile, EvalRunReport } from "../shared/evalTypes";
import type { LLMAdapter, LLMUsageMetadata } from "../server/services/llmAdapter";

function parseArgs(argv: string[]) {
  let goldPath = path.join("evals", "gold", "core-v1.json");
  let retrievalOnly = false;
  let skipSync = false;
  let limit: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--retrieval-only") retrievalOnly = true;
    else if (arg === "--skip-sync") skipSync = true;
    else if (arg === "--gold" && argv[i + 1]) goldPath = argv[++i];
    else if (arg === "--limit" && argv[i + 1]) limit = Number(argv[++i]);
  }

  return { goldPath, retrievalOnly, skipSync, limit };
}

function gitSha(): string | null {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

async function getEmbedding(
  ai: LLMAdapter,
  prompt: string,
  taskType: "RETRIEVAL_QUERY" | "RETRIEVAL_DOCUMENT" = "RETRIEVAL_QUERY",
): Promise<{ values: number[]; usage?: LLMUsageMetadata }> {
  const response = (await withLLMRetries("embedContent", () =>
    ai.models.embedContent({
      model: AI_MODELS.EMBEDDING,
      contents: [prompt],
      config: { taskType },
    }),
  )) as {
    embeddings?: { values: number[] }[];
    usageMetadata?: LLMUsageMetadata;
  };
  const values =
    response.embeddings && response.embeddings.length > 0
      ? response.embeddings[0].values
      : [];
  return { values, usage: response.usageMetadata };
}

function loadGold(goldPath: string): EvalGoldFile {
  const raw = JSON.parse(fs.readFileSync(goldPath, "utf8")) as EvalGoldFile;
  if (!raw.cases?.length) throw new Error(`No cases in ${goldPath}`);
  return {
    ...raw,
    k: raw.k || EVAL_DEFAULT_K,
  };
}

function latestPriorRun(
  runsDir: string,
  goldName: string,
  currentPath: string,
): EvalRunReport | null {
  if (!fs.existsSync(runsDir)) return null;
  const files = fs
    .readdirSync(runsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => path.join(runsDir, f))
    .filter((f) => f !== currentPath)
    .sort()
    .reverse();

  for (const file of files) {
    try {
      const report = JSON.parse(fs.readFileSync(file, "utf8")) as EvalRunReport;
      if (report.goldName === goldName) return report;
    } catch {
      /* skip corrupt */
    }
  }
  return null;
}

async function main() {
  const { goldPath, retrievalOnly, skipSync, limit } = parseArgs(process.argv.slice(2));
  const gold = loadGold(goldPath);
  const cases = limit ? gold.cases.slice(0, limit) : gold.cases;

  const ai = new GeminiAdapter({
    useVertex: process.env.USE_VERTEX_AI === "true",
    apiKey: process.env.GEMINI_API_KEY,
    projectId: process.env.GCP_PROJECT_ID,
    location: process.env.GCP_LOCATION,
  });

  if (!skipSync) {
    console.log("[eval] syncing knowledge/ + reloading vector store…");
    await syncDocsFromDiskAndReloadVectorStore(ai, async (text, taskType) => {
      const { values } = await getEmbedding(ai, text, taskType);
      return values;
    });
  } else {
    const { reloadVectorStoreFromDb } = await import(
      "../server/services/vectorStoreService"
    );
    await reloadVectorStoreFromDb();
  }

  const vectorStore = filterSearchableVectorDocs(getVectorStore(), "core");
  if (vectorStore.length === 0) {
    throw new Error(
      "No searchable core chunks in vector store. Run the app once or check knowledge/ prep.",
    );
  }
  console.log(`[eval] ${vectorStore.length} core chunks, ${cases.length} cases, k=${gold.k}`);

  const results: EvalCaseResult[] = [];

  for (const evalCase of cases) {
    const started = performance.now();
    try {
      const { values: embedding, usage: embedUsage } = await getEmbedding(
        ai,
        evalCase.question,
      );
      if (!embedding.length) {
        throw new Error("empty embedding");
      }

      const ranked = rankChunksBySimilarity(embedding, vectorStore, gold.k);
      const relevanceScore = getQuestionRelevanceScore(embedding, vectorStore, gold.k);

      let intentLabel: string | undefined;
      let intentUsage: LLMUsageMetadata | undefined;
      if (evalCase.expectedIntent) {
        const structure = await classifyQueryIntent(ai, evalCase.question);
        intentLabel = structure.intentLabel;
        intentUsage = structure.intentClassifierUsage;
      }

      let caseResult = scoreCaseRetrieval({
        evalCase,
        ranked,
        relevanceScore,
        durationMs: Math.round(performance.now() - started),
        intentLabel,
      });

      let synthesisUsage: LLMUsageMetadata | undefined;
      let judgeUsage: LLMUsageMetadata | undefined;

      if (!retrievalOnly) {
        const context = formatLocalContext(ranked);
        const prompt = buildLocalRagPrompt(context, evalCase.question);
        const { text: answer, usage } = await getAnswer(ai, prompt);
        synthesisUsage = usage;
        const { decision } = await runAnswerJudge(
          ai,
          {
            question: evalCase.question,
            localAnswer: answer,
            relevanceScore,
            contextPreview: context.slice(0, 800),
          },
          true,
        );
        judgeUsage = decision?.usage;

        caseResult = {
          ...caseResult,
          answerPreview: answer.slice(0, 240),
          judgeVerdict: decision?.verdict,
          judgeConfidence: decision?.confidence,
          judgeRationale: decision?.rationale,
          judgeOk:
            evalCase.expectedJudgeVerdict != null && decision?.verdict != null
              ? decision.verdict === evalCase.expectedJudgeVerdict
              : undefined,
          durationMs: Math.round(performance.now() - started),
        };
      }

      caseResult = {
        ...caseResult,
        tokens: buildCaseTokens({
          embedding: tokensFromUsage(embedUsage),
          intent: tokensFromUsage(intentUsage),
          synthesis: tokensFromUsage(synthesisUsage),
          judge: tokensFromUsage(judgeUsage),
        }),
      };

      results.push(caseResult);
      const mark = caseResult.recallAtK >= 1 ? "✓" : "·";
      const tok =
        caseResult.tokens != null
          ? `  tokens=${caseResult.tokens.total.total}`
          : "";
      console.log(
        `  ${mark} ${caseResult.id}  recall@${gold.k}=${caseResult.recallAtK.toFixed(2)}  rel=${caseResult.relevanceScore.toFixed(3)}` +
          (caseResult.judgeVerdict ? `  judge=${caseResult.judgeVerdict}` : "") +
          tok,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`  ✗ ${evalCase.id}: ${message}`);
      results.push({
        id: evalCase.id,
        question: evalCase.question,
        recallAtK: 0,
        hitAtK: false,
        expectedCount: evalCase.expected.length,
        matchedCount: 0,
        relevanceScore: 0,
        retrieved: [],
        missingExpectations: evalCase.expected,
        durationMs: Math.round(performance.now() - started),
        error: message,
      });
    }
  }

  const sha = gitSha();
  const createdAt = new Date().toISOString();
  const report: EvalRunReport = {
    version: 1,
    goldName: gold.name,
    goldPath,
    k: gold.k,
    createdAt,
    gitSha: sha,
    model: {
      embedding: AI_MODELS.EMBEDDING,
      synthesis: AI_MODELS.DEFAULT_ANSWERING_FALLBACKS[0],
      judge: AI_MODELS.FAST_WORKHORSE,
    },
    mode: retrievalOnly ? "retrieval_only" : "full",
    provider: process.env.USE_VERTEX_AI === "true" ? "vertex" : "ai_studio",
    location: process.env.GCP_LOCATION,
    summary: aggregateEvalSummary(results),
    cases: results,
  };

  const runsDir = path.join("evals", "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  const stamp = createdAt.replace(/[:.]/g, "-");
  const outPath = path.join(runsDir, `${stamp}-${sha ?? "nosha"}.json`);
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log("\n" + formatEvalSummaryLine(report));
  if (report.summary.tokens?.byStep) {
    const steps = report.summary.tokens.byStep;
    const stepParts = (
      ["embedding", "intent", "synthesis", "judge"] as const
    )
      .filter((k) => steps[k])
      .map((k) => `${k}=${steps[k]!.total}`);
    if (stepParts.length) {
      console.log(`tokens by step: ${stepParts.join("  ")}`);
    }
  }
  const prior = latestPriorRun(runsDir, gold.name, outPath);
  const delta = formatEvalDelta(report, prior);
  if (delta) console.log(delta);
  else console.log("(no prior run for this gold set)");
  console.log(`wrote ${outPath}`);

  const failedHard = results.some((r) => r.error);
  process.exit(failedHard ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
