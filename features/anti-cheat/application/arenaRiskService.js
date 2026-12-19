"use strict";

const mongoose = require("mongoose");
const {
  ArenaAccessState,
  ArenaIntegrityRiskCase,
  ArenaIntegrityRiskProfile,
  ArenaMatch,
} = require("../data/arenaModels");

const {
  createAdminTodo,
} = require("../../../services/adminTodoService");
const {
  withSchedulerLease,
} = require("../../../services/schedulerLeaseService");

const {
  notifyArenaIntegrityReviewOverdue,
  placeUserUnderArenaIntegrityReview,
} = require("../../../services/arenaNotificationService");

const {
  id,
  unique,
  isAsyncHistoricalRecordMatch,
} = require("../domain/values");
const {
  CRITICAL_THRESHOLD,
  REVIEW_THRESHOLD,
  POLICY_VERSION,
  RAPID_SUBMISSION_THRESHOLD_MS,
  DAY_MS,
  MATCH_STATUSES_FOR_RISK,
} = require("../config/arenaIntegrityPolicy");
const {
  calculateArenaIntegrityRisk,
  stableEvidenceHash,
} = require("../scoring/calculateArenaIntegrityRisk");
const {
  loadArenaRiskInput,
} = require("../data/arenaRiskRepository");
const {
  hashIntegritySignal,
  networkBucket,
  normalizeIp,
  recordConnectionIntegritySignals,
  recordTrustedIntegritySignal,
} = require("../signals/arenaLinkSignals");
const {
  reviewArenaIntegrityCase,
  requestArenaSupplementalEvidence,
  expireArenaSupplementalEvidenceRequests,
  getAdminArenaIntegrityData,
  releaseExpiredMatchmakingRestrictions,
} = require("../review/arenaRiskReviewService");

let schedulerTimer = null;
let schedulerRunning = false;

