const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
function validBase64(value) {
  if (typeof value !== "string" || !value.length || value.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 8) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const bytes = Buffer.from(value, "base64");
  return bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES
    && bytes.toString("base64").replace(/=+$/, "") === value.replace(/=+$/, "");
}
export function extractOpenAIImageResult(payload) {
  const item = payload?.data?.[0];
  const revisedPrompt = typeof item?.revised_prompt === "string" ? item.revised_prompt.trim().slice(0, 3000) : "";
  if (typeof item?.b64_json === "string" && validBase64(item.b64_json)) {
    return { image: "data:image/png;base64," + item.b64_json, format: "data-url", mimeType: "image/png", revisedPrompt };
  }
  if (typeof item?.url === "string") {
    let url;
    try { url = new URL(item.url); } catch { throw new Error("Image provider returned an invalid image URL"); }
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Image provider returned an unsafe image URL");
    return { image: url.toString(), format: "url", mimeType: "", revisedPrompt };
  }
  throw new Error("Image provider returned no valid image");
}
export function extractGeminiImageResult(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) throw new Error("Gemini returned no image content");
  const text = parts.filter(part => typeof part?.text === "string")
    .map(part => part.text.trim()).filter(Boolean).join("\n").slice(0, 3000);
  for (const part of parts) {
    const inline = part?.inlineData || part?.inline_data;
    const mimeType = typeof inline?.mimeType === "string" ? inline.mimeType.toLowerCase()
      : typeof inline?.mime_type === "string" ? inline.mime_type.toLowerCase() : "";
    const data = inline?.data;
    if (!IMAGE_MIME_TYPES.has(mimeType) || !validBase64(data)) continue;
    return { image: "data:" + mimeType + ";base64," + data, format: "data-url", mimeType, revisedPrompt: text };
  }
  throw new Error("Gemini returned no supported image data");
}

export function extractCloudflareImageResult(payload) {
  const data = payload?.result?.image
    || payload?.result?.images?.[0]
    || payload?.image;
  if (typeof data !== "string" || !validBase64(data)) {
    throw new Error("Cloudflare Workers AI returned no valid image data");
  }
  return {
    // Cloudflare documents FLUX.1 schnell output as JPEG.
    image: "data:image/jpeg;base64," + data,
    format: "data-url",
    mimeType: "image/jpeg",
    revisedPrompt: ""
  };
}
