import fs from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { getEmbedderId } from "./embedder.js";

// Indexes built before the embedder was parametrizable were bare record arrays produced by the
// Xenova MiniLM default — treat a legacy (array) file as having this id.
const LEGACY_EMBEDDER_ID = "xenova:Xenova/all-MiniLM-L6-v2";

export interface VectorMetadata {
  id: string; // unique identifier (e.g. filePath + nodeName)
  filePath: string; // path relative to the workspace
  nodeType: string; // 'function', 'class', 'interface', 'file_chunk'
  nodeName: string; // name of the class or function
  startLine: number;
  endLine: number;
  content?: string; // original text, used for RAG retrieval
  fileHash?: string; // to avoid re-embedding unchanged nodes (future)
  dependencies?: string[]; // files imported by this node
}

export interface VectorRecord {
  vector: number[];
  metadata: VectorMetadata;
}

export interface VectorSearchResult {
  score: number;
  metadata: VectorMetadata;
}

/**
 * Native, isolated vector database.
 * Uses flat JSON files, which is very fast in Node.js (V8)
 * for repositories with fewer than 10,000 nodes (float vectors).
 */
export class VectorStore {
  private records: VectorRecord[] = [];
  private storePath: string;

  constructor(workspacePath: string) {
    // Isolation: the semantic index lives ONLY inside <workspace>/.rei/
    const reiDir = path.join(workspacePath, ".rei");
    this.storePath = path.join(reiDir, "rag-index.json");
    if (!existsSync(reiDir)) {
      import("node:fs").then((f) => f.mkdirSync(reiDir, { recursive: true }));
    }
  }

  /**
   * Loads the cached embeddings into memory.
   */
  async load(): Promise<void> {
    try {
      if (existsSync(this.storePath)) {
        const data = JSON.parse(await fs.readFile(this.storePath, "utf8"));
        let storedId: string;
        if (Array.isArray(data)) {
          // Legacy format: bare records array (pre-parametrizable embedder).
          storedId = LEGACY_EMBEDDER_ID;
          this.records = data;
        } else {
          storedId = data.embedderId ?? LEGACY_EMBEDDER_ID;
          this.records = data.records ?? [];
        }
        // The index is tied to the embedder that built it (model → vector dim/space). If the
        // active embedder changed, the cached vectors are incompatible → drop them to reindex.
        const currentId = getEmbedderId();
        if (storedId !== currentId) {
          console.warn(
            `[RAG] Embedder changed (${storedId} → ${currentId}); clearing the index to ` +
              `reindex — vector spaces don't align across models.`,
          );
          this.records = [];
        }
      }
    } catch (err) {
      console.warn(`[RAG] Error loading vector store from ${this.storePath}`);
    }
  }

  /**
   * Persists the vector store to disk atomically.
   */
  async save(): Promise<void> {
    try {
      // Writing to a temp file and then renaming it prevents corruption. Stamp the embedder id so a
      // later embedder change invalidates this index (see load()).
      const tmpPath = `${this.storePath}.tmp`;
      const payload = JSON.stringify({
        embedderId: getEmbedderId(),
        records: this.records,
      });
      await fs.writeFile(tmpPath, payload, "utf8");
      await fs.rename(tmpPath, this.storePath);
    } catch (err) {
      console.error(
        `[RAG] Error saving vector store to ${this.storePath}`,
        err,
      );
    }
  }

  /**
   * Inserts or updates the embedding for a semantic node of the workspace.
   */
  upsert(metadata: VectorMetadata, vector: number[]): void {
    const existingIndex = this.records.findIndex(
      (r) => r.metadata.id === metadata.id,
    );
    if (existingIndex >= 0) {
      this.records[existingIndex] = { vector, metadata };
    } else {
      this.records.push({ vector, metadata });
    }
  }

  /**
   * Finds the topK chunks most semantically similar to the query vector.
   */
  query(queryVector: number[], topK: number = 5): VectorSearchResult[] {
    const results = this.records.map((r) => ({
      metadata: r.metadata,
      score: this.cosineSimilarity(queryVector, r.vector),
    }));

    // Sort by descending similarity (1.0 first)
    results.sort((a, b) => b.score - a.score);

    return results.slice(0, topK);
  }

  /**
   * Fast cosine similarity (dot product over magnitudes).
   */
  private cosineSimilarity(a: number[], b: number[]): number {
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  getRecordCount(): number {
    return this.records.length;
  }

  /**
   * Returns a complete vector record by its unique id.
   */
  getById(id: string): VectorRecord | undefined {
    return this.records.find((r) => r.metadata.id === id);
  }

  /**
   * Removes every embedding associated with a specific file.
   * Used for cleanup before incremental updates.
   */
  deleteByFilePath(filePath: string): void {
    this.records = this.records.filter((r) => r.metadata.filePath !== filePath);
  }

  /**
   * Removes every record from the store, both in memory and on disk.
   */
  async clearAll(): Promise<void> {
    this.records = [];
    await this.save();
  }

  /**
   * Smart garbage collector: removes every record whose file no longer exists.
   */
  async cleanupStaleFiles(activePaths: Set<string>): Promise<void> {
    const initialCount = this.records.length;
    this.records = this.records.filter(
      (r) =>
        // Keep the record if it is a generic chunk with no path, or if its path still exists
        !r.metadata.filePath || activePaths.has(r.metadata.filePath),
    );
    const removed = initialCount - this.records.length;
    if (removed > 0) {
      await this.save();
    }
  }
}
