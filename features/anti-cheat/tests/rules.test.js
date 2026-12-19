"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHash } = require("node:crypto");
const baseline = require("./fixtures/rule-baseline.json");
const { arenaScenarios, weeklyScenarios } = require("./scenarios");
const { calculateArenaIntegrityRisk } = require("../scoring/calculateArenaIntegrityRisk");
const { detectWeeklyMockSignals } = require("../rules/weeklyMockRules");
const { scoreWeeklyMockSignals } = require("../scoring/weeklyMockScore");
const { timingAnomalyFlags, evidenceAnomalyFlags } = require("../rules/arenaEvidenceRules");
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

test("Arena outputs match the pre-refactor policy, including reason order and dates", () => {
  const cases = arenaScenarios();
  assert.equal(cases.length, baseline.arena.length);
  cases.forEach((input, index) => assert.equal(digest(calculateArenaIntegrityRisk(input)), baseline.arena[index], "Arena scenario " + index));
});

test("Weekly Mock outputs match the pre-refactor policy at threshold boundaries", () => {
  const cases = weeklyScenarios();
  assert.equal(cases.length, baseline.weekly.length);
  cases.forEach((input, index) => {
    const signals = detectWeeklyMockSignals(input);
    assert.equal(digest({ signals, riskScore: scoreWeeklyMockSignals(signals) }), baseline.weekly[index], "Weekly scenario " + index);
  });
});

test("Evidence timing, activity, size and duplicate flags retain their boundaries and order", () => {
  const scoring = { questionResults: [59999, 60000, 60000].map(responseTimeMs => ({ correct: true, responseTimeMs })) };
  assert.deepEqual(evidenceAnomalyFlags({ attempt: { activeSolveTimeMs: 299999 }, scoring, files: [{ sizeBytes: 5119 }], activityRows: [{ _id: "FOCUS_LOST", count: 5 }, { _id: "PAGE_EXITED", count: 1 }], duplicate: true }), [
    "FAST_COMPLETION_UNDER_FIVE_MINUTES", "MULTIPLE_RAPID_CORRECT_ANSWERS", "VERY_SMALL_EVIDENCE_FILE", "REPEATED_FOCUS_LOSS", "MATCH_PAGE_EXITED", "SAME_EVIDENCE_AS_OPPONENT",
  ]);
  assert.deepEqual(evidenceAnomalyFlags({ attempt: { activeSolveTimeMs: 300000 }, scoring: { questionResults: scoring.questionResults.slice(0, 2) }, files: [{ sizeBytes: 5120 }], activityRows: [{ _id: "FOCUS_LOST", count: 4 }], duplicate: false }), []);
  assert.deepEqual(timingAnomalyFlags(), []);
});
