const AUDIO_FORMATS = Object.freeze({
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/flac": "flac"
});

function hasMp3Signature(buffer) {
  if (buffer.length >= 3 && buffer.subarray(0,3).toString("ascii") === "ID3") return true;
  return buffer.length >= 4 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x06) !== 0;
}

function matchesAudioContainer(mimeType, buffer) {
  if (mimeType === "audio/mpeg" || mimeType === "audio/mp3") return hasMp3Signature(buffer);
  if (mimeType === "audio/wav" || mimeType === "audio/x-wav") {
    return buffer.length >= 12 && buffer.subarray(0,4).toString("ascii") === "RIFF"
      && buffer.subarray(8,12).toString("ascii") === "WAVE";
  }
  if (mimeType === "audio/mp4" || mimeType === "audio/m4a") {
    if (buffer.length < 12 || buffer.subarray(4,8).toString("ascii") !== "ftyp") return false;
    const brand = buffer.subarray(8,12).toString("ascii");
    return ["M4A ", "M4B ", "M4P ", "isom", "iso2", "mp41", "mp42"].includes(brand);
  }
  if (mimeType === "audio/webm") return buffer.length >= 4 && buffer.subarray(0,4).toString("hex") === "1a45dfa3";
  if (mimeType === "audio/ogg") return buffer.length >= 4 && buffer.subarray(0,4).toString("ascii") === "OggS";
  if (mimeType === "audio/flac") return buffer.length >= 4 && buffer.subarray(0,4).toString("ascii") === "fLaC";
  return false;
}

export function parseAudioTranscriptionData(value, maxBytes = 8 * 1024 * 1024) {
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes * 4 / 3) + 80) return null;
  const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(value);
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const extension = AUDIO_FORMATS[mimeType];
  if (!extension) return null;
  const encoded = match[2];
  if (!encoded || encoded.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return null;
  const buffer = Buffer.from(encoded, "base64");
  if (!buffer.length || buffer.length > maxBytes || buffer.toString("base64") !== encoded) return null;
  if (!matchesAudioContainer(mimeType, buffer)) return null;
  return { mimeType, extension, buffer };
}

export function extractTranscriptionText(value) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, 20000);
}

const SPEECH_FORMAT_MIME = Object.freeze({
  mp3: "audio/mpeg", wav: "audio/wav", opus: "audio/ogg", aac: "audio/aac", flac: "audio/flac"
});

function hasSpeechSignature(buffer, format) {
  if (format === "mp3") {
    return (buffer.length >= 3 && buffer.subarray(0,3).toString("ascii") === "ID3")
      || (buffer.length >= 4 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x06) !== 0);
  }
  if (format === "wav") return buffer.length >= 12
    && buffer.subarray(0,4).toString("ascii") === "RIFF"
    && buffer.subarray(8,12).toString("ascii") === "WAVE";
  if (format === "opus") return buffer.length >= 4 && buffer.subarray(0,4).toString("ascii") === "OggS";
  if (format === "aac") return buffer.length >= 7 && buffer[0] === 0xff
    && (buffer[1] & 0xf6) === 0xf0;
  if (format === "flac") return buffer.length >= 4 && buffer.subarray(0,4).toString("ascii") === "fLaC";
  return false;
}

export async function readSpeechOutputBytes(response, format, maxBytes = 12 * 1024 * 1024) {
  if (!SPEECH_FORMAT_MIME[format]) throw new Error("Unsupported speech output format");
  const contentType = response?.headers?.get?.("content-type")?.split(";")[0]?.trim().toLowerCase();
  const expectedTypes = {
    mp3: ["audio/mpeg", "audio/mp3", "application/octet-stream"],
    wav: ["audio/wav", "audio/x-wav", "application/octet-stream"],
    opus: ["audio/ogg", "audio/opus", "application/ogg", "application/octet-stream"],
    aac: ["audio/aac", "audio/aacp", "application/octet-stream"],
    flac: ["audio/flac", "audio/x-flac", "application/octet-stream"]
  };
  if (contentType && !expectedTypes[format].includes(contentType)) throw new Error("Speech output content type does not match requested format");
  const declared = Number(response?.headers?.get?.("content-length") || 0);
  if (declared > maxBytes) throw new Error("Speech output exceeds size limit");
  let bytes;
  if (!response?.body?.getReader) {
    bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error("Speech output exceeds size limit");
  } else {
    const reader = response.body.getReader(), chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error("Speech output exceeds size limit");
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    bytes = Buffer.concat(chunks, total);
  }
  if (!bytes.length) throw new Error("Speech output is empty");
  if (!hasSpeechSignature(bytes, format)) throw new Error("Speech output audio signature does not match requested format");
  return bytes;
}
