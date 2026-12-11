import { lookup } from "node:dns/promises";
import net from "node:net";
export function normalizeAllowedHosts(value) { return String(value || "").split(",").map(v => v.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean); }
export function validateCustomRestURL(value, allowedHosts = []) {
  let url; try { url = new URL(String(value || "").trim()); } catch { throw new Error("Custom REST API URL সঠিক নয়।"); }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || (url.port && url.port !== "443") || net.isIP(host) || !allowedHosts.includes(host)) throw new Error("Custom REST URL অবশ্যই HTTPS হতে হবে এবং CUSTOM_REST_ALLOWED_HOSTS-এ নির্দিষ্ট hostname-এর সঙ্গে মিলতে হবে।");
  return url;
}
function isPublicAddress(address) {
  const version = net.isIP(address);
  if (version === 4) { const [a,b] = address.split(".").map(Number); return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0)); }
  if (version === 6) { const v = address.toLowerCase(); return !v.startsWith("::ffff:") && /^2[0-9a-f]{0,3}:/.test(v) && !v.startsWith("2001:db8:"); }
  return false;
}
export async function assertPublicCustomRestHost(hostname, resolver = lookup) { const addresses = await resolver(hostname, { all: true, verbatim: true }); if (!Array.isArray(addresses) || !addresses.length || addresses.some(v => !isPublicAddress(v.address))) throw new Error("Custom REST hostname-এর DNS public IP-তে resolve হচ্ছে না।"); return addresses; }
export function extractCustomRestResult(payload, categoryId) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Custom REST response অবশ্যই JSON object হতে হবে।");
  if (categoryId === "embeddings-vector") { const vector = payload.embedding ?? payload.data?.[0]?.embedding ?? payload.result?.embedding; if (!Array.isArray(vector) || !vector.length || vector.length > 20000 || vector.some(v => typeof v !== "number" || !Number.isFinite(v))) throw new Error("Custom REST response-এ valid embedding vector পাওয়া যায়নি।"); return { embedding: vector, dimensions: vector.length, model: String(payload.model || "").slice(0, 100) }; }
  if (categoryId === "moderation") { const item = payload.result && typeof payload.result === "object" ? payload.result : payload; if (typeof item.flagged !== "boolean") throw new Error("Custom REST response-এ flagged boolean পাওয়া যায়নি।"); return { flagged: item.flagged, categories: item.categories || {}, categoryScores: item.category_scores || item.categoryScores || {} }; }
  const value = payload.translation ?? payload.output ?? payload.text ?? payload.result?.translation ?? payload.result?.output ?? payload.result?.text ?? payload.choices?.[0]?.message?.content;
  if (typeof value !== "string" || !value.trim()) throw new Error("Custom REST response-এ translation/output/text পাওয়া যায়নি।");
  return value.trim().slice(0, 16000);
}