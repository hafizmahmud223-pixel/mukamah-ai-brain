// Capability adapter registry for MUKAMAH AI.
// This registry describes which protocol-specific execution adapter is available.
// A successful connectivity probe does NOT imply that a capability is executable.
export const API_ADAPTERS = Object.freeze({
  "openai-compatible": Object.freeze({
    id: "openai-compatible",
    name: "OpenAI-compatible REST",
    status: "connectivity-only",
    probe: "GET /models",
    note: "Models endpoint connectivity is checked. Image Understanding execution is available through the Vision route when the selected model supports image input."
  }),
  "gemini-native": Object.freeze({
    id: "gemini-native",
    name: "Google Gemini Native",
    status: "connectivity-only",
    probe: "GET /v1beta/models",
    note: "Native Gemini Models endpoint connectivity is checked; capability execution is not enabled yet."
  }),
  "anthropic-messages": Object.freeze({
    id: "anthropic-messages",
    name: "Anthropic Messages",
    status: "connectivity-only",
    probe: "GET /v1/models",
    note: "Anthropic Models endpoint connectivity is checked; Messages execution is not enabled yet."
  }),
  "custom-rest": Object.freeze({
    id: "custom-rest",
    name: "Custom REST",
    status: "planned",
    probe: null,
    note: "Custom endpoint schema, authentication mapping and response validation are not enabled yet."
  })
});

const CATEGORY_ADAPTERS = Object.freeze({
  "image-generation": ["openai-compatible", "gemini-native", "custom-rest"],
  "image-understanding": ["openai-compatible", "gemini-native", "anthropic-messages", "custom-rest"],
  "video-generation": ["custom-rest"],
  "video-understanding": ["gemini-native", "custom-rest"],
  "web-search": ["custom-rest"],
  "web-browsing": ["custom-rest"],
  "speech-to-text": ["openai-compatible", "custom-rest"],
  "text-to-speech": ["openai-compatible", "custom-rest"],
  "realtime-voice": ["custom-rest"],
  "pdf-document": ["openai-compatible", "gemini-native", "anthropic-messages", "custom-rest"],
  "ocr": ["openai-compatible", "gemini-native", "custom-rest"],
  "translation": ["openai-compatible", "gemini-native", "anthropic-messages", "custom-rest"],
  "audio-understanding": ["openai-compatible", "gemini-native", "custom-rest"],
  "music-generation": ["custom-rest"],
  "embeddings-vector": ["openai-compatible", "custom-rest"],
  "moderation": ["openai-compatible", "custom-rest"],
  "code-execution": ["custom-rest"]
});

export function getCategoryAdapterCatalog(categoryId) {
  const ids = CATEGORY_ADAPTERS[categoryId] || [];
  return ids.map(id => {
    const adapter = { ...API_ADAPTERS[id] };
    if (categoryId === "image-understanding" && id === "openai-compatible") {
      adapter.status = "available";
      adapter.note = "Image Understanding execution is available through the Vision route when the selected model supports image input.";
    }
    if (categoryId === "image-generation" && id === "openai-compatible") {
      adapter.status = "available";
      adapter.note = "Image Generation execution is available through the image generation route when the selected model supports image output.";
    }
    return adapter;
  });
}

export function getAPIAdapterCatalog() {
  return Object.entries(CATEGORY_ADAPTERS).map(([categoryId, adapterIds]) => ({
    categoryId,
    adapters: adapterIds.map(id => {
      const adapter = { ...API_ADAPTERS[id] };
      if (id === "openai-compatible" && ["image-understanding", "image-generation"].includes(categoryId)) {
        adapter.status = "available";
        adapter.note = categoryId === "image-understanding"
          ? "Image Understanding execution is available through the Vision route when the selected model supports image input."
          : "Image Generation execution is available through the image generation route when the selected model supports image output.";
      }
      return adapter;
    })
  }));
}
