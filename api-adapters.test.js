import test from "node:test";
import assert from "node:assert/strict";
import { API_ADAPTERS, getAPIAdapterCatalog, getCategoryAdapterCatalog } from "./api-adapters.js";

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

test("unimplemented custom REST remains planned and is not advertised as executable", () => {
  for (const category of expectedCategories) {
    const adapter = getCategoryAdapterCatalog(category).find(item => item.id === "custom-rest");
    assert.ok(adapter);
    assert.equal(adapter.status, "planned");
  }
  assert.equal(API_ADAPTERS["custom-rest"].status, "planned");
});

test("unknown owner-created categories retain a generic REST configuration profile", () => {
  const adapters = getCategoryAdapterCatalog("owner-created-category");
  assert.deepEqual(adapters.map(item => item.id), ["custom-rest"]);
  assert.equal(adapters[0].status, "planned");
});
