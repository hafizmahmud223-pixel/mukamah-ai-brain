import { parseVisionImageData, extractOpenAIVisionText, extractGeminiVisionText } from "./vision-adapter.js";

const MAX_OCR_IMAGE_BYTES = 1024 * 1024;

export function parseOCRImageData(dataURL, maxBytes = MAX_OCR_IMAGE_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_OCR_IMAGE_BYTES) return null;
  return parseVisionImageData(dataURL, maxBytes);
}

export function extractOCROpenAIText(payload) {
  const text = extractOpenAIVisionText(payload).trim().slice(0, 20000);
  if (!text) throw new Error("OCR provider returned empty text");
  return text;
}

export function extractOCRGeminiText(payload) {
  const text = extractGeminiVisionText(
    typeof payload === "string" ? { candidates: [{ content: { parts: [{ text: payload }] } }] } : payload
  ).trim().slice(0, 20000);
  if (!text) throw new Error("OCR provider returned empty text");
  return text;
}
