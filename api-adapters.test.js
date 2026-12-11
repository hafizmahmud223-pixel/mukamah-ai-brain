import test from "node:test";
import assert from "node:assert/strict";
import { API_ADAPTERS, getAPIAdapterCatalog, getCategoryAdapterCatalog } from "./api-adapters.js";
import { normalizeAllowedHosts, validateCustomRestURL, assertPublicCustomRestHost, extractCustomRestResult } from "./custom-rest-adapter.js";
import { extractOpenAIImageResult, extractGeminiImageResult } from "./image-generation-adapter.js";
import { parseVisionImageData, extractOpenAIVisionText, extractGeminiVisionText } from "./vision-adapter.js";
const categories=["image-generation","image-understanding","video-generation","video-understanding","web-search","web-browsing","speech-to-text","text-to-speech","realtime-voice","pdf-document","ocr","translation","audio-understanding","music-generation","embeddings-vector","moderation","code-execution"];
test("registry exposes all 17 non-chat capability categories",()=>assert.deepEqual(getAPIAdapterCatalog().map(x=>x.categoryId),categories));
test("implemented adapters are available for supported category pairs",()=>{
 for(const [c,p] of [["image-generation","openai-compatible"],["image-generation","gemini-native"],["image-understanding","anthropic-messages"],["pdf-document","gemini-native"],["ocr","gemini-native"],["web-search","gemini-native"],["video-understanding","gemini-native"],["video-generation","vertex-ai-service-account"],["music-generation","vertex-ai-service-account"],["code-execution","piston-sandbox"],["translation","custom-rest"],["embeddings-vector","custom-rest"],["moderation","custom-rest"]]) assert.equal(getCategoryAdapterCatalog(c).find(x=>x.id===p)?.status,"available",c+"/"+p);
});
test("Custom REST is executable only for Translation, Embeddings and Moderation",()=>{
 for(const c of categories) assert.equal(getCategoryAdapterCatalog(c).find(x=>x.id==="custom-rest").status,["translation","embeddings-vector","moderation"].includes(c)?"available":"connectivity-only");
 assert.equal(API_ADAPTERS["custom-rest"].status,"connectivity-only");
 assert.equal(getCategoryAdapterCatalog("owner-created-category")[0].status,"connectivity-only");
});
test("allowlist normalization and HTTPS host validation",()=>{
 assert.deepEqual(normalizeAllowedHosts("API.Example.com., api.example.com"),["api.example.com"]);
 assert.equal(validateCustomRestURL("https://api.example.com/v1/run",["api.example.com"]).hostname,"api.example.com");
 for(const u of ["http://api.example.com","https://127.0.0.1","https://user:pass@api.example.com","https://api.example.com:8443"]) assert.throws(()=>validateCustomRestURL(u,["api.example.com"]));
});
test("DNS validation rejects mixed public and private answers",async()=>{
 await assert.rejects(assertPublicCustomRestHost("api.example.com",async()=>[{address:"8.8.8.8"},{address:"127.0.0.1"}]));
 await assert.doesNotReject(assertPublicCustomRestHost("api.example.com",async()=>[{address:"8.8.8.8"}]));
});
test("custom REST response mappings validate all three schemas",()=>{
 assert.equal(extractCustomRestResult({translation:"হ্যালো"},"translation"),"হ্যালো");
 assert.deepEqual(extractCustomRestResult({data:[{embedding:[0.1,0.2]}]},"embeddings-vector"),{embedding:[0.1,0.2],dimensions:2,model:""});
 assert.deepEqual(extractCustomRestResult({result:{flagged:true,categories:{spam:true}}},"moderation"),{flagged:true,categories:{spam:true},categoryScores:{}});
 assert.throws(()=>extractCustomRestResult({embedding:[1,"x"]},"embeddings-vector"));
 assert.throws(()=>extractCustomRestResult({flagged:"yes"},"moderation"));
});

test("OpenAI image response mapping validates base64 and HTTPS URLs",()=>{
 const encoded=Buffer.from("png").toString("base64");
 assert.equal(extractOpenAIImageResult({data:[{b64_json:encoded}]}).image,"data:image/png;base64,"+encoded);
 assert.equal(extractOpenAIImageResult({data:[{url:"https://images.example.com/a.png"}]}).format,"url");
 assert.throws(()=>extractOpenAIImageResult({data:[{url:"http://images.example.com/a.png"}]}));
 assert.throws(()=>extractOpenAIImageResult({data:[{url:"https://user:pass@images.example.com/a.png"}]}));
});
test("Gemini native image response maps supported inline image parts",()=>{
 const encoded=Buffer.from("image-bytes").toString("base64");
 const result=extractGeminiImageResult({candidates:[{content:{parts:[{text:"Generated image"},{inlineData:{mimeType:"image/jpeg",data:encoded}}]}}]});
 assert.equal(result.image,"data:image/jpeg;base64,"+encoded);
 assert.equal(result.mimeType,"image/jpeg");
 assert.equal(result.revisedPrompt,"Generated image");
 assert.throws(()=>extractGeminiImageResult({candidates:[{content:{parts:[{inlineData:{mimeType:"text/html",data:encoded}}]}}]}));
});

test("Vision image parser accepts matching PNG/JPEG/WEBP signatures and rejects spoofed or oversized data",()=>{
 const png=Buffer.from([137,80,78,71,13,10,26,10,0]);
 const jpeg=Buffer.from([255,216,255,0,1]);
 const webp=Buffer.from("RIFFxxxxWEBP");
 for(const [mime,bytes] of [["image/png",png],["image/jpeg",jpeg],["image/webp",webp]]) {
  const parsed=parseVisionImageData("data:"+mime+";base64,"+bytes.toString("base64"),1024);
  assert.equal(parsed.mimeType,mime);
  assert.deepEqual(parsed.buffer,bytes);
 }
 assert.equal(parseVisionImageData("data:image/png;base64,"+Buffer.from("not png").toString("base64")),null);
 assert.equal(parseVisionImageData("data:image/svg+xml;base64,"+Buffer.from("<svg/>").toString("base64")),null);
 assert.equal(parseVisionImageData("data:image/png;base64,"+png.toString("base64"),4),null);
});
test("Vision response extractors normalize OpenAI-compatible and Gemini text",()=>{
 assert.equal(extractOpenAIVisionText({choices:[{message:{content:[{type:"text",text:"A "},{type:"text",text:"cat"}]}}]}),"A \ncat");
 assert.equal(extractOpenAIVisionText({choices:[{message:{content:"A dog"}}]}),"A dog");
 assert.equal(extractGeminiVisionText({candidates:[{content:{parts:[{text:"A "},{text:"bird"}]}}]}),"A \nbird");
 assert.throws(()=>extractOpenAIVisionText({choices:[]}));
 assert.throws(()=>extractGeminiVisionText({candidates:[]}));
});
