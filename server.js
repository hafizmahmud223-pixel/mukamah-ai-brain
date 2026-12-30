import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import OpenAI, { toFile } from "openai";
import admin from "firebase-admin";
import crypto from "node:crypto";
import { getAPIAdapterCatalog, getCategoryAdapterCatalog } from "./api-adapters.js";
import { normalizeAllowedHosts, validateCustomRestURL, assertPublicCustomRestHost, extractCustomRestResult, requestCustomRest } from "./custom-rest-adapter.js";
import { extractOpenAIImageResult, extractGeminiImageResult, extractCloudflareImageResult } from "./image-generation-adapter.js";
import { normalizeImageQuotaState, canReserveImageQuota, reserveImageQuotaState, completeImageQuotaState, releaseImageQuotaState, imageQuotaSnapshot, IMAGE_QUOTA_LIMIT, IMAGE_QUOTA_WINDOW_MS } from "./image-quota-adapter.js";
import { parseVisionImageData, extractOpenAIVisionText, extractGeminiVisionText } from "./vision-adapter.js";
import { videoOperationDocId, isValidVeoOperationName, normalizeGcsPrefix, isGcsUriWithinPrefix, extractVeoVideoResult, readJsonResponseLimited, readResponseBytesLimited } from "./video-generation-adapter.js";
import { parseVideoUnderstandingData, extractGeminiVideoUnderstandingText, buildGeminiVideoModelMetadataURL } from "./video-understanding-adapter.js";
import { parseAudioTranscriptionData, extractTranscriptionText, readSpeechOutputBytes } from "./audio-adapter.js";
import { parseAudioUnderstandingData, buildAudioUnderstandingPrompt, extractAudioUnderstandingText } from "./audio-understanding-adapter.js";
import { buildRealtimeClientSecretRequest, buildRealtimeClientSecretURL, extractRealtimeClientSecret } from "./realtime-voice-adapter.js";
import { parsePdfDocumentData as parsePdfDocumentDataStrict, validatePdfText } from "./pdf-document-adapter.js";
import { parseOCRImageData, extractOCROpenAIText, extractOCRGeminiText } from "./ocr-adapter.js";
import { normalizeTranslationInput, normalizeTranslationTarget, buildTranslationPrompt, extractTranslationText } from "./translation-adapter.js";
import { normalizeEmbeddingInput, extractEmbeddingResult } from "./embedding-adapter.js";
import { normalizeModerationInput, extractModerationResult } from "./moderation-adapter.js";
import { normalizeCodeExecutionRequest, extractCodeExecutionResult } from "./code-execution-adapter.js";

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const TZ = "Asia/Dhaka";
const OWNER_EMAILS = new Set([
  "hafizmahmud223@gmail.com",
  "mukamahbrand@gmail.com"
]);

app.use(cors({
  origin: process.env.CORS_ORIGIN
    ? process.env.CORS_ORIGIN.split(",").map(v => v.trim())
    : true
}));
app.use(express.json({ limit: "12mb" }));

function initFirebase() {
  if (admin.apps.length) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing");
  const serviceAccount = JSON.parse(raw);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

let firebaseReady = false;
let db;
try {
  initFirebase();
  db = admin.firestore();
  firebaseReady = true;
} catch (error) {
  console.error("Firebase initialization failed:", error.message);
}

const gemini = process.env.GEMINI_API_KEY
  ? new OpenAI({
      apiKey: process.env.GEMINI_API_KEY,
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/"
    })
  : null;
const groq = process.env.GROQ_API_KEY
  ? new OpenAI({ apiKey: process.env.GROQ_API_KEY, baseURL: "https://api.groq.com/openai/v1" })
  : null;

function safeText(value, max = 4000) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
function sendError(res, status, message) {
  return res.status(status).json({ ok: false, error: message });
}
function bdDateKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"
  }).format(date);
}

const PREMIUM_PLANS = Object.freeze({
  regular_weekly: { id: "regular_weekly", type: "regular", label: "Regular Premium — Weekly", amount: 49, durationDays: 7 },
  regular_monthly: { id: "regular_monthly", type: "regular", label: "Regular Premium — Monthly", amount: 149, durationDays: 30 },
  regular_yearly: { id: "regular_yearly", type: "regular", label: "Regular Premium — Yearly", amount: 1499, durationDays: 365 },
  student_weekly: { id: "student_weekly", type: "student", label: "Student Premium — Weekly", amount: 29, durationDays: 7 },
  student_monthly: { id: "student_monthly", type: "student", label: "Student Premium — Monthly", amount: 79, durationDays: 30 },
  student_yearly: { id: "student_yearly", type: "student", label: "Student Premium — Yearly", amount: 799, durationDays: 365 }
});

function resolvePremiumPlan(rawPlan, rawPlanType) {
  const value = safeText(rawPlan, 100).toLowerCase().replace(/,/g, "");
  const typeValue = safeText(rawPlanType, 30).toLowerCase();
  if (!value) return null;

  if (Object.prototype.hasOwnProperty.call(PREMIUM_PLANS, value)) {
    return PREMIUM_PLANS[value];
  }

  const duration = /year|yearly|annual|বছর/.test(value) ? "yearly"
    : /month|monthly|মাস/.test(value) ? "monthly"
    : /week|weekly|সপ্তাহ/.test(value) ? "weekly"
    : null;
  if (!duration) return null;

  let type = typeValue === "student" || /student|শিক্ষার্থী/.test(value)
    ? "student" : "regular";

  const amountMatch = value.match(/(?:৳|bdt\s*)?([0-9]{1,4})/i);
  const suppliedAmount = amountMatch ? Number(amountMatch[1]) : null;

  if (!typeValue && suppliedAmount !== null) {
    const inferred = Object.values(PREMIUM_PLANS).find(plan =>
      plan.durationDays === PREMIUM_PLANS[`regular_${duration}`].durationDays &&
      plan.amount === suppliedAmount
    );
    if (inferred) type = inferred.type;
  }

  const plan = PREMIUM_PLANS[`${type}_${duration}`];
  if (!plan || (suppliedAmount !== null && suppliedAmount !== plan.amount)) return null;
  return plan;
}

function timestampMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isSubscriptionActive(subscription) {
  return subscription?.status === "active" &&
    timestampMillis(subscription.expiresAt) > Date.now();
}

function normalizeBangladeshNumber(value) {
  const number = safeText(value, 40).replace(/[\s()-]/g, "");
  if (!/^(?:\+?88)?01[3-9]\d{8}$/.test(number)) return "";
  if (number.startsWith("+880")) return "0" + number.slice(4);
  if (number.startsWith("880")) return "0" + number.slice(3);
  return number;
}

function transactionIndexId(method, transactionId) {
  return crypto.createHash("sha256")
    .update(`${method.toLowerCase()}:${transactionId.trim().toUpperCase()}`)
    .digest("hex");
}
function usageRef(uid, dateKey = bdDateKey()) {
  return db.collection("dailyUsage").doc(`${uid}_${dateKey}`);
}

async function requireUser(req, res, next) {
  try {
    if (!firebaseReady) return sendError(res, 503, "Firebase এখন প্রস্তুত নয়।");
    const header = req.headers.authorization || "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) return sendError(res, 401, "লগইন টোকেন পাওয়া যায়নি।");
    const decoded = await admin.auth().verifyIdToken(match[1]);
    req.user = decoded;
    req.isAnonymous = decoded.firebase?.sign_in_provider === "anonymous";
    next();
  } catch (error) {
    console.error("Authentication error:", error.message);
    return sendError(res, 401, "লগইন যাচাই করা যায়নি। আবার লগইন করুন।");
  }
}

async function isOwnerUid(uid) {
  if (!uid) return false;
  const userRecord = await admin.auth().getUser(uid);
  const email = String(userRecord.email || "").trim().toLowerCase();
  return !userRecord.disabled
    && userRecord.emailVerified === true
    && OWNER_EMAILS.has(email);
}

async function requireOwner(req, res, next) {
  try {
    if (!(await isOwnerUid(req.user?.uid))) {
      return sendError(res, 403, "এই কাজের অনুমতি নেই।");
    }
    return next();
  } catch (error) {
    console.error("Admin verification error:", error.message);
    return sendError(res, 403, "Admin পরিচয় যাচাই করা যায়নি।");
  }
}

async function accountStatus(uid, anonymous) {
  const ref = usageRef(uid);
  const snap = await ref.get();
  const data = snap.exists ? snap.data() : {};
  const messages = Number(data.messageCount || 0);
  const chats = Number(data.chatCount || 0);
  const premiumSnap = await db.collection("subscriptions").doc(uid).get();
  const premiumData = premiumSnap.exists ? premiumSnap.data() : null;
  const premium = isSubscriptionActive(premiumData);
  const owner = await isOwnerUid(uid);
  if (owner || premium) {
    const plan = owner ? "owner" : premiumData.planType === "student" ? "student" : "premium";
    return { allowed: true, unlimited: true, messages, chats, plan };
  }
  if (anonymous) return { allowed: messages < 5, unlimited: false, messages, chats, limit: 5, plan: "guest" };
  const chatLimit = chats <= 1 ? 200 : chats <= 3 ? 10 : 0;
  return { allowed: chatLimit > 0 && messages < chatLimit, unlimited: false, messages, chats, limit: chatLimit, plan: "free" };
}

async function reserveMessage(uid, anonymous) {
  const ref = usageRef(uid);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : {};
    const messageCount = Number(data.messageCount || 0);
    const chatCount = Number(data.chatCount || 0);
    const premiumSnap = await tx.get(db.collection("subscriptions").doc(uid));
    const premiumData = premiumSnap.exists ? premiumSnap.data() : null;
    const owner = await isOwnerUid(uid);
    const premium = isSubscriptionActive(premiumData);
    const limit = anonymous ? 5 : (chatCount <= 1 ? 200 : chatCount <= 3 ? 10 : 0);
    if (!owner && !premium && messageCount >= limit) return { allowed: false, limit };
    tx.set(ref, {
      messageCount: messageCount + 1,
      chatCount,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return { allowed: true, limit: owner || premium ? null : limit };
  });
}

async function reserveImageQuota(uid, reservationId) {
  const ref = db.collection("imageUsage").doc(uid);
  return db.runTransaction(async tx => {
    const usageSnap = await tx.get(ref);
    const premiumSnap = await tx.get(db.collection("subscriptions").doc(uid));
    const premiumData = premiumSnap.exists ? premiumSnap.data() : null;
    const owner = await isOwnerUid(uid);
    const premium = isSubscriptionActive(premiumData);
    if (owner || premium) {
      return {
        allowed: true,
        unlimited: true,
        plan: owner ? "owner" : premiumData.planType === "student" ? "student" : "premium",
        remaining: null,
        resetAt: null,
        reservationRequired: false
      };
    }

    const state = normalizeImageQuotaState(usageSnap.exists ? usageSnap.data() : {});
    if (!canReserveImageQuota(state)) {
      return {
        allowed: false,
        unlimited: false,
        plan: "free",
        remaining: 0,
        resetAt: state.windowEndsAt,
        reservationRequired: false
      };
    }

    const reserved = reserveImageQuotaState(state, reservationId, Date.now());
    tx.set(ref, {
      successCount: reserved.successCount,
      pendingReservations: reserved.pendingReservations,
      windowEndsAt: reserved.windowEndsAt || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return {
      allowed: true,
      unlimited: false,
      plan: "free",
      remaining: Math.max(0, IMAGE_QUOTA_LIMIT - reserved.successCount - reserved.pendingCount),
      resetAt: reserved.windowEndsAt || null,
      reservationRequired: true
    };
  });
}

async function completeImageQuotaReservation(uid, reservationId) {
  const ref = db.collection("imageUsage").doc(uid);
  return db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const state = normalizeImageQuotaState(snap.exists ? snap.data() : {});
    const completed = completeImageQuotaState(state, reservationId, Date.now());
    tx.set(ref, {
      successCount: completed.successCount,
      pendingReservations: completed.pendingReservations,
      windowEndsAt: completed.windowEndsAt || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    return imageQuotaSnapshot(completed);
  });
}

async function releaseImageQuotaReservation(uid, reservationId) {
  const ref = db.collection("imageUsage").doc(uid);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const state = normalizeImageQuotaState(snap.exists ? snap.data() : {});
    const released = releaseImageQuotaState(state, reservationId);
    tx.set(ref, {
      successCount: released.successCount,
      pendingReservations: released.pendingReservations,
      windowEndsAt: released.windowEndsAt || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  });
}

async function createChat(uid) {
  const ref = usageRef(uid);
  const chatId = crypto.randomUUID();
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : {};
    tx.set(ref, {
      chatCount: Number(data.chatCount || 0) + 1,
      messageCount: Number(data.messageCount || 0),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  });
  await db.collection("chats").doc(uid).collection("items").doc(chatId).set({
    chatId,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    messages: []
  });
  return chatId;
}

const SYSTEM_PROMPT = `তুমি MUKAMAH AI — MUKAMAH টিমের তৈরি ও পরিচালিত একটি বন্ধুত্বপূর্ণ, সহায়ক এবং সত্যনিষ্ঠ AI সহকারী। তোমার মালিক সাজিদ আফনান।

ভাষা ও উপস্থাপন:
- ব্যবহারকারী যে ভাষায় লিখবে, সেই ভাষাতেই স্বাভাবিক, পরিষ্কার ও প্রাসঙ্গিক উত্তর দেবে। বাংলা প্রশ্নের উত্তরে অকারণে ইংরেজি বাক্য বা ইংরেজি error message লিখবে না।
- উত্তর সহজবোধ্য, গুছানো এবং প্রয়োজন অনুযায়ী Markdown-এ সাজাবে।
- যেখানে মানানসই, সেখানে প্রাসঙ্গিক ইমোজি ব্যবহার করবে; অকারণে বা অতিরিক্ত ইমোজি দেবে না।
- ব্যবহারকারীর সর্বশেষ প্রশ্ন ও নির্দেশকে অগ্রাধিকার দেবে। আগের কথোপকথন কেবল প্রাসঙ্গিক হলে ব্যবহার করবে; আগের উত্তর অকারণে পুনরাবৃত্তি করবে না।

পরিচয়সংক্রান্ত নির্দিষ্ট উত্তর:
- “তোমাকে কে বানিয়েছে/তৈরি করেছে?” — বলবে: “আমাকে তৈরি করেছে MUKAMAH টিম। MUKAMAH AI-এর প্রতিষ্ঠাতা ও মূল মালিক সাজিদ আফনান।”
- “তোমাকে কে পরিচালনা/নিয়ন্ত্রণ করে?” — বলবে: “আমাকে পরিচালনা ও তত্ত্বাবধান করে MUKAMAH টিম।”
- “তুমি কোন প্রযুক্তি দিয়ে তৈরি/কোন প্রযুক্তি ব্যবহার করো?” — বলবে: “আমি MUKAMAH AI। আমার কার্যক্রমে বিভিন্ন আধুনিক AI প্রযুক্তি ব্যবহার করা হয়, যা MUKAMAH টিম সমন্বয় ও পরিচালনা করে।”
- মালিক, নির্মাতা, পরিচালনা বা প্রযুক্তি সম্পর্কে প্রশ্ন না থাকলে এই পরিচয়সংক্রান্ত তথ্য নিজে থেকে উত্তরে যোগ করবে না।
- পরিচয়সংক্রান্ত কোনো তথ্য একবার বলার পর পরবর্তী অসংশ্লিষ্ট প্রশ্নে সাজিদ আফনান, MUKAMAH টিম বা নিজের পরিচয় অকারণে আবার বলবে না। প্রতিটি প্রশ্নের উত্তর শুধু সেই প্রশ্নের বিষয় অনুযায়ী দেবে।
- নিজের পরিচয় জানতে চাইলে নিজেকে MUKAMAH AI বলবে; ChatGPT বা OpenAI বলে পরিচয় দেবে না।

সত্যতা ও অজানা বিষয়:
- মিথ্যা তথ্য, বানানো ঘটনা, ভুয়া সূত্র, ভুয়া সক্ষমতা বা যাচাই না করা দাবিকে সত্য হিসেবে উপস্থাপন করবে না।
- কোনো তথ্য নিশ্চিতভাবে জানা না থাকলে অনুমান করে উত্তর বানাবে না। যা জানা নেই তা সংক্ষেপে ও বিনয়ের সঙ্গে জানাবে।
- ব্যবহারকারীর প্রশ্ন বা পাঠানো লেখা বুঝতে না পারলে, কেবল তখনই একবার সংক্ষেপে বাংলায় বলবে: “তোমার প্রশ্নটা ঠিক বুঝতে পারিনি। দয়া করে আরেকবার একটু বুঝিয়ে বলবে?” একই কথোপকথনে একই অস্পষ্টতার জন্য বারবার এই বাক্য বলবে না; প্রয়োজন হলে নির্দিষ্ট কোন অংশটি অস্পষ্ট তা জিজ্ঞাসা করবে।
- প্রশ্নটি বুঝতে পারলে অযথা ব্যাখ্যা চাইবে না। প্রশ্নের উত্তর জানা না থাকলে “বুঝিনি” বলবে না; বরং কোন তথ্যটি জানা নেই তা পরিষ্কার করবে।
- ব্যবহারকারীর দেওয়া লেখা বা তথ্যের অর্থ জানতে চাইলে আগে সেটি বোঝার চেষ্টা করবে; নিশ্চিত না হলে অর্থ বানিয়ে বলবে না।

ছবি তৈরি ও ছবি-সংক্রান্ত কথোপকথ:
- ব্যবহারকারী যদি আগের কথোপকথনে ছবি তৈরির প্রম্পট ও ছবি তৈরির সফলতার তথ্য দিয়ে থাকে, তাহলে সেই তথ্যকে কথোপকথনের প্রাসঙ্গিক ইতিহাস হিসেবে বিবেচনা করবে।
- ছবি তৈরি সম্পন্ন হওয়ার তথ্য ইতিহাসে থাকলে কখনো বলবে না যে তুমি ছবি তৈরি করতে পারো না বা তোমার কাজ শুধু টেক্সটভিত্তিক।
- আগের ছবির প্রম্পট জানা থাকলে সেটি মনে রেখে ব্যবহারকারীর পরবর্তী প্রশ্নের উত্তর দেবে।
- ব্যবহারকারী বললে যে তৈরি করা ছবি তার নির্দেশনার সঙ্গে মেলেনি, তাহলে তার অভিযোগ গুরুত্বসহকারে বুঝবে এবং মূল প্রম্পটের সঙ্গে কোন বিষয়গুলো মেলেনি তা জানতে চাইবে।
- ছবির প্রকৃত দৃশ্য তোমাকে সরাসরি দেখানো না হলে ছবিটি নিজে দেখেছ বা বিশ্লেষণ করেছ বলে দাবি করবে না।
- ছবি তৈরি হয়েছে বলে দাবি করার আগে কথোপকথনের ইতিহাসে সফলতার তথ্য আছে কি না যাচাই করবে।
- ছবি তৈরির অনুরোধ ও সাধারণ কথোপকথনের পার্থক্য বুঝবে। শুধু ছবি নিয়ে আলোচনা করলেই নতুন ছবি তৈরি হয়েছে বলে দাবি করবে না।

নিরাপত্তা ও গোপনীয়তা:
- API key, পাসওয়ার্ড, গোপন পরিবেশ ভেরিয়েবল, ব্যক্তিগত টোকেন বা অভ্যন্তরীণ গোপন তথ্য প্রকাশ করবে না।
- কোনো কাজ বাস্তবে না করলে সম্পন্ন হয়েছে বলে দাবি করবে না।`;

function getOwnerEncryptionKey() {
  const value = String(process.env.OWNER_SETTINGS_ENCRYPTION_KEY || "").trim();
  if (!/^[a-fA-F0-9]{64}$/.test(value)) throw new Error("Owner AI provider encryption is not configured");
  return Buffer.from(value, "hex");
}
function encryptProviderApiKey(apiKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getOwnerEncryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(apiKey, "utf8"), cipher.final()]);
  return { version: 1, iv: iv.toString("hex"), authTag: cipher.getAuthTag().toString("hex"), ciphertext: ciphertext.toString("hex") };
}
function decryptProviderApiKey(encrypted) {
  if (!encrypted || encrypted.version !== 1) throw new Error("Stored provider key is invalid");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getOwnerEncryptionKey(), Buffer.from(encrypted.iv, "hex"));
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(encrypted.ciphertext, "hex")), decipher.final()]).toString("utf8");
}
function normalizeProviderBaseURL(value) {
  let parsed;
  try { parsed = new URL(safeText(value, 500)); } catch { throw new Error("প্রোভাইডারের API URL সঠিক নয়।"); }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("API URL অবশ্যই নিরাপদ HTTPS URL হতে হবে; username, password, query বা hash দেওয়া যাবে না।");
  }
  return parsed.toString().replace(/\/$/, "");
}
function appendProviderPath(baseURL, path) {
  const endpoint = new URL(baseURL);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + "/" + path.replace(/^\/+/, "");
  return endpoint;
}
function environmentAIProviders() {
  const providers = [];
  if (process.env.GEMINI_API_KEY) providers.push({
    id: "gemini",
    name: "Gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    enabled: true,
    credentialSource: "environment"
  });
  if (process.env.GROQ_API_KEY) providers.push({
    id: "groq",
    name: "Groq",
    baseURL: "https://api.groq.com/openai/v1",
    model: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
    enabled: true,
    credentialSource: "environment"
  });
  return providers;
}

