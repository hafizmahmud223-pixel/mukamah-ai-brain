export const IMAGE_QUOTA_LIMIT = 3;
export const IMAGE_QUOTA_WINDOW_MS = 7 * 60 * 60 * 1000;

function finiteNonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

export function normalizeImageQuotaState(raw = {}, now = Date.now()) {
  let successCount = Math.min(IMAGE_QUOTA_LIMIT, Math.floor(finiteNonNegative(raw.successCount)));
  let pendingCount = Math.min(IMAGE_QUOTA_LIMIT, Math.floor(finiteNonNegative(raw.pendingCount)));
  let windowEndsAt = finiteNonNegative(raw.windowEndsAt);

  if (windowEndsAt > 0 && windowEndsAt <= now) {
    successCount = 0;
    pendingCount = 0;
    windowEndsAt = 0;
  }

  return { successCount, pendingCount, windowEndsAt };
}

export function canReserveImageQuota(state) {
  if (state.windowEndsAt > 0) return false;
  return state.successCount + state.pendingCount < IMAGE_QUOTA_LIMIT;
}

export function reserveImageQuotaState(state) {
  if (!canReserveImageQuota(state)) {
    throw new Error("Image quota is exhausted");
  }
  return {
    ...state,
    pendingCount: state.pendingCount + 1
  };
}

export function completeImageQuotaState(state, now = Date.now()) {
  if (state.pendingCount < 1) {
    throw new Error("No pending image quota reservation");
  }

  const successCount = Math.min(IMAGE_QUOTA_LIMIT, state.successCount + 1);
  const pendingCount = Math.max(0, state.pendingCount - 1);
  const windowEndsAt = successCount >= IMAGE_QUOTA_LIMIT
    ? now + IMAGE_QUOTA_WINDOW_MS
    : 0;

  return { successCount, pendingCount, windowEndsAt };
}

export function releaseImageQuotaState(state) {
  return {
    ...state,
    pendingCount: Math.max(0, state.pendingCount - 1)
  };
}

export function imageQuotaSnapshot(state) {
  const locked = state.windowEndsAt > 0;
  return {
    limit: IMAGE_QUOTA_LIMIT,
    used: state.successCount,
    pending: state.pendingCount,
    remaining: locked ? 0 : Math.max(0, IMAGE_QUOTA_LIMIT - state.successCount - state.pendingCount),
    resetAt: locked ? state.windowEndsAt : null,
    unlimited: false,
    plan: "free"
  };
}
