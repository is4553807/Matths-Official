"use strict";

const { FAST_COMPLETION_REVIEW_THRESHOLD_MS, RAPID_CORRECT_ANSWER_THRESHOLD_MS, RAPID_CORRECT_ANSWER_REVIEW_COUNT } = require("../config/arenaEvidencePolicy");

function timingAnomalyFlags({ attempt, scoring } = {}) {
  const flags = [];
  const activeSolveTimeMs = Number(attempt?.activeSolveTimeMs || 0);
  if (
    activeSolveTimeMs > 0 &&
    activeSolveTimeMs < FAST_COMPLETION_REVIEW_THRESHOLD_MS
  ) {
    flags.push("FAST_COMPLETION_UNDER_FIVE_MINUTES");
  }
  const rapidCorrectCount = (scoring?.questionResults || []).filter(
    (result) =>
      result?.correct === true &&
      Number.isFinite(Number(result?.responseTimeMs)) &&
      Number(result.responseTimeMs) <= RAPID_CORRECT_ANSWER_THRESHOLD_MS
  ).length;
  if (rapidCorrectCount >= RAPID_CORRECT_ANSWER_REVIEW_COUNT) {
    flags.push("MULTIPLE_RAPID_CORRECT_ANSWERS");
  }
  return flags;
}

function evidenceInputAnomalyFlags({ attempt, scoring, files }) {
  const flags = timingAnomalyFlags({ attempt, scoring });
  if (files.some((file) => Number(file.sizeBytes) < 5 * 1024)) {
    flags.push("VERY_SMALL_EVIDENCE_FILE");
  }
  return flags;
}

function evidenceAnomalyFlags({ attempt, scoring, files, activityRows, duplicate, flags = evidenceInputAnomalyFlags({ attempt, scoring, files }) }) {
  const activityCounts = new Map(
    activityRows.map((row) => [
      String(row._id),
      Number(row.count || 0),
    ])
  );
  const focusEvents = Number(
    activityCounts.get("FOCUS_LOST") || 0
  );
  if (focusEvents >= 5) {
    flags.push("REPEATED_FOCUS_LOSS");
  }
  if (
    Number(
      activityCounts.get("PAGE_EXITED") || 0
    ) > 0
  ) {
    flags.push("MATCH_PAGE_EXITED");
  }
  if (duplicate) {
    flags.push("SAME_EVIDENCE_AS_OPPONENT");
  }
  return [...new Set(flags)];
}

module.exports = { timingAnomalyFlags, evidenceInputAnomalyFlags, evidenceAnomalyFlags };