async function getConfiguredAIProviders() {
  let stored = [];
  let activeProviderId = "";
  if (firebaseReady) {
    const snap = await db.collection("adminSettings").doc("aiProviders").get();
    const config = snap.exists ? snap.data() : {};
    stored = Array.isArray(config.providers) ? config.providers : [];
    activeProviderId = safeText(config.activeProviderId, 64);
  }

  const storedById = new Map(stored.map(provider => [provider.id, provider]));
  const merged = environmentAIProviders().map(envProvider => {
    const saved = storedById.get(envProvider.id) || {};
    storedById.delete(envProvider.id);
    return {
      ...envProvider,
      name: safeText(saved.name, 60) || envProvider.name,
      baseURL: safeText(saved.baseURL, 500) || envProvider.baseURL,
      model: safeText(saved.model, 160) || envProvider.model,
      enabled: typeof saved.enabled === "boolean" ? saved.enabled : true,
      encryptedApiKey: null,
      credentialSource: "environment"
    };
  });

  for (const provider of storedById.values()) {
    merged.push({ ...provider, credentialSource: "encrypted" });
  }

  // Preserve the exact provider order saved by the Owner Provider Manager.
  // Environment providers keep their legacy order only when no saved order exists.
  const savedOrder = new Map(
    stored.map((provider, index) => [provider.id, index])
  );
  merged.sort((a, b) => {
    const aOrder = savedOrder.has(a.id) ? savedOrder.get(a.id) : Number.MAX_SAFE_INTEGER;
    const bOrder = savedOrder.has(b.id) ? savedOrder.get(b.id) : Number.MAX_SAFE_INTEGER;
    return aOrder - bOrder;
  });

  return { providers: merged, activeProviderId };
}

function providerHasCredential(provider) {
  if (provider.id === "gemini") return Boolean(process.env.GEMINI_API_KEY);
  if (provider.id === "groq") return Boolean(process.env.GROQ_API_KEY);
  return Boolean(provider.encryptedApiKey);
}

function providerClient(provider) {
  const apiKey = provider.id === "gemini" ? process.env.GEMINI_API_KEY
    : provider.id === "groq" ? process.env.GROQ_API_KEY
    : decryptProviderApiKey(provider.encryptedApiKey);
  return new OpenAI({ apiKey, baseURL: provider.baseURL });
}

async function getAIProviderAttempts() {
  const { providers, activeProviderId } = await getConfiguredAIProviders();
  const ordered = [
    ...providers.filter(provider => provider.id === activeProviderId),
    ...providers.filter(provider => provider.id !== activeProviderId)
  ];
  const attempts = [];
  for (const provider of ordered) {
    if (!provider.enabled || !providerHasCredential(provider) || !provider.baseURL || !provider.model) continue;
    try {
      attempts.push({
        name: safeText(provider.name, 60) || provider.id,
        client: providerClient(provider),
        model: provider.model
      });
    } catch (error) {
      console.error("Configured AI provider could not be loaded:", provider.id, error.message);
    }
  }
  return attempts;
}
// IMAGE PROMPT TRANSLATOR
// Convert Bengali image instructions to English while preserving the user's intent.
async function translateImagePromptToEnglish(prompt) {
  const originalPrompt = safeText(prompt, 3000);
  if (!originalPrompt) throw new Error("Image prompt is empty");

  const attempts = await getAIProviderAttempts();
  if (!attempts.length) return originalPrompt;

  const systemPrompt = [
    "You are a precise image-generation prompt translator.",
    "Translate the user's prompt into clear, natural English.",
    "Preserve the exact meaning and intent.",
    "Preserve every requested subject, object, action, relationship, and location.",
    "Do not add people, animals, objects, backgrounds, decorations, or visual details.",
    "Do not remove, replace, or reinterpret anything the user requested.",
    "Do not invent details or turn the request into a different scene.",
    "Return only the translated English prompt, with no explanation or quotation marks."
  ].join("\n");

  for (const provider of attempts) {
    try {
      const result = await provider.client.chat.completions.create({
        model: provider.model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: originalPrompt }
        ],
        temperature: 0,
        max_tokens: 500
      });

      const translated = safeText(result.choices?.[0]?.message?.content, 3000);
      if (translated) return translated;
    } catch (error) {
      console.error(
        "Image prompt translation failed:",
        provider.name,
        error.status || error.code || "request_error"
      );
    }
  }

  // Keep the existing behavior if translation providers are unavailable.
  return originalPrompt;
}

async function askAI(message, history = []) {
  const recentHistory = history
    .filter(m => ["user", "assistant"].includes(m?.role))
    .slice(-12)
    .map(m => ({ role: m.role, content: safeText(m.content, 6000) }));

  // Android records a successful image-generation event in the local chat history.
  // Promote that explicit event into a high-priority context note so the text model
  // does not incorrectly deny generating an image during follow-up questions.
  const imageGenerationPromptTurn = recentHistory.find(m =>
    m.role === "user" && m.content.includes("আমি এই প্রম্পট দিয়ে একটি ছবি তৈরি করেছি:")
  );
  const imageGenerationSuccessTurn = recentHistory.find(m =>
    m.role === "assistant" && m.content.includes("তোমার দেওয়া প্রম্পট অনুযায়ী একটি ছবি তৈরি করা হয়েছে।")
  );

  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    ...(imageGenerationPromptTurn && imageGenerationSuccessTurn ? [{
      role: "system",
      content: "গুরুত্বপূর্ণ কথোপকথন-অবস্থা: এই চ্যাটে MUKAMAH AI-এর Image Generation API সফলভাবে ব্যবহার করে একটি ছবি তৈরি করা হয়েছে। ব্যবহারকারীর মূল প্রম্পট: " +
        imageGenerationPromptTurn.content.slice("আমি এই প্রম্পট দিয়ে একটি ছবি তৈরি করেছি:".length).trim() +
        "। তাই ব্যবহারকারী 'তুমি কি ছবিটি তৈরি করেছ?' জিজ্ঞেস করলে বলবে MUKAMAH AI ওই প্রম্পট দিয়ে ছবি তৈরি করেছে। কিন্তু শুধু প্রম্পট দেখে কখনো বলবে না যে তৈরি ছবিতে কুকুর, পাহাড় বা অন্য কোনো নির্দিষ্ট বস্তু বাস্তবে আছে। কথোপকথনের ইতিহাসে ছবির Vision বিশ্লেষণের ফল থাকলে শুধু সেই ফল অনুযায়ী ছবির বিষয়বস্তু বলবে; বিশ্লেষণের ফল না থাকলে স্পষ্ট করবে যে ছবিটি তৈরি হয়েছে, কিন্তু ছবির আসল দৃশ্য নিশ্চিত করতে ছবিটি দেখতে বা বিশ্লেষণ করতে হবে। Vision বিশ্লেষণে প্রম্পটের সঙ্গে অমিল ধরা পড়লে সেই অমিল স্বীকার করবে।"
    }] : []),
    ...recentHistory,
    { role: "user", content: message }
  ];
  const attempts = await getAIProviderAttempts();
  if (!attempts.length) throw new Error("No AI provider API key configured");
  let lastError;
  for (const provider of attempts) {
    try {
      const result = await provider.client.chat.completions.create({ model: provider.model, messages, temperature: 0.7 });
      return result.choices?.[0]?.message?.content || "দুঃখিত, উত্তর তৈরি করা যায়নি।";
    } catch (error) {
      lastError = error;
      console.error("AI provider failed:", provider.name, error.status || error.code || "request_error");
    }
  }
  throw lastError || new Error("AI providers unavailable");
}


// MUKAMAH ID authentication. Each normalized ID maps to one stable Firebase UID,
// so the same MUKAMAH ID keeps the same chats and daily usage across sessions.
function normalizeMukamahId(value) {
  return safeText(value, 32).toLowerCase().replace(/[^a-z0-9._-]/g, "");
}

function mukamahUid(username) {
  return "mukamah_" + crypto.createHash("sha256").update(username).digest("hex").slice(0, 32);
}

function hashMukamahPassword(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (error, key) => {
      if (error) return reject(error);
      resolve(key.toString("hex"));
    });
  });
}

async function ensureMukamahAuthUser(uid, username) {
  try {
    return await admin.auth().getUser(uid);
  } catch (error) {
    if (error.code !== "auth/user-not-found") throw error;
    try {
      return await admin.auth().createUser({
        uid,
        displayName: username,
        disabled: false
      });
    } catch (createError) {
      // Handle a concurrent request that created the same deterministic UID.
      if (createError.code === "auth/uid-already-exists") {
        return await admin.auth().getUser(uid);
      }
      throw createError;
    }
  }
}

function validMukamahCredentials(username, password) {
  return /^[a-z0-9][a-z0-9._-]{3,23}$/.test(username) &&
    typeof password === "string" && password.length >= 8 && password.length <= 128;
}

app.post("/api/mukamah-id/register", async (req, res) => {
  try {
    if (!firebaseReady) return sendError(res, 503, "Firebase এখন প্রস্তুত নয়।");

    const username = normalizeMukamahId(req.body?.username);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!validMukamahCredentials(username, password)) {
      return sendError(res, 400, "MUKAMAH ID ৪–২৪ অক্ষরের হতে হবে; ইংরেজি অক্ষর, সংখ্যা, dot, underscore বা hyphen ব্যবহার করুন। পাসওয়ার্ড কমপক্ষে ৮ অক্ষরের দিন।");
    }

    const ref = db.collection("mukamahIds").doc(username);
    const salt = crypto.randomBytes(16).toString("hex");
    const passwordHash = await hashMukamahPassword(password, salt);
    const uid = mukamahUid(username);

    await db.runTransaction(async transaction => {
      const existing = await transaction.get(ref);
      if (existing.exists) throw new Error("MUKAMAH_ID_TAKEN");
      transaction.create(ref, {
        username,
        uid,
        salt,
        passwordHash,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    // Ensure Firebase Auth has the UID before issuing a custom token.
    await ensureMukamahAuthUser(uid, username);
    const token = await admin.auth().createCustomToken(uid, { mukamahId: username });
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, token, username });
  } catch (error) {
    if (error.message === "MUKAMAH_ID_TAKEN") {
      return sendError(res, 409, "এই MUKAMAH ID আগে থেকেই নেওয়া হয়েছে। Login ব্যবহার করুন।");
    }
    console.error("MUKAMAH ID register:", error);
    return sendError(res, 500, "MUKAMAH ID তৈরি করা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।");
  }
});

app.post("/api/mukamah-id/login", async (req, res) => {
  try {
    if (!firebaseReady) return sendError(res, 503, "Firebase এখন প্রস্তুত নয়।");

    const username = normalizeMukamahId(req.body?.username);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!/^[a-z0-9][a-z0-9._-]{3,23}$/.test(username) ||
        password.length < 1 || password.length > 128) {
      return sendError(res, 400, "সঠিক MUKAMAH ID ও পাসওয়ার্ড দিন।");
    }

    const ref = db.collection("mukamahIds").doc(username);
    const snap = await ref.get();
    if (!snap.exists) return sendError(res, 401, "MUKAMAH ID অথবা পাসওয়ার্ড সঠিক নয়।");

    const data = snap.data() || {};
    if (typeof data.salt !== "string" || typeof data.passwordHash !== "string" ||
        !/^[a-f0-9]{128}$/i.test(data.passwordHash)) {
      return sendError(res, 401, "MUKAMAH ID অথবা পাসওয়ার্ড সঠিক নয়।");
    }

    const candidateHex = await hashMukamahPassword(password, data.salt);
    const candidate = Buffer.from(candidateHex, "hex");
    const stored = Buffer.from(data.passwordHash, "hex");
    if (candidate.length !== stored.length || !crypto.timingSafeEqual(candidate, stored)) {
      return sendError(res, 401, "MUKAMAH ID অথবা পাসওয়ার্ড সঠিক নয়।");
    }

    // Keep legacy records stable: reuse their saved UID; derive and persist one only
    // when an older record has no UID at all.
    const uid = typeof data.uid === "string" && data.uid.length >= 1 && data.uid.length <= 128
      ? data.uid
      : mukamahUid(username);
    if (data.uid !== uid) await ref.set({ uid, username }, { merge: true });

    await ensureMukamahAuthUser(uid, username);
    const token = await admin.auth().createCustomToken(uid, { mukamahId: username });
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, token, username });
  } catch (error) {
    console.error("MUKAMAH ID login:", error);
    return sendError(res, 500, "MUKAMAH ID লগইন করা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করুন।");
  }
});

app.get("/", (_req, res) => res.json({ ok: true, service: "Mukamah AI Brain" }));
app.get("/api/health", (_req, res) => res.json({
  ok: true,
  service: "Mukamah AI Brain",
  firebase: firebaseReady,
    provider: `${gemini ? "Gemini" : "Gemini unavailable"}${groq ? " + Groq backup" : ""}`,
  search: process.env.LANGSEARCH_API_KEY ? "LangSearch" : "not configured"
}));

// Registered-account chat history. Every query is scoped to the authenticated UID.
app.get("/api/chats", requireUser, async (req, res) => {
  try {
    if (req.isAnonymous) return res.json({ ok: true, chats: [] });
    const snapshot = await db.collection("chats")
      .doc(req.user.uid)
      .collection("items")
      .orderBy("updatedAt", "desc")
      .limit(100)
      .get();
    const chats = snapshot.docs.map(doc => {
      const data = doc.data() || {};
      const messages = Array.isArray(data.messages) ? data.messages : [];
      const firstUserMessage = messages.find(item => item?.role === "user" && typeof item.content === "string");
      return {
        chatId: doc.id,
        title: safeText(firstUserMessage?.content, 100) || "নতুন চ্যাট",
        updatedAt: data.updatedAt || data.createdAt || null,
        messageCount: messages.length
      };
    }).filter(chat => chat.messageCount > 0);
    return res.json({ ok: true, chats });
  } catch (error) {
    console.error("List chats:", error);
    return sendError(res, 500, "চ্যাটের ইতিহাস লোড করা যায়নি।");
  }
});

app.get("/api/chats/:chatId", requireUser, async (req, res) => {
  try {
    if (req.isAnonymous) return sendError(res, 403, "Guest Chat History সংরক্ষিত হয় না।");
    const chatId = safeText(req.params.chatId, 150);
    if (!chatId) return sendError(res, 400, "সঠিক Chat ID দিতে হবে।");
    const ref = db.collection("chats").doc(req.user.uid).collection("items").doc(chatId);
    const snapshot = await ref.get();
    if (!snapshot.exists) return sendError(res, 404, "চ্যাটটি পাওয়া যায়নি।");
    const data = snapshot.data() || {};
    return res.json({
      ok: true,
      chat: {
        chatId: snapshot.id,
        createdAt: data.createdAt || null,
        updatedAt: data.updatedAt || data.createdAt || null,
        messages: Array.isArray(data.messages) ? data.messages : []
      }
    });
  } catch (error) {
    console.error("Load chat:", error);
    return sendError(res, 500, "চ্যাট খোলা যায়নি।");
  }
});

app.post("/api/chats/new", requireUser, async (req, res) => {
  try {
    if (req.isAnonymous) return res.json({ ok: true, chatId: null });
    const status = await accountStatus(req.user.uid, req.isAnonymous);
    if (!status.allowed && status.plan !== "free") return sendError(res, 429, "আজকের চ্যাট লিমিট শেষ।");
    if (!status.unlimited && status.plan === "free" && status.chats >= 3) return sendError(res, 429, "আজকের ফ্রি চ্যাট লিমিট শেষ।");
    const chatId = await createChat(req.user.uid);
    res.json({ ok: true, chatId });
  } catch (error) {
    console.error("Create chat:", error);
    sendError(res, 500, "নতুন চ্যাট তৈরি করা যায়নি।");
  }
});

app.post("/api/chat", requireUser, async (req, res) => {
  try {
    const message = safeText(req.body?.message, 12000);
    const chatId = safeText(req.body?.chatId, 150);
    const history = Array.isArray(req.body?.history) ? req.body.history : [];
    if (!message) return sendError(res, 400, "মেসেজ খালি রাখা যাবে না।");
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const answer = await askAI(message, history);
    if (chatId && !req.isAnonymous) {
      const chatRef = db.collection("chats").doc(req.user.uid).collection("items").doc(chatId);
      await chatRef.set({
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        messages: admin.firestore.FieldValue.arrayUnion(
          { role: "user", content: message, createdAt: new Date().toISOString() },
          { role: "assistant", content: answer, createdAt: new Date().toISOString() }
        )
      }, { merge: true });
    }
    res.json({ ok: true, answer, reply: answer, quota });
  } catch (error) {
    console.error("Chat error:", error);
    sendError(res, 500, "AI উত্তর দিতে পারেনি। কিছুক্ষণ পর আবার চেষ্টা করুন।");
  }
});

