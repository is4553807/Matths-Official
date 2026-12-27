"use strict";

const { CURRICULUM_IDS, DEFAULT_CURRICULUM_ID } = require("../constants/curricula");

function validateCurriculumSelection(value, { allowLegacyDefault = false } = {}) {
  // Only an omitted field from older native clients gets the Korean default.
  // Explicit null/empty/array/object values must never silently become Korean.
  if (value === undefined && allowLegacyDefault) {
    return { valid: true, curriculumId: DEFAULT_CURRICULUM_ID };
  }
  if (typeof value === "string" && CURRICULUM_IDS.includes(value.trim())) {
    return { valid: true, curriculumId: value.trim() };
  }
  return {
    valid: false,
    code: "INVALID_CURRICULUM",
    message: "학습할 커리큘럼을 하나 선택해주세요.",
  };
}

module.exports = { validateCurriculumSelection };