async function evaluateArenaIntegrityRiskForUser({ userId, now = new Date() }) {
  if (!mongoose.isValidObjectId(userId)) return null;
  const current = new Date(now);
  const { matches, attempts, sharedSignals, identityLinkedUserIds } = await loadArenaRiskInput({ userId, now: current });
  const result = calculateArenaIntegrityRisk({
    userId,
    matches,
    attempts,
    sharedSignals,
    identityLinkedUserIds,
    now: current,
  });
  const evidenceHash = stableEvidenceHash(result);
  const existing = await ArenaIntegrityRiskProfile.findOne({ userId }).lean();
  let status = existing?.status || "CLEAR";
  let currentCaseId = existing?.currentCaseId || null;

  if (
    result.reviewRequired &&
    status !== "RESTRICTED" &&
    evidenceHash !== existing?.lastReviewedEvidenceHash
  ) {
    const riskCase = await ArenaIntegrityRiskCase.findOneAndUpdate(
      { activeCaseKey: `arena-integrity:${userId}` },
      {
        $set: {
          userId,
          status: "OPEN",
          riskScore: result.riskScore,
          riskLevel: result.riskLevel,
          reasons: result.reasons,
          linkedUserIds: result.linkedUserIds,
          relatedMatchIds: result.relatedMatchIds,
          windowStartedAt: result.windowStartedAt,
          windowEndedAt: result.windowEndedAt,
          policyVersion: POLICY_VERSION,
          evidenceHash,
        },
        $setOnInsert: { activeCaseKey: `arena-integrity:${userId}` },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );
    status = "REVIEW_REQUIRED";
    currentCaseId = riskCase._id;
    await Promise.all([
      ArenaAccessState.updateOne(
        { userId },
        {
          $set: {
            integrityStatus: "REVIEW_REQUIRED",
            integrityCaseId: riskCase._id,
          },
        }
      ),
      createAdminTodo({
        category: "integrity",
        title: "GOAT Arena 계정·경기 연관성 검토 필요",
        description: `장기 무결성 위험 점수 ${result.riskScore}점으로 관리자 검토가 필요합니다. 자동 제재는 적용되지 않았습니다.`,
        href: `/admin/arena-matches#integrity-case-${riskCase._id}`,
        targetUserId: userId,
        actorUserId: userId,
        sourceType: "ArenaIntegrityRiskCase",
        sourceId: riskCase._id,
        metadata: {
          policyVersion: POLICY_VERSION,
          riskScore: result.riskScore,
          signalCodes: result.signalCodes,
        },
      }),
    ]);
    await placeUserUnderArenaIntegrityReview({
      userId,
      reasonKey: id(riskCase._id),
    });
  }

  await ArenaIntegrityRiskProfile.findOneAndUpdate(
    { userId },
    {
      $set: {
        status,
        riskScore: result.riskScore,
        riskLevel: result.riskLevel,
        signalCodes: result.signalCodes,
        linkedUserIds: result.linkedUserIds,
        relatedMatchIds: result.relatedMatchIds,
        windowStartedAt: result.windowStartedAt,
        windowEndedAt: result.windowEndedAt,
        evaluatedAt: current,
        policyVersion: POLICY_VERSION,
        evidenceHash,
        currentCaseId,
      },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  );
  return { ...result, evidenceHash, status, currentCaseId };
}

async function runArenaIntegrityRiskSchedule({ now = new Date(), limit = 300 } = {}) {
  const [releasedRestrictions, expiredSupplementalRequests] = await Promise.all([
    releaseExpiredMatchmakingRestrictions({ now }),
    expireArenaSupplementalEvidenceRequests({ now }),
  ]);
  const overdueReviews = await ArenaMatch.find({
    matchType: { $ne: "FRIENDLY" },
    gameMode: "COMPETITIVE",
    status: "HELD",
    integrityStatus: "SUSPICIOUS",
    integrityReviewDeadlineAt: { $lte: now },
  })
    .sort({ integrityReviewDeadlineAt: 1 })
    .limit(Math.max(1, Number(limit) || 300))
    .select("_id")
    .lean();
  for (const match of overdueReviews) {
    await notifyArenaIntegrityReviewOverdue({ matchId: match._id, now });
  }
  const since = new Date(new Date(now).getTime() - DAY_MS);
  const recent = await ArenaMatch.find({
    matchType: { $ne: "FRIENDLY" },
    gameMode: "COMPETITIVE",
    status: { $in: MATCH_STATUSES_FOR_RISK },
    updatedAt: { $gte: since },
  })
    .sort({ updatedAt: -1 })
    .limit(Math.max(1, Number(limit) || 300))
    .select(
      "challenger.userId defender.userId normalAsync.enabled competitiveAsync.enabled"
    )
    .lean();
  const userIds = unique(
    recent.flatMap((match) => [
      match.challenger?.userId,
      ...(isAsyncHistoricalRecordMatch(match) ? [] : [match.defender?.userId]),
    ])
  );
  let evaluated = 0;
  for (const userId of userIds) {
    await evaluateArenaIntegrityRiskForUser({ userId, now });
    evaluated += 1;
  }
  return {
    matchCount: recent.length,
    userCount: userIds.length,
    evaluated,
    releasedRestrictions,
    expiredSupplementalRequests,
    overdueReviewAlerts: overdueReviews.length,
  };
}

function startArenaIntegrityRiskScheduler({ intervalMs = 15 * 60 * 1000 } = {}) {
  if (schedulerTimer) return schedulerTimer;
  const run = async () => {
    if (schedulerRunning) return;
    schedulerRunning = true;
    try {
      await withSchedulerLease(
        { name: "ARENA_INTEGRITY_RISK", leaseMs: 10 * 60 * 1000 },
        () => runArenaIntegrityRiskSchedule()
      );
    } catch (error) {
      console.error("GOAT Arena 무결성 위험 점검 실패:", error);
    } finally {
      schedulerRunning = false;
    }
  };
  schedulerTimer = setInterval(run, intervalMs);
  schedulerTimer.unref?.();
  run();
  return schedulerTimer;
}

module.exports = { CRITICAL_THRESHOLD, POLICY_VERSION, RAPID_SUBMISSION_THRESHOLD_MS, REVIEW_THRESHOLD, calculateArenaIntegrityRisk, evaluateArenaIntegrityRiskForUser, expireArenaSupplementalEvidenceRequests, getAdminArenaIntegrityData, hashIntegritySignal, networkBucket, normalizeIp, recordConnectionIntegritySignals, recordTrustedIntegritySignal, requestArenaSupplementalEvidence, reviewArenaIntegrityCase, releaseExpiredMatchmakingRestrictions, runArenaIntegrityRiskSchedule, stableEvidenceHash, startArenaIntegrityRiskScheduler };
