const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (...segments) =>
  fs.readFileSync(path.join(root, ...segments), "utf8");

const { withLanguageControls } = require("../services/interfaceLanguage");
const { CURRICULUM_OPTIONS } = require("../constants/curricula");
const { loadCurriculum, buildLearningViewModel } = require("../services/curriculumService");
const ejs = require("ejs");
const yaml = require("js-yaml");

const example = '<html lang="ko"><head></head><body></body></html>';
assert.equal(withLanguageControls("admin-users.ejs", example), example);
assert.equal(withLanguageControls("payment-result.ejs", example), example);
assert.equal(withLanguageControls("partial.ejs", "<p>Test</p>"), "<p>Test</p>");
const enhanced = withLanguageControls("index.ejs", example);
assert.match(enhanced, /language-switcher\.css/);
assert.match(enhanced, /interface-language\.js/);
const dictionary = JSON.parse(read("public", "i18n", "en.json"));
for (const [source, english] of Object.entries(dictionary)) {
  assert.ok(source && typeof english === "string" && english.trim(), source);
  assert.doesNotMatch(english, /[가-힣]|<%/, source);
}
for (const key of ["무료로 시작하기", "교육과정", "한국 교육과정", "성취기준", "쿠키 설정"]) {
  assert.ok(dictionary[key], key);
}

