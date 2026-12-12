// Strict input and output normalization for text moderation providers.
const MAX_TEXT_LENGTH = 12000;
const MAX_BATCH_SIZE = 16;
const MAX_CATEGORY_COUNT = 128;

export function normalizeModerationInput(value) {
  const values = Array.isArray(value) ? value : [value];
  if (!values.length || values.length > MAX_BATCH_SIZE) throw new Error("Moderation batch size is invalid");
  const normalized = values.map(item => {
    if (typeof item !== "string") throw new Error("Moderation input must be text");
    const text = item.trim();
    if (!text || text.length > MAX_TEXT_LENGTH) throw new Error("Moderation text is empty or too long");
    return text;
  });
  return Array.isArray(value) ? normalized : normalized[0];
}

function normalizeBooleanMap(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid moderation " + label);
  const entries = Object.entries(value);
  if (entries.length > MAX_CATEGORY_COUNT) throw new Error("Too many moderation categories");
  const result = {};
  for (const [key, item] of entries) {
    if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(key) || typeof item !== "boolean") {
      throw new Error("Invalid moderation " + label);
    }
    result[key] = item;
  }
  return result;
}

function normalizeScoreMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid moderation scores");
  const entries = Object.entries(value);
  if (entries.length > MAX_CATEGORY_COUNT) throw new Error("Too many moderation scores");
  const result = {};
  for (const [key, score] of entries) {
    if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(key) || typeof score !== "number" ||
        !Number.isFinite(score) || score < 0 || score > 1) {
      throw new Error("Invalid moderation score");
    }
    result[key] = score;
  }
  return result;
}

export function extractModerationResult(payload, expectedCount = 1) {
  const items = payload?.results;
  if (!Array.isArray(items) || !Number.isInteger(expectedCount) ||
      expectedCount < 1 || expectedCount > MAX_BATCH_SIZE || items.length !== expectedCount) {
    throw new Error("Invalid moderation result count");
  }
  const results = items.map(item => {
    if (!item || typeof item.flagged !== "boolean") throw new Error("Invalid moderation flag");
    return {
      flagged: item.flagged,
      categories: normalizeBooleanMap(item.categories, "categories"),
      categoryScores: normalizeScoreMap(item.category_scores ?? item.categoryScores)
    };
  });
  return expectedCount === 1 ? results[0] : { results };
}
