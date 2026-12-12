const VIDEO_SIGNATURES = Object.freeze({
  "video/mp4": ["ftyp"],
  "video/quicktime": ["ftyp"],
  "video/webm": ["webm"]
});

export function parseVideoUnderstandingData(value, maxBytes = 1024 * 1024) {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes * 4 / 3) + 80) return null;
  const match = /^data:(video\/(?:mp4|webm|quicktime));base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value);
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const encoded = match[2];
  if (!encoded || encoded.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
  const buffer = Buffer.from(encoded, "base64");
  if (!buffer.length || buffer.length > maxBytes || buffer.toString("base64") !== encoded) return null;
  const signature = VIDEO_SIGNATURES[mimeType];
  if (mimeType === "video/webm") {
    if (buffer.length < 4 || buffer.subarray(0,4).toString("hex") !== "1a45dfa3") return null;
  } else {
    if (buffer.length < 12 || buffer.subarray(4,8).toString("ascii") !== "ftyp") return null;
    const brand = buffer.subarray(8,12).toString("ascii");
    if (mimeType === "video/quicktime" ? brand !== "qt  " : brand === "qt  ") return null;
  }
  return { mimeType, buffer, base64: encoded };
}

export function extractGeminiVideoUnderstandingText(value) {
  if (typeof value !== "string") throw new TypeError("Gemini video analysis text is invalid");
  const text = value.trim().slice(0, 24000);
  if (!text) throw new Error("Gemini returned no video analysis text");
  return text;
}

export function buildGeminiVideoModelMetadataURL(baseURL, model, apiKey) {
  const base = new URL(baseURL);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("Gemini base URL must be a clean HTTPS URL");
  }
  if (!base.pathname.replace(/\/$/, "").endsWith("/v1beta")) {
    base.pathname = base.pathname.replace(/\/$/, "") + "/v1beta";
  }
  const modelName = String(model || "").trim().replace(/^models\//, "");
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(modelName) || typeof apiKey !== "string" || !apiKey) {
    throw new Error("Gemini model metadata request parameters are invalid");
  }
  base.pathname = base.pathname.replace(/\/$/, "") + "/models/" + encodeURIComponent(modelName);
  base.searchParams.set("key", apiKey);
  return base;
}
