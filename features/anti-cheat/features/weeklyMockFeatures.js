"use strict";

const MINUTE_MS = 60 * 1000;

function extractWeeklyMockFeatures({ attempt, events, previousAttempts, now }) {
  const hiddenCount =
    events.filter(
      (event) =>
        [
          "VISIBILITY_HIDDEN",
          "WINDOW_BLUR",
        ].includes(
          event.eventType
        )
    ).length;

  const finalMinuteAt =
    new Date(
      now.getTime() -
        MINUTE_MS
    );

  const finalMinuteAnswers =
    events.filter(
      (event) =>
        event.eventType ===
          "ANSWER_CHANGED" &&
        event.serverAt >=
          finalMinuteAt
    ).length;

  const answeredEvents =
    events.filter(
      (event) =>
        event.eventType ===
        "ANSWER_CHANGED"
    ).length;

  const killerCorrect =
    [27, 29].filter(
      (index) =>
        attempt
          .correctByQuestion?.[
          index
        ]
    ).length;
  const previousAverage = previousAttempts.length >= 2
    ? previousAttempts.reduce(
        (sum, previous) =>
          sum +
          Number(
            previous.score || 0
          ),
        0
      ) /
      previousAttempts.length
    : null;
  return { hiddenCount, finalMinuteAnswers, answeredEvents, killerCorrect, previousAverage };
}

module.exports = { extractWeeklyMockFeatures };
