"use strict";

function statusError(status, message, code = "") {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function id(value) {
  return value == null ? "" : String(value);
}

function unique(values) {
  return [...new Set(values.filter(Boolean).map(id))];
}

function opponentFor(match, userId) {
  const subject = id(userId);
  if (id(match?.challenger?.userId) === subject) {
    return { opponentId: id(match?.defender?.userId), role: "CHALLENGER" };
  }
  if (id(match?.defender?.userId) === subject) {
    return { opponentId: id(match?.challenger?.userId), role: "DEFENDER" };
  }
  return null;
}

function isAsyncHistoricalRecordMatch(match) {
  return Boolean(
    match?.normalAsync?.enabled === true ||
      match?.competitiveAsync?.enabled === true
  );
}

module.exports = { statusError, id, unique, opponentFor, isAsyncHistoricalRecordMatch };
