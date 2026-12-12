// Capability adapter registry for MUKAMAH AI.
export const API_ADAPTERS = Object.freeze({
  "openai-compatible": { id:"openai-compatible", name:"OpenAI-compatible REST", status:"connectivity-only", probe:"GET /models", note:"Models endpoint connectivity is checked; execution depends on category and model support." },
  "gemini-native": { id:"gemini-native", name:"Google Gemini Native", status:"connectivity-only", probe:"GET /v1beta/models", note:"Gemini model connectivity is checked; execution depends on category and model/tool support." },
  "anthropic-messages": { id:"anthropic-messages", name:"Anthropic Messages", status:"connectivity-only", probe:"GET /v1/models", note:"Anthropic Messages execution is implemented for selected categories." },
  "vertex-ai-service-account": { id:"vertex-ai-service-account", name:"Google Vertex AI Service Account", status:"connectivity-only", probe:"Google OAuth service-account token exchange", note:"Supports configured Veo video and Lyria music generation." },
  "piston-sandbox": { id:"piston-sandbox", name:"Piston Isolated Code Sandbox", status:"connectivity-only", probe:"GET /runtimes", note:"Runs source code in isolated execution containers." },
  "custom-rest": { id:"custom-rest", name:"Custom REST", status:"connectivity-only", probe:null, note:"Allowlisted HTTPS custom endpoints; execution schemas are supported for Translation, Embeddings and Moderation only." }
});
const CATEGORY_ADAPTERS = Object.freeze({
  "image-generation":["openai-compatible","gemini-native","custom-rest"], "image-understanding":["openai-compatible","gemini-native","anthropic-messages","custom-rest"],
  "video-generation":["vertex-ai-service-account","custom-rest"], "video-understanding":["gemini-native","custom-rest"],
  "web-search":["gemini-native","custom-rest"], "web-browsing":["gemini-native","custom-rest"],
  "speech-to-text":["openai-compatible","custom-rest"], "text-to-speech":["openai-compatible","custom-rest"],
  "realtime-voice":["openai-compatible","custom-rest"], "pdf-document":["gemini-native","anthropic-messages","custom-rest"],
  "ocr":["openai-compatible","gemini-native","custom-rest"], "translation":["openai-compatible","gemini-native","anthropic-messages","custom-rest"],
  "audio-understanding":["gemini-native","custom-rest"], "music-generation":["vertex-ai-service-account","custom-rest"],
  "embeddings-vector":["openai-compatible","custom-rest"], "moderation":["openai-compatible","custom-rest"],
  "code-execution":["piston-sandbox","custom-rest"]
});
const READY = {
  "openai-compatible":["image-understanding","image-generation","speech-to-text","text-to-speech","translation","embeddings-vector","moderation","ocr","realtime-voice"],
  "gemini-native":["image-generation","image-understanding","video-understanding","web-search","web-browsing","pdf-document","audio-understanding","translation","ocr"],
  "anthropic-messages":["image-understanding","pdf-document","translation"],
  "piston-sandbox":["code-execution"],
  "vertex-ai-service-account":["music-generation","video-generation"],
  "custom-rest":["translation","embeddings-vector","moderation"]
};
const NOTES = {
  "image-understanding":"Image analysis execution is available; selected model must support image input.",
  "image-generation":"OpenAI-compatible image generation and Gemini native image-output models are supported.",
  "video-generation":"Veo 3.1 long-running generation with per-user operation ownership, bounded output parsing and restricted Cloud Storage downloads; configure Vertex AI service-account access.",
  "music-generation":"Vertex AI Lyria music generation; configure service-account access.",
  "video-understanding":"Gemini native video understanding; selected model and MIME type must be supported.",
  "web-search":"Gemini grounded search using Google Search tool.",
  "web-browsing":"Gemini URL context browsing.",
  "pdf-document":"PDF analysis through supported Gemini and Anthropic models.",
  "audio-understanding":"Gemini native audio understanding.",
  "speech-to-text":"Audio transcription through supported speech models.",
  "realtime-voice":"OpenAI Realtime ephemeral session support.",
  "text-to-speech":"Speech generation through supported audio-output models.",
  "translation":"Translation execution available through configured providers.",
  "embeddings-vector":"Embedding generation; vector response is validated.",
  "moderation":"Moderation inputs are bounded and provider category scores are normalized and range-checked.",
  "code-execution":"Piston isolated code execution with strict bounded request and response validation; authorized runner required.",
  "ocr":"OCR extraction through supported vision models."
};
function setCapabilityStatus(categoryId,id,adapter) {
  if (READY[id]?.includes(categoryId)) {
    adapter.status="available";
    adapter.note=id==="custom-rest"
      ? "Custom REST execution is implemented for this category. Configure an allowlisted HTTPS host in CUSTOM_REST_ALLOWED_HOSTS."
      : NOTES[categoryId] || adapter.note;
  }
  return adapter;
}
export function getCategoryAdapterCatalog(categoryId) {
  // Owner-created categories can select a known protocol without requiring an
  // Android update. Availability remains category-specific: an adapter that
  // has no execution implementation is explicitly reported as connectivity-only.
  const ids = CATEGORY_ADAPTERS[categoryId] || Object.keys(API_ADAPTERS);
  return ids.map(id=>setCapabilityStatus(categoryId,id,{...API_ADAPTERS[id]}));
}
export function getAPIAdapterCatalog() {
  return Object.entries(CATEGORY_ADAPTERS).map(([categoryId,ids])=>({categoryId,adapters:ids.map(id=>setCapabilityStatus(categoryId,id,{...API_ADAPTERS[id]}))}));
}
