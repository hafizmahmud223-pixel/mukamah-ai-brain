const ALLOWED_REALTIME_VOICES = new Set([
  "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar"
]);

export function buildRealtimeClientSecretURL(baseURL) {
  const base = new URL(String(baseURL || ""));
  if (base.protocol !== "https:" || base.hostname !== "api.openai.com"
    || base.port || base.username || base.password || base.search || base.hash
    || !(base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname).endsWith("/v1")) {
    throw new Error("Realtime Voice requires the official OpenAI HTTPS /v1 endpoint");
  }
  base.pathname = base.pathname.replace(/\/$/, "") + "/realtime/client_secrets";
  return base;
}

export function buildRealtimeClientSecretRequest({ voice, instructions } = {}) {
  const selectedVoice = typeof voice === "string" && voice.trim() ? voice.trim().toLowerCase() : "alloy";
  if (!ALLOWED_REALTIME_VOICES.has(selectedVoice)) throw new TypeError("Unsupported Realtime voice");
  const safeInstructions = typeof instructions === "string" ? instructions.trim().slice(0, 1500) : "";
  return {
    voice: selectedVoice,
    instructions: safeInstructions || "You are a helpful voice assistant. Respond naturally and clearly."
  };
}

export function extractRealtimeClientSecret(payload, nowSeconds = Math.floor(Date.now() / 1000)) {
  const value = payload?.value;
  if (typeof value !== "string" || value.length < 20 || value.length > 4096
    || !/^[A-Za-z0-9._~-]+$/.test(value)) {
    throw new Error("Realtime provider returned an invalid ephemeral client secret");
  }
  const rawExpiry = payload?.expires_at;
  const expiresAt = Number(rawExpiry);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowSeconds || expiresAt > nowSeconds + 3600) {
    throw new Error("Realtime provider returned an invalid client secret expiry");
  }
  return { value, expiresAt };
}
