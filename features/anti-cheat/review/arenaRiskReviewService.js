"use strict";

const mongoose = require("mongoose");
const {
  ArenaAccessState,
  ArenaIntegrityRiskCase,
  ArenaIntegrityRiskProfile,
  ArenaMatch,
  ArenaMatchAttempt,
  ArenaMatchEvidence,
  ArenaProblemPack,
} = require("../data/arenaModels");
const {
  AdminActionLog,
  AdminTodo,
  User,
} = require("../data/platformModels");

const {
  scoreArenaAttempt,
} = require("../../../services/arenaMatchScoringService");
const {
  notifyArenaIntegrityReviewResult,
  notifyArenaSupplementalEvidenceRequested,
} = require("../../../services/arenaNotificationService");

const {
  statusError,
  id,
  unique,
} = require("../domain/values");
const {
  SUPPLEMENTAL_EVIDENCE_TARGET_MS,
} = require("../config/arenaIntegrityPolicy");

async function reviewArenaIntegrityCase({
  caseId,
  adminUserId,
  decision,
  note = "",
  now = new Date(),
}) {
  if (!mongoose.isValidObjectId(caseId)) {
    throw statusError(404, "무결성 검토 건을 찾을 수 없습니다.");
  }
  if (!["CLEAR", "RESTRICT"].includes(decision)) {
    throw statusError(400, "검토 결과를 선택해주세요.");
  }
  const decisionNote = String(note || "").trim().slice(0, 1000);
  if (!decisionNote) {
    throw statusError(400, "운영자 판단 근거를 기록해주세요.");
  }
  const riskCase = await ArenaIntegrityRiskCase.findOne({
    _id: caseId,
    status: "OPEN",
  });
  if (!riskCase) throw statusError(404, "진행 중인 무결성 검토 건을 찾을 수 없습니다.");
  const cleared = decision === "CLEAR";
  riskCase.status = cleared ? "CLEARED" : "CONFIRMED";
  riskCase.activeCaseKey = undefined;
  riskCase.reviewedAt = now;
  riskCase.reviewedBy = adminUserId;
  riskCase.decisionNote = decisionNote;
  await riskCase.save();

  const [otherOpenRiskCase, unresolvedEvidenceCount] = cleared
    ? await Promise.all([
        ArenaIntegrityRiskCase.findOne({
          userId: riskCase.userId,
          status: "OPEN",
          _id: { $ne: riskCase._id },
        }).select("_id").lean(),
        ArenaMatchEvidence.countDocuments({
          userId: riskCase.userId,
          status: "ANOMALY_FLAGGED",
        }),
      ])
    : [null, 0];
  const accessReleased = Boolean(
    cleared && !otherOpenRiskCase && unresolvedEvidenceCount === 0
  );
  const nextIntegrityStatus = cleared
    ? accessReleased
      ? "CLEAR"
      : "REVIEW_REQUIRED"
    : "RESTRICTED";
  await Promise.all([
    ArenaIntegrityRiskProfile.updateOne(
      { userId: riskCase.userId },
      {
        $set: {
          status: nextIntegrityStatus,
          lastReviewedEvidenceHash: riskCase.evidenceHash,
          currentCaseId: otherOpenRiskCase?._id || null,
          reviewedAt: now,
          reviewedBy: adminUserId,
        },
      }
    ),
    ArenaAccessState.updateOne(
      { userId: riskCase.userId },
      {
        $set: {
          integrityStatus: nextIntegrityStatus,
          integrityCaseId: otherOpenRiskCase?._id || null,
        },
      }
    ),
    AdminTodo.updateOne(
      { sourceType: "ArenaIntegrityRiskCase", sourceId: riskCase._id },
      {
        $set: {
          status: "completed",
          completedAt: now,
          completedBy: adminUserId,
        },
      }
    ),
  ]);
  await AdminActionLog.create({
    adminUserId,
    targetUserId: riskCase.userId,
    action: cleared ? "arena.integrity.case.cleared" : "arena.integrity.case.restricted",
    detail: riskCase.decisionNote || (cleared ? "이상 없음" : "무결성 위험 확인"),
    metadata: { caseId: id(riskCase._id), decision },
  });
  await notifyArenaIntegrityReviewResult({
    userId: riskCase.userId,
    sourceId: riskCase._id,
    decision,
    note: riskCase.decisionNote,
    accessReleased,
    adminUserId,
  });
  return {
    caseId: id(riskCase._id),
    status: riskCase.status,
    accessReleased,
  };
}

