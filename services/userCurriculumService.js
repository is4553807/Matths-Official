"use strict";

const { CURRICULUM_IDS, DEFAULT_CURRICULUM_ID } = require("../constants/curricula");

function resolveUserCurriculumId(user) {
  const id = user?.curriculumId;
  if (id === undefined || id === null || id === "") return DEFAULT_CURRICULUM_ID;
  if (typeof id !== "string" || !CURRICULUM_IDS.includes(id)) {
    throw Object.assign(new Error("선택한 커리큘럼을 확인해주세요."), {
      status: 400, code: "INVALID_CURRICULUM",
    });
  }
  return id;
}

// Older learning records without a curriculum belong to the Korean catalog.
// Expression equality checks the scalar value, so malformed arrays never match.
function curriculumScopeFilter(curriculumId) {
  const storedId = { $ifNull: ["$curriculumId", DEFAULT_CURRICULUM_ID] };
  return {
    $expr: {
      $eq: [
        { $cond: [{ $eq: [storedId, ""] }, DEFAULT_CURRICULUM_ID, storedId] },
        curriculumId,
      ],
    },
  };
}

module.exports = { curriculumScopeFilter, resolveUserCurriculumId };