// New question wording must keep the same number of complete math expressions.
const { templates } = require("../services/quickPracticeService");
for (const template of templates) {
  assert.ok(dictionary[template.label], template.label);
  for (const variant of template.variants) {
    assert.ok(dictionary[variant.label], variant.label);
    const question = template.generate({
      excludedVariantKeys: template.variants.filter(other => other !== variant).map(other => other.key),
    });
    assert.equal(question.variantKey, variant.key);
    for (const source of [question.prompt, question.solution]) {
      const key = source.replace(/\\\(.*?\\\)/gs, "@").replace(/^[1-4](?=사분면)/, "#");
      assert.ok(dictionary[key], key);
      assert.deepEqual(dictionary[key].match(/[@#]/g), key.match(/[@#]/g), key);
    }
  }
}
for (const file of ["terms.ejs", "privacy.ejs"]) {
  const body = read("views", file).split('<main id="legal-content">')[1].split("</main>")[0];
  for (const [, text] of body.matchAll(/>([^<>]+)</g)) {
    if (!/[가-힣]/.test(text)) continue;
    const key = text.trim().replace(/\s+/g, " ").replace(/&amp;/g, "&");
    assert.ok(dictionary[key], key);
  }
}
assert.match(read("views", "profile.ejs"), /translate="no" placeholder="탈퇴"/);

const counts = {
  "ib-aa-hl": [16, 16, 18, 14, 19],
  "ib-aa-sl": [9, 11, 8, 12, 11],
  "ib-ai-hl": [15, 10, 16, 19, 18],
  "ib-ai-sl": [8, 6, 6, 11, 8],
  "ap-calculus-ab": [16, 10, 6, 7, 12, 11, 7, 12],
  "ap-calculus-bc": [16, 10, 6, 7, 12, 14, 9, 13, 9, 15],
};
// Keep College Board topic numbers in AB even when a BC-only topic is skipped.
const bcOnly = new Set(["6.11", "6.12", "6.13", "7.5", "7.9", "8.13"]);
function expectedCodes(id, unit) {
  if (id.startsWith("ib-")) {
    const slCount = counts[id.replace(/-hl$/, "-sl")][unit - 1];
    return Array.from({ length: counts[id][unit - 1] }, (_, i) =>
      (i < slCount ? "SL " : "AHL ") + unit + "." + (i + 1)
    );
  }
  const result = [];
  for (let n = 1; n <= counts["ap-calculus-bc"][unit - 1]; n++) {
    const key = unit + "." + n;
    const extension = unit > 8 || bcOnly.has(key);
    if (!extension || id === "ap-calculus-bc") result.push((extension ? "BC " : "AB/BC ") + key);
  }
  return result;
}

const scopeByLevel = {
  SL: "Standard and Higher Levels",
  AHL: "Higher Level extension",
  "AB/BC": "Shared by AB and BC",
  BC: "BC only",
};

const allIds = new Set();
const outlines = {};
for (const [id, expected] of Object.entries(counts)) {
  // Check the source as well as the normalized model. The loader fills in
  // missing orders and recalculates counts, which can hide errors in YAML.
  const source = yaml.load(read("curriculum_folder", id + ".yaml"));
  assert.equal(source.schemaVersion, 1, id);
  assert.equal(source.curriculum.id, id);
  assert.deepEqual(source.courses.map(course => course.id), [id]);
  const [raw] = source.courses;
  assert.equal(raw.officialTitle, source.curriculum.title);
  assert.equal(raw.category, id.startsWith("ib-") ? "ib-dp" : "ap");
  assert.equal(raw.developmentLocked, true, id);
  assert.equal(raw.conceptCount, expected.reduce((sum, value) => sum + value, 0), id);
  const data = loadCurriculum(id);
  assert.equal(data.curriculum.id, id);
  assert.equal(data.curriculum.contentStatus, "preparing");
  assert.deepEqual(data.courses.map(course => course.id), [id]);
  const [course] = data.courses;
  assert.equal(course.developmentLocked, true);
  assert.equal(course.officialTitle, raw.officialTitle);
  assert.equal(course.category, raw.category);
  assert.equal(course.units.length, raw.units.length);
  assert.deepEqual(course.units.map(unit => unit.concepts.length), expected);
  const codes = new Map();
  for (const [i, unit] of course.units.entries()) {
    assert.equal(raw.units[i].order, i + 1, unit.id);
    assert.equal(unit.order, i + 1);
    assert.ok(unit.title.trim(), unit.id);
    assert.equal(unit.title, raw.units[i].title);
    assert.deepEqual(unit.concepts, raw.units[i].concepts, unit.id);
    assert.equal(unit.id, id + "-unit-" + unit.order);
    assert.deepEqual(unit.concepts.map(c => c.standardCode), expectedCodes(id, unit.order), unit.id);
    for (const [j, concept] of unit.concepts.entries()) {
      assert.equal(concept.order, j + 1);
      assert.ok(concept.id.startsWith(id + "-") && !allIds.has(concept.id));
      allIds.add(concept.id);
      const suffix = concept.standardCode.split(" ")[1].split(".").map(n => n.padStart(2, "0")).join("-");
      assert.equal(concept.id, id + "-" + suffix);
      assert.ok(concept.title.trim() && concept.achievementStandard.trim());
      const level = concept.standardCode.split(" ")[0];
      assert.deepEqual(concept.scopeNotes, [scopeByLevel[level]], concept.id);
      assert.ok(Array.isArray(concept.visualizationIdeas), concept.id);
      assert.ok(Array.isArray(concept.topics), concept.id);
      assert.equal(concept.topics.length, 2);
      assert.equal(new Set(concept.topics.map(t => t.trim().toLowerCase())).size, 2, concept.id);
      assert.ok(concept.topics.every(label => label.trim()));
      assert.ok(!codes.has(concept.standardCode));
      codes.set(concept.standardCode, [concept.title, concept.achievementStandard, ...concept.topics]);
    }
  }
  outlines[id] = codes;
  assert.equal(course.conceptCount, codes.size);
  const model = buildLearningViewModel(data);
  assert.equal(model.continueConcept, null);
  for (const unit of model.courses[0].units) {
    for (const concept of unit.concepts) assert.equal(concept.href, null);
  }
}

// The public page always presents the original Korean catalog in both languages.
const kr = loadCurriculum();
assert.deepEqual(kr.catalogStats, {
  totalCategories: 4, totalCourses: 13, totalUnits: 46, totalConcepts: 220,
});
const filename = path.join(root, "views", "curriculum.ejs");
const html = ejs.render(read("views", "curriculum.ejs"), {
  curriculumData: kr, user: null,
}, { filename });
assert.doesNotMatch(html, /catalog-picker|course-outline|curriculum\?program=|IB Mathematics|AP Calculus/);
assert.equal((html.match(/class="concept-row"/g) || []).length, kr.catalogStats.totalConcepts);
for (const course of kr.courses) {
  assert.ok(dictionary[course.officialTitle], course.officialTitle);
  for (const unit of course.units) {
    assert.ok(dictionary[unit.title], unit.title);
    for (const concept of unit.concepts) {
      for (const key of [concept.title, concept.achievementStandard]) {
        assert.ok(dictionary[key.trim().replace(/\s+/g, " ")], key);
      }
      assert.ok(html.includes(`href="/learn/${course.id}/${unit.id}/${concept.id}"`));
    }
  }
}
assert.deepEqual(Object.keys(counts).sort(), CURRICULUM_OPTIONS.slice(1).map(option => option.id).sort());
for (const [core, extended, prefix] of [
  ["ib-aa-sl", "ib-aa-hl", "SL "], ["ib-ai-sl", "ib-ai-hl", "SL "],
  ["ap-calculus-ab", "ap-calculus-bc", "AB/BC "],
]) {
  for (const [code, goals] of outlines[core]) {
    assert.ok(code.startsWith(prefix));
    assert.deepEqual(outlines[extended].get(code), goals, code);
  }
}
const viewFiles = fs
  .readdirSync(path.join(root, "views"), { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".ejs"))
  .map((entry) => entry.name);

for (const fileName of viewFiles) {
  const source = read("views", fileName);
  if (!/<html\b/i.test(source)) continue;
  assert.match(
    source,
    /<html\b[^>]*\blang=["']ko["']/i,
    `${fileName}의 문서 언어는 한국어여야 합니다.`
  );
}

for (const shell of ["business-footer.ejs", "exchange-footer.ejs"]) {
  assert.match(read("views", "partials", shell), /include\("business-footer-details"/);
}
const footer = read("views", "partials", "business-footer-details.ejs");
assert.match(footer, />맵쓰 \(Matths\)</);
assert.match(footer, />이상윤</);
assert.match(footer, /href="tel:01086746646">010-8674-6646</);
assert.match(footer, />주식회사 클라우드타입</);

console.log(`Bilingual interface and six international outlines passed: ${viewFiles.length} views checked.`);