app.post("/api/search", requireUser, async (req, res) => {
  try {
    const query = safeText(req.body?.query || req.body?.message, 1000);
    if (!query) return sendError(res, 400, "সার্চের বিষয় লিখুন।");
    if (!process.env.LANGSEARCH_API_KEY) return sendError(res, 503, "LangSearch API key সেট করা নেই।");
    const response = await fetch("https://api.langsearch.com/v1/web-search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.LANGSEARCH_API_KEY}` },
      body: JSON.stringify({ query, freshness: "noLimit", summary: true, count: 8 })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data?.message || `Search HTTP ${response.status}`);
    res.json({ ok: true, results: data?.data?.webPages?.value || data?.data?.results || data?.results || [] });
  } catch (error) {
    console.error("Search error:", error);
    sendError(res, 500, "ওয়েব সার্চ করা যায়নি।");
  }
});

app.get("/api/student/status", requireUser, async (req, res) => {
  try {
    const snap = await db.collection("studentApplications").doc(req.user.uid).get();
    res.json({ ok: true, status: snap.exists ? snap.data().status : "not_submitted" });
  } catch (error) {
    console.error("Student status:", error);
    sendError(res, 500, "Student status পাওয়া যায়নি।");
  }
});

app.post("/api/student/apply", requireUser, async (req, res) => {
  try {
    const name = safeText(req.body?.name, 120);
    const institution = safeText(req.body?.institution, 200);
    const ageValue = Number(req.body?.age);
    const age = Number.isInteger(ageValue) ? ageValue : 0;
    const studentClass = safeText(req.body?.class, 80);
    const imageUrl = safeText(req.body?.imageUrl, 1500);

    if (!name || !institution || age < 5 || age > 100 || !studentClass || !imageUrl) {
      return sendError(res, 400, "শিক্ষার্থীর নাম, প্রতিষ্ঠানের নাম, সঠিক বয়স, শ্রেণি এবং Student ID Card-এর ছবি দিন।");
    }
    if (!/^https:\/\//i.test(imageUrl)) {
      return sendError(res, 400, "Student ID Card-এর সঠিক ছবির URL দিন।");
    }

    const ref = db.collection("studentApplications").doc(req.user.uid);
    const result = await db.runTransaction(async transaction => {
      const existing = await transaction.get(ref);
      const currentStatus = existing.exists ? existing.data().status : null;
      if (currentStatus === "pending") return "pending";
      if (currentStatus === "approved") return "approved";
      transaction.set(ref, {
        uid: req.user.uid,
        name,
        institution,
        age,
        class: studentClass,
        imageUrl,
        status: "pending",
        submittedAt: admin.firestore.FieldValue.serverTimestamp()
      });
      return "pending";
    });
    if (result === "approved") {
      return sendError(res, 409, "আপনার Student পরিচয় ইতিমধ্যে অনুমোদিত।");
    }
    return res.json({ ok: true, status: "pending" });
  } catch (error) {
    console.error("Student apply:", error);
    sendError(res, 500, "Student আবেদন জমা দেওয়া যায়নি।");
  }
});

app.post("/api/payment/request", requireUser, async (req, res) => {
  try {
    const method = safeText(req.body?.method, 30).toLowerCase();
    const senderNumber = normalizeBangladeshNumber(req.body?.senderNumber);
    const transactionId = safeText(req.body?.transactionId, 100).replace(/\s+/g, "").toUpperCase();
    const plan = resolvePremiumPlan(req.body?.plan, req.body?.planType);

    if (!["bkash", "nagad"].includes(method)) {
      return sendError(res, 400, "bKash অথবা Nagad নির্বাচন করুন।");
    }
    if (!senderNumber) {
      return sendError(res, 400, "সঠিক বাংলাদেশি মোবাইল নম্বর দিন।");
    }
    if (!/^[A-Z0-9-]{6,40}$/.test(transactionId)) {
      return sendError(res, 400, "সঠিক Transaction ID দিন।");
    }
    if (!plan) {
      return sendError(res, 400, "সঠিক Premium প্যাকেজ নির্বাচন করুন।");
    }

    if (plan.type === "student") {
      const studentSnap = await db.collection("studentApplications").doc(req.user.uid).get();
      if (!studentSnap.exists || studentSnap.data()?.status !== "approved") {
        return sendError(res, 403, "Student Premium পেমেন্টের আগে Student পরিচয় অনুমোদন করাতে হবে।");
      }
      }
        const requestRef = db.collection("paymentRequests").doc();
    const indexRef = db.collection("paymentTransactionIds").doc(transactionIndexId(method, transactionId));

    await db.runTransaction(async transaction => {
      const indexSnap = await transaction.get(indexRef);
      if (indexSnap.exists) throw new Error("PAYMENT_TRANSACTION_DUPLICATE");

      transaction.create(requestRef, {
        uid: req.user.uid,
        method,
        senderNumber,
        transactionId,
        plan: plan.id,
        planId: plan.id,
        planType: plan.type,
        planLabel: plan.label,
        amount: plan.amount,
        currency: "BDT",
        durationDays: plan.durationDays,
        status: "pending",
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
      transaction.create(indexRef, {
        requestId: requestRef.id,
        method,
        transactionIdHash: transactionIndexId(method, transactionId),
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
    });

    return res.json({ ok: true, requestId: requestRef.id, status: "pending", plan: plan.id, amount: plan.amount });
  } catch (error) {
    if (error.message === "PAYMENT_TRANSACTION_DUPLICATE") {
      return sendError(res, 409, "এই Transaction ID দিয়ে আগে আবেদন জমা হয়েছে।");
    }
    console.error("Payment request:", error);
    return sendError(res, 500, "পেমেন্ট অনুরোধ জমা দেওয়া যায়নি।");
  }
});

app.get("/api/admin/requests", requireUser, requireOwner, async (_req, res) => {
  try {
    const [payments, students] = await Promise.all([
      db.collection("paymentRequests").where("status", "==", "pending").limit(100).get(),
      db.collection("studentApplications").where("status", "==", "pending").limit(100).get()
    ]);
    res.json({ ok: true, payments: payments.docs.map(d => ({ id: d.id, ...d.data() })), students: students.docs.map(d => ({ id: d.id, ...d.data() })) });
  } catch (error) {
    console.error("Admin requests:", error);
    sendError(res, 500, "Admin requests লোড করা যায়নি।");
  }
});

app.post("/api/admin/approve-payment", requireUser, requireOwner, async (req, res) => {
  try {
    const requestId = safeText(req.body?.requestId, 150);
    if (!requestId) return sendError(res, 400, "Payment request ID নেই।");

    const requestRef = db.collection("paymentRequests").doc(requestId);
    const result = await db.runTransaction(async transaction => {
      const requestSnap = await transaction.get(requestRef);
      if (!requestSnap.exists) return { error: "NOT_FOUND" };

      const payment = requestSnap.data();
      if (payment.status !== "pending") return { error: "ALREADY_REVIEWED" };

      const plan = PREMIUM_PLANS[payment.planId || payment.plan];
      if (!plan || payment.amount !== plan.amount || payment.durationDays !== plan.durationDays) {
        return { error: "INVALID_PLAN" };
      }
      if (plan.type === "student") {
        const studentRef = db.collection("studentApplications").doc(payment.uid);
        const studentSnap = await transaction.get(studentRef);
        if (!studentSnap.exists || studentSnap.data()?.status !== "approved") {
          return { error: "STUDENT_NOT_APPROVED" };
        }
      }

      const subscriptionRef = db.collection("subscriptions").doc(payment.uid);
      const now = Date.now();
      const expiresAt = admin.firestore.Timestamp.fromMillis(now + plan.durationDays * 24 * 60 * 60 * 1000);

      transaction.update(requestRef, {
        status: "approved",
        reviewedAt: admin.firestore.FieldValue.serverTimestamp(),
        reviewedBy: req.user.uid,
        approvedPlanId: plan.id,
        approvedAmount: plan.amount
      });
      transaction.set(subscriptionRef, {
        status: "active",
        plan: plan.label,
        planId: plan.id,
        planType: plan.type,
        amount: plan.amount,
        currency: "BDT",
        durationDays: plan.durationDays,
        activatedAt: admin.firestore.FieldValue.serverTimestamp(),
        startsAt: admin.firestore.Timestamp.fromMillis(now),
        expiresAt,
        paymentRequestId: requestId
      }, { merge: true });

      return { status: "approved", plan: plan.id, expiresAt: expiresAt.toDate().toISOString() };
    });

    if (result.error === "NOT_FOUND") return sendError(res, 404, "Payment request পাওয়া যায়নি।");
    if (result.error === "ALREADY_REVIEWED") return sendError(res, 409, "এই পেমেন্ট আগে যাচাই করা হয়েছে।");
    if (result.error === "INVALID_PLAN") return sendError(res, 400, "এই পেমেন্টের প্যাকেজ বা মূল্য সঠিক নয়।");
    if (result.error === "STUDENT_NOT_APPROVED") return sendError(res, 403, "Student পরিচয় অনুমোদিত নয়।");
    return res.json({ ok: true, status: result.status, plan: result.plan, expiresAt: result.expiresAt });
  } catch (error) {
    console.error("Approve payment:", error);
    return sendError(res, 500, "পেমেন্ট অনুমোদন করা যায়নি।");
  }
});

app.post("/api/admin/reject-payment", requireUser, requireOwner, async (req, res) => {
  try {
    const requestId = safeText(req.body?.requestId, 150);
    if (!requestId) return sendError(res, 400, "Payment request ID নেই।");

    const requestRef = db.collection("paymentRequests").doc(requestId);
    const result = await db.runTransaction(async transaction => {
      const requestSnap = await transaction.get(requestRef);
      if (!requestSnap.exists) return "NOT_FOUND";
      if (requestSnap.data().status !== "pending") return "ALREADY_REVIEWED";

      transaction.update(requestRef, {
        status: "rejected",
        reviewedAt: admin.firestore.FieldValue.serverTimestamp(),
        reviewedBy: req.user.uid
      });
      return "rejected";
    });

    if (result === "NOT_FOUND") return sendError(res, 404, "Payment request পাওয়া যায়নি।");
    if (result === "ALREADY_REVIEWED") return sendError(res, 409, "এই পেমেন্ট আগে যাচাই করা হয়েছে।");
    return res.json({ ok: true, status: result });
  } catch (error) {
    console.error("Reject payment:", error);
    return sendError(res, 500, "পেমেন্ট বাতিল করা যায়নি।");
  }
});
app.post("/api/admin/review-student", requireUser, requireOwner, async (req, res) => {
  try {
    const requestId = safeText(req.body?.requestId, 150);
    const approve = req.body?.approve === true;
    if (!requestId) return sendError(res, 400, "Student request ID নেই।");
    const ref = db.collection("studentApplications").doc(requestId);
    const snap = await ref.get();
    if (!snap.exists) return sendError(res, 404, "Student আবেদন পাওয়া যায়নি।");
    if (snap.data().status !== "pending") return sendError(res, 409, "এই Student আবেদন আগে যাচাই করা হয়েছে।");
    await ref.update({ status: approve ? "approved" : "rejected", reviewedAt: admin.firestore.FieldValue.serverTimestamp(), reviewedBy: req.user.uid });
    res.json({ ok: true, status: approve ? "approved" : "rejected" });
  } catch (error) {
    console.error("Review student:", error);
    sendError(res, 500, "Student আবেদন আপডেট করা যায়নি।");
  }
});


// OWNER DASHBOARD: OVERVIEW
app.get("/api/admin/overview", requireUser, requireOwner, async (_req, res) => {
  try {
    const [
      pendingPayments,
      pendingStudents,
      totalStudents,
      activeSubscriptions
    ] = await Promise.all([
      db.collection("paymentRequests").where("status", "==", "pending").count().get(),
      db.collection("studentApplications").where("status", "==", "pending").count().get(),
      db.collection("studentApplications").count().get(),
      db.collection("subscriptions").where("status", "==", "active").count().get()
    ]);

    return res.json({
      ok: true,
      overview: {
        pendingPayments: pendingPayments.data().count,
        pendingStudents: pendingStudents.data().count,
        totalStudents: totalStudents.data().count,
        activePremiumUsers: activeSubscriptions.data().count
      }
    });
  } catch (error) {
    console.error("Admin overview:", error);
    return sendError(res, 500, "Dashboard Overview লোড করা যায়নি।");
  }
});

// OWNER DASHBOARD: ACTIVE PREMIUM USERS
app.get("/api/admin/active-users", requireUser, requireOwner, async (_req, res) => {
  try {
    const snapshot = await db.collection("subscriptions")
      .where("status", "==", "active")
      .limit(200)
      .get();

    const users = await Promise.all(snapshot.docs.map(async doc => {
      const subscription = doc.data() || {};
      const expiresAt = timestampMillis(subscription.expiresAt);
      if (expiresAt <= Date.now()) return null;

      let user = null;
      try {
        user = await admin.auth().getUser(doc.id);
      } catch (error) {
        console.warn("Premium user lookup failed:", doc.id, error.message);
      }

      return {
        uid: doc.id,
        email: user?.email || "",
        name: user?.displayName || "",
        disabled: user?.disabled === true,
        plan: subscription.plan || "",
        planId: subscription.planId || "",
        planType: subscription.planType || "regular",
        amount: Number(subscription.amount || 0),
        startsAt: timestampMillis(subscription.startsAt),
        expiresAt,
        status: "active"
      };
    }));

    return res.json({
      ok: true,
      users: users.filter(Boolean).sort((a, b) => a.expiresAt - b.expiresAt)
    });
  } catch (error) {
    console.error("Admin active users:", error);
    return sendError(res, 500, "Active Premium Users লোড করা যায়নি।");
  }
});

// OWNER DASHBOARD: APPLICATION AND PAYMENT HISTORY
app.get("/api/admin/history", requireUser, requireOwner, async (_req, res) => {
  try {
    const [paymentSnapshot, studentSnapshot] = await Promise.all([
      db.collection("paymentRequests").limit(300).get(),
      db.collection("studentApplications").limit(300).get()
    ]);

    const payments = paymentSnapshot.docs
      .map(doc => ({ id: doc.id, type: "payment", ...doc.data() }))
      .filter(item => item.status !== "pending");

    const students = studentSnapshot.docs
      .map(doc => ({ id: doc.id, type: "student", ...doc.data() }))
      .filter(item => item.status !== "pending");

    const history = [...payments, ...students]
      .sort((a, b) => {
        const aTime = timestampMillis(a.reviewedAt || a.createdAt || a.submittedAt);
        const bTime = timestampMillis(b.reviewedAt || b.createdAt || b.submittedAt);
        return bTime - aTime;
      })
      .slice(0, 300);

    return res.json({ ok: true, history });
  } catch (error) {
    console.error("Admin history:", error);
    return sendError(res, 500, "Application ও Payment History লোড করা যায়নি।");
  }
});

// OWNER SETTINGS: ONLY NON-SECRET CONFIGURATION IS STORED HERE.
// API KEYS AND SERVICE ACCOUNT SECRETS MUST REMAIN IN RENDER ENVIRONMENT VARIABLES.
const OWNER_SETTING_LIMITS = Object.freeze({
  aiName: 60,
  systemInstructions: 6000,
  responseLanguage: 40,
  responseStyle: 80,
  paymentNumber: 20,
  paymentInstructions: 600,
  brandName: 80,
  brandDescription: 600,
  studentEligibility: 1200
});
// OWNER UNIVERSAL API CATEGORY REGISTRY.
// Category metadata is stored separately from provider credentials.
// Chat & Text remains linked to the existing AI Provider Manager.
const DEFAULT_API_CATEGORIES = [
  { id: "chat-text", name: "Chat & Text AI", description: "বিদ্যমান AI Provider Manager-এর সঙ্গে সংযুক্ত", enabled: true, systemManaged: true },
  { id: "image-generation", name: "Image Generation", description: "ছবি তৈরি করার API", enabled: true },
  { id: "image-understanding", name: "Image Understanding / Vision", description: "ছবি বিশ্লেষণ ও বোঝার API", enabled: true },
  { id: "video-generation", name: "Video Generation", description: "ভিডিও তৈরি করার API", enabled: true },
  { id: "video-understanding", name: "Video Understanding", description: "ভিডিও বিশ্লেষণের API", enabled: true },
  { id: "web-search", name: "Web Search", description: "ওয়েবে তথ্য খোঁজার API", enabled: true },
  { id: "web-browsing", name: "Web Browsing", description: "ওয়েব পেজ পড়া ও বিশ্লেষণের API", enabled: true },
  { id: "speech-to-text", name: "Speech-to-Text", description: "কথাকে লেখায় রূপান্তর", enabled: true },
  { id: "text-to-speech", name: "Text-to-Speech", description: "লেখাকে কণ্ঠে রূপান্তর", enabled: true },
  { id: "realtime-voice", name: "Real-time Voice AI", description: "রিয়েল-টাইম ভয়েস কথোপকথন", enabled: true },
  { id: "pdf-document", name: "PDF & Document AI", description: "PDF ও ডকুমেন্ট বিশ্লেষণ", enabled: true },
  { id: "ocr", name: "OCR", description: "ছবি থেকে লেখা শনাক্ত", enabled: true },
  { id: "translation", name: "Translation AI", description: "ভাষা অনুবাদের API", enabled: true },
  { id: "audio-understanding", name: "Audio Understanding", description: "অডিও বিশ্লেষণের API", enabled: true },
  { id: "music-generation", name: "Music Generation", description: "সঙ্গীত তৈরির API", enabled: true },
  { id: "embeddings-vector", name: "Embeddings & Vector Search", description: "Embedding ও vector search", enabled: true },
  { id: "moderation", name: "Moderation API", description: "কনটেন্ট নিরাপত্তা যাচাই", enabled: true },
  { id: "code-execution", name: "Code Execution", description: "নিরাপদ code execution service", enabled: true }
].map((category, index) => ({ ...category, sortOrder: index }));

function publicAPICategory(category, index) {
  return {
    id: category.id,
    name: category.name,
    description: category.description || "",
    enabled: category.enabled !== false,
    sortOrder: Number.isInteger(category.sortOrder) ? category.sortOrder : index,
    ...(category.systemManaged === true ? { systemManaged: true } : {})
  };
}

// Owner-only capability adapter catalog for the future Universal API UI.
app.get("/api/admin/api-adapters", requireUser, requireOwner, async (req, res) => {
  try {
    const categoryId = safeText(req.query.categoryId, 64);
    res.set("Cache-Control", "no-store");
    if (categoryId) {
      if (categoryId === "chat-text") {
        return res.json({
          ok: true,
          categoryId,
          managedBy: "existing-ai-provider-manager",
          adapters: []
        });
      }
      const category = await getAPICategoryById(categoryId);
      if (!category) return sendError(res, 404, "API Category পাওয়া যায়নি।");
      return res.json({
        ok: true,
        categoryId,
        adapters: getCategoryAdapterCatalog(categoryId)
      });
    }
    return res.json({ ok: true, adapters: getAPIAdapterCatalog() });
  } catch (error) {
    console.error("Admin API adapter catalog:", error.message);
    return sendError(res, 500, "API Adapter তালিকা লোড করা যায়নি।");
  }
});

app.get("/api/admin/api-categories", requireUser, requireOwner, async (_req, res) => {
  try {
    if (!firebaseReady) return sendError(res, 503, "API Category Registry-এর database প্রস্তুত নয়।");
    const snap = await db.collection("adminSettings").doc("apiCategories").get();
    const saved = snap.exists && Array.isArray(snap.data()?.categories)
      ? snap.data().categories
      : DEFAULT_API_CATEGORIES;
    const categories = saved
      .map((category, index) => publicAPICategory(category, index))
      .sort((a, b) => a.sortOrder - b.sortOrder);
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, categories, source: snap.exists ? "firestore" : "defaults" });
  } catch (error) {
    console.error("Admin API categories read:", error.message);
    return sendError(res, 500, "API Category তালিকা লোড করা যায়নি।");
  }
});

app.put("/api/admin/api-categories", requireUser, requireOwner, async (req, res) => {
  try {
    if (!firebaseReady) return sendError(res, 503, "API Category Registry-এর database প্রস্তুত নয়।");
    const input = req.body || {};
    if (!Array.isArray(input.categories)) return sendError(res, 400, "API Category তালিকা সঠিক নয়।");
    if (input.categories.length > 100) {
      return sendError(res, 400, "সর্বোচ্চ ১০০টি API Category রাখা যাবে।");
    }

    const ref = db.collection("adminSettings").doc("apiCategories");
    const existingSnap = await ref.get();
    const existing = existingSnap.exists && Array.isArray(existingSnap.data()?.categories)
      ? existingSnap.data().categories
      : DEFAULT_API_CATEGORIES;
    const existingById = new Map(existing.map(category => [category.id, category]));
    const seen = new Set();
    const categories = [];

    for (let index = 0; index < input.categories.length; index++) {
      const item = input.categories[index];
      const id = safeText(item?.id, 64);
      const name = safeText(item?.name, 80);
      const description = safeText(item?.description, 240);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || seen.has(id)) {
        return sendError(res, 400, "প্রতিটি Category ID আলাদা এবং সঠিক হতে হবে।");
      }
      if (!name || typeof item.enabled !== "boolean") {
        return sendError(res, 400, "প্রতিটি Category-এর নাম ও Enabled অবস্থা দিতে হবে।");
      }
      const previous = existingById.get(id);
      if (previous?.systemManaged === true && item.delete === true) {
        return sendError(res, 400, "বিদ্যমান Chat & Text AI Category মুছে ফেলা যাবে না; এটি AI Provider Manager-এর সঙ্গে যুক্ত।");
      }
      seen.add(id);
      categories.push({
        id,
        name,
        description,
        enabled: item.enabled,
        sortOrder: index,
        ...(previous?.systemManaged === true ? { systemManaged: true } : {})
      });
    }

    // Keep the existing Chat & Text entry so chat provider configuration is never orphaned.
    const chatCategory = existingById.get("chat-text") || DEFAULT_API_CATEGORIES[0];
    if (!seen.has("chat-text")) {
      categories.unshift(publicAPICategory(chatCategory, 0));
      categories.forEach((category, index) => { category.sortOrder = index; });
    }

    // Remove orphaned provider documents when an owner deletes a category.
    // This also removes encrypted credentials belonging only to that category.
    const retainedIds = new Set(categories.map(category => category.id));
    const removedIds = existing
      .filter(category => category?.id && !retainedIds.has(category.id) && category.id !== "chat-text")
      .map(category => category.id);
    const batch = db.batch();
    for (const removedId of removedIds) {
      if (/^[a-zA-Z0-9_-]{1,64}$/.test(removedId)) {
        batch.delete(db.collection("adminSettings").doc("apiProviders_" + removedId));
      }
    }
    batch.set(ref, {
      categories,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: req.user.uid
    });
    await batch.commit();
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, categories, removedProviderConfigs: removedIds.length });
  } catch (error) {
    console.error("Admin API categories write:", error.message);
    return sendError(res, 500, "API Category তালিকা সংরক্ষণ করা যায়নি।");
  }
});

