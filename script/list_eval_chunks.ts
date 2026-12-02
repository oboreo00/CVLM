/**
 * Print stable chunk keys for gold labeling.
 * Usage: npx tsx --env-file=.env script/list_eval_chunks.ts
 */

import "dotenv/config";
import { storage } from "../server/storage";
import { DOC_TYPES } from "../shared/resumeTypes";
import { chunkStableKey } from "../server/services/evalHarness";

async function main() {
  const docs = await storage.getDocuments();
  const chunks = docs.filter((doc) => {
    const meta = (doc.metadata ?? {}) as Record<string, unknown>;
    return meta.type === DOC_TYPES.CHUNK || (!meta.type && doc.embedding);
  });

  console.log(`Searchable-ish rows: ${chunks.length}\n`);
  for (const doc of chunks) {
    const meta = (doc.metadata ?? {}) as Record<string, unknown>;
    if (meta.type && meta.type !== DOC_TYPES.CHUNK) continue;
    if (!doc.embedding) continue;

    console.log(`id=${doc.id}  key=${chunkStableKey(doc)}`);
    console.log(
      `  section=${meta.section ?? "?"}  company=${meta.company ?? "—"}  source=${meta.source ?? "?"}`,
    );
    console.log(`  ${doc.content.slice(0, 140).replace(/\s+/g, " ")}…\n`);
  }

  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
