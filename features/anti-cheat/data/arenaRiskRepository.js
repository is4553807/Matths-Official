"use strict";

const { ArenaMatch, ArenaMatchAttempt, ArenaIntegrityLinkSignal } = require("./arenaModels");
const { User } = require("./platformModels");
const { id, unique, opponentFor } = require("../domain/values");
const { RISK_WINDOW_DAYS, DAY_MS, MATCH_STATUSES_FOR_RISK } = require("../config/arenaIntegrityPolicy");

async function loadSharedSignals({ userId, opponentIds, now }) {
  if (!opponentIds.length) return [];
  const own = await ArenaIntegrityLinkSignal.find({ userId, expiresAt: { $gt: now } })
    .select("signalType +signalHash")
    .lean();
  if (!own.length) return [];
  const keys = own.map((entry) => ({ signalType: entry.signalType, signalHash: entry.signalHash }));
  const linked = await ArenaIntegrityLinkSignal.find({
    userId: { $in: opponentIds },
    expiresAt: { $gt: now },
    $or: keys,
  })
    .select("userId signalType")
    .lean();
  const byOpponent = new Map();
  for (const entry of linked) {
    const opponentId = id(entry.userId);
    const types = byOpponent.get(opponentId) || new Set();
    types.add(entry.signalType);
    byOpponent.set(opponentId, types);
  }
  return [...byOpponent].map(([opponentUserId, types]) => ({
    opponentUserId,
    signalTypes: [...types],
  }));
}

async function loadArenaRiskInput({ userId, now }) {
  const current = new Date(now);
  const since = new Date(current.getTime() - RISK_WINDOW_DAYS * DAY_MS);
  const matches = await ArenaMatch.find({
    matchType: { $ne: "FRIENDLY" },
    gameMode: "COMPETITIVE",
    status: { $in: MATCH_STATUSES_FOR_RISK },
    updatedAt: { $gte: since },
    $or: [
      { "challenger.userId": userId },
      {
        $and: [
          { "defender.userId": userId },
          { "normalAsync.enabled": { $ne: true } },
          { "competitiveAsync.enabled": { $ne: true } },
        ],
      },
    ],
  }).lean();
  const matchIds = matches.map((match) => match._id);
  const opponentIds = unique(
    matches.map((match) => opponentFor(match, userId)?.opponentId)
  );
  const [attempts, sharedSignals, subject, opponents] = await Promise.all([
    matchIds.length
      ? ArenaMatchAttempt.find({ matchId: { $in: matchIds } }).lean()
      : [],
    loadSharedSignals({ userId, opponentIds, now: current }),
    User.findById(userId).select("+identityMatchHash").lean(),
    opponentIds.length
      ? User.find({ _id: { $in: opponentIds } }).select("_id +identityMatchHash").lean()
      : [],
  ]);
  const identityLinkedUserIds = subject?.identityMatchHash
    ? opponents
        .filter((opponent) => opponent.identityMatchHash === subject.identityMatchHash)
        .map((opponent) => opponent._id)
    : [];
  return { matches, attempts, sharedSignals, identityLinkedUserIds };
}

module.exports = { loadArenaRiskInput };
