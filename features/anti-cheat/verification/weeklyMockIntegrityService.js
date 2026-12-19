"use strict";

const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const { createHash, randomUUID } = require("crypto");
const { ArchiveItem, PrivateMockExam, PrivateMockExamAttempt, PrivateMockExamEvent, ensurePrivateMockSubmissionEventIndex, ensurePrivateMockIntegrityCaseAttemptIndex, PrivateMockIntegrityCase, User, UserNotification } = require("../data/platformModels");
const { discardArchiveUpload, repairUploadFilename } = require("../../../services/archiveService");
const { sendAdminUserEmail } = require("../../../services/emailService");
const { getActiveAdminSender } = require("../../../services/adminIdentityService");
const { createAdminTodo } = require("../../../services/adminTodoService");
const { signedStoredAssetUrl, STORAGE_PURPOSES, storageFields, storeUploadedFile } = require("../../../services/fileStorageService");
const { evidenceRequest: evidenceRequestEmail } = require("../../../content/email/privateMock");

const SEOUL_OFFSET_MS = 9 * 60 * 60 * 1000;
const { detectWeeklyMockSignals } = require("../rules/weeklyMockRules");
const { scoreWeeklyMockSignals } = require("../scoring/weeklyMockScore");
const { createWeeklyMockReviewService } = require("../review/weeklyMockReviewService");

