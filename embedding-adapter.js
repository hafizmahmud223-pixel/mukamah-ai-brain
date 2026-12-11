const MAX_INPUT_CHARS = 12000;
const MAX_BATCH_ITEMS = 16;
const MAX_ITEM_CHARS = 6000;
const MAX_DIMENSIONS = 20000;

export function normalizeEmbeddingInput(value) {
  if (typeof value === "string") {
    const text = value.replace(/\u0000/g, "").trim();
    return text && text.length <= MAX_INPUT_CHARS ? text : "";
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BATCH_ITEMS) return "";
  const items = [];
  let total = 0;
  for (const item of value) {
    if (typeof item !== "string") return "";
    const text = item.replace(/\u0000/g, "").trim();
    if (!text || text.length > MAX_ITEM_CHARS) return "";
    total += text.length;
    if (total > MAX_INPUT_CHARS) return "";
    items.push(text);
  }
  return items;
}

export function extractEmbeddingResult(payload, expectedCount = 1) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.data) ||
      !Number.isSafeInteger(expectedCount) || expectedCount < 1 || expectedCount > MAX_BATCH_ITEMS ||
      payload.data.length !== expectedCount) throw new Error("Embedding provider returned an invalid result");
  const ordered = payload.data.slice().sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0));
  const vectors = ordered.map(item => item?.embedding);
  if (vectors.some(vector => !Array.isArray(vector) || !vector.length || vector.length > MAX_DIMENSIONS ||
      vector.some(value => typeof value !== "number" || !Number.isFinite(value)))) {
    throw new Error("Embedding provider returned an invalid vector");
  }
  const dimensions = vectors[0].length;
  if (vectors.some(vector => vector.length !== dimensions)) throw new Error("Embedding dimensions do not match");
  const model = typeof payload.model === "string" ? payload.model.slice(0,100) : "";
  return vectors.length === 1
    ? { embedding: vectors[0], dimensions, model }
    : { embeddings: vectors, dimensions, count: vectors.length, model };
}
