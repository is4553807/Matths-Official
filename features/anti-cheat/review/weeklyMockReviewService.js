"use strict";

const { AdminActionLog, PrivateMockIntegrityCase, PrivateMockExam, PrivateMockExamAttempt, User, UserNotification } = require("../data/platformModels");
const { deliverModerationNotice } = require("../../../services/moderationNoticeService");
const { completeAdminTodoBySource } = require("../../../services/adminTodoService");
const { integrityCleared: integrityClearedEmail, integrityPenalty: integrityPenaltyEmail } = require("../../../content/email/privateMock");

function createWeeklyMockReviewService({ cleanMultiline, statusError, regradePrivateMockExam }) {
  async function reviewPrivateMockIntegrityCase({
    adminUserId,
    examId,
    caseId,
    reviewStatus,
    penaltyDecision,
    reason,
    now = new Date(),
  }) {
    const normalizedReview =
      String(reviewStatus || "");
    const normalizedPenalty =
      String(penaltyDecision || "");
    const cleanReason =
      cleanMultiline(reason, 2000);
    if (
      ![
        "unreviewed",
        "reviewing",
        "completed",
      ].includes(normalizedReview) ||
      ![
        "pending",
        "no_penalty",
        "penalty",
      ].includes(normalizedPenalty)
    ) {
      throw statusError(
        400,
        "검토 상태와 페널티 부여 여부를 선택해주세요."
      );
    }
    if (
      normalizedPenalty ===
        "penalty" &&
      cleanReason.length < 5
    ) {
      throw statusError(
        400,
        "페널티 사유를 5자 이상 입력해주세요."
      );
    }
    if (
      normalizedReview ===
        "completed" &&
      normalizedPenalty ===
        "pending"
    ) {
      throw statusError(
        400,
        "검토 완료 전 페널티 부여 여부를 결정해주세요."
      );
    }

    const integrityCase =
      await PrivateMockIntegrityCase.findOne({
        _id: caseId,
        examId,
      });
    if (!integrityCase) {
      throw statusError(
        404,
        "소명 검토 건을 찾을 수 없습니다."
      );
    }

    integrityCase.reviewStatus =
      normalizedReview;
    integrityCase.penaltyDecision =
      normalizedPenalty;
    if (
      normalizedReview ===
      "reviewing"
    ) {
      integrityCase.status =
        "UNDER_REVIEW";
    } else if (
      normalizedReview ===
      "completed"
    ) {
      integrityCase.status =
        normalizedPenalty ===
        "penalty"
          ? "CONFIRMED_CHEATING"
          : "CLEARED";
      integrityCase.decision = {
        result:
          normalizedPenalty,
        reason: cleanReason,
        decidedAt: now,
        decidedBy:
          adminUserId,
      };
    }

    const user =
      await User.findById(
        integrityCase.userId
      );
    if (!user) {
      throw statusError(
        404,
        "소명 대상 사용자를 찾을 수 없습니다."
      );
    }

    if (
      normalizedReview ===
        "completed" &&
      normalizedPenalty ===
        "no_penalty"
    ) {
      const restrictionBelongsToCase =
        user
          .privateMockRestriction
          ?.active &&
        String(
          user
            .privateMockRestriction
            ?.sourceIntegrityCaseId ||
            ""
        ) ===
          String(
            integrityCase._id
          );
      const revokeWarning =
        Boolean(
          integrityCase
            .warningAppliedAt
        ) &&
        !integrityCase
          .warningRevokedAt;
      const revokePenalty =
        Boolean(
          integrityCase
            .penaltyAppliedAt
        ) &&
        !integrityCase
          .penaltyRevokedAt;
      const userUpdate = {};

      if (
        revokePenalty
      ) {
        integrityCase.penaltyRevokedAt =
          now;
      }

      if (
        restrictionBelongsToCase
      ) {
        userUpdate.$set = {
          "privateMockRestriction.active":
            false,
          "privateMockRestriction.remainingExamCount":
            0,
          "privateMockRestriction.remainingWeekCount":
            0,
          "privateMockRestriction.clearedAt":
            now,
        };
        user.privateMockRestriction.active =
          false;
        user.privateMockRestriction.remainingExamCount =
          0;
        user.privateMockRestriction.remainingWeekCount =
          0;
        user.privateMockRestriction.clearedAt =
          now;
      }

      if (
        revokeWarning
      ) {
        const currentWarningCount =
          Number(
            user.warningCount
          ) || 0;
        if (
          currentWarningCount > 0
        ) {
          userUpdate.$inc = {
            warningCount: -1,
          };
          user.warningCount =
            currentWarningCount -
            1;
        }
        integrityCase.warningRevokedAt =
          now;
      }

      if (
        Object.keys(
          userUpdate
        ).length
      ) {
        await User.updateOne(
          {
            _id: user._id,
          },
          userUpdate
        );
      }

      await UserNotification.updateMany(
        {
          userId:
            user._id,
          kind: "warning",
          href:
            "/account/private-mock-restriction",
          ...(integrityCase
            .penaltyAppliedAt
            ? {
                createdAt: {
                  $gte:
                    integrityCase
                      .penaltyAppliedAt,
                },
              }
            : {}),
        },
        {
          $set: {
            readAt: now,
            dashboardDismissedAt:
              now,
          },
        }
      );
    }

    if (
      normalizedReview ===
        "completed" &&
      normalizedPenalty ===
        "penalty"
    ) {
      const applyRestriction =
        !integrityCase
          .penaltyAppliedAt ||
        Boolean(
          integrityCase
            .penaltyRevokedAt
        );
      const applyWarning =
        !integrityCase
          .warningAppliedAt ||
        Boolean(
          integrityCase
            .warningRevokedAt
        );
      const userUpdate = {};

      if (applyRestriction) {
        const restriction = {
          active: true,
          remainingExamCount: 3,
          remainingWeekCount: 3,
          imposedAt: now,
          reason: cleanReason,
          imposedBy:
            adminUserId,
          sourceIntegrityCaseId:
            integrityCase._id,
          servedExamIds: [],
          servedWeekKeys: [],
          clearedAt: null,
        };
        userUpdate.$set = {
          privateMockRestriction:
            restriction,
        };
        user.privateMockRestriction =
          restriction;
        integrityCase.penaltyAppliedAt =
          now;
        integrityCase.penaltyRevokedAt =
          null;
      }

      if (applyWarning) {
        userUpdate.$inc = {
          warningCount: 1,
        };
        user.warningCount =
          (Number(
            user.warningCount
          ) || 0) + 1;
        integrityCase.warningAppliedAt =
          now;
        integrityCase.warningRevokedAt =
          null;
      }

      if (
        applyRestriction ||
        applyWarning
      ) {
        await User.updateOne(
          { _id: user._id },
          userUpdate
        );
      }

      const shouldSendDecisionNotice =
        integrityCase
          .decisionNoticeResult !==
        "penalty";
      if (
        shouldSendDecisionNotice
      ) {
        const remainingWeekCount =
          Number(
            user
              .privateMockRestriction
              ?.remainingWeekCount ||
            user
              .privateMockRestriction
              ?.remainingExamCount
          ) || 3;
        const notice =
          integrityPenaltyEmail({
            reason:
              cleanReason,
            warningCount:
              user.warningCount ||
              0,
            remainingWeekCount,
          });
        await deliverModerationNotice({
          user,
          title:
            notice.title,
          message:
            notice.inboxMessage,
          href:
            "/account/private-mock-restriction",
          kind: "warning",
          createdBy:
            adminUserId,
          emailSubject:
            notice.title,
          emailMessage:
            notice.emailMessage,
        });
        integrityCase
          .decisionNoticeSentAt =
          now;
        integrityCase
          .decisionNoticeResult =
          "penalty";
      }
    }

    if (
      normalizedReview ===
        "completed" &&
      normalizedPenalty ===
        "no_penalty" &&
      integrityCase
        .decisionNoticeResult !==
        "no_penalty"
    ) {
      const notice =
        integrityClearedEmail({
          reason:
            cleanReason,
        });
      await deliverModerationNotice({
        user,
        title:
          notice.title,
        message:
          notice.inboxMessage,
        href:
          `/integrity/cases/${integrityCase._id}`,
        kind: "integrity",
        createdBy:
          adminUserId,
        emailSubject:
          notice.title,
        emailMessage:
          notice.emailMessage,
      });
      integrityCase
        .decisionNoticeSentAt =
        now;
      integrityCase
        .decisionNoticeResult =
        "no_penalty";
    }

    await integrityCase.save();
    const completed = normalizedReview === "completed";
    const cleared = completed && normalizedPenalty === "no_penalty";
    const integrityStatus = completed
      ? (normalizedPenalty === "penalty" ? "INVALIDATED" : "CLEAR")
      : "PENDING_INTEGRITY_REVIEW";
    await PrivateMockExamAttempt.updateOne(
      { _id: integrityCase.attemptId },
      {
        $set: { integrityStatus, usedForWeeklyRanking: cleared, usedForMmrStability: cleared },
        ...(cleared ? { $min: { integrityClearedAt: new Date() } } : { $unset: { integrityClearedAt: "" } }),
      }
    );

    if (
      normalizedReview ===
      "completed"
    ) {
      const examForRegrade =
        await PrivateMockExam.findById(
          examId
        ).select(
          "+answerKey +points +explanations"
        );
      if (
        examForRegrade &&
        new Date(
          examForRegrade.closeAt
        ) <= now
      ) {
        await regradePrivateMockExam({
          exam:
            examForRegrade,
          now,
        });
      }
    }

    await AdminActionLog.create({
      adminUserId,
      targetUserId:
        integrityCase.userId,
      action:
        normalizedPenalty ===
        "penalty"
          ? "private-mock.integrity-penalty"
          : "private-mock.integrity-review",
      detail:
        cleanReason ||
        `검토 상태 ${normalizedReview}`,
      metadata: {
        integrityCaseId:
          String(
            integrityCase._id
          ),
        examId:
          String(examId),
        reviewStatus:
          normalizedReview,
        penaltyDecision:
          normalizedPenalty,
      },
    });

    if (
      normalizedReview ===
      "completed"
    ) {
      await completeAdminTodoBySource({
        sourceType:
          "PrivateMockIntegrityCase",
        sourceId:
          integrityCase._id,
        adminUserId,
      });
    }
    return integrityCase;
  }

    return { reviewPrivateMockIntegrityCase };
}

module.exports = { createWeeklyMockReviewService };
