"use strict";

const MINUTE_MS = 60 * 1000;
const { extractWeeklyMockFeatures } = require("../features/weeklyMockFeatures");

function detectWeeklyMockSignals({ attempt, events, previousAttempts, now }) {
  const { hiddenCount, finalMinuteAnswers, answeredEvents, killerCorrect, previousAverage } = extractWeeklyMockFeatures({ attempt, events, previousAttempts, now });
  const signals = [];

  if (hiddenCount >= 3) {
    signals.push({
      code:
        "REPEATED_WINDOW_EXIT",
      score: 2,
      metadata: {
        count:
          hiddenCount,
      },
    });
  }

  if (
    finalMinuteAnswers >= 8
  ) {
    signals.push({
      code:
        "BULK_ANSWERS_BEFORE_SUBMIT",
      score: 2,
      metadata: {
        count:
          finalMinuteAnswers,
      },
    });
  }

  if (
    attempt.answeredCount >=
      10 &&
    answeredEvents <
      Math.ceil(
        attempt.answeredCount /
          3
      )
  ) {
    signals.push({
      code:
        "LOW_INTERACTION_ACTIVITY",
      score: 1,
      metadata: {
        answeredCount:
          attempt.answeredCount,
        eventCount:
          answeredEvents,
      },
    });
  }

  if (
    killerCorrect >= 1 &&
    attempt.elapsedMs <
      45 * MINUTE_MS
  ) {
    signals.push({
      code:
        "ABNORMALLY_FAST_HARD_CORRECT",
      score: 2,
      metadata: {
        killerCorrect,
        elapsedMs:
          attempt.elapsedMs,
      },
    });
  }

  if (
    attempt.score >= 85 &&
    attempt.elapsedMs <
      35 * MINUTE_MS
  ) {
    signals.push({
      code:
        "FAST_HIGH_SCORE",
      score: 2,
      metadata: {
        score:
          attempt.score,
        elapsedMs:
          attempt.elapsedMs,
      },
    });
  }

  if (
    previousAttempts.length >=
      2
  ) {

    if (
      attempt.score -
        previousAverage >=
      30
    ) {
      signals.push({
        code:
          "EXTREME_SCORE_JUMP",
        score: 2,
        metadata: {
          score:
            attempt.score,
          previousAverage:
            Math.round(
              previousAverage *
                10
            ) / 10,
        },
      });
    }
  }

  return signals;
}

module.exports = { detectWeeklyMockSignals };