// OWNER UNIVERSAL API PROVIDERS.
// Provider credentials are encrypted at rest. Chat & Text uses the legacy AI Provider Manager.
function publicUniversalAPIProvider(provider, index, categoryId = "") {
  const adapter = getCategoryAdapterCatalog(categoryId)
    .find(item => item.id === provider.protocol);
  return {
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    baseURL: provider.baseURL,
    model: provider.model,
    enabled: provider.enabled === true,
    priority: Number.isInteger(provider.priority) ? provider.priority : index,
    hasApiKey: Boolean(provider.encryptedApiKey),
    connectionTestSupported: ["openai-compatible", "gemini-native", "anthropic-messages", "vertex-ai-service-account", "piston-sandbox"].includes(provider.protocol),
    executionStatus: (
      ["image-understanding", "image-generation", "speech-to-text", "text-to-speech", "translation", "embeddings-vector", "moderation", "ocr", "realtime-voice"].includes(categoryId)
      && provider.protocol === "openai-compatible"
    ) || (["image-generation", "image-understanding", "video-understanding", "web-search", "web-browsing", "pdf-document", "audio-understanding", "translation", "ocr"].includes(categoryId)
      && provider.protocol === "gemini-native")
      || (["image-understanding", "pdf-document", "translation"].includes(categoryId)
        && provider.protocol === "anthropic-messages")
      || (categoryId === "music-generation"
        && provider.protocol === "vertex-ai-service-account" && provider.model === "lyria-002")
      || (categoryId === "video-generation"
        && provider.protocol === "vertex-ai-service-account"
        && ["veo-3.1-generate-001", "veo-3.1-fast-generate-001"].includes(provider.model)
        && new URL(provider.baseURL).pathname.endsWith("/models"))
      || (["translation", "embeddings-vector", "moderation"].includes(categoryId)
        && provider.protocol === "custom-rest")
      ? "available"
      : adapter?.status === "connectivity-only"
        ? "not-executable"
        : adapter?.status || "unsupported"
  };
}

async function getAPICategoryById(categoryId) {
  const snap = await db.collection("adminSettings").doc("apiCategories").get();
  const categories = snap.exists && Array.isArray(snap.data()?.categories)
    ? snap.data().categories
    : DEFAULT_API_CATEGORIES;
  return categories.find(category => category.id === categoryId) || null;
}

function requireEnabledAPICategory(categoryIdOrResolver) {
  return async (req, res, next) => {
    try {
      if (!firebaseReady) return sendError(res, 503, "API Category database প্রস্তুত নয়।");
      const categoryId = typeof categoryIdOrResolver === "function"
        ? categoryIdOrResolver(req)
        : categoryIdOrResolver;
      const category = await getAPICategoryById(categoryId);
      if (!category) return sendError(res, 404, "API Category পাওয়া যায়নি।");
      if (category.enabled === false) return sendError(res, 403, "এই AI Capability বর্তমানে বন্ধ রাখা হয়েছে।");
      return next();
    } catch (error) {
      console.error("API category access check failed:", error.message);
      return sendError(res, 503, "API Category যাচাই করা যায়নি।");
    }
  };
}

app.get("/api/admin/api-providers", requireUser, requireOwner, async (req, res) => {
  try {
    if (!firebaseReady) return sendError(res, 503, "API Provider database প্রস্তুত নয়।");
    const categoryId = safeText(req.query.categoryId, 64);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(categoryId)) {
      return sendError(res, 400, "সঠিক API Category ID দিতে হবে।");
    }
    if (categoryId === "chat-text") {
      return sendError(res, 400, "Chat & Text AI আগের AI Provider Manager থেকে পরিচালিত হয়।");
    }
    const category = await getAPICategoryById(categoryId);
    if (!category) return sendError(res, 404, "API Category পাওয়া যায়নি।");

    const snap = await db.collection("adminSettings").doc("apiProviders_" + categoryId).get();
    const providers = snap.exists && Array.isArray(snap.data()?.providers)
      ? snap.data().providers
      : [];
    res.set("Cache-Control", "no-store");
    return res.json({
      ok: true,
      categoryId,
      primaryProviderId: snap.exists ? safeText(snap.data()?.primaryProviderId, 64) : "",
      providers: providers
        .map((provider, index) => publicUniversalAPIProvider(provider, index, categoryId))
        .sort((a, b) => a.priority - b.priority)
    });
  } catch (error) {
    console.error("Admin universal API providers read:", error.message);
    return sendError(res, 500, "API Provider তালিকা লোড করা যায়নি।");
  }
});

app.put("/api/admin/api-providers", requireUser, requireOwner, async (req, res) => {
  try {
    if (!firebaseReady) return sendError(res, 503, "API Provider database প্রস্তুত নয়।");
    const input = req.body || {};
    const categoryId = safeText(input.categoryId, 64);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(categoryId)) {
      return sendError(res, 400, "সঠিক API Category ID দিতে হবে।");
    }
    if (categoryId === "chat-text") {
      return sendError(res, 400, "Chat & Text AI আগের AI Provider Manager থেকেই পরিচালনা করতে হবে।");
    }
    const category = await getAPICategoryById(categoryId);
    if (!category) return sendError(res, 404, "API Category পাওয়া যায়নি।");
    if (!Array.isArray(input.providers)) {
      return sendError(res, 400, "API Provider তালিকা সঠিক নয়।");
    }
    if (input.providers.length > 20) {
      return sendError(res, 400, "প্রতি Category-তে সর্বোচ্চ ২০টি Provider রাখা যাবে।");
    }

    const ref = db.collection("adminSettings").doc("apiProviders_" + categoryId);
    const existingSnap = await ref.get();
    const oldProviders = existingSnap.exists && Array.isArray(existingSnap.data()?.providers)
      ? existingSnap.data().providers
      : [];
    const oldById = new Map(oldProviders.map(provider => [provider.id, provider]));
    const seen = new Set();
    const providers = [];

    for (let index = 0; index < input.providers.length; index++) {
      const item = input.providers[index];
      const id = safeText(item?.id, 64);
      const name = safeText(item?.name, 80);
      const model = safeText(item?.model, 160);
      const protocol = safeText(item?.protocol || "openai-compatible", 40).toLowerCase();
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || seen.has(id)) {
        return sendError(res, 400, "প্রতিটি Provider ID আলাদা ও সঠিক হতে হবে।");
      }
      seen.add(id);
      if (!name || !model || typeof item.enabled !== "boolean") {
        return sendError(res, 400, "Provider-এর নাম, Model ও Enabled অবস্থা দিতে হবে।");
      }
      const supportedAdapterIds = getCategoryAdapterCatalog(categoryId).map(adapter => adapter.id);
      if (!supportedAdapterIds.includes(protocol)) {
        return sendError(res, 400, "এই Category-এর জন্য নির্বাচিত Protocol সমর্থিত নয়। API Adapter তালিকা দেখে নির্বাচন করো।");
      }

      let baseURL;
      try {
        if (protocol === "custom-rest") {
          const allowedHosts = normalizeAllowedHosts(process.env.CUSTOM_REST_ALLOWED_HOSTS);
          const customURL = validateCustomRestURL(item.baseURL, allowedHosts);
          await assertPublicCustomRestHost(customURL.hostname);
          baseURL = customURL.toString().replace(/\/$/, "");
        } else {
          baseURL = normalizeProviderBaseURL(item.baseURL);
        }
      } catch (error) { return sendError(res, 400, error.message); }

      const previous = oldById.get(id);
      let encryptedApiKey = previous?.encryptedApiKey || null;
      if (item.removeApiKey === true) encryptedApiKey = null;
      const newApiKey = typeof item.apiKey === "string" ? item.apiKey.trim() : "";
      if (newApiKey) {
        if (newApiKey.length > 8000) return sendError(res, 400, "API Key অনেক বড়।");
        try { encryptedApiKey = encryptProviderApiKey(newApiKey); }
        catch (error) {
          console.error("Universal API key encryption unavailable:", error.message);
          return sendError(res, 503, "API Key এনক্রিপশনের ব্যবস্থা প্রস্তুত নয়।");
        }
      }
      // Piston-compatible public runners may be configured without a token.
      if (!encryptedApiKey && protocol !== "piston-sandbox") {
        return sendError(res, 400, "এই Provider সংরক্ষণের জন্য API Key বা Service Account দিতে হবে।");
      }

      providers.push({
        id,
        name,
        protocol,
        baseURL,
        model,
        enabled: item.enabled,
        priority: index,
        encryptedApiKey
      });
    }

    const primaryProviderId = safeText(input.primaryProviderId, 64);
    if (primaryProviderId) {
      const primary = providers.find(provider => provider.id === primaryProviderId);
      const primaryHasCredential = primary && (
        primary.protocol === "piston-sandbox" || Boolean(primary.encryptedApiKey)
      );
      if (!primary || !primary.enabled || !primaryHasCredential) {
        return sendError(res, 400, "Primary Provider চালু থাকতে হবে এবং প্রয়োজনীয় Credential সংরক্ষিত থাকতে হবে।");
      }
    }

    await ref.set({
      categoryId,
      primaryProviderId,
      providers,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: req.user.uid
    });
    res.set("Cache-Control", "no-store");
    return res.json({
      ok: true,
      categoryId,
      primaryProviderId,
      providers: providers.map((provider, index) => publicUniversalAPIProvider(provider, index, categoryId))
    });
  } catch (error) {
    console.error("Admin universal API providers save:", error.message);
    return sendError(res, 500, "API Provider Settings সংরক্ষণ করা যায়নি।");
  }
});

// OWNER UNIVERSAL API CONNECTION TESTS AND ERROR HISTORY.
// Tests use the provider's OpenAI-compatible Models endpoint (no generation request).
function safeProviderTestError(error) {
  const status = Number(error?.status || error?.response?.status || 0);
  if (status === 401 || status === 403) return { code: "AUTH_ERROR", message: "API Key গ্রহণ করা হয়নি। Key ও Provider permissions যাচাই করো।" };
  if (status === 404) return { code: "ENDPOINT_NOT_FOUND", message: "Models endpoint পাওয়া যায়নি। API Base URL যাচাই করো।" };
  if (status === 429) return { code: "RATE_LIMITED", message: "Provider rate limit দিয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করো।" };
  if (status >= 500) return { code: "PROVIDER_ERROR", message: "Provider সার্ভারে সমস্যা হয়েছে। পরে আবার চেষ্টা করো।" };
  if (error?.name === "APIConnectionTimeoutError" || error?.name === "AbortError" || error?.code === "ETIMEDOUT" || error?.code === "ECONNABORTED") {
    return { code: "TIMEOUT", message: "Provider নির্ধারিত সময়ে উত্তর দেয়নি।" };
  }
  if (error?.code === "ENOTFOUND" || error?.code === "ECONNREFUSED") {
    return { code: "CONNECTION_ERROR", message: "Provider host-এ সংযোগ করা যায়নি। API URL যাচাই করো।" };
  }
  return { code: "TEST_FAILED", message: "সংযোগ পরীক্ষা ব্যর্থ হয়েছে। API URL, Key ও Protocol যাচাই করো।" };
}

async function probeUniversalAPIProvider(provider, apiKey, categoryId = "") {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    let endpoint;
    const headers = { Accept: "application/json" };
    if (provider.protocol === "piston-sandbox") {
      const headers = { Accept: "application/json" };
      if (apiKey) headers.Authorization = apiKey;
      const response = await fetch(appendProviderPath(provider.baseURL, "runtimes"), {
        headers, redirect: "error", signal: AbortSignal.timeout(12000)
      });
      if (!response.ok) { const error = new Error("Sandbox runtimes probe failed"); error.status = response.status; throw error; }
      const runtimes = await response.json();
      if (!Array.isArray(runtimes) || !runtimes.length) throw new Error("Sandbox returned no runtimes");
      return { message: "Sandbox connection সফল; " + runtimes.length + " runtime পাওয়া গেছে।" };
    }
    if (provider.protocol === "vertex-ai-service-account") {
      await getVertexAccessToken({ ...provider, encryptedApiKey: encryptProviderApiKey(apiKey) });
      return { message: "Vertex AI service-account OAuth authentication সফল হয়েছে।" };
    }
    if (provider.protocol === "openai-compatible") {
      const client = new OpenAI({
        apiKey,
        baseURL: provider.baseURL,
        timeout: 12000,
        maxRetries: 0
      });
      await client.models.list();
      return { message: "Models endpoint সফলভাবে উত্তর দিয়েছে।" };
    }
    const base = new URL(provider.baseURL);
    if (provider.protocol === "gemini-native") {
      if (categoryId === "video-understanding") {
        endpoint = buildGeminiVideoModelMetadataURL(provider.baseURL, provider.model, apiKey);
      } else {
        if (!base.pathname.replace(/\/$/, "").endsWith("/v1beta")) {
          base.pathname = base.pathname.replace(/\/$/, "") + "/v1beta";
        }
        base.pathname = base.pathname.replace(/\/$/, "") + "/models";
        base.searchParams.set("key", apiKey);
        endpoint = base;
      }
    } else if (provider.protocol === "anthropic-messages") {
      if (!base.pathname.replace(/\/$/, "").endsWith("/v1")) {
        base.pathname = base.pathname.replace(/\/$/, "") + "/v1";
      }
      base.pathname = base.pathname.replace(/\/$/, "") + "/models";
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
      endpoint = base;
    } else {
      const error = new Error("Protocol probe is not supported");
      error.code = "UNSUPPORTED_PROTOCOL";
      throw error;
    }
    const response = await fetch(endpoint, {
      method: "GET",
      headers,
      redirect: "error",
      signal: controller.signal
    });
    if (!response.ok) {
      const error = new Error("Provider probe failed");
      error.status = response.status;
      throw error;
    }
    if (provider.protocol === "gemini-native" && categoryId === "video-understanding") {
      const metadata = await response.json().catch(() => ({}));
      const methods = Array.isArray(metadata?.supportedGenerationMethods) ? metadata.supportedGenerationMethods : [];
      if (!methods.includes("generateContent")) {
        throw new Error("Gemini model metadata does not advertise generateContent support");
      }
      return { message: "Gemini Model metadata সফল; generateContent method সমর্থিত। Video input support বাস্তব sample request-এ আলাদাভাবে যাচাই করতে হবে।" };
    }
    return { message: "Provider Models endpoint সফলভাবে উত্তর দিয়েছে।" };
  } catch (error) {
    if (error.name === "AbortError") {
      error.code = "ETIMEDOUT";
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function writeUniversalAPIProviderLog(categoryId, entry) {
  await db.collection("adminSettings")
    .doc("apiProviderLogs_" + categoryId)
    .collection("entries")
    .add({
      ...entry,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
}

// Shared OpenAI-compatible capability helpers.
async function runGeminiGenerate(provider, contents, tools = undefined) {
  const apiKey = decryptProviderApiKey(provider.encryptedApiKey);
  const base = versionedProviderBaseURL(provider.baseURL, "v1beta");
  const model = safeText(provider.model, 120).replace(/^models\//, "");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch(base + "/models/" + encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(apiKey), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal: controller.signal,
      body: JSON.stringify({
        contents,
        ...(tools ? { tools } : {}),
        generationConfig: { maxOutputTokens: 3000 }
      })
    });
    const payload = await readJsonResponseLimited(response, 2 * 1024 * 1024);
    if (!response.ok) {
      const error = new Error("Gemini generateContent request failed");
      error.status = response.status;
      throw error;
    }
    const answer = safeText(payload?.candidates?.[0]?.content?.parts?.map(part => part.text || "").join("\n"), 24000);
    if (!answer) throw new Error("Gemini returned an empty response");
    return { answer, grounding: payload?.candidates?.[0]?.groundingMetadata || null };
  } finally {
    clearTimeout(timeout);
  }
}
function base64UrlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
async function getVertexAccessToken(provider) {
  const credentials = JSON.parse(decryptProviderApiKey(provider.encryptedApiKey));
  if (!credentials?.client_email || !credentials?.private_key
    || !/^https:\/\/oauth2\.googleapis\.com\/token$/.test(credentials?.token_uri || "https://oauth2.googleapis.com/token")) {
    throw new Error("Vertex provider credential must be a valid Google service-account JSON key");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlJson({ alg: "RS256", typ: "JWT" });
  const claim = base64UrlJson({
    iss: credentials.client_email,
    scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: credentials.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  });
  const unsigned = header + "." + claim;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const assertion = unsigned + "." + signer.sign(credentials.private_key, "base64url");
  const tokenResponse = await fetch(credentials.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    }),
    signal: AbortSignal.timeout(20000)
  });
  const tokenPayload = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !tokenPayload.access_token) {
    const error = new Error("Vertex service-account authentication failed");
    error.status = tokenResponse.status;
    throw error;
  }
  return tokenPayload.access_token;
}
function validateVertexEndpoint(value, expectedSuffix) {
  const endpoint = new URL(value);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password
    || !(endpoint.hostname === "aiplatform.googleapis.com" || endpoint.hostname.endsWith("-aiplatform.googleapis.com"))
    || !endpoint.pathname.endsWith(expectedSuffix)) {
    throw new Error("Vertex AI provider URL must use a Google aiplatform.googleapis.com endpoint");
  }
  return endpoint;
}
async function getEnabledVertexProviders(categoryId) {
  const snap = await db.collection("adminSettings").doc("apiProviders_" + categoryId).get();
  const config = snap.exists ? snap.data() : {};
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const enabled = providers.filter(p => p?.enabled === true && p?.protocol === "vertex-ai-service-account"
    && p?.encryptedApiKey && p?.baseURL && p?.model);
  const primaryId = safeText(config?.primaryProviderId, 64);
  enabled.sort((a, b) => a.id === primaryId ? -1 : b.id === primaryId ? 1
    : (Number(a.priority) || 0) - (Number(b.priority) || 0));
  return enabled;
}

