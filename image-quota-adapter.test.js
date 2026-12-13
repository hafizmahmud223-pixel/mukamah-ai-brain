import test from "node:test";
import assert from "node:assert/strict";
import {
  IMAGE_QUOTA_LIMIT,
  IMAGE_QUOTA_WINDOW_MS,
  IMAGE_QUOTA_RESERVATION_TTL_MS,
  normalizeImageQuotaState,
  canReserveImageQuota,
  reserveImageQuotaState,
  completeImageQuotaState,
  releaseImageQuotaState,
  imageQuotaSnapshot
} from "./image-quota-adapter.js";

test("Free image quota allows three successful images and starts cooldown after third success", () => {
  const now = 1_800_000_000_000;
  let state = normalizeImageQuotaState({}, now);
  state = reserveImageQuotaState(state, "one", now);
  state = completeImageQuotaState(state, "one", now + 1_000);
  assert.equal(state.successCount, 1);
  assert.equal(state.windowEndsAt, 0);
  state = reserveImageQuotaState(state, "two", now + 2_000);
  state = completeImageQuotaState(state, "two", now + 3_000);
  state = reserveImageQuotaState(state, "three", now + 4_000);
  state = completeImageQuotaState(state, "three", now + 5_000);
  assert.equal(state.successCount, 3);
  assert.equal(state.windowEndsAt, now + 5_000 + IMAGE_QUOTA_WINDOW_MS);
  assert.equal(canReserveImageQuota(state), false);
  assert.equal(imageQuotaSnapshot(state).remaining, 0);
});

test("Failed image generation releases its own reservation without consuming quota", () => {
  const now = 1_800_000_000_000;
  let state = normalizeImageQuotaState({}, now);
  state = reserveImageQuotaState(state, "failed", now);
  state = releaseImageQuotaState(state, "failed");
  assert.equal(state.successCount, 0);
  assert.equal(state.pendingCount, 0);
  assert.equal(canReserveImageQuota(state), true);
});

test("Concurrent pending reservations cannot exceed three image slots", () => {
  const now = 1_800_000_000_000;
  let state = normalizeImageQuotaState({}, now);
  state = reserveImageQuotaState(state, "a", now);
  state = reserveImageQuotaState(state, "b", now + 1);
  state = reserveImageQuotaState(state, "c", now + 2);
  assert.equal(state.pendingCount, IMAGE_QUOTA_LIMIT);
  assert.equal(canReserveImageQuota(state), false);
});

test("Expired seven-hour cooldown restores three new image slots", () => {
  const now = 1_800_000_000_000;
  const expired = normalizeImageQuotaState({
    successCount: 3,
    pendingReservations: {},
    windowEndsAt: now - 1
  }, now);
  assert.deepEqual(expired, { successCount: 0, pendingReservations: {}, pendingCount: 0, windowEndsAt: 0 });
  assert.equal(canReserveImageQuota(expired), true);
});

test("Cooldown starts from the third successful image, not the first", () => {
  const now = 1_800_000_000_000;
  let state = normalizeImageQuotaState({}, now);
  state = reserveImageQuotaState(state, "a", now);
  state = completeImageQuotaState(state, "a", now + 10_000);
  state = reserveImageQuotaState(state, "b", now + 20_000);
  state = completeImageQuotaState(state, "b", now + 30_000);
  state = reserveImageQuotaState(state, "c", now + 80_000);
  state = completeImageQuotaState(state, "c", now + 90_000);
  assert.equal(state.windowEndsAt, now + 90_000 + IMAGE_QUOTA_WINDOW_MS);
});

test("Abandoned reservations expire after five minutes and release their slots", () => {
  const now = 1_800_000_000_000;
  let state = normalizeImageQuotaState({}, now);
  state = reserveImageQuotaState(state, "abandoned", now);
  const cleaned = normalizeImageQuotaState(state, now + IMAGE_QUOTA_RESERVATION_TTL_MS + 1);
  assert.equal(cleaned.pendingCount, 0);
  assert.equal(canReserveImageQuota(cleaned), true);
});
