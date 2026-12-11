import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import net from "node:net";

function cleanHost(value) {
  const host = String(value || "").trim().toLowerCase();
  return host.endsWith(".") ? host.slice(0, -1) : host;
}
export function normalizeAllowedHosts(value) {
  return [...new Set(String(value || "").split(",").map(cleanHost).filter(Boolean))];
}
export function validateCustomRestURL(value, allowedHosts = []) {
  let url;
  try { url = new URL(String(value || "").trim()); }
  catch { throw new Error("Custom REST API URL সঠিক নয়।"); }
  const host = cleanHost(url.hostname.replace(/^\[|\]$/g, ""));
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      (url.port && url.port !== "443") || net.isIP(host) || !allowedHosts.includes(host) ||
      !/^[a-z0-9.-]+$/.test(host)) {
    throw new Error("Custom REST URL অবশ্যই HTTPS এবং allowlisted hostname হতে হবে।");
  }
  return url;
}
function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const [a,b,c] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 198 && ((b === 18 || b === 19) || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113));
  }
  if (family === 6) {
    const x = address.toLowerCase();
    const first = parseInt(x.split(":")[0] || "0", 16);
    return first >= 0x2000 && first <= 0x3fff &&
      !x.startsWith("2001:db8:") && !x.startsWith("2001:0:") &&
      !x.startsWith("2001:0000:") && !x.startsWith("2002:");
  }
  return false;
}
export async function assertPublicCustomRestHost(hostname, resolver = dnsLookup) {
  const addresses = await resolver(hostname, { all: true, verbatim: true });
  if (!Array.isArray(addresses) || !addresses.length ||
      addresses.some(item => !isPublicAddress(item.address))) {
    throw new Error("Custom REST hostname-এর DNS public IP-তে resolve হচ্ছে না।");
  }
  return addresses;
}
export function extractCustomRestResult(payload, categoryId) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Custom REST response JSON object হতে হবে।");
  if (categoryId === "embeddings-vector") {
    const data = Array.isArray(payload.data) ? payload.data : null;
    const vectors = data
      ? data.slice().sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0)).map(item => item?.embedding)
      : [payload.embedding ?? payload.result?.embedding];
    if (!vectors.length || vectors.length > 16 || vectors.some(vector =>
      !Array.isArray(vector) || !vector.length || vector.length > 20000 ||
      vector.some(value => typeof value !== "number" || !Number.isFinite(value)))) {
      throw new Error("Invalid embedding vector");
    }
    const dimensions = vectors[0].length;
    if (vectors.some(vector => vector.length !== dimensions)) throw new Error("Embedding dimensions do not match");
    const model = String(payload.model || "").slice(0,100);
    return vectors.length === 1
      ? { embedding: vectors[0], dimensions, model }
      : { embeddings: vectors, dimensions, count: vectors.length, model };
  }
  if (categoryId === "moderation") {
    const item = payload.result && typeof payload.result === "object" ? payload.result : payload;
    if (typeof item.flagged !== "boolean") throw new Error("Invalid moderation response");
    return { flagged: item.flagged, categories: item.categories || {},
      categoryScores: item.category_scores || item.categoryScores || {} };
  }
  const value = payload.translation ?? payload.output ?? payload.text ??
    payload.result?.translation ?? payload.result?.output ?? payload.result?.text ??
    payload.choices?.[0]?.message?.content;
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing output text");
  return value.trim().slice(0,16000);
}
export async function requestCustomRest({ endpoint, apiKey, body, allowedHosts, resolver = dnsLookup, timeoutMs = 20000 }) {
  const url = validateCustomRestURL(endpoint.toString(), allowedHosts);
  const addresses = await assertPublicCustomRestHost(url.hostname, resolver);
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  if (payload.length > 256 * 1024) throw new Error("Custom REST request too large");
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    const agent = new https.Agent({
      keepAlive: false,
      lookup: (_hostname, options, callback) => {
        if (options?.all) callback(null, addresses);
        else callback(null, addresses[0].address, net.isIP(addresses[0].address));
      }
    });
    const req = https.request(url, {
      method: "POST", agent, servername: url.hostname,
      headers: {
        "Accept": "application/json", "Content-Type": "application/json",
        "Content-Length": payload.length, "Authorization": "Bearer " + apiKey
      }
    }, res => {
      const chunks = [];
      let size = 0;
      res.on("data", chunk => {
        size += chunk.length;
        if (size > 1024 * 1024) { req.destroy(new Error("Custom REST response too large")); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          finish(new Error("Custom REST provider request failed (HTTP " + res.statusCode + ")"));
          return;
        }
        try { finish(null, JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { finish(new Error("Custom REST returned invalid JSON")); }
      });
      res.on("error", error => finish(error));
    });
    timer = setTimeout(() => req.destroy(new Error("Custom REST request timed out")), timeoutMs);
    req.on("error", error => finish(error));
    req.end(payload);
  }).finally(() => agent.destroy());
}
