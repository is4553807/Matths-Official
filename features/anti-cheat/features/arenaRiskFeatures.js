"use strict";

const { id, opponentFor } = require("../domain/values");
const { DAY_MS, RAPID_SUBMISSION_THRESHOLD_MS } = require("../config/arenaIntegrityPolicy");

function normalizedAnswerSignature(attempt) {
  return (attempt?.answers || [])
    .map((answer) => String(answer?.value || "").normalize("NFKC").replace(/\s+/g, ""))
    .filter(Boolean);
}

function extractArenaRiskFeatures({ userId, matches = [], attempts = [], now = new Date() }) {
  const subject = id(userId);
  const detectionMatches = matches.filter(
    (match) =>
      match?.matchType !== "FRIENDLY" &&
      String(match?.gameMode || "").toUpperCase() === "COMPETITIVE"
  );
  const attemptByMatchRole = new Map();
  for (const attempt of attempts) {
    attemptByMatchRole.set(`${id(attempt.matchId)}:${attempt.role}`, attempt);
  }
  const pairStats = new Map();
  let last24hVolume = 0;
  const nowMs = new Date(now).getTime();
  for (const match of detectionMatches) {
    const pairing = opponentFor(match, subject);
    if (!pairing?.opponentId) continue;
    const matchId = id(match._id || match.id);
    const stats = pairStats.get(pairing.opponentId) || {
      opponentId: pairing.opponentId,
      matchIds: [],
      noShows: 0,
      zeroScoreLosses: 0,
      identicalWrongPatterns: 0,
      rapidSubmissions: 0,
    };
    stats.matchIds.push(matchId);
    const matchTime = new Date(
      match.settledAt || match.resolvedAt || match.updatedAt || match.createdAt || 0
    ).getTime();
    if (Number.isFinite(matchTime) && nowMs - matchTime <= DAY_MS) last24hVolume += 1;
    if ([pairing.role, "BOTH"].includes(match.noShowRole)) stats.noShows += 1;
    const ownAttempt = attemptByMatchRole.get(`${matchId}:${pairing.role}`);
    const opponentRole = pairing.role === "CHALLENGER" ? "DEFENDER" : "CHALLENGER";
    const otherAttempt = attemptByMatchRole.get(`${matchId}:${opponentRole}`);
    if (
      Number(ownAttempt?.correctCount) === 0 &&
      match.winnerRole &&
      match.winnerRole !== pairing.role
    ) {
      stats.zeroScoreLosses += 1;
    }
    if (
      Number(ownAttempt?.activeSolveTimeMs) > 0 &&
      Number(ownAttempt.activeSolveTimeMs) < RAPID_SUBMISSION_THRESHOLD_MS
    ) {
      stats.rapidSubmissions += 1;
    }
    const ownAnswers = normalizedAnswerSignature(ownAttempt);
    const otherAnswers = normalizedAnswerSignature(otherAttempt);
    const equalAnswerCount = ownAnswers.filter(
      (answer, index) => answer && answer === otherAnswers[index]
    ).length;
    if (
      ownAnswers.length >= 4 &&
      otherAnswers.length >= 4 &&
      equalAnswerCount >= 4 &&
      Number(ownAttempt?.correctCount || 0) <= 1 &&
      Number(otherAttempt?.correctCount || 0) <= 1
    ) {
      stats.identicalWrongPatterns += 1;
    }
    pairStats.set(pairing.opponentId, stats);
  }

  return { detectionMatches, pairStats, last24hVolume, nowMs };
}

module.exports = { extractArenaRiskFeatures };