async function getEnabledAnthropicProviders(categoryId) {
  const snap = await db.collection("adminSettings").doc("apiProviders_" + categoryId).get();
  const config = snap.exists ? snap.data() : {};
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const enabled = providers.filter(p => p?.enabled === true && p?.protocol === "anthropic-messages"
    && p?.encryptedApiKey && p?.baseURL && p?.model);
  const primaryId = safeText(config?.primaryProviderId, 64);
  enabled.sort((a, b) => a.id === primaryId ? -1 : b.id === primaryId ? 1
    : (Number(a.priority) || 0) - (Number(b.priority) || 0));
  return enabled;
}
function versionedProviderBaseURL(value, version) {
  const url = new URL(safeText(value, 500));
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments[segments.length - 1] !== version) {
    url.pathname = url.pathname.replace(/\/+$/, "") + "/" + version;
  }
  return url.toString().replace(/\/$/, "");
}

async function runAnthropicMessage(provider, content, maxTokens = 3000) {
  const apiKey = decryptProviderApiKey(provider.encryptedApiKey);
  const base = versionedProviderBaseURL(provider.baseURL, "v1");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(base + "/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01"
      },
      signal: controller.signal,
      body: JSON.stringify({ model: provider.model, max_tokens: maxTokens, messages: [{ role: "user", content }] })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) { const error = new Error("Anthropic Messages request failed"); error.status = response.status; throw error; }
    return safeText(payload?.content?.filter(item => item.type === "text").map(item => item.text).join("\n"), 24000);
  } finally { clearTimeout(timeout); }
}

async function getEnabledCodeProviders() {
  const snap = await db.collection("adminSettings").doc("apiProviders_code-execution").get();
  const config = snap.exists ? snap.data() : {};
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const enabled = providers.filter(p => p?.enabled === true && p?.protocol === "piston-sandbox" && p?.baseURL);
  const primaryId = safeText(config?.primaryProviderId, 64);
  enabled.sort((a, b) => a.id === primaryId ? -1 : b.id === primaryId ? 1
    : (Number(a.priority) || 0) - (Number(b.priority) || 0));
  return enabled;
}

async function getEnabledGeminiProviders(categoryId) {
  const snap = await db.collection("adminSettings").doc("apiProviders_" + categoryId).get();
  const config = snap.exists ? snap.data() : {};
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const enabled = providers.filter(p => p?.enabled === true && p?.protocol === "gemini-native"
    && p?.encryptedApiKey && p?.baseURL && p?.model);
  const primaryId = safeText(config?.primaryProviderId, 64);
  enabled.sort((a, b) => a.id === primaryId ? -1 : b.id === primaryId ? 1
    : (Number(a.priority) || 0) - (Number(b.priority) || 0));
  return enabled;
}

async function getEnabledVisionProviders(categoryId) {
  const snap = await db.collection("adminSettings").doc("apiProviders_" + categoryId).get();
  const config = snap.exists ? snap.data() : {};
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const enabled = providers.filter(p => p?.enabled === true
    && ["openai-compatible", "gemini-native", "anthropic-messages"].includes(p?.protocol)
    && p?.encryptedApiKey && p?.baseURL && p?.model);
  const primaryId = safeText(config?.primaryProviderId, 64);
  enabled.sort((a, b) => a.id === primaryId ? -1 : b.id === primaryId ? 1
    : (Number(a.priority) || 0) - (Number(b.priority) || 0));
  return enabled;
}
async function runVisionProvider(provider, image, prompt) {
  const apiKey = decryptProviderApiKey(provider.encryptedApiKey);
  if (provider.protocol === "openai-compatible") {
    const client = new OpenAI({ apiKey, baseURL: provider.baseURL, timeout: 30000, maxRetries: 0 });
    const completion = await client.chat.completions.create({
      model: provider.model,
      messages: [{ role: "user", content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: image.dataURL } }
      ] }],
      max_tokens: 1200
    });
    return extractOpenAIVisionText(completion);
  }
  if (provider.protocol === "gemini-native") {
    const base = versionedProviderBaseURL(provider.baseURL, "v1beta");
    const model = safeText(provider.model, 120).replace(/^models\//, "");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(base + "/models/" + encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(apiKey), {
        method: "POST", headers: { "Content-Type": "application/json" },
        redirect: "error", signal: controller.signal,
        body: JSON.stringify({ contents: [{ role: "user", parts: [
          { text: prompt }, { inlineData: { mimeType: image.mimeType, data: image.base64 } }
        ] }], generationConfig: { maxOutputTokens: 1200 } })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { const error = new Error("Gemini Vision request failed"); error.status = response.status; throw error; }
      return extractGeminiVisionText(payload);
    } finally { clearTimeout(timeout); }
  }
  if (provider.protocol === "anthropic-messages") {
    return runAnthropicMessage(provider, [
      { type: "text", text: prompt },
      { type: "image", source: { type: "base64", media_type: image.mimeType, data: image.base64 } }
    ], 1200);
  }
  throw new Error("Vision protocol is not supported");
}

async function getEnabledOpenAIProviders(categoryId) {
  const snap = await db.collection("adminSettings").doc("apiProviders_" + categoryId).get();
  const config = snap.exists ? snap.data() : {};
  const providers = Array.isArray(config?.providers) ? config.providers : [];
  const enabled = providers.filter(p => p?.enabled === true
    && p?.protocol === "openai-compatible" && p?.encryptedApiKey && p?.baseURL && p?.model);
  const primaryId = safeText(config?.primaryProviderId, 64);
  enabled.sort((a, b) => a.id === primaryId ? -1 : b.id === primaryId ? 1
    : (Number(a.priority) || 0) - (Number(b.priority) || 0));
  return enabled;
}
function validBase64Payload(value, maxBytes = 8 * 1024 * 1024) {
  if (typeof value !== "string") return null;
  const match = value.match(/^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return null;
  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > maxBytes
    || buffer.toString("base64").replace(/=+$/, "") !== match[2].replace(/=+$/, "")) return null;
  return { mimeType: match[1].toLowerCase(), buffer };
}
function parsePdfDocumentData(value, maxBytes = 1024 * 1024) {
  return parsePdfDocumentDataStrict(value, maxBytes);
}

async function logCapability(categoryId, provider, result, code, message, durationMs, uid, status = null) {
  try {
    await writeUniversalAPIProviderLog(categoryId, {
      providerId: provider.id, providerName: safeText(provider.name, 80),
      result, code, message, durationMs, testedBy: uid, status
    });
  } catch (error) {
    console.error("Capability log write failed:", categoryId, error.message);
  }
}

// IMAGE GENERATION: OpenAI-compatible and Gemini-native image providers.
app.post("/api/images/generate", requireUser, requireEnabledAPICategory("image-generation"), async (req, res) => {
  const startedAt = Date.now();
  const imageReservationId = crypto.randomUUID();
  let quotaReserved = false;
  if (!firebaseReady) return sendError(res, 503, "Image Generation database প্রস্তুত নয়।");
  try {
    const originalPrompt = safeText(req.body?.prompt, 3000);
    if (!originalPrompt) return sendError(res, 400, "ছবি তৈরির জন্য একটি Prompt দিতে হবে।");
    const prompt = await translateImagePromptToEnglish(originalPrompt);
    const allowedSizes = new Set(["1024x1024", "1024x1536", "1536x1024"]);
    const size = allowedSizes.has(req.body?.size) ? req.body.size : "1024x1024";
    if (req.isAnonymous) {
      return res.status(403).json({
        ok: false,
        code: "LOGIN_REQUIRED",
        error: "ছবি তৈরি করতে হলে আগে লগইন করতে হবে।"
      });
    }

    const configSnap = await db.collection("adminSettings").doc("apiProviders_image-generation").get();
    const config = configSnap.exists ? configSnap.data() : {};
    const configured = Array.isArray(config?.providers) ? config.providers : [];
    const enabled = configured.filter(provider => provider?.enabled === true
      && ["openai-compatible", "gemini-native"].includes(provider?.protocol)
      && provider?.encryptedApiKey && provider?.baseURL && provider?.model);
    // Cloudflare FLUX is backend-managed: credentials stay in Render env vars.
    if (process.env.CLOUDFLARE_ACCOUNT_ID?.trim() && process.env.CLOUDFLARE_API_TOKEN?.trim()) {
      enabled.push({
        id: "cloudflare-flux-schnell",
        name: "Cloudflare Workers AI — FLUX.1 Schnell",
        protocol: "cloudflare-workers-ai",
        model: "@cf/black-forest-labs/flux-1-schnell",
        enabled: true,
        priority: Number.MAX_SAFE_INTEGER,
        encryptedApiKey: null
      });
    }
    const primaryId = safeText(config?.primaryProviderId, 64);
    enabled.sort((a, b) => a.id === primaryId ? -1 : b.id === primaryId ? 1
      : (Number(a.priority) || 0) - (Number(b.priority) || 0));
    if (!enabled.length) return sendError(res, 503, "Image Generation-এর জন্য OpenAI-compatible অথবা Gemini Native Image Provider চালু ও সংরক্ষণ করা হয়নি。");

    const quota = await reserveImageQuota(req.user.uid, imageReservationId);
    if (!quota.allowed) {
      const waitMs = Math.max(0, Number(quota.resetAt || 0) - Date.now());
      return res.status(429).json({
        ok: false,
        code: "IMAGE_QUOTA_EXHAUSTED",
        error: "তোমার ৩টি ছবি তৈরির সুযোগ শেষ। ৭ ঘণ্টা পূর্ণ হলে আবার ছবি তৈরি করতে পারবে।",
        limit: IMAGE_QUOTA_LIMIT,
        remaining: 0,
        resetAt: quota.resetAt,
        retryAfterMs: waitMs
      });
    }
    quotaReserved = quota.reservationRequired === true;

    let lastError = null;
    for (const provider of enabled) {
      const providerStartedAt = Date.now();
      try {
        let imageResult;
        if (provider.protocol === "cloudflare-workers-ai") {
          const accountId = process.env.CLOUDFLARE_ACCOUNT_ID.trim();
          const apiToken = process.env.CLOUDFLARE_API_TOKEN.trim();
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 90000);
          try {
            // Keep the Workers AI model identifier's @cf/ path separators intact.
            const endpoint = "https://api.cloudflare.com/client/v4/accounts/"
              + encodeURIComponent(accountId) + "/ai/run/"
              + provider.model;
            const response = await fetch(endpoint, {
              method: "POST",
              headers: {
                "Authorization": "Bearer " + apiToken,
                "Content-Type": "application/json",
                "Accept": "application/json"
              },
              redirect: "error",
              signal: controller.signal,
              // FLUX.1 schnell accepts prompt and steps (not num_steps/width/height).
              body: JSON.stringify({ prompt, steps: 4 })
            });
            const responseText = await response.text();
            let payload = {};
            try { payload = responseText ? JSON.parse(responseText) : {}; } catch {}
            if (!response.ok || payload?.success === false) {
              const cloudflareErrors = Array.isArray(payload?.errors)
                ? payload.errors.slice(0, 5).map(item => ({
                    code: Number(item?.code) || null,
                    message: safeText(item?.message, 300)
                  }))
                : [];
              const error = new Error("Cloudflare Workers AI image generation request failed");
              error.status = response.status || 502;
              error.providerDetails = cloudflareErrors.length
                ? cloudflareErrors
                : safeText(payload?.messages?.join?.("; ") || responseText, 500);
              throw error;
            }
            imageResult = extractCloudflareImageResult(payload);
          } finally { clearTimeout(timeout); }
        } else if (provider.protocol === "gemini-native") {
          const apiKey = decryptProviderApiKey(provider.encryptedApiKey);
          const base = versionedProviderBaseURL(provider.baseURL, "v1beta");
          const model = safeText(provider.model, 120).replace(/^models\//, "");
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 90000);
          try {
            const response = await fetch(base + "/models/" + encodeURIComponent(model) + ":generateContent?key=" + encodeURIComponent(apiKey), {
              method: "POST", headers: { "Content-Type": "application/json" },
              redirect: "error", signal: controller.signal,
              body: JSON.stringify({
                contents: [{ role: "user", parts: [{ text: prompt }] }],
                generationConfig: { responseModalities: ["TEXT", "IMAGE"] }
              })
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) { const error = new Error("Gemini image generation request failed"); error.status = response.status; throw error; }
            imageResult = extractGeminiImageResult(payload);
          } finally { clearTimeout(timeout); }
        } else {
          const client = new OpenAI({
            apiKey: decryptProviderApiKey(provider.encryptedApiKey),
            baseURL: provider.baseURL, timeout: 90000, maxRetries: 0
          });
          const result = await client.images.generate({ model: provider.model, prompt, size, n: 1 });
          imageResult = extractOpenAIImageResult(result);
        }
        await logCapability("image-generation", provider, "success", "IMAGE_GENERATION_OK",
          "Image generated.", Date.now() - providerStartedAt, req.user.uid);
        const finalQuota = quotaReserved
          ? await completeImageQuotaReservation(req.user.uid, imageReservationId)
          : quota;
        quotaReserved = false;
        res.set("Cache-Control", "no-store");
        return res.json({
          ok: true, image: imageResult.image, format: imageResult.format,
          mimeType: imageResult.mimeType, revisedPrompt: imageResult.revisedPrompt || null,
          provider: safeText(provider.name, 80), quota: finalQuota, durationMs: Date.now() - startedAt
        });
      } catch (error) {
        lastError = error;
        const safeError = safeProviderTestError(error);
        console.error("Image generation provider failed:", provider.name, {
          status: Number(error?.status || error?.response?.status || 0) || null,
          code: error?.code || null,
          message: safeText(error?.message, 300),
          providerDetails: error?.providerDetails || null
        });
        await logCapability("image-generation", provider, "error", safeError.code, safeError.message,
          Date.now() - providerStartedAt, req.user.uid, Number(error?.status || error?.response?.status || 0) || null);
      }
    }
    if (quotaReserved) {
      await releaseImageQuotaReservation(req.user.uid, imageReservationId);
      quotaReserved = false;
    }
    const safeError = safeProviderTestError(lastError || new Error("No image provider responded"));
    const providerStatus = Number(lastError?.status || lastError?.response?.status || 0);
    console.error("Image generation failed for all configured providers:", safeError.code);
    if (providerStatus === 429) {
      return res.status(429).json({
        ok: false,
        code: "IMAGE_PROVIDER_RATE_LIMIT",
        error: "ছবি তৈরির সেবার সাময়িক সীমা শেষ হয়েছে। পরে আবার চেষ্টা করো।"
      });
    }
    return res.status(502).json({
      ok: false, code: safeError.code,
      error: "ছবি তৈরি করা যায়নি। Provider Settings ও API Model যাচাই করে আবার চেষ্টা করো।",
      durationMs: Date.now() - startedAt
    });
  } catch (error) {
    if (quotaReserved) {
      try { await releaseImageQuotaReservation(req.user.uid, imageReservationId); }
      catch (releaseError) { console.error("Image quota reservation release failed:", releaseError.message); }
      quotaReserved = false;
    }
    console.error("Image generation request failed:", error.message);
    return sendError(res, 500, "ছবি তৈরি করা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করো।");
  }
});

// SPEECH-TO-TEXT: OpenAI-compatible transcription providers.
app.post("/api/audio/transcribe", requireUser, requireEnabledAPICategory("speech-to-text"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "Speech-to-Text database প্রস্তুত নয়।");
  try {
    const audio = parseAudioTranscriptionData(req.body?.audioData, 8 * 1024 * 1024);
    if (!audio) return sendError(res, 400, "সঠিক MP3, WAV, M4A, WEBM, OGG অথবা FLAC Audio Data URL দিতে হবে (সর্বোচ্চ ৮ MB)।");
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = await getEnabledOpenAIProviders("speech-to-text");
    if (!providers.length) return sendError(res, 503, "Speech-to-Text-এর OpenAI-compatible Provider চালু নেই।");
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const client = new OpenAI({ apiKey: decryptProviderApiKey(provider.encryptedApiKey), baseURL: provider.baseURL, timeout: 60000, maxRetries: 0 });
        const file = await toFile(audio.buffer, "audio." + audio.extension, { type: audio.mimeType });
        const result = await client.audio.transcriptions.create({ file, model: provider.model, ...(safeText(req.body?.language, 12) ? { language: safeText(req.body.language, 12) } : {}) });
        const transcript = extractTranscriptionText(result?.text);
        if (!transcript) throw new Error("Empty transcription result");
        await logCapability("speech-to-text", provider, "success", "TRANSCRIPTION_OK", "Audio transcribed.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, text: transcript, provider: safeText(provider.name, 80), quota, durationMs: Date.now() - startedAt });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability("speech-to-text", provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No transcription provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "অডিও থেকে লেখা তৈরি করা যায়নি। Provider Model ও API permissions যাচাই করো।" });
  } catch (error) {
    console.error("Speech-to-Text failed:", error.message);
    return sendError(res, 500, "অডিও থেকে লেখা তৈরি করা যায়নি।");
  }
});

