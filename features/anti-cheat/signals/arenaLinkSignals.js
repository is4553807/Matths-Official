"use strict";

const crypto = require("node:crypto");
const net = require("node:net");
const mongoose = require("mongoose");
const { ArenaIntegrityLinkSignal } = require("../data/arenaModels");
const { statusError } = require("../domain/values");
const { POLICY_VERSION, SIGNAL_TTL_DAYS, TRUSTED_SIGNAL_TYPES, SESSION_SIGNAL_WRITE_THROTTLE_MS, DAY_MS, MAX_SIGNAL_WRITE_CACHE_ENTRIES } = require("../config/arenaIntegrityPolicy");

const signalWriteCache = new Map();

function integritySecret() {
  const secret = String(
    process.env.ARENA_INTEGRITY_SECRET || process.env.SECRET || ""
  );
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error("ARENA_INTEGRITY_SECRET 또는 SECRET 환경변수가 필요합니다.");
  }
  return secret || "matths-local-arena-integrity-key";
}

function hashIntegritySignal(signalType, rawValue) {
  const normalized = String(rawValue || "").normalize("NFKC").trim();
  if (!normalized) return "";
  return crypto
    .createHmac("sha256", integritySecret())
    .update(`${POLICY_VERSION}:${signalType}:${normalized}`)
    .digest("hex");
}

function normalizeIp(value) {
  let ip = String(value || "").trim().toLowerCase();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  if (ip === "::1") return "127.0.0.1";
  return net.isIP(ip) ? ip : "";
}

function networkBucket(value) {
  const ip = normalizeIp(value);
  if (!ip) return "";
  if (net.isIP(ip) === 4) return `${ip.split(".").slice(0, 3).join(".")}.0/24`;
  const parts = ip.split(":");
  return `${parts.slice(0, 4).join(":")}::/64`;
}

function validDeviceToken(value) {
  const token = String(value || "").trim();
  return /^[A-Za-z0-9_-]{20,100}$/.test(token) ? token : "";
}

async function upsertIntegritySignal({
  userId,
  signalType,
  rawValue,
  sourceType,
  now = new Date(),
}) {
  if (!mongoose.isValidObjectId(userId) || !SIGNAL_TTL_DAYS[signalType]) return null;
  const signalHash = hashIntegritySignal(signalType, rawValue);
  if (!signalHash) return null;
  const current = new Date(now);
  const cacheKey = `${userId}:${signalType}:${signalHash}`;
  if (
    sourceType === "SESSION_HEARTBEAT" &&
    current.getTime() - Number(signalWriteCache.get(cacheKey) || 0) <
      SESSION_SIGNAL_WRITE_THROTTLE_MS
  ) {
    return { cached: true };
  }
  const expiresAt = new Date(
    current.getTime() + SIGNAL_TTL_DAYS[signalType] * DAY_MS
  );
  const signal = await ArenaIntegrityLinkSignal.findOneAndUpdate(
    { userId, signalType, signalHash },
    {
      $set: { lastSeenAt: current, expiresAt, sourceType },
      $setOnInsert: { firstSeenAt: current },
      $inc: { occurrences: 1 },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  );
  if (sourceType === "SESSION_HEARTBEAT") {
    signalWriteCache.set(cacheKey, current.getTime());
    if (signalWriteCache.size > MAX_SIGNAL_WRITE_CACHE_ENTRIES) {
      signalWriteCache.delete(signalWriteCache.keys().next().value);
    }
  }
  return signal;
}

async function recordConnectionIntegritySignals({
  userId,
  deviceToken,
  ip,
  userAgent,
  acceptLanguage,
  now = new Date(),
}) {
  const token = validDeviceToken(deviceToken);
  const address = normalizeIp(ip);
  const bucket = networkBucket(address);
  const browserParts = [
    String(userAgent || "").slice(0, 500),
    String(acceptLanguage || "").slice(0, 200),
  ];
  const browser = browserParts.some((part) => part.trim())
    ? browserParts.join("|")
    : "";
  const signals = [
    token && ["DEVICE_TOKEN", token],
    browser && ["BROWSER_SIGNATURE", browser],
    address && ["NETWORK_ADDRESS", address],
    bucket && ["NETWORK_BUCKET", bucket],
  ].filter(Boolean);
  await Promise.all(
    signals.map(([signalType, rawValue]) =>
      upsertIntegritySignal({
        userId,
        signalType,
        rawValue,
        sourceType: "SESSION_HEARTBEAT",
        now,
      })
    )
  );
  return { recordedSignalCount: signals.length };
}

async function recordTrustedIntegritySignal({
  userId,
  signalType,
  rawValue,
  sourceType = "TRUSTED_EXTERNAL_PROVIDER",
  now = new Date(),
}) {
  if (!TRUSTED_SIGNAL_TYPES.has(signalType)) {
    throw statusError(400, "신뢰 연동 신호 종류를 확인해주세요.", "INVALID_TRUSTED_SIGNAL_TYPE");
  }
  return upsertIntegritySignal({ userId, signalType, rawValue, sourceType, now });
}

module.exports = { hashIntegritySignal, normalizeIp, networkBucket, recordConnectionIntegritySignals, recordTrustedIntegritySignal };
