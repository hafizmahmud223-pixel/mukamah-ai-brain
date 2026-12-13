import test from "node:test";
import assert from "node:assert/strict";
import {
  IMAGE_QUOTA_LIMIT,
  IMAGE_QUOTA_WINDOW_MS,
  normalizeImageQuotaState,
  canReserveImageQuota,
  reserveImageQuotaState,
  completeImageQuotaState,
  releaseImageQuotaState,
  imageQuotaSnapshot
} from "./image-quota-adapter.js";

test("Free image quota allows three reservations and starts seven-hour cooldown after third success", () => {
  const now = 1_800_000_000_000;
  let state = normalizeImageQuotaState({}, now);
  assert.equal(canReserveImageQuota(state), true);

  state = reserveImageQuotaState(state);
  state = completeImageQuotaState(state, now + 1_000);
  assert.equal(state.successCount, 1);
  assert.equal(state.windowEndsAt, 0);

  state = reserveImageQuotaState(state);
  state = completeImageQuotaState(state, now + 2_000);
  assert.equal(state.successCount, 2);
  assert.equal(state.windowEndsAt, 0);

  state = reserveImageQuotaState(state);
  state = completeImageQuotaState(state, now + 3_000);
  assert.equal(state.successCount, 3);
  assert.equal(state.windowEndsAt, now + 3_000 + IMAGE_QUOTA_WINDOW_MS);
  assert.equal(canReserveImageQuota(state), false);
  assert.equal(imageQuotaSnapshot(state).remaining, 0);
});

test("Failed image generation releases its reservation without consuming a successful image", () => {
  const now = 1_800_000_000_000;
  let state = normalizeImageQuotaState({}, now);
  state = reserveImageQuotaState(state);
  state = releaseImageQuotaState(state);
  assert.equal(state.successCount, 0);
  assert.equal(state.pendingCount, 0);
  assert.equal(canReserveImageQuota(state), true);
});

test("Concurrent pending reservations cannot exceed three image slots", () => {
  let state = normalizeImageQuotaState({}, 1_800_000_000_000);
  state = reserveImageQuotaState(state);
  state = reserveImageQuotaState(state);
  state = reserveImageQuotaState(state);
  assert.equal(state.pendingCount, IMAGE_QUOTA_LIMIT);
  assert.equal(canReserveImageQuota(state), false);
});

test("Expired seven-hour cooldown restores three new image slots", () => {
  const now = 1_800_000_000_000;
  const expired = normalizeImageQuotaState({
    successCount: 3,
    pendingCount: 0,
    windowEndsAt: now - 1
  }, now);
  assert.deepEqual(expired, { successCount: 0, pendingCount: 0, windowEndsAt: 0 });
  assert.equal(canReserveImageQuota(expired), true);
});

test("Cooldown is measured from the third successful image, not the first", () => {
  const now = 1_800_000_000_000;
  let state = normalizeImageQuotaState({}, now);
  state = reserveImageQuotaState(state);
  state = completeImageQuotaState(state, now + 10_000);
  state = reserveImageQuotaState(state);
  state = completeImageQuotaState(state, now + 20_000);
  state = reserveImageQuotaState(state);
  state = completeImageQuotaState(state, now + 90_000);
  assert.equal(state.windowEndsAt, now + 90_000 + IMAGE_QUOTA_WINDOW_MS);
});
