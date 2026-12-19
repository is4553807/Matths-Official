"use strict";

const { id, unique } = require("../domain/values");

function detectArenaRiskReasons({ detectionMatches, pairStats, last24hVolume }, { sharedSignals = [], identityLinkedUserIds = [] } = {}) {
  const sharedByOpponent = new Map();
  for (const entry of sharedSignals) {
    sharedByOpponent.set(id(entry.opponentUserId), new Set(entry.signalTypes || []));
  }
  const reasons = [];
  const addReason = ({ code, label, description, points, count, opponentId, matchIds }) => {
    reasons.push({
      code,
      label,
      description,
      points,
      count: Number(count) || 0,
      relatedUserIds: opponentId ? [opponentId] : [],
      relatedMatchIds: unique(matchIds || []),
    });
  };

  for (const stats of pairStats.values()) {
    const count = stats.matchIds.length;
    if (count >= 5) {
      addReason({ code: "REPEATED_PAIR_MATCHES", label: "같은 상대와 반복 경기", description: `30일 동안 같은 상대와 ${count}회 경기했습니다.`, points: 20, count, opponentId: stats.opponentId, matchIds: stats.matchIds });
    } else if (count >= 3) {
      addReason({ code: "REPEATED_PAIR_MATCHES", label: "같은 상대와 반복 경기", description: `30일 동안 같은 상대와 ${count}회 경기했습니다.`, points: 10, count, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
    const signalTypes = sharedByOpponent.get(stats.opponentId) || new Set();
    if (signalTypes.has("PAYMENT_INSTRUMENT") && count >= 1) {
      addReason({ code: "SHARED_PAYMENT_INSTRUMENT", label: "같은 결제수단 연관 신호", description: "상대 계정과 동일한 결제수단 연관 신호가 확인되었습니다.", points: 35, count, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
    if (signalTypes.has("DEVICE_TOKEN") && count >= 2) {
      addReason({ code: "SHARED_DEVICE", label: "같은 기기 연관 신호와 반복 경기", description: "같은 기기 연관 신호를 가진 상대와 반복 경기했습니다.", points: 30, count, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
    if (signalTypes.has("BROWSER_SIGNATURE") && count >= 3) {
      addReason({ code: "SHARED_BROWSER", label: "같은 브라우저 환경과 반복 경기", description: "같은 브라우저 환경 신호를 가진 상대와 반복 경기했습니다.", points: 15, count, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
    if (signalTypes.has("NETWORK_ADDRESS") && count >= 3) {
      addReason({ code: "SHARED_NETWORK", label: "같은 네트워크와 반복 경기", description: "같은 네트워크 연관 신호를 가진 상대와 반복 경기했습니다.", points: 15, count, opponentId: stats.opponentId, matchIds: stats.matchIds });
    } else if (signalTypes.has("NETWORK_BUCKET") && count >= 3) {
      addReason({ code: "SHARED_NETWORK_RANGE", label: "인접 네트워크와 반복 경기", description: "인접 네트워크 범위 신호를 가진 상대와 반복 경기했습니다.", points: 10, count, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
    if (identityLinkedUserIds.map(id).includes(stats.opponentId)) {
      addReason({ code: "SHARED_IDENTITY", label: "동일 신원 연관 계정과 경기", description: "실명·생년월일·고등학교 해시가 같은 계정과 경기했습니다.", points: 40, count, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
    if (stats.noShows >= 2) {
      addReason({ code: "REPEATED_NO_SHOW", label: "특정 상대 반복 미응답", description: `같은 상대 경기에서 ${stats.noShows}회 미응답이 확인되었습니다.`, points: 25, count: stats.noShows, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
    if (stats.zeroScoreLosses >= 3) {
      addReason({ code: "REPEATED_ZERO_SCORE_LOSS", label: "특정 상대 반복 무득점 패배", description: `같은 상대에게 정답 0개로 ${stats.zeroScoreLosses}회 패배했습니다.`, points: 20, count: stats.zeroScoreLosses, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
    if (stats.identicalWrongPatterns >= 2) {
      addReason({ code: "IDENTICAL_WRONG_ANSWERS", label: "반복되는 동일 오답 패턴", description: "두 계정의 낮은 정답률과 동일 답안 패턴이 반복되었습니다.", points: 15, count: stats.identicalWrongPatterns, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
    if (stats.rapidSubmissions >= 2) {
      addReason({ code: "REPEATED_RAPID_SUBMISSION", label: "반복되는 빠른 제출", description: `5분 미만 제출이 ${stats.rapidSubmissions}회 확인되어 관리자 검토가 필요합니다.`, points: 15, count: stats.rapidSubmissions, opponentId: stats.opponentId, matchIds: stats.matchIds });
    }
  }

  if (last24hVolume >= 20) {
    addReason({ code: "EXTREME_DAILY_MATCH_VOLUME", label: "비정상적으로 많은 단기 경기", description: `최근 24시간에 ${last24hVolume}경기가 확인되었습니다.`, points: 30, count: last24hVolume, matchIds: detectionMatches.map((match) => match._id || match.id) });
  } else if (last24hVolume >= 12) {
    addReason({ code: "HIGH_DAILY_MATCH_VOLUME", label: "많은 단기 경기", description: `최근 24시간에 ${last24hVolume}경기가 확인되었습니다.`, points: 15, count: last24hVolume, matchIds: detectionMatches.map((match) => match._id || match.id) });
  }

  return reasons;
}

module.exports = { detectArenaRiskReasons };
