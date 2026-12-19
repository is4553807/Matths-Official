"use strict";

const { CRITICAL_THRESHOLD, REVIEW_THRESHOLD } = require("../config/arenaIntegrityPolicy");

function riskLevel(score) {
  if (score >= CRITICAL_THRESHOLD) return "CRITICAL";
  if (score >= REVIEW_THRESHOLD) return "HIGH";
  if (score >= 20) return "MEDIUM";
  return "LOW";
}

module.exports = { riskLevel };
