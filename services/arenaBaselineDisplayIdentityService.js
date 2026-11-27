"use strict";

const { createHash } = require("node:crypto");

// V1 stays fixed so legacy matches keep their names across restarts/releases.
const PREFIXES = Object.freeze([
  "차분한", "성실한", "꾸준한", "집중하는", "반짝이는", "날쌘", "푸른", "느긋한",
  "꼼꼼한", "씩씩한", "단단한", "가뿐한", "맑은", "기분좋은", "눈부신", "예리한",
  "유쾌한", "빠른", "활발한", "조용한", "다정한", "명쾌한", "용감한", "침착한",
  "차곡차곡", "한결같은", "반듯한", "깊이생각하는", "호기심많은", "분주한", "부지런한", "한발빠른",
]);
const ANIMALS = Object.freeze([
  "수달", "여우", "고양이", "토끼", "고래", "펭귄", "부엉이", "판다", "다람쥐", "호랑이",
  "사슴", "돌고래", "곰", "라쿤", "강아지", "치타", "거북이", "햄스터", "알파카", "고슴도치",
]);
const SCHEMA_VERSION = "NORMAL_BASELINE_DISPLAY_V1";

function buildBaselineDisplayIdentity({ matchId = "", batchKey = "", combinationHash = "", questionIds = [] } = {}) {
  const seed = `${matchId}:${batchKey}:${combinationHash || questionIds.map(value => String(value?._id || value)).sort().join(":")}`;
  const key = createHash("sha256").update(`${SCHEMA_VERSION}:${seed}`).digest("hex");
  const nickname = PREFIXES[parseInt(key.slice(0, 8), 16) % PREFIXES.length] +
    ANIMALS[parseInt(key.slice(8, 16), 16) % ANIMALS.length];
  return { schemaVersion: SCHEMA_VERSION, key, nickname };
}

function baselineDisplayIdentity(match) {
  const normal = match?.normalAsync;
  if (match?.gameMode !== "NORMAL" || !normal?.enabled || normal.historicalRecordId || normal.baselineQuestionIds?.length !== 5) return null;
  const snapshot = normal.baselineOpponentIdentity;
  const identity = snapshot?.schemaVersion === SCHEMA_VERSION && snapshot.key && snapshot.nickname
    ? snapshot
    : buildBaselineDisplayIdentity({ matchId: String(match._id || ""), batchKey: normal.baselineBatchKey, combinationHash: normal.baselineCombinationHash, questionIds: normal.baselineQuestionIds });
  return { key: identity.key, nickname: identity.nickname, displayName: `${identity.nickname} · 기준 풀이`, label: "기준 풀이", isBaseline: true, userId: null };
}

async function decorateBaselineNotifications(notifications) {
  const mongoose = require("mongoose");
  const { ArenaMatch } = require("../models/goatArenaModel");
  const ids = [...new Set(notifications.filter(notification => notification.sourceType === "ArenaMatch" && notification.metadata?.arenaMatchResult)
    .map(notification => String(notification.sourceId || notification.metadata.arenaMatchResult.matchId || ""))
    .filter(mongoose.isObjectIdOrHexString))];
  if (!ids.length) return notifications;
  const matches = await ArenaMatch.find({ _id: { $in: ids }, gameMode: "NORMAL", "normalAsync.enabled": true, "normalAsync.baselineQuestionIds": { $size: 5 } })
    .select("_id gameMode challenger.userId normalAsync").lean();
  const byId = new Map(matches.map(match => [String(match._id), match]));
  return notifications.map(notification => {
    if (notification.sourceType !== "ArenaMatch" || !notification.metadata?.arenaMatchResult) return notification;
    const match = byId.get(String(notification.sourceId || notification.metadata?.arenaMatchResult?.matchId || ""));
    if (!match || String(match.challenger?.userId) !== String(notification.userId)) return notification;
    const identity = baselineDisplayIdentity(match);
    if (!identity) return notification;
    const oldName = notification.metadata.arenaMatchResult.opponentName;
    let message = notification.message;
    if (oldName && typeof message === "string") {
      message = message.includes(`${oldName}님과`)
        ? message.replace(`${oldName}님과`, `${identity.displayName}와`)
        : message.replace(oldName, identity.displayName);
    }
    return { ...notification, message, metadata: { ...notification.metadata,
      arenaMatchResult: { ...notification.metadata.arenaMatchResult, opponentName: identity.displayName, opponentIsBaseline: true } } };
  });
}

module.exports = { buildBaselineDisplayIdentity, baselineDisplayIdentity, decorateBaselineNotifications, SCHEMA_VERSION };
