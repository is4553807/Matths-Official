"use strict";

const mongoose = require("mongoose");
const { ArenaCompetitiveRecord } = require("../data/arenaModels");
const { AdminActionLog, AdminTodo } = require("../data/platformModels");

async function reviewNormalRecordIntegrity({
  recordId,
  adminUserId,
  decision,
  note,
  now = new Date(),
}) {
  const normalizedDecision = String(decision || "").trim().toUpperCase();
  const decisionNote = String(note || "").trim().slice(0, 1000);
  if (!mongoose.isValidObjectId(recordId) || !mongoose.isValidObjectId(adminUserId)) {
    throw Object.assign(new Error("검토 대상과 운영자 정보를 확인해주세요."), { status: 400 });
  }
  if (!["APPROVE", "REJECT"].includes(normalizedDecision) || !decisionNote) {
    throw Object.assign(new Error("기록 풀 승인 여부와 검토 근거를 입력해주세요."), { status: 400 });
  }
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const record = await ArenaCompetitiveRecord.findOne({
        _id: recordId,
        recordMode: "NORMAL",
      }).session(session);
      if (!record) {
        throw Object.assign(new Error("검토 대기 중인 일반전 기록을 찾을 수 없습니다."), {
          status: 404,
        });
      }
      if (record.status !== "REVIEW_REQUIRED") {
        const expectedStatus = normalizedDecision === "APPROVE" ? "AVAILABLE" : "INVALID";
        if (record.integrityReviewedAt && record.status === expectedStatus &&
            String(record.integrityReviewedBy) === String(adminUserId) && record.integrityReviewNote === decisionNote) {
          result = { recordId: String(record._id), status: record.status, userPenaltyApplied: false, emailSent: false, replayed: true };
          return;
        }
        throw Object.assign(new Error("이미 다른 검토 결정이 적용된 기록입니다."), { status: 409, code: "ARENA_REVIEW_DECISION_CONFLICT" });
      }
      record.status = normalizedDecision === "APPROVE" ? "AVAILABLE" : "INVALID";
      record.integrityReviewedAt = now;
      record.integrityReviewedBy = adminUserId;
      record.integrityReviewNote = decisionNote;
      await record.save({ session });
      await AdminActionLog.create([{
        adminUserId,
        targetUserId: record.ownerUserId,
        action: normalizedDecision === "APPROVE"
          ? "arena.normal_record.approved"
          : "arena.normal_record.rejected",
        detail: decisionNote,
        metadata: {
          recordId: String(record._id),
          matchId: String(record.sourceMatchId),
          anomalyFlags: record.integrityFlags || [],
          userPenaltyApplied: false,
          emailSent: false,
        },
      }], { session });
      await AdminTodo.updateMany(
        { sourceType: "ArenaNormalRecordIntegrityReview", sourceId: record._id },
        { $set: { status: "completed", completedAt: now, completedBy: adminUserId } },
        { session }
      );
      result = {
        recordId: String(record._id),
        status: record.status,
        userPenaltyApplied: false,
        emailSent: false,
      };
    });
  } finally {
    await session.endSession();
  }
  return result;
}

module.exports = { reviewNormalRecordIntegrity };
