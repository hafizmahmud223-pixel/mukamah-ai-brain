const SUPPORTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function matchesImageSignature(mimeType, bytes) {
  if (mimeType === "image/png") return bytes.length >= 8
    && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mimeType === "image/jpeg") return bytes.length >= 3
    && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mimeType === "image/webp") return bytes.length >= 12
    && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  return false;
}

export function parseVisionImageData(dataURL, maxBytes = MAX_IMAGE_BYTES) {
  if (typeof dataURL !== "string" || dataURL.length > Math.ceil(maxBytes * 4 / 3) + 128) return null;
  const match = dataURL.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i);
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  if (!SUPPORTED_IMAGE_TYPES.has(mimeType)) return null;
  const base64 = match[2];
  const bytes = Buffer.from(base64, "base64");
  if (!bytes.length || bytes.length > maxBytes
    || bytes.toString("base64").replace(/=+$/, "") !== base64.replace(/=+$/, "")
    || !matchesImageSignature(mimeType, bytes)) return null;
  return { mimeType, base64, buffer: bytes, dataURL: "data:" + mimeType + ";base64," + base64 };
}

export function extractOpenAIVisionText(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  const text = typeof content === "string" ? content
    : Array.isArray(content) ? content.filter(item => item?.type === "text" && typeof item.text === "string").map(item => item.text).join("\n")
    : "";
  const result = text.trim().slice(0, 12000);
  if (!result) throw new Error("OpenAI-compatible Vision response contained no text");
  return result;
}

export function extractGeminiVisionText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  const result = Array.isArray(parts)
    ? parts.filter(part => typeof part?.text === "string").map(part => part.text).join("\n").trim().slice(0, 12000)
    : "";
  if (!result) throw new Error("Gemini Vision response contained no text");
  return result;
}