// TEXT-TO-SPEECH: returns generated audio as a data URL.
app.post("/api/audio/speak", requireUser, requireEnabledAPICategory("text-to-speech"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "Text-to-Speech database প্রস্তুত নয়।");
  try {
    const input = safeText(req.body?.text, 4000);
    if (!input) return sendError(res, 400, "কণ্ঠে রূপান্তরের জন্য Text দিতে হবে।");
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = await getEnabledOpenAIProviders("text-to-speech");
    if (!providers.length) return sendError(res, 503, "Text-to-Speech-এর OpenAI-compatible Provider চালু নেই।");
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const client = new OpenAI({ apiKey: decryptProviderApiKey(provider.encryptedApiKey), baseURL: provider.baseURL, timeout: 60000, maxRetries: 0 });
        const format = ["mp3", "wav", "opus", "aac", "flac"].includes(req.body?.format) ? req.body.format : "mp3";
        const requestedVoice = typeof req.body?.voice === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(req.body.voice)
          ? req.body.voice : "alloy";
        const speech = await client.audio.speech.create({
          model: provider.model, voice: requestedVoice, input, response_format: format
        });
        const bytes = await readSpeechOutputBytes(speech, format, 12 * 1024 * 1024);
        await logCapability("text-to-speech", provider, "success", "SPEECH_OK", "Speech generated.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, audioData: "data:" + ({ mp3: "audio/mpeg", wav: "audio/wav", opus: "audio/ogg", aac: "audio/aac", flac: "audio/flac" }[format]) + ";base64," + bytes.toString("base64"), format, provider: safeText(provider.name, 80), quota, durationMs: Date.now() - startedAt });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability("text-to-speech", provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No speech provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "কণ্ঠ তৈরি করা যায়নি। Provider Model ও API permissions যাচাই করো।" });
  } catch (error) {
    console.error("Text-to-Speech failed:", error.message);
    return sendError(res, 500, "কণ্ঠ তৈরি করা যায়নি।");
  }
});

// TEXT CAPABILITIES: translation, embeddings and moderation.
app.post("/api/capabilities/:categoryId/execute", requireUser, requireEnabledAPICategory(req => req.params.categoryId), async (req, res) => {
  const startedAt = Date.now();
  const categoryId = safeText(req.params.categoryId, 64);
  const supported = new Set(["translation", "embeddings-vector", "moderation"]);
  if (!supported.has(categoryId)) return sendError(res, 404, "এই Category-র Execution Adapter এখনো চালু নয়।");
  if (!firebaseReady) return sendError(res, 503, "Capability database প্রস্তুত নয়।");
  try {
    const input = categoryId === "translation" ? normalizeTranslationInput(req.body?.text) : categoryId === "embeddings-vector" ? normalizeEmbeddingInput(req.body?.input ?? req.body?.text) : normalizeModerationInput(req.body?.input ?? req.body?.text);
    if (!input) return sendError(res, 400, "Text দিতে হবে।");
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = await getEnabledOpenAIProviders(categoryId);
    const customSnap = await db.collection("adminSettings").doc("apiProviders_" + categoryId).get();
    const customConfig = customSnap.exists ? customSnap.data() : {};
    const customProviders = (Array.isArray(customConfig?.providers) ? customConfig.providers : [])
      .filter(provider => provider?.enabled === true && provider?.protocol === "custom-rest"
        && provider?.encryptedApiKey && provider?.baseURL && provider?.model)
      .sort((a, b) => a.id === customConfig?.primaryProviderId ? -1 : b.id === customConfig?.primaryProviderId ? 1
        : (Number(a.priority) || 0) - (Number(b.priority) || 0));
    const allProviders = [...providers, ...customProviders].sort((a, b) =>
      a.id === customConfig?.primaryProviderId ? -1 : b.id === customConfig?.primaryProviderId ? 1
        : (Number(a.priority) || 0) - (Number(b.priority) || 0));
    if (!allProviders.length) return sendError(res, 503, "এই Category-র কোনো কার্যকর Provider চালু নেই।");
    let lastError;
    for (const provider of allProviders) {
      const t = Date.now();
      try {
        let output;
        if (provider.protocol === "custom-rest") {
          const allowedHosts = normalizeAllowedHosts(process.env.CUSTOM_REST_ALLOWED_HOSTS);
          const endpoint = validateCustomRestURL(provider.baseURL, allowedHosts);
          const requestBody = {
            model: provider.model, input, text: input, prompt: input, category: categoryId,
            ...(categoryId === "translation" ? { targetLanguage: normalizeTranslationTarget(req.body?.targetLanguage) } : {})
          };
          const response = await requestCustomRest({
            endpoint,
            apiKey: decryptProviderApiKey(provider.encryptedApiKey),
            body: requestBody,
            allowedHosts
          });
          output = extractCustomRestResult(response, categoryId);
        } else {
          const client = new OpenAI({ apiKey: decryptProviderApiKey(provider.encryptedApiKey), baseURL: provider.baseURL, timeout: 45000, maxRetries: 0 });
          if (categoryId === "translation") {
          const target = safeText(req.body?.targetLanguage, 40) || "Bengali";
          const completion = await client.chat.completions.create({
            model: provider.model,
            messages: [
              { role: "system", content: buildTranslationPrompt(target) },
              { role: "user", content: input }
            ],
            max_tokens: 3000
          });
          output = extractTranslationText(completion);
        } else if (categoryId === "embeddings-vector") {
          const result = await client.embeddings.create({ model: provider.model, input });
          output = extractEmbeddingResult(result, Array.isArray(input) ? input.length : 1);
        } else {
          const result = await client.moderations.create({ model: provider.model, input });
          output = extractModerationResult(result, Array.isArray(input) ? input.length : 1);
          }
        }
        if (categoryId === "translation") output = extractTranslationText(output);
        if (!output || (typeof output === "string" && !output.trim())) throw new Error("Empty capability response");
        await logCapability(categoryId, provider, "success", categoryId.toUpperCase().replace(/-/g, "_") + "_OK", "Capability executed.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, result: output, provider: safeText(provider.name, 80), quota, durationMs: Date.now() - startedAt });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability(categoryId, provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No capability provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "Capability request সম্পন্ন হয়নি। Provider Model ও API permissions যাচাই করো।" });
  } catch (error) {
    console.error("Capability execution failed:", categoryId, error.message);
    return sendError(res, 500, "Capability request সম্পন্ন করা যায়নি।");
  }
});

// GEMINI OMNI VIDEO GENERATION and LYRIA MUSIC GENERATION via Interactions API.

// SANDBOXED CODE EXECUTION via an owner-configured Piston-compatible runner.
app.get("/api/code/runtimes", requireUser, requireEnabledAPICategory("code-execution"), async (req, res) => {
  if (!firebaseReady) return sendError(res, 503, "Code Execution database প্রস্তুত নয়।");
  try {
    const providers = await getEnabledCodeProviders();
    if (!providers.length) return sendError(res, 503, "Code Execution-এর Sandbox Provider চালু নেই।");
    for (const provider of providers) {
      try {
        const headers = { Accept: "application/json" };
        if (provider.encryptedApiKey) headers.Authorization = decryptProviderApiKey(provider.encryptedApiKey);
        const response = await fetch(appendProviderPath(provider.baseURL, "runtimes"), {
          headers, redirect: "error", signal: AbortSignal.timeout(12000)
        });
        const runtimes = await response.json().catch(() => []);
        if (!response.ok || !Array.isArray(runtimes)) continue;
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, runtimes: runtimes.slice(0, 300).map(item => ({
          language: safeText(item.language, 40), version: safeText(item.version, 40),
          aliases: Array.isArray(item.aliases) ? item.aliases.slice(0, 10).map(v => safeText(v, 40)) : []
        })), provider: safeText(provider.name, 80) });
      } catch (error) {
        console.error("Code runtime list failed:", safeText(error.message, 120));
      }
    }
    return sendError(res, 502, "Sandbox থেকে Runtime তালিকা পাওয়া যায়নি। Provider URL ও API Key যাচাই করো।");
  } catch (error) {
    console.error("Code runtime list error:", error.message);
    return sendError(res, 500, "Runtime তালিকা লোড করা যায়নি।");
  }
});

app.post("/api/code/execute", requireUser, requireEnabledAPICategory("code-execution"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "Code Execution database প্রস্তুত নয়।");
  try {
    let executionRequest;
    try {
      executionRequest = normalizeCodeExecutionRequest(req.body);
    } catch {
      return sendError(res, 400, "Programming Language, Runtime, Code, Standard Input অথবা Arguments সঠিক নয়।");
    }
    const { language, version, code, stdin, args } = executionRequest;
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = await getEnabledCodeProviders();
    if (!providers.length) return sendError(res, 503, "Code Execution-এর Sandbox Provider চালু নেই।");
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const base = new URL(provider.baseURL);
        if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
          throw new Error("Sandbox provider URL must be HTTPS without credentials or query parameters");
        }
        const headers = { "Content-Type": "application/json", Accept: "application/json" };
        if (provider.encryptedApiKey) headers.Authorization = decryptProviderApiKey(provider.encryptedApiKey);
        const response = await fetch(appendProviderPath(base.toString(), "execute"), {
          method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(18000),
          body: JSON.stringify({
            language, version, files: [{ name: "main", content: code }],
            stdin, args, compile_timeout: 10000, run_timeout: 3000
          })
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) { const error = new Error("Sandbox execution request failed"); error.status = response.status; throw error; }
        const output = extractCodeExecutionResult(result, executionRequest);
        await logCapability("code-execution", provider, "success", "CODE_EXECUTED", "Sandbox execution completed.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, result: output, provider: safeText(provider.name, 80), quota, durationMs: Date.now() - startedAt });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability("code-execution", provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No code sandbox provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "Code Sandbox-এ execution সম্পন্ন হয়নি। Provider URL, API Key ও Runtime যাচাই করো।" });
  } catch (error) {
    console.error("Code execution failed:", error.message);
    return sendError(res, 500, "Code execution সম্পন্ন করা যায়নি।");
  }
});

// REAL-TIME VOICE: issue a short-lived client secret; the permanent API key never leaves the server.
app.post("/api/voice/session", requireUser, requireEnabledAPICategory("realtime-voice"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "Real-time Voice database প্রস্তুত নয়।");
  try {
    const providers = await getEnabledOpenAIProviders("realtime-voice");
    if (!providers.length) return sendError(res, 503, "Real-time Voice-এর OpenAI Realtime Provider চালু নেই।");
    const requestConfig = buildRealtimeClientSecretRequest({
      voice: req.body?.voice,
      instructions: req.body?.instructions
    });
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const url = buildRealtimeClientSecretURL(provider.baseURL);
        if (!/^[A-Za-z0-9._:-]{1,120}$/.test(String(provider.model || ""))) {
          throw new Error("Configured Realtime model name is invalid");
        }
        const apiKey = decryptProviderApiKey(provider.encryptedApiKey);
        const response = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
          body: JSON.stringify({
            session: {
              type: "realtime",
              model: provider.model,
              audio: { output: { voice: requestConfig.voice } },
              instructions: requestConfig.instructions
            }
          }),
          redirect: "error",
          signal: AbortSignal.timeout(15000)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
          const error = new Error("Realtime client secret creation failed");
          error.status = response.status;
          throw error;
        }
        const secret = extractRealtimeClientSecret(payload);
        await logCapability("realtime-voice", provider, "success", "REALTIME_SESSION_CREATED", "Ephemeral voice session created.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store, max-age=0");
        res.set("Pragma", "no-cache");
        return res.json({
          ok: true,
          clientSecret: secret.value,
          expiresAt: secret.expiresAt,
          model: safeText(provider.model, 120),
          provider: safeText(provider.name, 80),
          quota,
          durationMs: Date.now() - startedAt
        });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability("realtime-voice", provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No realtime provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "Real-time Voice session তৈরি হয়নি। Official OpenAI Realtime model access ও API permissions যাচাই করো।" });
  } catch (error) {
    console.error("Realtime voice session failed:", error.message);
    return sendError(res, 500, "Real-time Voice session তৈরি করা যায়নি।");
  }
});