async function requestArenaSupplementalEvidence({
  matchId,
  role,
  adminUserId,
  requestMessage = "",
  now = new Date(),
}) {
  if (!mongoose.isValidObjectId(matchId)) {
    throw statusError(404, "추가 소명을 요청할 경기를 찾을 수 없습니다.");
  }
  const normalizedRole = String(role || "").trim().toUpperCase();
  if (!["CHALLENGER", "DEFENDER"].includes(normalizedRole)) {
    throw statusError(400, "추가 소명을 요청할 참가자를 선택해주세요.");
  }
  const current = new Date(now);
  const deadlineAt = new Date(
    current.getTime() + SUPPLEMENTAL_EVIDENCE_TARGET_MS
  );
  const message = String(requestMessage || "").trim().slice(0, 500);
  const match = await ArenaMatch.findOne({ _id: matchId, status: "HELD" }).lean();
  if (!match) {
    throw statusError(409, "운영 검토 중인 경기에서만 추가 소명을 요청할 수 있습니다.");
  }
  if (
    String(match.gameMode || "").toUpperCase() !== "COMPETITIVE" ||
    match.matchType === "FRIENDLY"
  ) {
    throw statusError(
      409,
      "추가 무결성 소명은 경쟁전에서만 요청할 수 있습니다.",
      "ARENA_INTEGRITY_COMPETITIVE_ONLY"
    );
  }
  const userId = normalizedRole === "CHALLENGER"
    ? match.challenger?.userId
    : match.defender?.userId;
  const attempt = await ArenaMatchAttempt.findOne({
    matchId,
    userId,
    role: normalizedRole,
  }).lean();
  if (!attempt) {
    throw statusError(404, "해당 참가자의 응시 기록을 찾을 수 없습니다.");
  }
  let evidence = await ArenaMatchEvidence.findOne({ attemptId: attempt._id }).lean();
  if (!evidence) {
    // 최초 증거가 누락돼도 운영자는 당사자에게 별도 소명을 요청할 수 있다.
    // 이 문서는 정산에서 최초 증거로 인정되지 않는다.
    try {
      [evidence] = await ArenaMatchEvidence.create([{
        attemptId: attempt._id,
        matchId: match._id,
        userId,
        originalEvidenceSubmitted: false,
        files: [],
        deadlineAt: attempt.evidenceDeadlineAt || null,
        submittedAt: null,
        status: "REVIEWED",
        retentionUntil: new Date(current.getTime() + 90 * 24 * 60 * 60 * 1000),
      }]);
      evidence = evidence.toObject();
    } catch (error) {
      if (Number(error?.code) !== 11000) throw error;
      evidence = await ArenaMatchEvidence.findOne({ attemptId: attempt._id }).lean();
    }
  }
  if (!evidence) {
    throw statusError(409, "추가 소명 자료 보존 문서를 만들지 못했습니다. 잠시 후 다시 시도해주세요.");
  }
  const supplementalStatus = evidence.supplementalRequest?.status || "NONE";
  if (supplementalStatus !== "NONE") {
    const messageByStatus = {
      REQUESTED: "해당 참가자에게 보낸 추가 소명 요청이 이미 진행 중입니다.",
      SUBMITTED: "해당 참가자는 추가 소명 자료를 이미 제출했습니다.",
      EXPIRED: "해당 참가자의 24시간 추가 소명 기한이 종료되어 미제출로 확정되었습니다.",
    };
    throw statusError(409, messageByStatus[supplementalStatus] || "해당 참가자의 추가 소명 요청을 다시 시작할 수 없습니다.");
  }
  const updated = await ArenaMatchEvidence.findOneAndUpdate(
    { _id: evidence._id },
    {
      $set: {
        "supplementalRequest.status": "REQUESTED",
        "supplementalRequest.requestedAt": current,
        "supplementalRequest.deadlineAt": deadlineAt,
        "supplementalRequest.requestedBy": adminUserId,
        "supplementalRequest.requestMessage": message,
        "supplementalRequest.submittedAt": null,
        "supplementalRequest.submittedLate": false,
        "supplementalRequest.lateByMs": 0,
        "supplementalRequest.files": [],
      },
    },
    { returnDocument: "after" }
  ).lean();
  await AdminActionLog.create({
    adminUserId,
    targetUserId: userId,
    action: `arena.integrity.match.supplemental_requested.${normalizedRole.toLowerCase()}`,
    detail: message || "추가 풀이 소명 자료 요청",
    metadata: {
      matchId: id(matchId),
      role: normalizedRole,
      deadlineAt,
    },
  });
  await notifyArenaSupplementalEvidenceRequested({
    matchId,
    userId,
    role: normalizedRole,
    requestedAt: current,
    deadlineAt,
    requestMessage: message,
    adminUserId,
  });
  return {
    matchId: id(matchId),
    evidenceId: id(updated._id),
    role: normalizedRole,
    userId: id(userId),
    status: updated.supplementalRequest.status,
    requestedAt: current,
    deadlineAt,
  };
}

