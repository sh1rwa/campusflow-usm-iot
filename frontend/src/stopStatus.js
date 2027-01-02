// The board reports at least every 9 seconds, so 30 quiet seconds means it is off or has no Wi-Fi.
export const OFFLINE_AFTER_MS = 30000;

export function isStopOffline(lastReadingIso, nowMs) {
  return Boolean(lastReadingIso) && nowMs - new Date(lastReadingIso).getTime() > OFFLINE_AFTER_MS;
}

// Same rule as the gate on the board: closed at capacity, open again below it.
export const isGateClosed = (count, capacity) => count >= capacity;