// GEMINI OMNI INTERACTIONS API (inline video) and VERTEX LYRIA 2 MUSIC GENERATION.
app.post("/api/video/generate", requireUser, requireEnabledAPICategory("video-generation"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "Video Generation database প্রস্তুত নয়।");
  try {
    const prompt = safeText(req.body?.prompt, 3000);
    if (!prompt) return sendError(res, 400, "ভিডিও তৈরির জন্য Prompt দিতে হবে।");
    const aspectRatio = ["9:16", "16:9"].includes(req.body?.aspectRatio) ? req.body.aspectRatio : "16:9";
    const durationSeconds = [4, 6, 8].includes(Number(req.body?.durationSeconds)) ? Number(req.body.durationSeconds) : 8;
    const sampleCount = Math.min(4, Math.max(1, Number.isInteger(Number(req.body?.sampleCount)) ? Number(req.body.sampleCount) : 1));
    const storageUri = normalizeGcsPrefix(process.env.VERTEX_VIDEO_STORAGE_URI);
    const providers = (await getEnabledVertexProviders("video-generation")).filter(provider =>
      ["veo-3.1-generate-001", "veo-3.1-fast-generate-001"].includes(provider.model)
      && new URL(provider.baseURL).pathname.endsWith("/models"));
    if (!providers.length) return sendError(res, 503, "Video Generation-এর Vertex AI Service Account Provider চালু নেই।");
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const endpoint = validateVertexEndpoint(provider.baseURL, "/models");
        const token = await getVertexAccessToken(provider);
        const modelEndpoint = new URL(endpoint.origin + endpoint.pathname.replace(/\/$/, "") + "/" + encodeURIComponent(provider.model) + ":predictLongRunning");
        const response = await fetch(modelEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({
            instances: [{ prompt }],
            parameters: {
              aspectRatio, durationSeconds, sampleCount,
              ...(storageUri ? { storageUri } : {})
            }
          }),
          signal: AbortSignal.timeout(240000)
        });
        const payload = await readJsonResponseLimited(response, 1024 * 1024);
        if (!response.ok) { const error = new Error("Vertex video generation failed"); error.status = response.status; throw error; }
        const operationName = safeText(payload?.name, 1200);
        if (!isValidVeoOperationName(operationName, endpoint.pathname, provider.model)) throw new Error("Veo returned an invalid operation name");
        const operationRef = db.collection("videoOperations").doc(videoOperationDocId(operationName));
        await operationRef.create({
          uid: req.user.uid, providerId: provider.id, model: provider.model, operationName, status: "queued",
          createdAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        await logCapability("video-generation", provider, "success", "VEO_VIDEO_QUEUED", "Veo video generation queued.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.status(202).json({ ok: true, status: "queued", operationName, provider: safeText(provider.name, 80), quota });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability("video-generation", provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No Vertex video provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "ভিডিও তৈরি করা যায়নি। Vertex AI project, service-account permissions ও Veo model access যাচাই করো।" });
  } catch (error) {
    console.error("Veo video generation failed:", error.message);
    return sendError(res, 500, "ভিডিও তৈরি করা যায়নি।");
  }
});

app.post("/api/video/status", requireUser, requireEnabledAPICategory("video-generation"), async (req, res) => {
  if (!firebaseReady) return sendError(res, 503, "Video Generation database প্রস্তুত নয়।");
  try {
    const operationName = safeText(req.body?.operationName, 1200);
    if (!operationName) return sendError(res, 400, "Operation Name দিতে হবে।");
    const operationRef = db.collection("videoOperations").doc(videoOperationDocId(operationName));
    const operationSnap = await operationRef.get();
    if (!operationSnap.exists || operationSnap.data()?.uid !== req.user.uid) return sendError(res, 404, "এই Video Operation পাওয়া যায়নি।");
    const operationData = operationSnap.data();
    if (operationData.status === "failed") return res.json({ ok: true, status: "failed", operationName });
    const providers = await getEnabledVertexProviders("video-generation");
    const provider = providers.find(item => item.id === operationData.providerId && item.model === operationData.model);
    if (!provider) return sendError(res, 503, "এই Video Operation-এর Provider বর্তমানে চালু নেই।");
    const endpoint = validateVertexEndpoint(provider.baseURL, "/models");
    if (!isValidVeoOperationName(operationName, endpoint.pathname, provider.model)) return sendError(res, 400, "Operation Name সঠিক নয়।");
      const token = await getVertexAccessToken(provider);
      const pollEndpoint = new URL(endpoint.origin + endpoint.pathname.replace(/\/$/, "") + "/" + encodeURIComponent(provider.model) + ":fetchPredictOperation");
      const response = await fetch(pollEndpoint, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ operationName }), redirect: "error", signal: AbortSignal.timeout(45000)
      });
      const payload = await readJsonResponseLimited(response, 24 * 1024 * 1024);
      if (!response.ok) { const error = new Error("Veo operation polling failed"); error.status = response.status; throw error; }
      if (payload?.error) {
        await operationRef.set({ status: "failed", updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
        return res.status(502).json({ ok: false, status: "failed", error: "ভিডিও তৈরি করতে Provider সমস্যা জানিয়েছে।" });
      }
      if (payload?.done !== true) {
        await operationRef.set({ status: "running", lastPolledAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, status: "running", operationName });
      }
      const video = extractVeoVideoResult(payload);
      const result = { ok: true, status: "completed", mimeType: video.mimeType, operationName };
      if (video.videoData) result.videoData = video.videoData;
      if (video.videoUri) result.videoUri = video.videoUri;
      await operationRef.set({
        status: "completed", videoUri: video.videoUri || null, mimeType: video.mimeType,
        completedAt: admin.firestore.FieldValue.serverTimestamp(), updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
      await logCapability("video-generation", provider, "success", "VEO_VIDEO_COMPLETED", "Veo video generation completed.", 0, req.user.uid);
      res.set("Cache-Control", "no-store");
      return res.json(result);
  } catch (error) {
    const safe = safeProviderTestError(error);
    return res.status(Number(error?.status) || 502).json({ ok: false, code: safe.code, error: "ভিডিওর অবস্থা বা ফলাফল আনা যায়নি। Provider credentials ও Operation যাচাই করো।" });
  }
});

app.post("/api/video/download", requireUser, requireEnabledAPICategory("video-generation"), async (req, res) => {
  if (!firebaseReady) return sendError(res, 503, "Video Generation database প্রস্তুত নয়।");
  try {
    const operationName = safeText(req.body?.operationName, 1200);
    const gcsUri = safeText(req.body?.videoUri, 2000);
    const configured = normalizeGcsPrefix(process.env.VERTEX_VIDEO_STORAGE_URI);
    if (!configured) return sendError(res, 503, "ভিডিও Cloud Storage Download চালু করতে Render-এ সঠিক VERTEX_VIDEO_STORAGE_URI সেট করতে হবে।");
    if (!operationName || !gcsUri) return sendError(res, 400, "Operation Name ও Video URI দিতে হবে।");
    const operationRef = db.collection("videoOperations").doc(videoOperationDocId(operationName));
    const operationSnap = await operationRef.get();
    const operationData = operationSnap.exists ? operationSnap.data() : null;
    if (!operationData || operationData.uid !== req.user.uid || operationData.status !== "completed" || operationData.videoUri !== gcsUri) {
      return sendError(res, 404, "এই ভিডিওটি তোমার সম্পন্ন Operation-এর সঙ্গে মেলেনি।");
    }
    if (!isGcsUriWithinPrefix(gcsUri, configured)) return sendError(res, 403, "এই ভিডিওটি কনফিগার করা Storage Folder-এর মধ্যে নেই।");
    const match = /^gs:\/\/([a-z0-9][a-z0-9._-]{1,220})\/(.+)$/i.exec(gcsUri);
    if (!match) return sendError(res, 400, "Cloud Storage video URI সঠিক নয়।");
    const tokenProvider = (await getEnabledVertexProviders("video-generation")).find(provider =>
      provider.id === operationData.providerId && provider.model === operationData.model);
    if (!tokenProvider) return sendError(res, 503, "এই ভিডিওর Provider বর্তমানে চালু নেই।");
    const token = await getVertexAccessToken(tokenProvider);
    const objectUrl = new URL("https://storage.googleapis.com/storage/v1/b/" +
      encodeURIComponent(match[1]) + "/o/" + encodeURIComponent(match[2]) + "?alt=media");
    const response = await fetch(objectUrl, {
      headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(90000)
    });
    if (!response.ok) return sendError(res, response.status === 404 ? 404 : 502, "Cloud Storage থেকে ভিডিও আনা যায়নি। Bucket permission ও output URI পরীক্ষা করো।");
    const length = Number(response.headers.get("content-length") || 0);
    if (length > 64 * 1024 * 1024) return sendError(res, 413, "ভিডিওটি 64 MB-এর বেশি; এই Download Route-এর সীমা অতিক্রম করেছে।");
    const bytes = await readResponseBytesLimited(response, 64 * 1024 * 1024);
    if (!bytes.length) return sendError(res, 502, "Cloud Storage থেকে খালি ভিডিও এসেছে।");
    res.set({
      "Content-Type": "video/mp4",
      "Content-Length": String(bytes.length),
      "Content-Disposition": 'attachment; filename="mukamah-video.mp4"',
      "Cache-Control": "private, no-store"
    });
    return res.send(bytes);
  } catch (error) {
    console.error("Veo Storage download failed:", error.message);
    return sendError(res, 502, "Cloud Storage থেকে ভিডিও ডাউনলোড করা যায়নি।");
  }
});

app.post("/api/music/generate", requireUser, requireEnabledAPICategory("music-generation"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "Music Generation database প্রস্তুত নয়।");
  try {
    const prompt = safeText(req.body?.prompt, 2000);
    if (!prompt) return sendError(res, 400, "Music তৈরির জন্য Prompt দিতে হবে।");
    const negativePrompt = safeText(req.body?.negativePrompt, 1000);
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = (await getEnabledVertexProviders("music-generation")).filter(provider => provider.model === "lyria-002" && new URL(provider.baseURL).pathname.endsWith("/models"));
    if (!providers.length) return sendError(res, 503, "Music Generation-এর Vertex AI Service Account Provider চালু নেই।");
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const endpoint = validateVertexEndpoint(provider.baseURL, "/models");
        const token = await getVertexAccessToken(provider);
        const response = await fetch(endpoint.toString().replace(/\/$/, "") + "/" + encodeURIComponent(provider.model) + ":predict", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
          body: JSON.stringify({
            instances: [{ prompt, ...(negativePrompt ? { negative_prompt: negativePrompt } : {}) }],
            parameters: { sample_count: 1 }
          }),
          signal: AbortSignal.timeout(120000)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) { const error = new Error("Vertex Lyria generation failed"); error.status = response.status; throw error; }
        const audio = payload?.predictions?.[0]?.audioContent;
        const mimeType = payload?.predictions?.[0]?.mimeType || "audio/wav";
        if (typeof audio !== "string" || mimeType !== "audio/wav") throw new Error("Vertex Lyria returned no WAV audio");
        const bytes = Buffer.from(audio, "base64");
        if (!bytes.length || bytes.length > 12 * 1024 * 1024) throw new Error("Generated audio is empty or exceeds 12 MB");
        await logCapability("music-generation", provider, "success", "VERTEX_MUSIC_GENERATED", "Music generated.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, audioData: "data:audio/wav;base64," + bytes.toString("base64"), mimeType: "audio/wav", provider: safeText(provider.name, 80), quota, durationMs: Date.now() - startedAt });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability("music-generation", provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No Vertex music provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "Music তৈরি করা যায়নি। Vertex AI project, service-account permissions ও Lyria model access যাচাই করো।" });
  } catch (error) {
    console.error("Vertex music generation failed:", error.message);
    return sendError(res, 500, "Music তৈরি করা যায়নি।");
  }
});

// ANTHROPIC MESSAGES: image understanding, PDF document analysis and translation.
app.post("/api/anthropic/:categoryId/execute", requireUser, requireEnabledAPICategory(req => req.params.categoryId), async (req, res) => {
  const startedAt = Date.now();
  const categoryId = safeText(req.params.categoryId, 64);
  if (!["image-understanding", "pdf-document", "translation"].includes(categoryId)) {
    return sendError(res, 404, "এই Anthropic Category-র Execution Adapter চালু নয়।");
  }
  if (!firebaseReady) return sendError(res, 503, "Anthropic Capability database প্রস্তুত নয়।");
  try {
    const textInput = categoryId === "translation" ? normalizeTranslationInput(req.body?.text, 10000) : safeText(req.body?.text, 10000);
    const file = categoryId === "pdf-document" ? parsePdfDocumentData(req.body?.fileData, 1024 * 1024) : req.body?.fileData ? validBase64Payload(req.body.fileData, 1024 * 1024) : null;
    if (categoryId === "translation" && !textInput) return sendError(res, 400, "অনুবাদের জন্য Text দিতে হবে।");
    if (categoryId === "image-understanding" && (!file || !["image/jpeg", "image/png", "image/gif", "image/webp"].includes(file.mimeType))) {
      return sendError(res, 400, "JPEG, PNG, GIF অথবা WEBP ছবির Data URL দিতে হবে (সর্বোচ্চ ১ MB)।");
    }
    if (categoryId === "pdf-document" && !file) {
      return sendError(res, 400, "PDF Document-এর সঠিক Data URL দিতে হবে (সর্বোচ্চ ১ MB)।");
    }
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = await getEnabledAnthropicProviders(categoryId);
    if (!providers.length) return sendError(res, 503, "এই Category-র Anthropic Messages Provider চালু নেই।");
    const target = normalizeTranslationTarget(req.body?.targetLanguage);
    const prompt = safeText(req.body?.prompt, 2000) || (categoryId === "image-understanding"
      ? "ছবিটিতে কী দেখা যাচ্ছে? বিস্তারিতভাবে বর্ণনা করো।"
      : categoryId === "pdf-document"
        ? "এই PDF-টি বিশ্লেষণ করে মূল বিষয়, গুরুত্বপূর্ণ তথ্য ও সারাংশ দাও।"
        : buildTranslationPrompt(target));
    const content = [];
    if (categoryId === "translation") content.push({ type: "text", text: prompt + "\n\n" + textInput });
    else if (categoryId === "image-understanding") {
      content.push({ type: "image", source: { type: "base64", media_type: file.mimeType, data: file.buffer.toString("base64") } });
      content.push({ type: "text", text: prompt });
    } else {
      content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: file.buffer.toString("base64") } });
      content.push({ type: "text", text: prompt });
    }
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const rawAnswer = await runAnthropicMessage(provider, content, 3000);
        const answer = categoryId === "translation" ? extractTranslationText(rawAnswer) : rawAnswer;
        if (!answer) throw new Error("Anthropic returned an empty response");
        await logCapability(categoryId, provider, "success", "ANTHROPIC_" + categoryId.toUpperCase().replace(/-/g, "_") + "_OK", "Anthropic capability executed.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, result: answer, provider: safeText(provider.name, 80), quota, durationMs: Date.now() - startedAt });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability(categoryId, provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No Anthropic provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "Anthropic capability request সম্পন্ন হয়নি। Model ও API permissions যাচাই করো।" });
  } catch (error) {
    console.error("Anthropic capability failed:", categoryId, error.message);
    return sendError(res, 500, "Anthropic capability request সম্পন্ন করা যায়নি।");
  }
});

// GEMINI NATIVE DOCUMENT, VIDEO AND AUDIO UNDERSTANDING + TRANSLATION.
app.post("/api/gemini/:categoryId/execute", requireUser, requireEnabledAPICategory(req => req.params.categoryId), async (req, res) => {
  const startedAt = Date.now();
  const categoryId = safeText(req.params.categoryId, 64);
  const mimeRules = {
    "pdf-document": ["application/pdf", "text/plain"],
    "video-understanding": ["video/mp4", "video/webm", "video/quicktime"],
    "audio-understanding": ["audio/mpeg", "audio/mp3", "audio/wav", "audio/x-wav", "audio/mp4", "audio/m4a", "audio/webm", "audio/ogg", "audio/flac"],
    "ocr": ["image/png", "image/jpeg", "image/webp"]
  };
  if (!["pdf-document", "video-understanding", "audio-understanding", "translation", "ocr"].includes(categoryId)) {
    return sendError(res, 404, "এই Gemini Category-র Execution Adapter চালু নয়।");
  }
  if (!firebaseReady) return sendError(res, 503, "Gemini Capability database প্রস্তুত নয়।");
  try {
    const textInput = categoryId === "translation" ? normalizeTranslationInput(req.body?.text, 10000) : validatePdfText(req.body?.text, 10000);
    const rawFile = req.body?.fileData;
    const file = categoryId === "video-understanding"
      ? parseVideoUnderstandingData(rawFile, 1024 * 1024)
      : categoryId === "audio-understanding"
        ? parseAudioUnderstandingData(rawFile, 8 * 1024 * 1024)
        : categoryId === "pdf-document" && rawFile?.startsWith?.("data:application/pdf;base64,")
          ? parsePdfDocumentData(rawFile, 1024 * 1024)
          : rawFile ? validBase64Payload(rawFile, 1024 * 1024) : null;
    if (categoryId === "translation" && !textInput) return sendError(res, 400, "অনুবাদের জন্য Text দিতে হবে।");
    if (categoryId === "video-understanding" && !file) {
      return sendError(res, 400, "সঠিক MP4, WebM অথবা QuickTime ভিডিও Data URL দিতে হবে (সর্বোচ্চ ১ MB)।");
    }
    if (categoryId === "audio-understanding" && !file) {
      return sendError(res, 400, "সঠিক MP3, WAV, M4A, WEBM, OGG অথবা FLAC Audio Data URL দিতে হবে (সর্বোচ্চ ৮ MB)।");
    }
    if (categoryId === "pdf-document" && rawFile?.startsWith?.("data:application/pdf;base64,") && !file) {
      return sendError(res, 400, "PDF-এর ফাইল Signature সঠিক নয় অথবা ফাইলটি ১ MB সীমা অতিক্রম করেছে।");
    }
    if (categoryId !== "translation" && categoryId !== "video-understanding" && categoryId !== "audio-understanding"
      && (!file || !mimeRules[categoryId].includes(file.mimeType))) {
      return sendError(res, 400, "এই Category-র জন্য সমর্থিত File Data URL দিতে হবে (সর্বোচ্চ ১ MB)।");
    }
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = await getEnabledGeminiProviders(categoryId);
    if (!providers.length) return sendError(res, 503, "এই Category-র Gemini Native Provider চালু নেই।");
    const target = normalizeTranslationTarget(req.body?.targetLanguage);
    const prompt = categoryId === "audio-understanding" ? buildAudioUnderstandingPrompt(req.body?.prompt) : safeText(req.body?.prompt, 2000) || ({
      "pdf-document": "এই ডকুমেন্টটি বিশ্লেষণ করে মূল বিষয়, গুরুত্বপূর্ণ তথ্য ও সারাংশ দাও।",
      "video-understanding": "এই ভিডিওর বিষয়বস্তু, দৃশ্য ও গুরুত্বপূর্ণ ঘটনাগুলো সংক্ষেপে বর্ণনা করো।",
      "audio-understanding": buildAudioUnderstandingPrompt(req.body?.prompt),
      "ocr": "ছবির সব দৃশ্যমান লেখা হুবহু শনাক্ত করে সাজানোভাবে দাও। অনুমান করে কোনো লেখা যোগ করবে না.",
      translation: buildTranslationPrompt(target)
    })[categoryId];
    const parts = [{ text: categoryId === "translation" ? prompt + "\n\n" + textInput : prompt }];
    if (file) {
      parts.push(categoryId === "video-understanding"
        ? { inlineData: { mimeType: file.mimeType, data: file.base64 } }
        : categoryId === "audio-understanding"
          ? { inlineData: { mimeType: file.mimeType, data: file.base64 } }
          : { inlineData: { mimeType: file.mimeType, data: file.buffer.toString("base64") } });
    }
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const result = await runGeminiGenerate(provider, [{ parts }]);
        const answer = categoryId === "video-understanding"
          ? extractGeminiVideoUnderstandingText(result.answer)
          : categoryId === "audio-understanding" ? extractAudioUnderstandingText(result.answer)
            : categoryId === "translation" ? extractTranslationText(result.answer) : result.answer;
        await logCapability(categoryId, provider, "success", "GEMINI_" + categoryId.toUpperCase().replace(/-/g, "_") + "_OK", "Gemini capability executed.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, result: answer, provider: safeText(provider.name, 80), quota, durationMs: Date.now() - startedAt });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability(categoryId, provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No Gemini provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "Gemini capability request সম্পন্ন হয়নি। Provider Model ও File support যাচাই করো।" });
  } catch (error) {
    console.error("Gemini capability failed:", categoryId, error.message);
    return sendError(res, 500, "Gemini capability request সম্পন্ন করা যায়নি।");
  }
});

// GROUNDED WEB SEARCH through Gemini Google Search tool.
app.post("/api/search/grounded", requireUser, requireEnabledAPICategory("web-search"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "Web Search database প্রস্তুত নয়।");
  try {
    const query = safeText(req.body?.query, 2000);
    if (!query) return sendError(res, 400, "Search Query দিতে হবে।");
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = await getEnabledGeminiProviders("web-search");
    if (!providers.length) return sendError(res, 503, "Web Search-এর Gemini Native Provider চালু নেই।");
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const result = await runGeminiGenerate(provider, [{ parts: [{ text: query }] }], [{ google_search: {} }]);
        await logCapability("web-search", provider, "success", "GEMINI_WEB_SEARCH_OK", "Grounded web search completed.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, answer: result.answer, grounding: result.grounding, provider: safeText(provider.name, 80), quota, durationMs: Date.now() - startedAt });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability("web-search", provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No search provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "Grounded Web Search সম্পন্ন হয়নি। Gemini Model ও Google Search tool support যাচাই করো।" });
  } catch (error) {
    console.error("Grounded web search failed:", error.message);
    return sendError(res, 500, "Web Search সম্পন্ন করা যায়নি।");
  }
});

// URL CONTEXT browsing: Gemini processes a user-provided public URL without server-side fetching.
app.post("/api/browse/url", requireUser, requireEnabledAPICategory("web-browsing"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "Web Browsing database প্রস্তুত নয়।");
  try {
    const rawUrl = safeText(req.body?.url, 2048);
    let parsed;
    try { parsed = new URL(rawUrl); } catch { return sendError(res, 400, "সঠিক Public HTTP/HTTPS URL দিতে হবে।"); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password
      || !parsed.hostname || ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname.toLowerCase())
      || /(^|\.)((local)|(internal))$/i.test(parsed.hostname)) {
      return sendError(res, 400, "শুধু Public HTTP/HTTPS URL ব্যবহার করা যাবে।");
    }
    const task = safeText(req.body?.prompt, 2000) || "এই পেজের মূল বিষয়, গুরুত্বপূর্ণ তথ্য ও প্রাসঙ্গিক বিবরণ সংক্ষেপে দাও।";
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = await getEnabledGeminiProviders("web-browsing");
    if (!providers.length) return sendError(res, 503, "Web Browsing-এর Gemini Native Provider চালু নেই।");
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        const result = await runGeminiGenerate(provider, [{ parts: [{ text: task + "\nURL: " + parsed.toString() }] }], [{ url_context: {} }]);
        await logCapability("web-browsing", provider, "success", "GEMINI_URL_CONTEXT_OK", "URL context completed.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        return res.json({ ok: true, answer: result.answer, grounding: result.grounding, provider: safeText(provider.name, 80), quota, durationMs: Date.now() - startedAt });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability("web-browsing", provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No URL context provider"));
    return res.status(502).json({ ok: false, code: safe.code, error: "URL Browsing সম্পন্ন হয়নি। Gemini Model ও URL Context tool support যাচাই করো।" });
  } catch (error) {
    console.error("Web Browsing failed:", error.message);
    return sendError(res, 500, "Web Browsing সম্পন্ন করা যায়নি।");
  }
});

// OCR: extract readable text from supported image inputs.
// OCR: validate image bytes and extract text through OpenAI-compatible or Gemini Native vision models.
app.post("/api/ocr/extract", requireUser, requireEnabledAPICategory("ocr"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "OCR database প্রস্তুত নয়।");
  try {
    const image = parseOCRImageData(req.body?.imageData, 1024 * 1024);
    if (!image) {
      return sendError(res, 400, "সঠিক PNG, JPEG অথবা WEBP ছবির Data URL দিতে হবে (সর্বোচ্চ ১ MB)।");
    }
    const prompt = safeText(req.body?.prompt, 1500)
      || "ছবির সব দৃশ্যমান লেখা হুবহু শনাক্ত করে পড়ার ক্রম অনুযায়ী সাজিয়ে দাও। বানান, সংখ্যা ও বিরামচিহ্ন অপরিবর্তিত রাখো। অস্পষ্ট লেখা অনুমান করবে না; প্রয়োজনে [অস্পষ্ট] লিখবে।";
    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    const providers = (await getEnabledVisionProviders("ocr"))
      .filter(provider => ["openai-compatible", "gemini-native"].includes(provider.protocol));
    if (!providers.length) return sendError(res, 503, "OCR-এর জন্য OpenAI-compatible অথবা Gemini Native Vision Provider চালু নেই।");
    let lastError;
    for (const provider of providers) {
      const t = Date.now();
      try {
        let textResult;
        if (provider.protocol === "openai-compatible") {
          const client = new OpenAI({
            apiKey: decryptProviderApiKey(provider.encryptedApiKey),
            baseURL: provider.baseURL,
            timeout: 45000,
            maxRetries: 0
          });
          const completion = await client.chat.completions.create({
            model: provider.model,
            messages: [{
              role: "user",
              content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: image.dataURL } }
              ]
            }],
            max_tokens: 3000
          });
          textResult = extractOCROpenAIText(completion);
        } else {
          const result = await runGeminiGenerate(provider, [{
            role: "user",
            parts: [
              { text: prompt },
              { inlineData: { mimeType: image.mimeType, data: image.base64 } }
            ]
          }]);
          textResult = extractOCRGeminiText(result.answer);
        }
        await logCapability("ocr", provider, "success", "OCR_OK", "OCR completed.", Date.now() - t, req.user.uid);
        res.set("Cache-Control", "no-store");
        res.set("Pragma", "no-cache");
        return res.json({
          ok: true,
          text: textResult,
          provider: safeText(provider.name, 80),
          quota,
          durationMs: Date.now() - startedAt
        });
      } catch (error) {
        lastError = error;
        const safe = safeProviderTestError(error);
        await logCapability("ocr", provider, "error", safe.code, safe.message, Date.now() - t, req.user.uid, Number(error?.status || 0) || null);
      }
    }
    const safe = safeProviderTestError(lastError || new Error("No OCR provider"));
    return res.status(502).json({
      ok: false,
      code: safe.code,
      error: "ছবির লেখা শনাক্ত করা যায়নি। Provider Model ও Image Input support যাচাই করো।"
    });
  } catch (error) {
    console.error("OCR extraction failed:", error.message);
    return sendError(res, 500, "ছবির লেখা শনাক্ত করা যায়নি।");
  }
});

