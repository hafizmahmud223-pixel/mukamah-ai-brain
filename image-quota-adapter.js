export const IMAGE_QUOTA_LIMIT = 3;
export const IMAGE_QUOTA_WINDOW_MS = 7 * 60 * 60 * 1000;
export const IMAGE_QUOTA_RESERVATION_TTL_MS = 5 * 60 * 1000;

function finiteNonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

export function normalizeImageQuotaState(raw = {}, now = Date.now()) {
  let successCount = Math.min(IMAGE_QUOTA_LIMIT, Math.floor(finiteNonNegative(raw.successCount)));
  let reservations = raw.pendingReservations && typeof raw.pendingReservations === "object"
    && !Array.isArray(raw.pendingReservations) ? { ...raw.pendingReservations } : {};
  for (const [id, createdAt] of Object.entries(reservations)) {
    const timestamp = finiteNonNegative(createdAt);
    if (!timestamp || now - timestamp > IMAGE_QUOTA_RESERVATION_TTL_MS) {
      delete reservations[id];
    }
  }
  let windowEndsAt = finiteNonNegative(raw.windowEndsAt);

  if (windowEndsAt > 0 && windowEndsAt <= now) {
    successCount = 0;
    reservations = {};
    windowEndsAt = 0;
  }

  return { successCount, pendingReservations: reservations, pendingCount: Object.keys(reservations).length, windowEndsAt };
}

export function canReserveImageQuota(state) {
  if (state.windowEndsAt > 0) return false;
  return state.successCount + state.pendingCount < IMAGE_QUOTA_LIMIT;
}

export function reserveImageQuotaState(state, reservationId, now = Date.now()) {
  if (!canReserveImageQuota(state)) throw new Error("Image quota is exhausted");
  if (typeof reservationId !== "string" || !reservationId) throw new Error("Image quota reservation ID is required");
  const pendingReservations = { ...state.pendingReservations, [reservationId]: now };
  return { ...state, pendingReservations, pendingCount: Object.keys(pendingReservations).length };
}

export function completeImageQuotaState(state, reservationId, now = Date.now()) {
  if (!Object.prototype.hasOwnProperty.call(state.pendingReservations, reservationId)) {
    throw new Error("Image quota reservation is missing or expired");
  }
  const pendingReservations = { ...state.pendingReservations };
  delete pendingReservations[reservationId];
  const successCount = Math.min(IMAGE_QUOTA_LIMIT, state.successCount + 1);
  const pendingCount = Object.keys(pendingReservations).length;
  const windowEndsAt = successCount >= IMAGE_QUOTA_LIMIT
    ? now + IMAGE_QUOTA_WINDOW_MS
    : 0;
  return { successCount, pendingReservations, pendingCount, windowEndsAt };
}

export function releaseImageQuotaState(state, reservationId) {
  const pendingReservations = { ...state.pendingReservations };
  if (reservationId) delete pendingReservations[reservationId];
  return { ...state, pendingReservations, pendingCount: Object.keys(pendingReservations).length };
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
