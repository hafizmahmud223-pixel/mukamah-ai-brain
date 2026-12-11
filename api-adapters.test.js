import test from "node:test";
import assert from "node:assert/strict";
import { API_ADAPTERS, getAPIAdapterCatalog, getCategoryAdapterCatalog } from "./api-adapters.js";
import { normalizeAllowedHosts, validateCustomRestURL, assertPublicCustomRestHost, extractCustomRestResult } from "./custom-rest-adapter.js";

const expectedCategories = [
  "image-generation", "image-understanding", "video-generation", "video-understanding",
  "web-search", "web-browsing", "speech-to-text", "text-to-speech", "realtime-voice",
  "pdf-document", "ocr", "translation", "audio-understanding", "music-generation",
  "embeddings-vector", "moderation", "code-execution"
];

test("registry exposes all 17 non-chat capability categories", () => {
  const catalog = getAPIAdapterCatalog();
  assert.deepEqual(catalog.map(item => item.categoryId), expectedCategories);
});

test("supported adapters are marked executable only for implemented category pairs", () => {
  const cases = [
    ["image-generation", "openai-compatible"],
    ["image-understanding", "anthropic-messages"],
    ["pdf-document", "gemini-native"],
    ["ocr", "gemini-native"],
    ["web-search", "gemini-native"],
    ["video-understanding", "gemini-native"],
    ["video-generation", "vertex-ai-service-account"],
    ["music-generation", "vertex-ai-service-account"],
    ["code-execution", "piston-sandbox"]
  ];
  for (const [category, protocol] of cases) {
    const adapter = getCategoryAdapterCatalog(category).find(item => item.id === protocol);
    assert.ok(adapter, category + " must list " + protocol);
    assert.equal(adapter.status, "available", category + " / " + protocol);
  }
});

test("Custom REST is executable only for implemented text categories", () => {
  for (const category of expectedCategories) {
    const adapter = getCategoryAdapterCatalog(category).find(item => item.id === "custom-rest");
    assert.ok(adapter);
    assert.equal(adapter.status, ["translation", "embeddings-vector", "moderation"].includes(category) ? "available" : "planned");
  }
  assert.equal(API_ADAPTERS["custom-rest"].status, "planned");
});

test("unknown owner-created categories retain a generic REST configuration profile", () => {
  const adapters = getCategoryAdapterCatalog("owner-created-category");
  assert.deepEqual(adapters.map(item => item.id), ["custom-rest"]);
  assert.equal(adapters[0].status, "planned");
});

test("Custom REST hostname allowlist and HTTPS URL validation are strict", () => {
  const hosts = normalizeAllowedHosts("api.example.com, other.example.com. ");
  assert.deepEqual(hosts, ["api.example.com", "other.example.com"]);
  assert.equal(validateCustomRestURL("https://api.example.com/v1/run", hosts).hostname, "api.example.com");
  for (const value of ["http://api.example.com/run", "https://127.0.0.1/run", "https://localhost/run", "https://evil.example/run", "https://user:pass@api.example.com/run", "https://api.example.com/run?token=x"]) assert.throws(() => validateCustomRestURL(value, hosts));
});

test("Custom REST rejects private or mixed public/private DNS answers", async () => {
  await assert.rejects(() => assertPublicCustomRestHost("api.example.com", async () => [{ address: "10.0.0.2" }]));
  await assert.rejects(() => assertPublicCustomRestHost("api.example.com", async () => [{ address: "192.0.2.10" }, { address: "8.8.8.8" }]));
  const result = await assertPublicCustomRestHost("api.example.com", async () => [{ address: "8.8.8.8" }]);
  assert.equal(result.length, 1);
});

test("Custom REST response mapping validates translation, embeddings and moderation", () => {
  assert.equal(extractCustomRestResult({ output: "বাংলা অনুবাদ" }, "translation"), "বাংলা অনুবাদ");
  assert.deepEqual(extractCustomRestResult({ embedding: [0.1, 0.2] }, "embeddings-vector"), { embedding: [0.1, 0.2], dimensions: 2, model: "" });
  assert.deepEqual(extractCustomRestResult({ flagged: false, categories: {} }, "moderation"), { flagged: false, categories: {}, categoryScores: {} });
  assert.throws(() => extractCustomRestResult({ output: 123 }, "translation"));
  assert.throws(() => extractCustomRestResult({ embedding: ["bad"] }, "embeddings-vector"));
});