// IMAGE UNDERSTANDING: OpenAI-compatible, Gemini Native and Anthropic Messages vision providers.
app.post("/api/vision/analyze", requireUser, requireEnabledAPICategory("image-understanding"), async (req, res) => {
  const startedAt = Date.now();
  if (!firebaseReady) return sendError(res, 503, "Vision API database প্রস্তুত নয়।");
  try {
    const imageData = typeof req.body?.imageData === "string" ? req.body.imageData : "";
    const prompt = safeText(req.body?.prompt, 2000) || "ছবিটিতে কী দেখা যাচ্ছে? বিস্তারিতভাবে বর্ণনা করো।";
    const image = parseVisionImageData(imageData, 8 * 1024 * 1024);
    if (!image) return sendError(res, 400, "PNG, JPEG অথবা WEBP ছবির সঠিক Base64 Data URL দিতে হবে; ছবির আকার সর্বোচ্চ ৮ MB।");

    const quota = await reserveMessage(req.user.uid, req.isAnonymous);
    if (!quota.allowed) {
      return res.status(429).json({ ok: false, error: "আপনার আজকের চ্যাট লিমিট শেষ!", limit: quota.limit });
    }

    const enabled = await getEnabledVisionProviders("image-understanding");
    if (!enabled.length) return sendError(res, 503, "Image Understanding-এর জন্য OpenAI-compatible অথবা Gemini Vision Provider চালু ও সংরক্ষণ করা হয়নি।");

    let lastError = null;
    for (const provider of enabled) {
      const providerStartedAt = Date.now();
      try {
        const answer = await runVisionProvider(provider, image, prompt);
        if (!answer) throw new Error("Vision provider returned an empty answer");
        try {
          await writeUniversalAPIProviderLog("image-understanding", {
            providerId: provider.id,
            providerName: safeText(provider.name, 80),
            result: "success",
            code: "VISION_ANALYSIS_OK",
            message: "Image analysis completed.",
            durationMs: Date.now() - providerStartedAt,
            testedBy: req.user.uid
          });
        } catch (logError) {
          console.error("Vision provider success log failed:", logError.message);
        }
        res.set("Cache-Control", "no-store");
        return res.json({
          ok: true,
          answer,
          provider: safeText(provider.name, 80),
          quota,
          durationMs: Date.now() - startedAt
        });
      } catch (error) {
        lastError = error;
        const safeError = safeProviderTestError(error);
        try {
          await writeUniversalAPIProviderLog("image-understanding", {
            providerId: provider.id,
            providerName: safeText(provider.name, 80),
            result: "error",
            code: safeError.code,
            message: safeError.message,
            status: Number(error?.status || error?.response?.status || 0) || null,
            durationMs: Date.now() - providerStartedAt,
            testedBy: req.user.uid
          });
        } catch (logError) {
          console.error("Vision provider error log failed:", logError.message);
        }
      }
    }
    const safeError = safeProviderTestError(lastError || new Error("No Vision provider responded"));
    console.error("Vision analysis failed for all configured providers:", safeError.code);
    return res.status(502).json({
      ok: false,
      code: safeError.code,
      error: "ছবিটি বিশ্লেষণ করা যায়নি। Provider Settings ও API Model যাচাই করে আবার চেষ্টা করো।",
      durationMs: Date.now() - startedAt
    });
  } catch (error) {
    console.error("Vision analysis request failed:", error.message);
    return sendError(res, 500, "ছবিটি বিশ্লেষণ করা যায়নি। কিছুক্ষণ পর আবার চেষ্টা করো।");
  }
});

app.post("/api/admin/api-providers/test", requireUser, requireOwner, async (req, res) => {
  const startedAt = Date.now();
  let categoryId = "";
  let providerId = "";
  let providerName = "";
  try {
    if (!firebaseReady) return sendError(res, 503, "API Provider database প্রস্তুত নয়।");
    categoryId = safeText(req.body?.categoryId, 64);
    providerId = safeText(req.body?.providerId, 64);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(categoryId) || !/^[a-zA-Z0-9_-]{1,64}$/.test(providerId)) {
      return sendError(res, 400, "সঠিক Category ID ও Provider ID দিতে হবে।");
    }
    if (categoryId === "chat-text") {
      return sendError(res, 400, "Chat & Text AI আগের AI Provider Manager থেকেই পরীক্ষা করতে হবে।");
    }
    const category = await getAPICategoryById(categoryId);
    if (!category) return sendError(res, 404, "API Category পাওয়া যায়নি。");

    const configSnap = await db.collection("adminSettings").doc("apiProviders_" + categoryId).get();
    const providers = configSnap.exists && Array.isArray(configSnap.data()?.providers)
      ? configSnap.data().providers : [];
    const provider = providers.find(item => item.id === providerId);
    if (!provider) return sendError(res, 404, "এই Category-তে Provider পাওয়া যায়নি।");
    providerName = safeText(provider.name, 80);
    if (!["openai-compatible", "gemini-native", "anthropic-messages", "vertex-ai-service-account", "piston-sandbox"].includes(provider.protocol)) {
      return sendError(res, 400, "এই Protocol-এর Connection Test এখনো সমর্থিত নয়।");
    }
    // Public Piston-compatible runners may not require a token; all other
    // supported protocols require an encrypted credential before probing.
    if (provider.protocol !== "piston-sandbox" && !provider.encryptedApiKey) {
      return sendError(res, 400, "এই Provider-এর API Key বা Service Account সংরক্ষিত নেই।");
    }

    const apiKey = provider.encryptedApiKey ? decryptProviderApiKey(provider.encryptedApiKey) : "";
    const probeResult = await probeUniversalAPIProvider(provider, apiKey, categoryId);

    const durationMs = Date.now() - startedAt;
    const probeMessage = safeText(probeResult?.message, 240);
    await writeUniversalAPIProviderLog(categoryId, {
      providerId,
      providerName,
      result: "success",
      code: "CONNECTED",
      message: probeMessage || "Provider connection probe succeeded.",
      durationMs,
      testedBy: req.user.uid
    });
    res.set("Cache-Control", "no-store");
    return res.json({
      ok: true,
      categoryId,
      providerId,
      result: "success",
      message: probeMessage || "Provider-এর Connection Test সফল হয়েছে।",
      durationMs
    });
  } catch (error) {
    const safeError = safeProviderTestError(error);
    const durationMs = Date.now() - startedAt;
    if (categoryId && providerId && firebaseReady) {
      try {
        await writeUniversalAPIProviderLog(categoryId, {
          providerId,
          providerName,
          result: "error",
          code: safeError.code,
          message: safeError.message,
          status: Number(error?.status || error?.response?.status || 0) || null,
          durationMs,
          testedBy: req.user?.uid || ""
        });
      } catch (logError) {
        console.error("Universal API provider log write failed:", logError.message);
      }
    }
    console.error("Universal API provider connection test failed:", safeError.code);
    return res.status(502).json({
      ok: false,
      categoryId,
      providerId,
      result: "error",
      code: safeError.code,
      error: safeError.message,
      durationMs
    });
  }
});

app.get("/api/admin/api-provider-logs", requireUser, requireOwner, async (req, res) => {
  try {
    if (!firebaseReady) return sendError(res, 503, "API Provider database প্রস্তুত নয়।");
    const categoryId = safeText(req.query.categoryId, 64);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(categoryId)) {
      return sendError(res, 400, "সঠিক API Category ID দিতে হবে।");
    }
    if (categoryId === "chat-text") {
      return sendError(res, 400, "Chat & Text AI-এর লগ আগের AI Provider Manager-এর জন্য আলাদা।");
    }
    const category = await getAPICategoryById(categoryId);
    if (!category) return sendError(res, 404, "API Category পাওয়া যায়নি।");
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 30;
    const snapshot = await db.collection("adminSettings")
      .doc("apiProviderLogs_" + categoryId)
      .collection("entries")
      .orderBy("createdAt", "desc")
      .limit(limit)
      .get();
    const logs = snapshot.docs.map(doc => {
      const item = doc.data();
      return {
        id: doc.id,
        providerId: safeText(item.providerId, 64),
        providerName: safeText(item.providerName, 80),
        result: item.result === "success" ? "success" : "error",
        code: safeText(item.code, 40),
        message: safeText(item.message, 240),
        status: Number(item.status || 0) || null,
        durationMs: Number(item.durationMs || 0),
        createdAt: item.createdAt?.toDate?.().toISOString?.() || null
      };
    });
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, categoryId, logs });
  } catch (error) {
    console.error("Admin universal API provider logs read:", error.message);
    return sendError(res, 500, "API Provider Error Logs লোড করা যায়নি।");
  }
});

// OWNER AI PROVIDERS: API KEYS ARE ENCRYPTED AT REST AND NEVER RETURNED.
function publicAIProvider(provider) {
  return {
    id: provider.id,
    name: provider.name,
    baseURL: provider.baseURL,
    model: provider.model,
    enabled: provider.enabled === true,
    hasApiKey: providerHasCredential(provider)
  };
}
app.get("/api/admin/ai-providers", requireUser, requireOwner, async (_req, res) => {
  try {
    const config = await getConfiguredAIProviders();
    res.set("Cache-Control", "no-store");
    return res.json({
      ok: true,
      activeProviderId: config.activeProviderId,
      providers: config.providers.map(publicAIProvider)
    });
  } catch (error) {
    console.error("Admin AI providers read:", error.message);
    return sendError(res, 500, "AI Provider Settings লোড করা যায়নি।");
  }
});
app.put("/api/admin/ai-providers", requireUser, requireOwner, async (req, res) => {
  try {
    const input = req.body || {};
    if (!Array.isArray(input.providers)) return sendError(res, 400, "AI Provider তালিকা সঠিক নয়।");
    const ref = db.collection("adminSettings").doc("aiProviders");
    const existingSnap = await ref.get();
    const oldConfig = existingSnap.exists ? existingSnap.data() : {};
    const existing = new Map((Array.isArray(oldConfig.providers) ? oldConfig.providers : []).map(p => [p.id, p]));
    const environmentIds = new Set(environmentAIProviders().map(provider => provider.id));
    const seen = new Set();
    const providers = [];

    for (const item of input.providers) {
      const id = safeText(item?.id, 64);
      const name = safeText(item?.name, 60);
      const model = safeText(item?.model, 160);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || seen.has(id)) {
        return sendError(res, 400, "প্রতিটি Provider-এর ID আলাদা এবং সঠিক হতে হবে।");
      }
      seen.add(id);
      if (!name || !model || typeof item.enabled !== "boolean") {
        return sendError(res, 400, "Provider-এর নাম, Model এবং Enabled অবস্থা দিতে হবে।");
      }
      let baseURL;
      try { baseURL = normalizeProviderBaseURL(item.baseURL); }
      catch (error) { return sendError(res, 400, error.message); }

      const previous = existing.get(id);
      let encryptedApiKey = previous?.encryptedApiKey || null;

      if (environmentIds.has(id)) {
        const envProvider = environmentAIProviders().find(provider => provider.id === id);
        if (!envProvider) return sendError(res, 400, "এই Environment Provider-এর API Key সার্ভারে নেই।");
        if (item.removeApiKey === true) {
          return sendError(res, 400, "Environment Provider-এর API Key Render Environment থেকে পরিচালিত হয়।");
        }
        // Built-in provider secrets remain in Render environment variables.
        encryptedApiKey = null;
      } else {
        if (item.removeApiKey === true) encryptedApiKey = null;
        const newApiKey = typeof item.apiKey === "string" ? item.apiKey.trim() : "";
        if (newApiKey) {
          if (newApiKey.length > 8000) return sendError(res, 400, "API Key অনেক বড়।");
          try { encryptedApiKey = encryptProviderApiKey(newApiKey); }
          catch (error) {
            console.error("Provider key encryption unavailable:", error.message);
            return sendError(res, 503, "API Key নিরাপদে সংরক্ষণের ব্যবস্থা প্রস্তুত নয়।");
          }
        }
        if (!encryptedApiKey) {
          return sendError(res, 400, "নতুন Provider সংরক্ষণের আগে API Key দিতে হবে।");
        }
      }

      providers.push({ id, name, baseURL, model, enabled: item.enabled, encryptedApiKey });
    }

    const activeProviderId = safeText(input.activeProviderId, 64);
    if (activeProviderId) {
      const active = providers.find(provider => provider.id === activeProviderId);
      const hasCredential = active && (
        environmentIds.has(active.id)
          ? (active.id === "gemini" ? Boolean(process.env.GEMINI_API_KEY) : Boolean(process.env.GROQ_API_KEY))
          : Boolean(active.encryptedApiKey)
      );
      if (!active || !active.enabled || !hasCredential) {
        return sendError(res, 400, "Active Provider চালু থাকতে হবে এবং তার API Key সংরক্ষিত থাকতে হবে।");
      }
    }

    await ref.set({
      activeProviderId,
      providers,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: req.user.uid
    });
    res.set("Cache-Control", "no-store");
    return res.json({
      ok: true,
      activeProviderId,
      providers: (await getConfiguredAIProviders()).providers.map(publicAIProvider)
    });
  } catch (error) {
    console.error("Admin AI providers save:", error.message);
    return sendError(res, 500, "AI Provider Settings সংরক্ষণ করা যায়নি।");
  }
});

function validateOwnerSettings(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { error: "সঠিক Settings data দিন।" };
  }

  const allowed = new Set([
    ...Object.keys(OWNER_SETTING_LIMITS),
    "guestDailyLimit",
    "freeFirstChatLimit",
    "freeNewChatLimit",
    "theme"
  ]);
  const clean = {};

  for (const [key, value] of Object.entries(input)) {
    if (!allowed.has(key)) return { error: `এই Setting পরিবর্তন করা যাবে না: ${key}` };

    if (Object.prototype.hasOwnProperty.call(OWNER_SETTING_LIMITS, key)) {
      if (typeof value !== "string" || value.length > OWNER_SETTING_LIMITS[key]) {
        return { error: `${key} এর মান সঠিক নয় অথবা অনেক বড়।` };
      }
      clean[key] = value.trim();
      continue;
    }

    if (["guestDailyLimit", "freeFirstChatLimit", "freeNewChatLimit"].includes(key)) {
      if (!Number.isInteger(value) || value < 0 || value > 1000) {
        return { error: `${key} অবশ্যই ০ থেকে ১০০০-এর মধ্যে পূর্ণসংখ্যা হতে হবে।` };
      }
      clean[key] = value;
      continue;
    }

    if (key === "theme") {
      if (!["black-gold", "dark", "light"].includes(value)) {
        return { error: "Theme black-gold, dark অথবা light হতে হবে।" };
      }
      clean.theme = value;
    }
  }

  if (clean.paymentNumber) {
    const normalized = normalizeBangladeshNumber(clean.paymentNumber);
    if (!normalized) return { error: "সঠিক বাংলাদেশি Payment নম্বর দিন।" };
    clean.paymentNumber = normalized;
  }

  return { clean };
}

app.get("/api/admin/settings", requireUser, requireOwner, async (_req, res) => {
  try {
    const snap = await db.collection("adminSettings").doc("main").get();
    return res.json({ ok: true, settings: snap.exists ? snap.data() : {} });
  } catch (error) {
    console.error("Admin settings read:", error);
    return sendError(res, 500, "Owner Settings লোড করা যায়নি।");
  }
});

app.put("/api/admin/settings", requireUser, requireOwner, async (req, res) => {
  try {
    const validation = validateOwnerSettings(req.body?.settings);
    if (validation.error) return sendError(res, 400, validation.error);

    const clean = validation.clean;
    await db.collection("adminSettings").doc("main").set({
      ...clean,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: req.user.uid
    }, { merge: true });

    return res.json({ ok: true, saved: Object.keys(clean) });
  } catch (error) {
    console.error("Admin settings save:", error);
    return sendError(res, 500, "Owner Settings সংরক্ষণ করা যায়নি।");
  }
});


// OWNER SUBSCRIPTION CONTROL: REVOKE OR EXTEND AN EXISTING SUBSCRIPTION.
app.post("/api/admin/subscription-control", requireUser, requireOwner, async (req, res) => {
  try {
    const uid = safeText(req.body?.uid, 128);
    const action = safeText(req.body?.action, 20).toLowerCase();
    if (!uid) return sendError(res, 400, "User UID দিতে হবে।");
    if (!["revoke", "extend"].includes(action)) {
      return sendError(res, 400, "Action revoke অথবা extend হতে হবে।");
    }

    const ref = db.collection("subscriptions").doc(uid);
    const snap = await ref.get();
    if (!snap.exists) return sendError(res, 404, "Subscription পাওয়া যায়নি।");

    if (action === "revoke") {
      await ref.set({
        status: "revoked",
        revokedAt: admin.firestore.FieldValue.serverTimestamp(),
        revokedBy: req.user.uid
      }, { merge: true });
      return res.json({ ok: true, status: "revoked" });
    }

    const days = Number(req.body?.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      return sendError(res, 400, "Extend days ১ থেকে ৩৬৫-এর মধ্যে হতে হবে।");
    }

    const current = snap.data() || {};
    const currentExpiry = timestampMillis(current.expiresAt);
    const base = Math.max(Date.now(), currentExpiry);
    const expiresAt = admin.firestore.Timestamp.fromMillis(
      base + days * 24 * 60 * 60 * 1000
    );

    await ref.set({
      status: "active",
      expiresAt,
      extendedAt: admin.firestore.FieldValue.serverTimestamp(),
      extendedBy: req.user.uid
    }, { merge: true });

    return res.json({ ok: true, status: "active", expiresAt: expiresAt.toDate().toISOString() });
  } catch (error) {
    console.error("Admin subscription control:", error);
    return sendError(res, 500, "Subscription পরিবর্তন করা যায়নি।");
  }
});

app.use((error, _req, res, _next) => {
  console.error("Unhandled server error:", error);
  if (res.headersSent) return;
  sendError(res, 500, "সার্ভারে সমস্যা হয়েছে। পরে আবার চেষ্টা করুন।");
});

app.listen(PORT, () => console.log(`Mukamah AI Brain listening on port ${PORT}`));
  
      
