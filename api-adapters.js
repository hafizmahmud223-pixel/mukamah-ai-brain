// Capability adapter registry for MUKAMAH AI.
// This registry describes which protocol-specific execution adapter is available.
// A successful connectivity probe does NOT imply that a capability is executable.
export const API_ADAPTERS = Object.freeze({
  "openai-compatible": Object.freeze({
    id: "openai-compatible",
    name: "OpenAI-compatible REST",
    status: "connectivity-only",
    probe: "GET /models",
    note: "Models endpoint connectivity is checked. Capability-specific execution is implemented for supported categories; model features must match the selected capability."
  }),
  "gemini-native": Object.freeze({
    id: "gemini-native",
    name: "Google Gemini Native",
    status: "connectivity-only",
    probe: "GET /v1beta/models",
    note: "Native Gemini Models endpoint connectivity is checked. Capability-specific execution is implemented for supported categories; model and tool support are required."
  }),
  "anthropic-messages": Object.freeze({
    id: "anthropic-messages",
    name: "Anthropic Messages",
    status: "connectivity-only",
    probe: "GET /v1/models",
    note: "Anthropic Models endpoint connectivity is checked. Messages execution is implemented for Image Understanding, PDF Document and Translation categories."
  }),
  "vertex-ai-service-account": Object.freeze({
    id: "vertex-ai-service-account",
    name: "Google Vertex AI Service Account",
    status: "connectivity-only",
    probe: "Google OAuth service-account token exchange",
    note: "Paste service-account JSON in the API key field; supports Veo long-running video generation and Lyria music generation."
  }),
  "piston-sandbox": Object.freeze({
    id: "piston-sandbox",
    name: "Piston Isolated Code Sandbox",
    status: "connectivity-only",
    probe: "GET /runtimes",
    note: "Runs source code in isolated execution containers; configure an authorized Piston endpoint and token."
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
  "image-generation": ["openai-compatible", "custom-rest"],
  "image-understanding": ["openai-compatible", "gemini-native", "anthropic-messages", "custom-rest"],
  "video-generation": ["vertex-ai-service-account", "custom-rest"],
  "video-understanding": ["gemini-native", "custom-rest"],
  "web-search": ["gemini-native", "custom-rest"],
  "web-browsing": ["gemini-native", "custom-rest"],
  "speech-to-text": ["openai-compatible", "custom-rest"],
  "text-to-speech": ["openai-compatible", "custom-rest"],
  "realtime-voice": ["openai-compatible", "custom-rest"],
  "pdf-document": ["gemini-native", "anthropic-messages", "custom-rest"],
  "ocr": ["openai-compatible", "gemini-native", "custom-rest"],
  "translation": ["openai-compatible", "gemini-native", "anthropic-messages", "custom-rest"],
  "audio-understanding": ["gemini-native", "custom-rest"],
  "music-generation": ["vertex-ai-service-account", "custom-rest"],
  "embeddings-vector": ["openai-compatible", "custom-rest"],
  "moderation": ["openai-compatible", "custom-rest"],
  "code-execution": ["piston-sandbox", "custom-rest"]
});

function setCapabilityStatus(categoryId, id, adapter) {
  const openAIReady = id === "openai-compatible"
    && ["image-understanding", "image-generation", "speech-to-text", "text-to-speech", "translation", "embeddings-vector", "moderation", "ocr", "realtime-voice"].includes(categoryId);
  const geminiReady = id === "gemini-native"
    && ["image-understanding", "video-understanding", "web-search", "web-browsing", "pdf-document", "audio-understanding", "translation", "ocr"].includes(categoryId);
  const anthropicReady = id === "anthropic-messages"
    && ["image-understanding", "pdf-document", "translation"].includes(categoryId);
  const pistonReady = id === "piston-sandbox" && categoryId === "code-execution";
  const vertexReady = id === "vertex-ai-service-account"
    && (categoryId === "music-generation" || categoryId === "video-generation");
  const customRestReady = id === "custom-rest" && ["translation", "embeddings-vector", "moderation"].includes(categoryId);
  if (!openAIReady && !geminiReady && !anthropicReady && !vertexReady && !pistonReady && !customRestReady) return adapter;
  adapter.status = "available";
  const notes = {
    "image-understanding": "Image analysis endpoint available through OpenAI-compatible, Gemini native and Anthropic Messages protocols; selected model must support image input.",
    "image-generation": "Image generation endpoint available through OpenAI-compatible models that support image output.",
    "video-generation": "Veo 3.1 long-running generation uses :predictLongRunning and :fetchPredictOperation. Configure a regional Vertex /v1/projects/{project}/locations/{location}/publishers/google/models base URL and model veo-3.1-generate-001 or veo-3.1-fast-generate-001.",
    "music-generation": "Vertex AI Lyria 2 predict endpoint available; configure a regional Vertex /v1/projects/{project}/locations/{location}/publishers/google/models base URL and model lyria-002.",
    "video-understanding": "Gemini native video understanding endpoint available; selected model and file MIME type must be supported.",
    "web-search": "Gemini native grounded search endpoint available; model must support Google Search tool.",
    "web-browsing": "Gemini native URL context endpoint available; model must support URL Context tool.",
    "pdf-document": "PDF analysis endpoint available through Gemini native and Anthropic Messages protocols.",
    "audio-understanding": "Gemini native audio understanding endpoint available; selected model and audio format must be supported.",
    "speech-to-text": "Audio transcription endpoint available; selected model must support audio transcription.",
    "realtime-voice": "OpenAI Realtime ephemeral client-secret endpoint available; official Realtime model required.",
    "text-to-speech": "Speech generation endpoint available; selected model must support audio output.",
    "translation": "Translation endpoint available through OpenAI-compatible, Gemini native and Anthropic Messages protocols.",
    "embeddings-vector": "Embedding endpoint available; selected model must support embeddings.",
    "moderation": "Moderation endpoint available; selected model/provider must expose the Moderations API.",
    "code-execution": "Piston isolated execution endpoint available; an authorized Piston service and runtime are required.",
    "ocr": "OCR extraction endpoint available; selected model must support image input."
  };
  adapter.note = customRestReady
    ? "Custom REST JSON POST execution is available for this category. HTTPS hostname must be allowlisted in CUSTOM_REST_ALLOWED_HOSTS; response must match the documented JSON shape."
    : notes[categoryId];
  return adapter;
}

export function getCategoryAdapterCatalog(categoryId) {
  // Owner-created categories remain configurable through the generic REST profile.
  const ids = CATEGORY_ADAPTERS[categoryId] || ["custom-rest"];
  return ids.map(id => setCapabilityStatus(categoryId, id, { ...API_ADAPTERS[id] }));
}

export function getAPIAdapterCatalog() {
  return Object.entries(CATEGORY_ADAPTERS).map(([categoryId, adapterIds]) => ({
    categoryId,
    adapters: adapterIds.map(id => setCapabilityStatus(categoryId, id, { ...API_ADAPTERS[id] }))
  }));
}
