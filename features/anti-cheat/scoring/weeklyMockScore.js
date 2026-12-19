"use strict";

function scoreWeeklyMockSignals(signals) {
  const riskScore =
    signals.reduce(
      (sum, signal) =>
        sum +
        Number(
          signal.score || 0
        ),
      0
    );
  return riskScore;
}

module.exports = { scoreWeeklyMockSignals };
