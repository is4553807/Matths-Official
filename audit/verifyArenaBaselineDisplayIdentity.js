"use strict";
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { buildBaselineDisplayIdentity, baselineDisplayIdentity } = require("../services/arenaBaselineDisplayIdentityService");
const { serializeParticipantMatch } = require("../services/goatArenaProductionMatchReadService");
const { buildAdminActiveArenaMatchesData } = require("../services/adminActiveArenaMatchesService");
const { buildAdminArenaMatchHistoryData } = require("../services/adminArenaMatchHistoryService");

const names = new Set();
for (let index = 0; index < 1000; index++) {
  const input = { batchKey: "REFERENCE-BATCH", combinationHash: createHash("sha256").update(`bundle-${index}`).digest("hex") };
  const identity = buildBaselineDisplayIdentity(input);
  assert.deepEqual(buildBaselineDisplayIdentity(input), identity);
  assert.match(identity.nickname, /^[가-힣]{2,30}$/u);
  names.add(identity.nickname);
}
assert.ok(names.size > 450, "reference nicknames must vary across five-question bundles");
const challenger = "000000000000000000000001", operator = "000000000000000000000002";
const match = { _id: "000000000000000000000003", gameMode: "NORMAL", arenaVersion: "2.0", status: "SETTLED", challenger: { userId: challenger }, defender: { userId: operator },
  normalAsync: { enabled: true, baselineQuestionIds: [1,2,3,4,5], baselineBatchKey: "REFERENCE-BATCH", baselineCombinationHash: "a".repeat(64) }, createdAt: new Date(), updatedAt: new Date() };
const identity = baselineDisplayIdentity(match);
assert.equal(identity.userId, null); assert.equal(identity.isBaseline, true); assert.match(identity.displayName, / · 기준 풀이$/);
assert.equal(baselineDisplayIdentity({ ...match, normalAsync: { ...match.normalAsync, baselineOpponentIdentity: buildBaselineDisplayIdentity({ matchId: match._id, batchKey: "REFERENCE-BATCH", combinationHash: "a".repeat(64) }) } }).nickname, identity.nickname);
assert.equal(baselineDisplayIdentity({ ...match, normalAsync: { ...match.normalAsync, historicalRecordId: "real-human-record" } }), null);
assert.equal(baselineDisplayIdentity({ ...match, gameMode: "COMPETITIVE" }), null);
const serialized = serializeParticipantMatch(match, challenger);
assert.equal(serialized.opponentDisplayIdentity.nickname, identity.nickname);
const users = [{ _id: challenger, name: "실제회원", email: "member@example.invalid" }, { _id: operator, name: "관리자LSY", email: "operator@example.invalid" }];
const active = buildAdminActiveArenaMatchesData({ matches: [{ ...match, status: "IN_PROGRESS" }], users });
assert.equal(active.matches[0].opponent.nickname, identity.displayName);
assert.equal(active.matches[0].opponent.id, ""); assert.equal(active.matches[0].opponent.email, "");
const history = buildAdminArenaMatchHistoryData({ matches: [match], users, focusUserId: challenger });
assert.equal(history.records[0].opponent.nickname, identity.displayName);
assert.equal(history.records[0].challenger.nickname, "실제회원");
assert.equal(users[1].name, "관리자LSY", "reviewer accounts remain real, unchanged accounts");
console.log(`Baseline display identity verified: ${names.size} distinct nicknames in 1,000 bundles, stable snapshots/legacy names, explicit reference labels, history/native metadata without operator identity, and unchanged real users.`);
