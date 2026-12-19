"use strict";

const { ArenaMatchAttemptEvent, ArenaMatchEvidence } = require("./arenaModels");

async function loadArenaEvidenceSignals({ attempt, files, session }) {
  const activityRows = await ArenaMatchAttemptEvent.aggregate([
    {
      $match: {
        attemptId: attempt._id,
        eventType: "ACTIVITY_RECORDED",
      },
    },
    { $unwind: "$signals" },
    {
      $match: {
        "signals.type": {
          $in: ["FOCUS_LOST", "PAGE_EXITED"],
        },
      },
    },
    {
      $group: {
        _id: "$signals.type",
        count: { $sum: 1 },
      },
    },
  ]).session(session);
  const duplicate = await ArenaMatchEvidence.exists({
    matchId: attempt.matchId,
    userId: { $ne: attempt.userId },
    "files.sha256": { $in: files.map((file) => file.sha256) },
  }).session(session);
  return { activityRows, duplicate };
}

module.exports = { loadArenaEvidenceSignals };
