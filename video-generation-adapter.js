import crypto from "node:crypto";
const MAX_INLINE_VIDEO_BYTES = 16 * 1024 * 1024;

export function videoOperationDocId(operationName) {
  if (typeof operationName !== "string" || !operationName || operationName.length > 1200) throw new TypeError("Invalid video operation name");
  return crypto.createHash("sha256").update(operationName).digest("hex");
}

export function isValidVeoOperationName(operationName, endpointPath, model) {
  if (typeof operationName !== "string" || typeof endpointPath !== "string" || typeof model !== "string") return false;
  const prefix = endpointPath.replace(/\/+$/, "") + "/" + model + "/operations/";
  if (!operationName.startsWith(prefix)) return false;
  const id = operationName.slice(prefix.length);
  return id.length >= 1 && id.length <= 100 && /^[A-Za-z0-9_-]+$/.test(id);
}

export function normalizeGcsPrefix(value) {
  if (typeof value !== "string") return "";
  const match = /^gs:\/\/([a-z0-9][a-z0-9._-]{1,220})\/([A-Za-z0-9._/-]+)\/$/i.exec(value.trim());
  if (!match || match[2].split("/").some(part => !part || part === "." || part === "..")) return "";
  return "gs://" + match[1] + "/" + match[2] + "/";
}

export function isGcsUriWithinPrefix(uri, configuredPrefix) {
  const prefix = normalizeGcsPrefix(configuredPrefix);
  if (!prefix || typeof uri !== "string") return false;
  const match = /^gs:\/\/([a-z0-9][a-z0-9._-]{1,220})\/(.+)$/i.exec(uri);
  if (!match || match[2].split("/").some(part =>
    !part || part === "." || part === ".." || part.includes("\\") || /[%?#\x00-\x1f]/.test(part)
  )) return false;
  const configured = /^gs:\/\/([^/]+)\/(.+\/)$/i.exec(prefix);
  return Boolean(configured && match[1] === configured[1] && match[2].startsWith(configured[2]));
}

export function extractVeoVideoResult(payload, maxBytes = MAX_INLINE_VIDEO_BYTES) {
  const video = Array.isArray(payload?.response?.videos) ? payload.response.videos[0] : null;
  if (!video) throw new Error("Veo returned no video");
  const mimeType = video.mimeType || "video/mp4";
  if (mimeType !== "video/mp4") throw new Error("Unsupported Veo video MIME type");
  if (typeof video.bytesBase64Encoded === "string") {
    const encoded = video.bytesBase64Encoded;
    if (!encoded || encoded.length > Math.ceil(maxBytes * 4 / 3) + 8 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      throw new Error("Invalid Veo base64 video output");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (!bytes.length || bytes.length > maxBytes || bytes.toString("base64") !== encoded) {
      throw new Error("Veo video output is empty, malformed or too large");
    }
    return { mimeType, videoData: "data:video/mp4;base64," + encoded };
  }
  if (typeof video.gcsUri === "string" && /^gs:\/\/[a-z0-9][a-z0-9._-]{1,220}\/[A-Za-z0-9._/-]+$/i.test(video.gcsUri)) {
    if (video.gcsUri.slice(5).split("/").slice(1).some(part => !part || part === "." || part === "..")) {
      throw new Error("Invalid Veo GCS output URI");
    }
    return { mimeType, videoUri: video.gcsUri };
  }
  throw new Error("Veo response has no supported video output");
}

export async function readResponseBytesLimited(response, maxBytes) {
  const length = Number(response.headers?.get?.("content-length") || 0);
  if (length > maxBytes) throw new Error("Provider response exceeds configured size limit");
  if (!response.body?.getReader) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error("Provider response exceeds configured size limit");
    return bytes;
  }
  const reader = response.body.getReader(), chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Provider response exceeds configured size limit");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function readJsonResponseLimited(response, maxBytes) {
  const bytes = await readResponseBytesLimited(response, maxBytes);
  return JSON.parse(bytes.toString("utf8"));
}
