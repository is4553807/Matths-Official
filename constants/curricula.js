"use strict";

const DEFAULT_CURRICULUM_ID = "kr-2022";

// Account selection IDs are independent of interface language and content release.
const CURRICULUM_OPTIONS = Object.freeze([
  { id: DEFAULT_CURRICULUM_ID, label: "한국 교육과정 (2022 개정)" },
  { id: "ib-aa-hl", label: "IB Mathematics AA HL" },
  { id: "ib-aa-sl", label: "IB Mathematics AA SL" },
  { id: "ib-ai-hl", label: "IB Mathematics AI HL" },
  { id: "ib-ai-sl", label: "IB Mathematics AI SL" },
  { id: "ap-calculus-ab", label: "AP Calculus AB" },
  { id: "ap-calculus-bc", label: "AP Calculus BC" },
].map((curriculum) => Object.freeze(curriculum)));

const CURRICULUM_IDS = Object.freeze(CURRICULUM_OPTIONS.map(({ id }) => id));

module.exports = { CURRICULUM_IDS, CURRICULUM_OPTIONS, DEFAULT_CURRICULUM_ID };