async function expireArenaSupplementalEvidenceRequests({ now = new Date() } = {}) {
  const result = await ArenaMatchEvidence.updateMany(
    {
      "supplementalRequest.status": "REQUESTED",
      "supplementalRequest.deadlineAt": { $lte: new Date(now) },
    },
    { $set: { "supplementalRequest.status": "EXPIRED" } }
  );
  return Number(result.modifiedCount || 0);
}

async function getAdminArenaIntegrityData() {
  await expireArenaSupplementalEvidenceRequests();
  const [cases, heldMatches, completedMatchActions, completedCases] = await Promise.all([
    ArenaIntegrityRiskCase.find({ status: "OPEN" })
      .sort({ riskScore: -1, createdAt: 1 })
      .limit(200)
      .lean(),
    ArenaMatch.find({
      status: "HELD",
      gameMode: "COMPETITIVE",
      matchType: { $ne: "FRIENDLY" },
    })
      .sort({ updatedAt: -1 })
      .limit(300)
      .lean(),
    AdminActionLog.find({
      action: {
        $in: [
          "arena.integrity.match.cleared",
          "arena.integrity.match.challenger_cheating",
          "arena.integrity.match.defender_cheating",
          "arena.integrity.match.both_cheating",
        ],
      },
    })
      .sort({ createdAt: -1 })
      .limit(300)
      .lean(),
    ArenaIntegrityRiskCase.find({ status: { $in: ["CLEARED", "CONFIRMED"] } })
      .sort({ reviewedAt: -1, updatedAt: -1 })
      .limit(200)
      .lean(),
  ]);
  const heldMatchIds = heldMatches.map((match) => match._id);
  const heldMatchIdStrings = heldMatchIds.map(id);
  const problemPackIds = unique(heldMatches.map((match) => match.problemPackId));
  const [heldAttempts, heldEvidence, heldTodos, problemPacks] = heldMatchIds.length
    ? await Promise.all([
        ArenaMatchAttempt.find({ matchId: { $in: heldMatchIds } }).lean(),
        ArenaMatchEvidence.find({ matchId: { $in: heldMatchIds } }).lean(),
        AdminTodo.find({
          category: "integrity",
          status: "pending",
          $or: [
            { sourceId: { $in: heldMatchIds } },
            { "metadata.matchId": { $in: heldMatchIdStrings } },
          ],
        }).lean(),
        ArenaProblemPack.find({ _id: { $in: problemPackIds } })
          .select("+questions")
          .lean(),
      ])
    : [[], [], [], []];
  const userIds = unique([
    ...cases.flatMap((entry) => [
      entry.userId,
      ...(entry.linkedUserIds || []),
    ]),
    ...heldMatches.flatMap(
      (match) => [
        match.challenger?.userId,
        match.defender?.userId,
      ]
    ),
    ...completedMatchActions.flatMap((entry) => [entry.targetUserId, entry.adminUserId]),
    ...completedCases.flatMap((entry) => [entry.userId, entry.reviewedBy]),
  ]);
  const [users, caseHistory, actionHistory] = userIds.length
    ? await Promise.all([
        User.find({ _id: { $in: userIds } })
          .select("name realName email accountStatus warningCount")
          .lean(),
        ArenaIntegrityRiskCase.find({ userId: { $in: userIds } })
          .sort({ createdAt: -1 })
          .limit(500)
          .lean(),
        AdminActionLog.find({
          $or: [
            { targetUserId: { $in: userIds } },
            { "metadata.matchId": { $in: heldMatchIdStrings } },
          ],
        })
          .sort({ createdAt: -1 })
          .limit(500)
          .lean(),
      ])
    : [[], [], []];
  const usersById = new Map(users.map((user) => [id(user._id), user]));
  const packsById = new Map(problemPacks.map((pack) => [id(pack._id), pack]));
  const evidenceByAttemptId = new Map(
    heldEvidence.map((entry) => [id(entry.attemptId), entry])
  );
  const attemptsByMatchId = new Map();
  for (const attempt of heldAttempts) {
    const matchId = id(attempt.matchId);
    if (!attemptsByMatchId.has(matchId)) attemptsByMatchId.set(matchId, []);
    attemptsByMatchId.get(matchId).push(attempt);
  }
  const todoByMatchId = new Map();
  for (const todo of heldTodos) {
    const sourceMatchId = heldMatchIdStrings.includes(id(todo.sourceId))
      ? id(todo.sourceId)
      : "";
    const matchId = id(todo.metadata?.matchId || sourceMatchId);
    if (matchId && !todoByMatchId.has(matchId)) todoByMatchId.set(matchId, todo);
  }

  const historiesForUser = (userId) => ({
    riskCases: caseHistory
      .filter((entry) => id(entry.userId) === id(userId))
      .slice(0, 10),
    adminActions: actionHistory
      .filter((entry) => id(entry.targetUserId) === id(userId))
      .slice(0, 20),
  });

  const detailedAttempt = (attempt, problemPack) => {
    const score = problemPack
      ? scoreArenaAttempt({ attempt, problemPack })
      : { questionResults: [] };
    const resultByKey = new Map(
      (score.questionResults || []).map((entry) => [entry.questionKey, entry])
    );
    const answerByKey = new Map(
      (attempt.answers || []).map((entry) => [id(entry.questionKey), entry])
    );
    const timingByKey = new Map(
      (attempt.questionTimings || []).map((entry) => [id(entry.questionKey), entry])
    );
    const evidence = evidenceByAttemptId.get(id(attempt._id)) || null;
    return {
      ...attempt,
      id: id(attempt._id),
      user: usersById.get(id(attempt.userId)) || null,
      evidence,
      questions: (problemPack?.questions || []).map((question, index) => ({
        number: index + 1,
        questionKey: question.questionKey,
        typeId: question.typeId,
        prompt: question.prompt,
        correctAnswer: question.answer,
        solution: question.solution,
        submittedAnswer: answerByKey.get(id(question.questionKey))?.value || "",
        correct: resultByKey.get(id(question.questionKey))?.correct === true,
        responseTimeMs:
          timingByKey.get(id(question.questionKey))?.responseTimeMs ?? null,
      })),
    };
  };
  const completedMatchReviewByMatchId = new Map();
  for (const entry of completedMatchActions) {
    const matchId = id(entry.metadata?.matchId);
    if (!matchId || completedMatchReviewByMatchId.has(matchId)) continue;
    completedMatchReviewByMatchId.set(matchId, entry);
  }
  const completedMatchReviews = [...completedMatchReviewByMatchId.values()];

  return {
    openCount: cases.length,
    highCount: cases.filter((entry) => entry.riskLevel === "CRITICAL").length,
    heldCount: heldMatches.length,
    heldMatches: heldMatches.map((match) => {
      const pack = packsById.get(id(match.problemPackId)) || null;
      const matchAttempts = (attemptsByMatchId.get(id(match._id)) || [])
        .map((attempt) => detailedAttempt(attempt, pack));
      const participants = [
        { role: "CHALLENGER", userId: match.challenger?.userId },
        { role: "DEFENDER", userId: match.defender?.userId },
      ].map((participant) => {
        const user = usersById.get(id(participant.userId)) || null;
        return {
          ...participant,
          user,
          history: historiesForUser(participant.userId),
        };
      });
      return {
        ...match,
        id: id(match._id),
        asynchronous:
          match.normalAsync?.enabled === true ||
          match.competitiveAsync?.enabled === true,
        challengerUser: usersById.get(id(match.challenger?.userId)) || null,
        defenderUser: usersById.get(id(match.defender?.userId)) || null,
        attempts: matchAttempts,
        participants,
        problemPack: pack
          ? { id: id(pack._id), version: pack.version, displayName: pack.displayName }
          : null,
        todo: todoByMatchId.get(id(match._id)) || null,
        reviewActions: actionHistory
          .filter((entry) => id(entry.metadata?.matchId) === id(match._id))
          .slice(0, 20),
      };
    }),
    cases: cases.map((entry) => ({
      ...entry,
      id: id(entry._id),
      user: usersById.get(id(entry.userId)) || null,
      linkedUsers: (entry.linkedUserIds || [])
        .map((userId) => usersById.get(id(userId)))
        .filter(Boolean),
    })),
    completedCount: completedMatchReviews.length + completedCases.length,
    completedReviews: [
      ...completedMatchReviews.map((entry) => ({
        id: id(entry._id),
        type: "MATCH",
        matchId: id(entry.metadata?.matchId),
        decision: String(entry.metadata?.decision || ""),
        action: entry.action,
        note: entry.detail || "",
        reviewedAt: entry.createdAt,
        user: usersById.get(id(entry.targetUserId)) || null,
        reviewer: usersById.get(id(entry.adminUserId)) || null,
      })),
      ...completedCases.map((entry) => ({
        id: id(entry._id),
        type: "CASE",
        caseId: id(entry._id),
        decision: entry.status,
        action: entry.status === "CLEARED"
          ? "arena.integrity.case.cleared"
          : "arena.integrity.case.restricted",
        note: entry.decisionNote || "",
        reviewedAt: entry.reviewedAt || entry.updatedAt,
        user: usersById.get(id(entry.userId)) || null,
        reviewer: usersById.get(id(entry.reviewedBy)) || null,
      })),
    ]
      .sort((left, right) => new Date(right.reviewedAt || 0) - new Date(left.reviewedAt || 0))
      .slice(0, 300),
  };
}

