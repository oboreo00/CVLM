import { describe, expect, it } from "vitest";
import {
  aggregateEvalSummary,
  buildCaseTokens,
  chunkStableKey,
  matcherMatchesChunk,
  recallAtK,
  scoreCaseRetrieval,
} from "../server/services/evalHarness";
import type { EvalCaseResult } from "@shared/evalTypes";

describe("evalHarness", () => {
  const toonBoom = {
    id: 1,
    content: "Built React UIs and tuned PostgreSQL at Toon Boom.",
    embedding: [1, 0],
    metadata: {
      source: "Boris_Lai_Resume_generic.txt",
      section: "experience",
      company: "Toon Boom Animation",
      chunkIndex: 0,
    },
  };

  const southpaw = {
    id: 2,
    content: "Led Producer at Southpaw for Adidas and P&G.",
    embedding: [0, 1],
    metadata: {
      source: "Boris_Lai_Resume_generic.txt",
      section: "experience",
      company: "Southpaw Technology",
      chunkIndex: 1,
    },
  };

  it("builds a stable chunk key from metadata", () => {
    expect(chunkStableKey(toonBoom)).toBe(
      "Boris_Lai_Resume_generic.txt|experience|Toon Boom Animation|0",
    );
  });

  it("matches chunks on section/company/contentIncludes", () => {
    expect(
      matcherMatchesChunk(
        { section: "experience", company: "Toon Boom Animation" },
        toonBoom,
      ),
    ).toBe(true);
    expect(
      matcherMatchesChunk({ contentIncludes: "adidas" }, southpaw),
    ).toBe(true);
    expect(
      matcherMatchesChunk({ company: "Toon Boom Animation" }, southpaw),
    ).toBe(false);
  });

  it("computes recall@k over gold expectations", () => {
    const expected = [
      { company: "Toon Boom Animation" },
      { company: "Southpaw Technology" },
      { company: "Missing Corp" },
    ];
    const result = recallAtK(expected, [toonBoom, southpaw]);
    expect(result.matchedCount).toBe(2);
    expect(result.recall).toBeCloseTo(2 / 3);
    expect(result.missing).toEqual([{ company: "Missing Corp" }]);
  });

  it("treats empty expectations as perfect recall", () => {
    expect(recallAtK([], [toonBoom]).recall).toBe(1);
  });

  it("scores a case and aggregates summary", () => {
    const scored = scoreCaseRetrieval({
      evalCase: {
        id: "multi",
        question: "Compare roles",
        expected: [
          { company: "Toon Boom Animation" },
          { company: "Southpaw Technology" },
        ],
        expectedIntent: "multi_part",
      },
      ranked: [
        { ...toonBoom, similarity: 0.9 },
        { ...southpaw, similarity: 0.8 },
      ],
      relevanceScore: 0.85,
      durationMs: 12,
      intentLabel: "multi_part",
    });

    expect(scored.recallAtK).toBe(1);
    expect(scored.hitAtK).toBe(true);
    expect(scored.intentOk).toBe(true);
    expect(scored.retrieved[0].matchedExpectationIndexes).toEqual([0]);

    const withTokens: EvalCaseResult = {
      ...scored,
      tokens: buildCaseTokens({
        embedding: { prompt: 10, completion: 0, total: 10 },
        intent: { prompt: 20, completion: 5, total: 25 },
        synthesis: { prompt: 100, completion: 40, total: 140 },
        judge: { prompt: 30, completion: 10, total: 40 },
      }),
    };

    const summary = aggregateEvalSummary([
      withTokens,
      {
        ...scored,
        id: "miss",
        recallAtK: 0,
        hitAtK: false,
        matchedCount: 0,
        intentOk: false,
        judgeOk: true,
        judgeVerdict: "sufficient",
        tokens: buildCaseTokens({
          embedding: { prompt: 10, completion: 0, total: 10 },
        }),
      } satisfies EvalCaseResult,
    ]);

    expect(summary.caseCount).toBe(2);
    expect(summary.meanRecallAtK).toBe(0.5);
    expect(summary.hitRateAtK).toBe(0.5);
    expect(summary.intentPassRate).toBe(0.5);
    expect(summary.judgePassRate).toBe(1);
    expect(summary.tokens?.total.total).toBe(225);
    expect(summary.tokens?.byStep?.synthesis?.total).toBe(140);
  });
});
