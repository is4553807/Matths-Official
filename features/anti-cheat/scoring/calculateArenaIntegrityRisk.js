"use strict";

const crypto = require("node:crypto");
const { unique } = require("../domain/values");
const { REVIEW_THRESHOLD, RISK_WINDOW_DAYS, DAY_MS, POLICY_VERSION } = require("../config/arenaIntegrityPolicy");
const { extractArenaRiskFeatures } = require("../features/arenaRiskFeatures");
const { detectArenaRiskReasons } = require("../rules/arenaRiskRules");
const { riskLevel } = require("./arenaRiskScore");

function calculateArenaIntegrityRisk({
  userId,
  matches = [],
  attempts = [],
  sharedSignals = [],
  identityLinkedUserIds = [],
  now = new Date(),
}) {
  const features = extractArenaRiskFeatures({ userId, matches, attempts, now });
  const { nowMs } = features;
  const reasons = detectArenaRiskReasons(features, { sharedSignals, identityLinkedUserIds });
  const score = Math.min(100, reasons.reduce((sum, reason) => sum + reason.points, 0));
  return {
    riskScore: score,
    riskLevel: riskLevel(score),
    reviewRequired: score >= REVIEW_THRESHOLD,
    reasons,
    signalCodes: unique(reasons.map((reason) => reason.code)),
    linkedUserIds: unique(reasons.flatMap((reason) => reason.relatedUserIds)),
    relatedMatchIds: unique(reasons.flatMap((reason) => reason.relatedMatchIds)),
    windowStartedAt: new Date(nowMs - RISK_WINDOW_DAYS * DAY_MS),
    windowEndedAt: new Date(now),
    policyVersion: POLICY_VERSION,
  };
}

function stableEvidenceHash(result) {
  const stable = {
    policyVersion: result.policyVersion,
    riskScore: result.riskScore,
    reasons: result.reasons.map((reason) => ({
      code: reason.code,
      count: reason.count,
      points: reason.points,
      relatedUserIds: unique(reason.relatedUserIds).sort(),
      relatedMatchIds: unique(reason.relatedMatchIds).sort(),
    })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  };
  return crypto.createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

module.exports = { calculateArenaIntegrityRisk, stableEvidenceHash };