async function releaseExpiredMatchmakingRestrictions({ now = new Date() } = {}) {
  const current = new Date(now);
  const states = await ArenaAccessState.find({
    integrityStatus: "RESTRICTED",
    reasonCode: "INTEGRITY_PENALTY_5_DAYS",
    matchmakingRestrictedUntil: { $lte: current },
  })
    .select("_id userId")
    .lean();
  if (!states.length) return 0;

  await ArenaAccessState.bulkWrite(
    states.map((state) => ({
      updateOne: {
        filter: {
          _id: state._id,
          integrityStatus: "RESTRICTED",
          reasonCode: "INTEGRITY_PENALTY_5_DAYS",
          matchmakingRestrictedUntil: { $lte: current },
        },
        update: {
          $set: {
            integrityStatus: "CLEAR",
            integrityCaseId: null,
            matchmakingRestrictedUntil: null,
            integrityPenaltyReason: "",
            reasonCode: "INTEGRITY_PENALTY_COMPLETED",
          },
        },
      },
    })),
    { ordered: false }
  );
  await ArenaIntegrityRiskProfile.updateMany(
    { userId: { $in: states.map((state) => state.userId) }, status: "RESTRICTED" },
    {
      $set: {
        status: "CLEAR",
        currentCaseId: null,
        reviewedAt: current,
      },
    }
  );
  return states.length;
}

module.exports = { reviewArenaIntegrityCase, requestArenaSupplementalEvidence, expireArenaSupplementalEvidenceRequests, getAdminArenaIntegrityData, releaseExpiredMatchmakingRestrictions };
