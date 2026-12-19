"use strict";
const now = new Date("2026-10-11T03:00:00.000Z");
const userId = "64b000000000000000000001";
const opponentId = "64b000000000000000000002";
function arenaScenarios() {
  const cases = [];
  const signalTypes = [[], ["NETWORK_ADDRESS"], ["NETWORK_BUCKET"], ["DEVICE_TOKEN"], ["BROWSER_SIGNATURE"], ["PAYMENT_INSTRUMENT"], ["DEVICE_TOKEN", "NETWORK_ADDRESS"]];
  for (const count of [0, 1, 2, 3, 4, 5, 11, 12, 19, 20]) {
    for (const types of signalTypes) {
      const matches = Array.from({ length: count }, (_, index) => ({
        _id: String(index), gameMode: "COMPETITIVE", matchType: "NORMAL",
        challenger: { userId }, defender: { userId: opponentId },
        settledAt: new Date(now - index * 3600000), winnerRole: "DEFENDER",
      }));
      cases.push({ userId, matches, sharedSignals: [{ opponentUserId: opponentId, signalTypes: types }], now });
      const attempts = matches.flatMap(match => [
        { matchId: match._id, role: "CHALLENGER", correctCount: 0, activeSolveTimeMs: 299999, answers: Array(5).fill({ value: " １ " }) },
        { matchId: match._id, role: "DEFENDER", correctCount: 1, answers: Array(5).fill({ value: "1" }) },
      ]);
      cases.push({ userId, matches: matches.map(match => ({ ...match, noShowRole: "BOTH" })), attempts, sharedSignals: [{ opponentUserId: opponentId, signalTypes: types }], identityLinkedUserIds: [opponentId], now });
    }
  }
  for (const gameMode of ["NORMAL", "FRIENDLY", "", "competitive"])
    cases.push({ ...cases.at(-1), matches: cases.at(-1).matches.map(m => ({ ...m, gameMode, matchType: gameMode === "FRIENDLY" ? "FRIENDLY" : "NORMAL" })) });
  cases.push({ userId, matches: [{ _id: "old", gameMode: "COMPETITIVE", challenger: { userId }, defender: { userId: opponentId }, updatedAt: new Date(now - 86400001) }], now });
  return cases;
}
function weeklyScenarios() {
  const cases = [];
  for (const exits of [0, 2, 3]) for (const changed of [0, 3, 7, 8])
    for (const minutes of [34.999, 35, 44.999, 45]) for (const score of [54, 55, 84, 85]) {
      const correctByQuestion = Array(30).fill(false); correctByQuestion[27] = true;
      const events = [
        ...Array.from({ length: exits }, () => ({ eventType: "WINDOW_BLUR", serverAt: now })),
        ...Array.from({ length: changed }, () => ({ eventType: "ANSWER_CHANGED", serverAt: new Date(now - 60000) })),
        { eventType: "ANSWER_CHANGED", serverAt: new Date(now - 60001) },
      ];
      cases.push({ attempt: { answeredCount: 10, correctByQuestion, elapsedMs: minutes * 60000, score }, events, previousAttempts: [{ score: 25 }, { score: 25 }], now });
    }
  cases.push({ attempt: { answeredCount: 0, correctByQuestion: [], elapsedMs: 0, score: 100 }, events: [], previousAttempts: [{ score: 0 }], now });
  return cases;
}
module.exports = { arenaScenarios, weeklyScenarios };