// Weekly Mock supplies its existing text/error helpers and regrade command.
function createWeeklyMockIntegrityService({ cleanSingleLine, cleanMultiline, statusError, regradePrivateMockExam }) {
  const { reviewPrivateMockIntegrityCase } = createWeeklyMockReviewService({ cleanMultiline, statusError, regradePrivateMockExam });
  function privateMockEvidenceReceiptId({
    userId,
    caseId,
    submissionId,
  }) {
    const normalizedSubmissionId =
      cleanSingleLine(
        submissionId,
        200
      );
    if (!normalizedSubmissionId) {
      return null;
    }

    const bytes = createHash("sha256")
      .update(
        [
          String(userId),
          String(caseId),
          normalizedSubmissionId,
        ].join("\u0000")
      )
      .digest()
      .subarray(0, 16);
    bytes[6] =
      (bytes[6] & 0x0f) | 0x50;
    bytes[8] =
      (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join("-");
  }

  function privateMockEvidenceResult(
    submission,
    { replayed }
  ) {
    return {
      submitted: true,
      replayed,
      receiptId:
        String(
          submission.receiptId
        ),
      submittedAt:
        new Date(
          submission.submittedAt
        ).toISOString(),
    };
  }

  function findPrivateMockEvidenceSubmission(
    integrityCase,
    receiptId
  ) {
    return (
      integrityCase
        ?.evidenceSubmissions || []
    ).find(
      (submission) =>
        String(
          submission.receiptId
        ) === receiptId
    );
  }

  async function discardPrivateMockEvidenceArtifacts({
    uploadFiles,
    createdItems = [],
  }) {
    await Promise.allSettled(
      uploadFiles.map((file) =>
        discardArchiveUpload(file)
      )
    );
    if (createdItems.length) {
      await ArchiveItem.deleteMany({
        _id: {
          $in: createdItems.map(
            (item) => item._id
          ),
        },
      }).catch(() => {});
    }
  }

  function normalizeTelemetryEvents(
    events
  ) {
    return (
      Array.isArray(events)
        ? events
        : []
    )
      .slice(-200)
      .map((event) => {
        const eventType =
          cleanSingleLine(
            event?.eventType ||
              event?.type,
            60
          ).toUpperCase();
        const questionNumber =
          Number(
            event?.questionNumber
          );
        const clientAt =
          event?.clientAt
            ? new Date(
                event.clientAt
              )
            : null;

        if (!eventType) {
          return null;
        }

        return {
          eventType,
          questionNumber:
            Number.isInteger(
              questionNumber
            ) &&
            questionNumber >= 1 &&
            questionNumber <= 60
              ? questionNumber
              : null,
          clientAt:
            clientAt &&
            !Number.isNaN(
              clientAt.getTime()
            )
              ? clientAt
              : null,
          metadata: {
            visibility:
              cleanSingleLine(
                event?.visibility,
                20
              ),
            answerLength:
              Math.max(
                0,
                Math.min(
                  80,
                  Number(
                    event?.answerLength
                  ) || 0
                )
              ),
          },
        };
      })
      .filter(Boolean);
  }

  async function recordPrivateMockEvents({
    exam,
    attempt,
    userId,
    events,
    now,
    submissionRequestId = "",
    normalizedEvents = null,
  }) {
    const normalized =
      Array.isArray(
        normalizedEvents
      )
        ? normalizedEvents
        : normalizeTelemetryEvents(
            events
          );

    if (!normalized.length) {
      return 0;
    }

    if (submissionRequestId) {
      try {
        await PrivateMockExamEvent.bulkWrite(
          normalized.map(
            (event, index) => ({
              updateOne: {
                filter: {
                  attemptId:
                    attempt._id,
                  submissionRequestId,
                  submissionEventIndex:
                    index,
                },
                update: {
                  $setOnInsert: {
                    examId:
                      exam._id,
                    attemptId:
                      attempt._id,
                    userId,
                    ...event,
                    serverAt: now,
                    submissionRequestId,
                    submissionEventIndex:
                      index,
                  },
                },
                upsert: true,
              },
            })
          ),
          {
            ordered: false,
          }
        );
      } catch (error) {
        const writeErrors =
          error?.writeErrors ||
          error?.result
            ?.getWriteErrors?.() ||
          [];
        const duplicateOnly =
          writeErrors.length > 0
            ? writeErrors.every(
                (item) =>
                  item?.code === 11000
              )
            : error?.code === 11000;
        if (!duplicateOnly) {
          throw error;
        }
      }

      return normalized.length;
    }

    await PrivateMockExamEvent.insertMany(
      normalized.map(
        (event) => ({
          examId:
            exam._id,
          attemptId:
            attempt._id,
          userId,
          ...event,
          serverAt: now,
        })
      ),
      {
        ordered: false,
      }
    );

    return normalized.length;
  }

  function getIntegrityEvidenceDeadline(
    {
      releaseAt,
      requestedAt =
        new Date(),
      source = "automatic",
    }
  ) {
    const baseDate =
      source ===
        "automatic"
        ? new Date(
            releaseAt
          )
        : new Date(
            requestedAt
          );
    const seoulClock =
      new Date(
        baseDate.getTime() +
          SEOUL_OFFSET_MS
      );

    return new Date(
      Date.UTC(
        seoulClock.getUTCFullYear(),
        seoulClock.getUTCMonth(),
        seoulClock.getUTCDate() +
          3,
        14,
        59,
        59,
        999
      )
    );
  }

  async function detectIntegrityEvidenceMimeType(
    filePath
  ) {
    const handle =
      await fs.promises.open(
        filePath,
        "r"
      );
    const header =
      Buffer.alloc(32);

    try {
      await handle.read(
        header,
        0,
        header.length,
        0
      );
    } finally {
      await handle.close();
    }

    if (
      header
        .subarray(0, 5)
        .toString("ascii") ===
        "%PDF-"
    ) {
      return "application/pdf";
    }
    if (
      header
        .subarray(0, 3)
        .equals(
          Buffer.from([
            0xff,
            0xd8,
            0xff,
          ])
        )
    ) {
      return "image/jpeg";
    }
    if (
      header
        .subarray(0, 8)
        .equals(
          Buffer.from([
            0x89,
            0x50,
            0x4e,
            0x47,
            0x0d,
            0x0a,
            0x1a,
            0x0a,
          ])
        )
    ) {
      return "image/png";
    }
    if (
      header
        .subarray(0, 4)
        .toString("ascii") ===
        "RIFF" &&
      header
        .subarray(8, 12)
        .toString("ascii") ===
        "WEBP"
    ) {
      return "image/webp";
    }
    if (
      header
        .subarray(4, 8)
        .toString("ascii") ===
        "ftyp" &&
      [
        "heic",
        "heix",
        "hevc",
        "hevx",
        "mif1",
        "msf1",
      ].includes(
        header
          .subarray(8, 12)
          .toString("ascii")
      )
    ) {
      return "image/heic";
    }

    return null;
  }

  function normalizeIntegrityQuestionNumbers(
    value,
    fallback = []
  ) {
    const source =
      Array.isArray(value)
        ? value
        : String(value || "")
            .split(
              /[\s,]+/
            );
    const normalized = [
      ...new Set(
        source
          .map(Number)
          .filter(
            (number) =>
              Number.isInteger(
                number
              ) &&
              number >= 1 &&
              number <= 30
          )
      ),
    ].sort(
      (left, right) =>
        left - right
    );

    if (normalized.length) {
      return normalized;
    }

    return [
      ...new Set(
        (
          Array.isArray(
            fallback
          )
            ? fallback
            : []
        )
          .map(Number)
          .filter(
            (number) =>
              Number.isInteger(
                number
              ) &&
              number >= 1 &&
              number <= 30
          )
      ),
    ].sort(
      (left, right) =>
        left - right
    );
  }

  async function createPrivateMockIntegrityRequest({
    exam,
    attempt,
    requestedBy = null,
    requestedQuestionNumbers,
    instructions,
    riskScore = 0,
    suspicionSignals = [],
    source = "automatic",
    now = new Date(),
  }) {
    /*
     * `autoIndex` is disabled in production.  This path can be reached by the
     * scheduler, so the one-case-per-attempt invariant must exist before the
     * first create, not merely in the Mongoose schema.
     */
    await ensurePrivateMockIntegrityCaseAttemptIndex(
      PrivateMockIntegrityCase
    );

    let integrityCase =
      await PrivateMockIntegrityCase.findOne({
        attemptId:
          attempt._id,
      });
    let created = false;

    if (!integrityCase) {
      const cleanInstructions =
        cleanMultiline(
          instructions,
          1000
        ) ||
        "지정 문항의 전체 풀이과정을 사진 또는 PDF로 제출해주세요.";
      const questionNumbers =
        normalizeIntegrityQuestionNumbers(
          requestedQuestionNumbers,
          [28, 30]
        );

      try {
        integrityCase =
          await PrivateMockIntegrityCase.create({
            userId:
              attempt.userId,
            examId:
              exam._id,
            attemptId:
              attempt._id,
            weekKey:
              attempt.weekKey ||
              exam.weekKey,
            riskScore:
              Math.max(
                0,
                Number(
                  riskScore
                ) || 0
              ),
            suspicionSignals,
            requestedQuestionNumbers:
              questionNumbers,
            evidenceRequest: {
              requestedAt: now,
              requestedBy:
                requestedBy?._id ||
                requestedBy ||
                null,
              deadlineAt:
                getIntegrityEvidenceDeadline(
                  {
                    releaseAt:
                      exam.releaseAt,
                    requestedAt:
                      now,
                    source,
                  }
                ),
              instructions:
                cleanInstructions,
            },
          });
        created = true;
      } catch (error) {
        if (error.code !== 11000) {
          throw error;
        }
        integrityCase =
          await PrivateMockIntegrityCase.findOne({
            attemptId:
              attempt._id,
          });
        if (!integrityCase) {
          throw error;
        }
      }
    }

    integrityCase =
      await resumePrivateMockIntegrityRequest({
        exam,
        attempt,
        integrityCase,
        source,
        requestedBy,
        now,
      });

    return {
      integrityCase,
      created,
    };
  }

  function integrityEvidenceRequestEventReceiptId(
    integrityCaseId
  ) {
    return `integrity-evidence-request:${String(
      integrityCaseId
    )}`;
  }

  function integrityEvidenceRequestNoticeDedupeKey(
    integrityCaseId
  ) {
    return `private-mock-integrity-evidence-request:${String(
      integrityCaseId
    )}`;
  }

  async function resumePrivateMockIntegrityRequest({
    exam,
    attempt,
    integrityCase,
    source,
    requestedBy,
    now,
  }) {
    /*
     * Case creation and the side effects below cannot share a transaction with
     * email delivery.  Re-running this converges every durable step instead:
     * the attempt is a set, the event has a receipt-backed upsert, and the
     * inbox notice has a case-reserved identifier.
     */
    await PrivateMockExamAttempt.updateOne(
      {
        _id: attempt._id,
      },
      {
        $set: {
          integrityStatus:
            "PENDING_INTEGRITY_REVIEW",
          integrityCaseId:
            integrityCase._id,
          usedForWeeklyRanking:
            false,
          usedForMmrStability:
            false,
        },
        $unset: { integrityClearedAt: "" },
      }
    );

    await ensurePrivateMockSubmissionEventIndex(
      PrivateMockExamEvent
    );
    const eventReceiptId =
      integrityEvidenceRequestEventReceiptId(
        integrityCase._id
      );
    const existingEvent =
      await PrivateMockExamEvent.findOne({
        attemptId:
          attempt._id,
        eventType:
          "INTEGRITY_EVIDENCE_REQUESTED",
      });
    if (!existingEvent) {
      try {
        await PrivateMockExamEvent.updateOne(
          {
            attemptId:
              attempt._id,
            submissionRequestId:
              eventReceiptId,
            submissionEventIndex: 0,
          },
          {
            $setOnInsert: {
              examId:
                exam._id,
              attemptId:
                attempt._id,
              userId:
                attempt.userId,
              eventType:
                "INTEGRITY_EVIDENCE_REQUESTED",
              serverAt: now,
              metadata: {
                source,
                requestedQuestionNumbers:
                  integrityCase.requestedQuestionNumbers ||
                  [],
              },
              submissionRequestId:
                eventReceiptId,
              submissionEventIndex: 0,
            },
          },
          {
            upsert: true,
          }
        );
      } catch (error) {
        // A simultaneous recovery may win the receipt upsert.  Its event is
        // exactly the same logical side effect, so no second event is needed.
        if (error?.code !== 11000) {
          throw error;
        }
      }
    }

    const user =
      await User.findById(
        attempt.userId
      ).lean();

    if (user) {
      const deadlineLabel =
        new Intl.DateTimeFormat(
          "ko-KR",
          {
            timeZone:
              "Asia/Seoul",
            dateStyle: "long",
            timeStyle: "short",
          }
      ).format(
          integrityCase
            .evidenceRequest
            .deadlineAt
        );
      const notice =
        evidenceRequestEmail({
          questionNumbers:
            integrityCase.requestedQuestionNumbers ||
            [],
          deadlineLabel,
          instructions:
            integrityCase
              .evidenceRequest
              ?.instructions ||
            "지정 문항의 전체 풀이과정을 사진 또는 PDF로 제출해주세요.",
        });
      const noticeDedupeKey =
        integrityEvidenceRequestNoticeDedupeKey(
          integrityCase._id
        );
      /*
       * Reserve the notification id on the case before inserting the inbox
       * record.  This remains safe even where the historical `dedupeKey` index
       * has not yet been created: a crash after reservation simply retries the
       * same notification `_id`, so it cannot create a second notice.
       */
      if (!integrityCase.notificationId) {
        const reservedNotificationId =
          new mongoose.Types.ObjectId();
        const updatedCase =
          await PrivateMockIntegrityCase.findOneAndUpdate(
            {
              _id:
                integrityCase._id,
              notificationId:
                null,
            },
            {
              $set: {
                notificationId:
                  reservedNotificationId,
              },
            },
            {
              returnDocument: "after",
            }
          );
        if (updatedCase) {
          integrityCase = updatedCase;
        } else {
          const latestCase =
            await PrivateMockIntegrityCase.findById(
              integrityCase._id
            );
          if (latestCase) {
            integrityCase = latestCase;
          }
        }
      }
      if (!integrityCase.notificationId) {
        throw new Error(
          "소명 요청 알림 식별자를 예약하지 못했습니다."
        );
      }

      let notification =
        await UserNotification.findById(
          integrityCase.notificationId
        ).lean();
      let notificationCreated = false;

      if (!notification) {
        try {
          notification =
            await UserNotification.create({
              _id:
                integrityCase.notificationId,
              userId:
                user._id,
              title:
                notice.title,
              message:
                notice.inboxMessage,
              href:
                `/integrity/cases/${integrityCase._id}`,
              kind: "integrity",
              createdBy:
                integrityCase
                  .evidenceRequest
                  ?.requestedBy ||
                requestedBy?._id ||
                requestedBy ||
                null,
              dedupeKey:
                noticeDedupeKey,
              sourceType:
                "private_mock_integrity_evidence_request",
              sourceId:
                integrityCase._id,
            });
          notificationCreated = true;
        } catch (error) {
          if (error?.code !== 11000) {
            throw error;
          }
          notification =
            await UserNotification.findById(
              integrityCase.notificationId
            ).lean();
          if (!notification) {
            throw error;
          }
        }
      }

      if (notificationCreated) {
        try {
          const sender =
            integrityCase
              .evidenceRequest
              ?.requestedBy
              ? await getActiveAdminSender(
                  integrityCase
                    .evidenceRequest
                    .requestedBy
                )
              : null;
          await sendAdminUserEmail({
            to:
              user.email,
            subject:
              notice.emailSubject,
            message:
              notice.emailMessage,
            idempotencyKey:
              noticeDedupeKey,
            fromAddress:
              sender?.email ||
              "",
          });
        } catch (error) {
          // The inbox notice is already durable.  SMTP delivery remains
          // best-effort, matching the existing moderation-notice contract.
          console.error(
            "[private-mock-integrity] 이메일 발송 실패",
            {
              userId:
                String(user._id),
              integrityCaseId:
                String(integrityCase._id),
              error:
                error?.message ||
                "",
            }
          );
        }
      }
    }

    return integrityCase;
  }

  async function evaluatePrivateMockIntegrity({
    exam,
    attempt,
    now,
  }) {
    if (
      exam.isTest ||
      !attempt
        .usedForIntegrityAnalysis
    ) {
      return null;
    }

    const [
      events,
      previousAttempts,
    ] = await Promise.all([
      PrivateMockExamEvent.find({
        attemptId:
          attempt._id,
      })
        .sort({
          serverAt: 1,
        })
        .lean(),
      PrivateMockExamAttempt.find({
        userId:
          attempt.userId,
        _id: {
          $ne: attempt._id,
        },
        status: "submitted",
      })
        .sort({
          submittedAt: -1,
        })
        .limit(5)
        .select("score")
        .lean(),
    ]);
    const signals = detectWeeklyMockSignals({ attempt, events, previousAttempts, now });
    const riskScore = scoreWeeklyMockSignals(signals);
    await PrivateMockExamAttempt.updateOne(
      {
        _id: attempt._id,
      },
      {
        $set: {
          integritySummary: {
            riskScore,
            signalCodes:
              signals.map(
                (signal) =>
                  signal.code
              ),
            analyzedAt: now,
          },
        },
      }
    );

    if (
      riskScore < 4 ||
      signals.length < 2
    ) {
      return null;
    }

    const requestedQuestionNumbers =
      [20, 21, 28, 30].filter(
        (questionNumber) =>
          attempt
            .correctByQuestion?.[
            questionNumber - 1
          ]
      );
    const admin =
      await User.findOne({
        role: "admin",
        isActive: true,
      })
        .sort({
          createdAt: 1,
        })
        .lean();
    const request =
      await createPrivateMockIntegrityRequest({
        exam,
        attempt,
        requestedBy:
          admin,
        requestedQuestionNumbers:
          requestedQuestionNumbers
            .length
            ? requestedQuestionNumbers
            : [28, 30],
        instructions:
          "지정 문항의 전체 풀이과정을 사진 또는 PDF로 제출해주세요.",
        riskScore,
        suspicionSignals:
          signals,
        source:
          "automatic",
        now,
      });

    return request.integrityCase;
  }

  async function requestPrivateMockIntegrityEvidenceByAdmin({
    adminUserId,
    examId,
    attemptId,
    requestedQuestionNumbers,
    instructions,
    now = new Date(),
  }) {
    if (
      !mongoose.isValidObjectId(
        adminUserId
      ) ||
      !mongoose.isValidObjectId(
        examId
      ) ||
      !mongoose.isValidObjectId(
        attemptId
      )
    ) {
      throw statusError(
        404,
        "소명 요청 대상 응시 기록을 찾을 수 없습니다."
      );
    }

    const [
      admin,
      exam,
      attempt,
    ] = await Promise.all([
      User.findOne({
        _id: adminUserId,
        role: "admin",
        isActive: true,
      }).lean(),
      PrivateMockExam.findById(
        examId
      ).lean(),
      PrivateMockExamAttempt.findOne({
        _id: attemptId,
        examId,
        status: "submitted",
      }).lean(),
    ]);

    if (
      !admin ||
      !exam ||
      !attempt
    ) {
      throw statusError(
        404,
        "소명 요청 대상 응시 기록을 찾을 수 없습니다."
      );
    }

    const existingIntegrityCase =
      await PrivateMockIntegrityCase.findOne({
        attemptId:
          attempt._id,
      }).lean();
    if (existingIntegrityCase) {
      /*
       * Keep the public 409 contract, but first resume a case that may have
       * survived a process stop between its create and its durable side effects.
       */
      await createPrivateMockIntegrityRequest({
        exam,
        attempt,
        requestedBy:
          admin,
        requestedQuestionNumbers:
          existingIntegrityCase.requestedQuestionNumbers,
        instructions:
          existingIntegrityCase
            .evidenceRequest
            ?.instructions,
        source:
          "admin-manual",
        now,
      });
      throw statusError(
        409,
        "이미 이 응시 기록에 소명 자료를 요청했습니다."
      );
    }

    const incorrectNumbers =
      Array.from(
        {
          length:
            exam.questionCount,
        },
        (_, index) =>
          attempt
            .correctByQuestion?.[
            index
          ]
            ? null
            : index + 1
      ).filter(Boolean);
    const questionNumbers =
      normalizeIntegrityQuestionNumbers(
        requestedQuestionNumbers,
        incorrectNumbers.length
          ? incorrectNumbers
          : [20, 21, 28, 30]
      );
    const result =
      await createPrivateMockIntegrityRequest({
        exam,
        attempt,
        requestedBy:
          admin,
        requestedQuestionNumbers:
          questionNumbers,
        instructions:
          instructions ||
          "관리자가 지정한 문항의 전체 풀이과정을 사진 또는 PDF로 제출해주세요.",
        riskScore: 0,
        suspicionSignals: [
          {
            code:
              "ADMIN_MANUAL_REVIEW",
            score: 0,
            metadata: {
              requestedBy:
                String(
                  admin._id
                ),
            },
          },
        ],
        source:
          "admin-manual",
        now,
      });

    return {
      caseId:
        String(
          result
            .integrityCase
            ._id
        ),
      requestedQuestionNumbers:
        questionNumbers,
    };
  }

  async function getUserIntegrityCase({
    userId,
    caseId,
  }) {
    if (
      !mongoose.isValidObjectId(
        caseId
      )
    ) {
      throw statusError(
        404,
        "풀이과정 제출 요청을 찾을 수 없습니다."
      );
    }

    const integrityCase =
      await PrivateMockIntegrityCase.findOne({
        _id: caseId,
        userId,
      })
        .populate(
          "examId",
          "title formCode releaseAt"
        )
        .lean();

    if (!integrityCase) {
      throw statusError(
        404,
        "풀이과정 제출 요청을 찾을 수 없습니다."
      );
    }

    return {
      ...integrityCase,
      id:
        String(
          integrityCase._id
        ),
      canSubmit:
        [
          "EVIDENCE_REQUIRED",
          "INSUFFICIENT_EVIDENCE",
        ].includes(
          integrityCase.status
        ) &&
        new Date(
          integrityCase
            .evidenceRequest
            .deadlineAt
        ) > new Date(),
    };
  }

  async function getUserPrivateMockIntegrityCases({
    userId,
  }) {
    return PrivateMockIntegrityCase.find({
      userId,
    })
      .sort({
        createdAt: -1,
      })
      .populate(
        "examId",
        "title formCode releaseAt"
      )
      .lean();
  }

  async function submitPrivateMockIntegrityEvidence({
    userId,
    caseId,
    files,
    note,
    submissionId = null,
    now = new Date(),
  }) {
    const uploadFiles =
      Array.isArray(files)
        ? files
        : [];
    const idempotentReceiptId =
      privateMockEvidenceReceiptId({
        userId,
        caseId,
        submissionId,
      });
    const integrityCase =
      await PrivateMockIntegrityCase.findOne({
        _id: caseId,
        userId,
      });

    if (
      integrityCase &&
      idempotentReceiptId
    ) {
      const replay =
        findPrivateMockEvidenceSubmission(
          integrityCase,
          idempotentReceiptId
        );
      if (replay) {
        await discardPrivateMockEvidenceArtifacts({
          uploadFiles,
        });
        return privateMockEvidenceResult(
          replay,
          { replayed: true }
        );
      }
    }

    if (
      !integrityCase ||
      ![
        "EVIDENCE_REQUIRED",
        "INSUFFICIENT_EVIDENCE",
      ].includes(
        integrityCase.status
      ) ||
      !integrityCase
        .evidenceRequest
        ?.deadlineAt ||
      new Date(
        integrityCase
          .evidenceRequest
          .deadlineAt
      ) <= now
    ) {
      throw statusError(
        409,
        "현재 제출할 수 있는 풀이과정 요청이 아닙니다."
      );
    }

    if (
      !uploadFiles.length ||
      uploadFiles.length > 10
    ) {
      throw statusError(
        400,
        "풀이과정 파일을 1개 이상 10개 이하로 올려주세요."
      );
    }

    if (
      uploadFiles.some(
        (file) =>
          Number(
            file.size
          ) >
            10 *
              1024 *
              1024
      )
    ) {
      throw statusError(
        400,
        "풀이과정은 JPG, PNG, WEBP, HEIC 또는 PDF로, 파일당 10MB 이하로 올려주세요."
      );
    }

    const detectedTypes =
      await Promise.all(
        uploadFiles.map(
          (file) =>
            detectIntegrityEvidenceMimeType(
              file.path
            )
        )
      );

    if (
      detectedTypes.some(
        (mimeType) =>
          !mimeType
      )
    ) {
      throw statusError(
        400,
        "파일 확장자가 아니라 실제 내용을 검사한 결과 지원하지 않는 파일이 포함되어 있습니다."
      );
    }

    const createdItems = [];
    let submissionPersisted =
      false;

    try {
      for (const file of uploadFiles) {
        const asset = await storeUploadedFile(file, {
          folder: "matths/private-mock-integrity",
          purpose: STORAGE_PURPOSES.USER_PRIVATE_MOCK_INTEGRITY,
        });
        const item =
          await ArchiveItem.create({
            folderId: null,
            title:
              repairUploadFilename(
                file.originalname
              ),
            description:
              `부정행위 소명자료 · ${integrityCase._id}`,
            category: "기타",
            originalName:
              repairUploadFilename(
                file.originalname
              ),
            storedName:
              asset?.storedName || path.basename(file.filename || file.path),
            mimeType:
              detectedTypes[
                uploadFiles.indexOf(
                  file
                )
              ],
            sizeBytes:
              file.size,
            uploadedBy:
              userId,
            isPublished: false,
            backupStatus: "NOT_CONFIGURED",
            ...storageFields(asset),
          });
        createdItems.push(
          item
        );
      }

      const receiptId =
        idempotentReceiptId ||
        randomUUID();
      const submission = {
        receiptId,
        files:
          createdItems.map(
            (item) => ({
              archiveItemId:
                item._id,
              originalName:
                item.originalName,
              mimeType:
                item.mimeType,
              sizeBytes:
                item.sizeBytes,
              uploadedAt: now,
            })
          ),
        note:
          cleanMultiline(
            note,
            2000
          ),
        submittedAt: now,
      };

      if (idempotentReceiptId) {
        const claim =
          await PrivateMockIntegrityCase.updateOne(
            {
              _id: integrityCase._id,
              userId,
              status: {
                $in: [
                  "EVIDENCE_REQUIRED",
                  "INSUFFICIENT_EVIDENCE",
                ],
              },
              "evidenceRequest.deadlineAt": {
                $gt: now,
              },
              "evidenceSubmissions.receiptId": {
                $ne: receiptId,
              },
            },
            {
              $push: {
                evidenceSubmissions:
                  submission,
              },
              $set: {
                status: "SUBMITTED",
                reviewStatus:
                  "unreviewed",
              },
            }
          );

        if (
          Number(
            claim.modifiedCount || 0
          ) !== 1
        ) {
          const winnerCase =
            await PrivateMockIntegrityCase.findOne({
              _id: integrityCase._id,
              userId,
              "evidenceSubmissions.receiptId":
                receiptId,
            });
          const winner =
            findPrivateMockEvidenceSubmission(
              winnerCase,
              receiptId
            );
          if (winner) {
            await discardPrivateMockEvidenceArtifacts({
              uploadFiles,
              createdItems,
            });
            return privateMockEvidenceResult(
              winner,
              { replayed: true }
            );
          }
          throw statusError(
            409,
            "현재 제출할 수 있는 풀이과정 요청이 아닙니다."
          );
        }
      } else {
        integrityCase
          .evidenceSubmissions
          .push(submission);
        integrityCase.status =
          "SUBMITTED";
        integrityCase.reviewStatus =
          "unreviewed";
        await integrityCase.save();
      }
      submissionPersisted =
        true;

      await createAdminTodo({
        category: "integrity",
        title:
          "Matths 주간 공식 모의고사 소명 자료 검토",
        description:
          `요청 문항 ${integrityCase.requestedQuestionNumbers.join(", ")}번 · 접수번호 ${receiptId}`,
        href:
          `/admin/private-mock-exams/${integrityCase.examId}#integrity-${integrityCase._id}`,
        targetUserId: userId,
        actorUserId: userId,
        sourceType:
          "PrivateMockIntegrityCase",
        sourceId:
          integrityCase._id,
        metadata: {
          receiptId,
        },
      }).catch((error) => {
        // 제출 정본은 이미 커밋됐다. 관리자 할 일은 source reconciliation이
        // 복구하므로, 보조 레코드 실패로 저장된 증빙을 오류 재시도에서 지우지 않는다.
        console.error(
          "Private mock evidence admin todo creation failed:",
          error.message
        );
      });

      return privateMockEvidenceResult(
        submission,
        { replayed: false }
      );
    } catch (error) {
      if (!submissionPersisted) {
        await discardPrivateMockEvidenceArtifacts({
          uploadFiles,
          createdItems,
        });
      }
      throw error;
    }
  }

  async function getAdminPrivateMockIntegrityEvidenceFile({
    caseId,
    archiveItemId,
  }) {
    if (
      !mongoose.isValidObjectId(
        caseId
      ) ||
      !mongoose.isValidObjectId(
        archiveItemId
      )
    ) {
      throw statusError(
        404,
        "소명 자료 파일을 찾을 수 없습니다."
      );
    }

    const integrityCase =
      await PrivateMockIntegrityCase.findById(
        caseId
      ).lean();
    const belongsToCase =
      integrityCase
        ?.evidenceSubmissions
        ?.some(
          (submission) =>
            submission.files?.some(
              (file) =>
                String(
                  file.archiveItemId
                ) ===
                String(
                  archiveItemId
                )
            )
        );

    if (!belongsToCase) {
      throw statusError(
        404,
        "소명 자료 파일을 찾을 수 없습니다."
      );
    }

    const item =
      await ArchiveItem.findById(
        archiveItemId
      ).lean();
    const allowedTypes =
      new Set([
        "application/pdf",
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/heic",
      ]);

    if (
      !item ||
      !allowedTypes.has(
        item.mimeType
      )
    ) {
      throw statusError(
        415,
        "브라우저에서 안전하게 열람할 수 없는 소명 자료입니다."
      );
    }

    const cloudUrl = await signedStoredAssetUrl(item, {
      download: false,
      originalName: item.originalName,
    });
    if (!cloudUrl) {
      throw statusError(
        404,
        "소명 자료 파일을 찾을 수 없습니다."
      );
    }

    return {
      path: null,
      cloudUrl,
      name:
        repairUploadFilename(
          item.originalName
        ),
      mimeType:
        item.mimeType,
    };
  }

  return { privateMockEvidenceReceiptId, privateMockEvidenceResult, findPrivateMockEvidenceSubmission, discardPrivateMockEvidenceArtifacts, normalizeTelemetryEvents, recordPrivateMockEvents, getIntegrityEvidenceDeadline, detectIntegrityEvidenceMimeType, normalizeIntegrityQuestionNumbers, createPrivateMockIntegrityRequest, integrityEvidenceRequestEventReceiptId, integrityEvidenceRequestNoticeDedupeKey, resumePrivateMockIntegrityRequest, evaluatePrivateMockIntegrity, requestPrivateMockIntegrityEvidenceByAdmin, getUserIntegrityCase, getUserPrivateMockIntegrityCases, submitPrivateMockIntegrityEvidence, reviewPrivateMockIntegrityCase, getAdminPrivateMockIntegrityEvidenceFile };
}

module.exports = { createWeeklyMockIntegrityService };
