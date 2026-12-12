const PDF_HEADER = Buffer.from("%PDF-", "ascii");
const PDF_EOF = Buffer.from("%%EOF", "ascii");

export function parsePdfDocumentData(value, maxBytes = 1024 * 1024) {
  if (typeof value !== "string" || !Number.isSafeInteger(maxBytes) || maxBytes < 1) return null;
  const match = value.match(/^data:application\/pdf;base64,([A-Za-z0-9+/]+={0,2})$/i);
  if (!match) return null;
  const encoded = match[1];
  if (encoded.length > Math.ceil(maxBytes / 3) * 4 + 4) return null;
  const buffer = Buffer.from(encoded, "base64");
  if (!buffer.length || buffer.length > maxBytes
    || buffer.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) return null;
  if (buffer.length < PDF_HEADER.length + PDF_EOF.length
    || !buffer.subarray(0, 1024).includes(PDF_HEADER)
    || !buffer.subarray(Math.max(0, buffer.length - 2048)).includes(PDF_EOF)) return null;
  return { mimeType: "application/pdf", buffer, base64: buffer.toString("base64"), sizeBytes: buffer.length };
}

export function validatePdfText(value, maxLength = 10000) {
  if (typeof value !== "string" || !Number.isSafeInteger(maxLength) || maxLength < 1) return "";
  return value.replace(/\u0000/g, "").trim().slice(0, maxLength);
}
