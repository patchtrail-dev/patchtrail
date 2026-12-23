"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OFFLINE_GRACE_MS = void 0;
exports.maskLicenseKey = maskLicenseKey;
exports.evaluateLicenseStatus = evaluateLicenseStatus;
exports.OFFLINE_GRACE_MS = 72 * 60 * 60 * 1000; // 72 hours
function maskLicenseKey(key) {
    const trimmed = (key || "").trim();
    if (trimmed.length <= 8)
        return "****";
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}
function evaluateLicenseStatus(record, nowMs = Date.now(), networkFailed = false) {
    if (!record || !record.key) {
        return {
            isPro: false,
            reason: "Free tier (full local history, blame, search & diffs)",
            source: "free",
        };
    }
    if (record.expiresAt) {
        const exp = Date.parse(record.expiresAt);
        if (!Number.isNaN(exp) && exp <= nowMs) {
            return {
                isPro: false,
                reason: "License expired",
                source: "free",
                expiresAt: record.expiresAt,
                maskedKey: maskLicenseKey(record.key),
                lastValidatedAt: record.lastValidatedAt,
            };
        }
    }
    if (record.status === "inactive" || record.status === "expired") {
        return {
            isPro: false,
            reason: `License is ${record.status}`,
            source: "free",
            expiresAt: record.expiresAt,
            maskedKey: maskLicenseKey(record.key),
            lastValidatedAt: record.lastValidatedAt,
        };
    }
    const ageMs = nowMs - (record.lastValidatedAt || 0);
    if (record.status === "active" && ageMs <= exports.OFFLINE_GRACE_MS) {
        return {
            isPro: true,
            reason: networkFailed
                ? "Pro active (72h offline grace period)"
                : "Pro active",
            source: networkFailed ? "offline-grace" : "active",
            expiresAt: record.expiresAt,
            maskedKey: maskLicenseKey(record.key),
            lastValidatedAt: record.lastValidatedAt,
        };
    }
    return {
        isPro: false,
        reason: "License validation required (offline grace expired)",
        source: "free",
        expiresAt: record.expiresAt,
        maskedKey: maskLicenseKey(record.key),
        lastValidatedAt: record.lastValidatedAt,
    };
}
