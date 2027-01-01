"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const express = require("express");
const session = require("express-session");
const mongoose = require("mongoose");
const ejs = require("ejs");
// Keep the artificial unlocked course out of the real app and concurrent checks.
// The catalog service resolves the directory once, at import time.
assert.equal(process.env.ALLOW_TEST_DATA_MUTATION, "1");
assert.equal(process.env.NODE_ENV, "development");
const syncFs = require("node:fs");
const auditCatalog = syncFs.mkdtempSync(path.join(require("node:os").tmpdir(), "matths-curricula-"));
process.once("exit", () => syncFs.rmSync(auditCatalog, { recursive: true, force: true }));
syncFs.cpSync(path.resolve(__dirname, "../curriculum_folder"), auditCatalog, { recursive: true });
process.env.MATTHS_AUDIT_CURRICULUM_DIR = auditCatalog;
const models = require("../models/matthsModel");
const { User, ConceptProgress, ConceptLesson, Problem, ProblemAttempt, QuickPracticeAttempt,
  AssessmentAttempt, PrivateMockExamAttempt, LearningEvent, DailyPlan, UserNotification } = models;
const { CURRICULUM_IDS } = require("../constants/curricula");
const { loadCurriculum, clearCurriculumCache } = require("../services/curriculumService");
const { getDashboardData } = require("../services/dashboardService");
const { getUserLearningData } = require("../services/learningProgressService");
const { getDashboardActivity } = require("../services/dashboardActivityService");
const { getKoreanDateKey } = require("../services/userLifecycleService");
const { createAccessToken } = require("../services/mobileAuthService");

const root = path.resolve(__dirname, "..");
const sharedKey = { courseId: "common-math-1", unitId: "polynomials", conceptId: "polynomial-arithmetic" };
const ibId = "ib-aa-hl";
const ibTitle = "IB 전용 과정";
const ibConcept = "IB 전용 개념";
const fixturePath = path.join(auditCatalog, `ib-aa-hl-audit-${crypto.randomUUID()}.yaml`);

function conceptFrom(data) {
  return data.courses.find((course) => course.id === sharedKey.courseId)
    .units.find((unit) => unit.id === sharedKey.unitId).concepts.find((concept) => concept.id === sharedKey.conceptId);
}

async function seed(users, now) {
  const at = new Date(now.getTime() - 60_000);
  const problemIds = new Map();
  for (const curriculumId of CURRICULUM_IDS) {
    const inserted = await Problem.collection.insertOne({ curriculumId, ...sharedKey,
      stem: `${curriculumId} 전용 문제`, score: 2, tags: [] });
    problemIds.set(curriculumId, inserted.insertedId);
    await ConceptLesson.collection.insertOne({ curriculumId, ...sharedKey, isPublished: true,
      steps: [{ title: `${curriculumId} 전용 단계` }], estimatedMinutes: 12,
      dashboardPreview: { title: `${curriculumId} 전용 미리보기`, formula: "x + 1" } });
  }
  for (const user of users) {
    for (const [index, curriculumId] of CURRICULUM_IDS.entries()) {
      const timing = 60_000 * (index + 1);
      await ConceptProgress.collection.insertOne({ userId: user._id, curriculumId, ...sharedKey,
        completionPercent: (index + 1) * 10, completedTopics: 0, completedTopicIndexes: [],
        status: "in-progress", lastStudiedAt: new Date(at.getTime() - index * 1000), signals: { totalAttempts: 10, correctAttempts: index + 1 } });
      await ProblemAttempt.collection.insertOne({ userId: user._id, curriculumId, ...sharedKey,
        problemId: problemIds.get(curriculumId), submittedAt: at, responseTimeMs: timing,
        isCorrect: false, review: { status: "pending" } });
      await QuickPracticeAttempt.collection.insertOne({ userId: user._id, curriculumId,
        status: "correct", submittedAt: at, responseTimeMs: timing });
      await AssessmentAttempt.collection.insertOne({ userId: user._id, curriculumId,
        courseId: sharedKey.courseId, unitId: sharedKey.unitId, scopeType: "unit", status: "submitted",
        passed: false, submittedAt: at, elapsedTimeMs: timing, questions: [{ isCorrect: true }, { isCorrect: false }] });
      await PrivateMockExamAttempt.collection.insertOne({ userId: user._id, curriculumId,
        status: "submitted", submittedAt: at, elapsedMs: timing, correctByQuestion: [true, false] });
      await LearningEvent.collection.insertOne({ userId: user._id, curriculumId,
        occurredAt: at, eventType: "problem-wrong", durationMs: timing });
    }
    // Untagged legacy content belongs to Korean; malformed arrays belong nowhere.
    await QuickPracticeAttempt.collection.insertMany([
      { userId: user._id, status: "correct", submittedAt: at, responseTimeMs: 60_000 },
      { userId: user._id, curriculumId: ["kr-2022", ibId], status: "correct", submittedAt: at, responseTimeMs: 99_000_000 },
    ]);
    await DailyPlan.collection.insertOne({ userId: user._id, dateKey: getKoreanDateKey(now),
      tasks: [{ _id: new mongoose.Types.ObjectId(), title: "한국 전용 계획", href: "/learn/korean-only", status: "pending" }] });
    await UserNotification.collection.insertOne({ userId: user._id, kind: "account", title: "공통 계정 알림", message: "계정 안내", createdAt: now, readAt: null });
  }
}

async function verifyServices(users, now) {
  // Warm both catalog and lesson caches with Korean, then interleave curricula.
  await getDashboardData(users[0]._id, { now });
  const dashboards = await Promise.all(users.map((user) => getDashboardData(user._id, { now })));
  for (const [index, user] of users.entries()) {
    const data = dashboards[index];
    assert.equal(data.user.curriculumId, user.curriculumId);
    assert.equal(data.curriculum.id, user.curriculumId);
    const expectedMinutes = 4 * (index + 1) + (index === 0 ? 1 : 0);
    assert.equal(data.stats.weeklyStudyMinutes, expectedMinutes);
    assert.equal(data.stats.weeklySolvedProblems, index === 0 ? 7 : 6);
    assert.equal(data.stats.pendingReviewCount, 1, "wrong-note count must exclude all other curricula");
    assert.ok(data.notifications.some((notice) => notice.title === "공통 계정 알림"));
    const activity = await getDashboardActivity(user._id, { now });
    assert.equal(activity.stats.weeklyStudyMinutes, expectedMinutes);
    assert.equal(activity.stats.weeklySolvedProblems, data.stats.weeklySolvedProblems);
    const { learningData } = await getUserLearningData(user._id);
    assert.equal(learningData.curriculum.id, user.curriculumId);
    if (index < 2) {
      assert.equal(conceptFrom(learningData).progress, (index + 1) * 10);
      assert.equal(data.currentLearning.stepTitle, `${user.curriculumId} 전용 단계`);
      assert.equal(data.recentWrongAnswers.length, 1);
      assert.equal(data.recentWrongAnswers[0].stem, `${user.curriculumId} 전용 문제`);
      assert.equal(data.curriculum.contentStatus, "ready");
      if (index === 1) {
        assert.equal(data.currentLearning.courseTitle, ibTitle);
        assert.equal(data.currentLearning.conceptTitle, ibConcept);
        assert.equal(data.curriculumCourses.length, 2);
        assert.deepEqual(data.curriculumCourses.map(course => course.id), [sharedKey.courseId, ibId]);
      }
    } else {
      assert.equal(data.curriculum.contentStatus, "preparing");
      assert.equal(data.currentLearning, null);
      assert.deepEqual(data.curriculumCourses.map(course => course.id), [user.curriculumId]);
      assert.deepEqual(data.weakConcepts, []);
      assert.deepEqual(data.recentWrongAnswers, []);
      assert.equal(data.totalConcepts, 0);
      assert.equal(learningData.courses.length, 1);
      assert.equal(learningData.continueConcept, null);
    }
    assert.equal(data.todayPlan.tasks.length, index === 0 ? 1 : 0);
  }
  // A plan explicitly assigned to IB is visible without borrowing the old plan.
  await DailyPlan.collection.updateOne({ userId: users[1]._id }, {
    $set: { curriculumId: ibId, "tasks.0.title": "IB 전용 계획", "tasks.0.href": "/my-learning" },
  });
  const ibPlan = await getDashboardData(users[1]._id, { now });
  assert.equal(ibPlan.todayPlan.tasks[0].title, "IB 전용 계획");
  const rewarmedKr = await getDashboardData(users[0]._id, { now });
  assert.equal(rewarmedKr.currentLearning.stepTitle, "kr-2022 전용 단계");
  const rewarmedIb = await getDashboardData(users[1]._id, { now });
  assert.equal(rewarmedIb.currentLearning.stepTitle, `${ibId} 전용 단계`);

  // Matching course IDs in a different curriculum must not unlock Korean gates.
  const foreignPass = await AssessmentAttempt.collection.insertOne({
    userId: users[0]._id, curriculumId: ibId, courseId: sharedKey.courseId,
    scopeType: "course", status: "submitted", passed: true, scorePercent: 100,
  });
  const beforePass = (await getUserLearningData(users[0]._id)).learningData;
  assert.equal(beforePass.courses[0].assessmentPassed, false);
  await AssessmentAttempt.collection.updateOne({ _id: foreignPass.insertedId }, { $set: { curriculumId: "kr-2022" } });
  const afterPass = (await getUserLearningData(users[0]._id)).learningData;
  assert.equal(afterPass.courses[0].assessmentPassed, true);

  const legacy = await User.create({ name: "기존교육과정계정", email: "legacy-curriculum@qa.invalid", passwordHash: "unused" });
  await User.collection.updateOne({ _id: legacy._id }, { $unset: { curriculumId: "" } });
  assert.equal((await getDashboardData(legacy._id, { now })).curriculum.id, "kr-2022");
  assert.equal((await getUserLearningData(legacy._id)).learningData.curriculum.id, "kr-2022");
  await assert.rejects(getDashboardData(users[0]._id, { user: { ...users[0].toObject(), curriculumId: "unknown" } }), { code: "INVALID_CURRICULUM" });
  console.log("Dashboard curricula services: seven scopes, mixed history, same course IDs, cache interleaving, legacy fallback, plan isolation, and assessment isolation passed.");
}

async function verifyHttp(users) {
  const app = express();
  app.locals.publicContactEmail = require("../contactEmail").PUBLIC_CONTACT_EMAIL;
  app.set("views", path.join(root, "views")); app.set("view engine", "ejs");
  app.engine("ejs", require("../services/interfaceLanguage").renderPreview);
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(express.static(path.join(root, "public")));
  app.use(session({ secret: "curriculum-dashboard-isolated", resave: false, saveUninitialized: false }));
  app.use((req, res, next) => { res.locals.user = req.session.user || null; res.locals.assetVersion = "curriculum-test"; next(); });
  app.post("/__fixture/session/:id", async (req, res, next) => {
    try {
      const user = await User.findById(req.params.id).lean();
      req.session.user = { id: String(user._id), name: user.name, role: user.role };
      if (process.env.DASHBOARD_CURRICULUM_PREVIEW === "1" && req.body?.preview === "1") {
        return req.session.save((error) => error ? next(error) : res.redirect("/main"));
      }
      res.json({ ok: true });
    }
    catch (error) { next(error); }
  });
  if (process.env.DASHBOARD_CURRICULUM_PREVIEW === "1") {
    app.get("/__fixture/accounts", (_req, res) => res.type("html").send(`<!doctype html>
      <html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Matths · 교육과정 미리보기</title>
      <style>
        body { max-width: 600px; margin: 8vh auto; padding: 0 22px; font: 16px/1.5 system-ui; color: #161530; background: #f5f6ff }
        nav { display:flex; flex-wrap:wrap; gap: 20px } a { color:#5935d3 }
        button { width:100%; text-align:left; font:inherit; font-weight:600; padding:14px 18px; margin:5px 0; border-radius:14px;
          color:inherit; background:white; border:1px solid #dcdcef; cursor:pointer; display:flex; justify-content:space-between }
        button:hover, button:focus-visible { border-color:#774df5; color:#5935d3 }
      </style></head><body><nav><a href="/?lang=en">English home</a><a href="/?lang=ko">한국어 홈</a>
      <a href="/curriculum">교육과정</a><a href="/student/register">회원가입 화면</a></nav>
      <h1>학생 화면 미리보기</h1><p>과정을 선택하면 해당 테스트 계정으로 로그인합니다. 실제 계정과 학습 기록에는 영향을 주지 않습니다.</p>
      ${users.map((user) => `<form method="post" action="/__fixture/session/${user._id}">
        <input type="hidden" name="preview" value="1"><button>${user.curriculumId}<span aria-hidden="true">→</span></button></form>`).join("")}
      </body></html>`));
  }
  app.use("/api/v1", require("../routes/api-routes"));
  app.use("/", require("../routes/matths-routes"));
  if (process.env.DASHBOARD_CURRICULUM_PREVIEW === "1") {
    app.use("/", require("../routes/parent-routes"));
    app.use("/", require("../routes/academy-routes"));
    app.use("/", require("../routes/goat-arena-routes"));
    app.use("/", require("../routes/exchange-routes"));
  }
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ code: error.code, message: error.message }));
  const port = process.env.DASHBOARD_CURRICULUM_PREVIEW === "1" ? Number(process.env.MATTHS_PREVIEW_PORT || 0) : 0;
  const listener = await new Promise((resolve) => { const server = app.listen(port, "127.0.0.1", () => resolve(server)); });
  const origin = `http://127.0.0.1:${listener.address().port}`;
  if (process.env.DASHBOARD_CURRICULUM_PREVIEW === "1") {
    for (const key of ["APP_BASE_URL", "PUBLIC_BASE_URL", "ACADEMY_BASE_URL", "ADMIN_BASE_URL", "PARENTS_BASE_URL"]) {
      process.env[key] = origin;
    }
  }
  try {
    for (const query of ["", "?lang=en", "?program=ib-aa-hl", "?program=ap-calculus-bc&lang=en"]) {
      const response = await fetch(origin + "/curriculum" + query);
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.match(text, /interface-language\.js/);
      assert.match(text, /공통수학1/);
      assert.equal((text.match(/class="concept-row"/g) || []).length, 220);
      assert.doesNotMatch(text, /catalog-picker|course-outline|curriculum\?program=|AP Calculus|IB Mathematics/);
    }
    for (const user of [users[0], users[1], users.at(-1)]) {
      const authorization = `Bearer ${createAccessToken(user)}`;
      const call = (url) => fetch(`${origin}/api/v1${url}`, { headers: { authorization } });
      const catalogResponse = await call("/curriculum?curriculumId=kr-2022");
      assert.equal(catalogResponse.status, 200);
      assert.match(catalogResponse.headers.get("cache-control"), /private.*no-store/);
      assert.equal((await catalogResponse.json()).curriculum.curriculum.id, user.curriculumId);
      const progressResponse = await call("/learning/progress?curriculumId=kr-2022");
      assert.equal(progressResponse.status, 200);
      const progress = (await progressResponse.json()).progress;
      assert.equal(progress.length, 1);
      const ownProgress = await ConceptProgress.collection.findOne({ userId: user._id, curriculumId: user.curriculumId });
      assert.equal(progress[0].lastStudiedAt, ownProgress.lastStudiedAt.toISOString());
      const learningResponse = await call("/learning");
      assert.equal(learningResponse.status, 200);
      assert.equal((await learningResponse.json()).learning.curriculum.id, user.curriculumId);
      const activityResponse = await call("/dashboard/activity?curriculumId=kr-2022");
      assert.equal(activityResponse.status, 200);
      const expectedMinutes = 4 * (CURRICULUM_IDS.indexOf(user.curriculumId) + 1) + (user.curriculumId === "kr-2022" ? 1 : 0);
      assert.equal((await activityResponse.json()).dashboard.stats.weeklyStudyMinutes, expectedMinutes);
      const meResponse = await call("/me");
      assert.equal(meResponse.status, 200);
      const me = await meResponse.json();
      assert.equal(me.user.dashboardTutorial.shouldAutoStart, user.curriculumId === "kr-2022");

      const login = await fetch(`${origin}/__fixture/session/${user._id}`, { method: "POST" });
      const cookie = login.headers.get("set-cookie").match(/connect\.sid=[^;]+/)[0];
      for (const page of ["/main", "/my-learning", "/log-curriculum"]) {
        const response = await fetch(`${origin}${page}?curriculumId=kr-2022`, { headers: { cookie } });
        assert.equal(response.status, 200, await response.clone().text());
        assert.match(response.headers.get("cache-control"), /private.*no-store/);
        const html = await response.text();
        assert.ok(html.includes(`data-curriculum-id="${user.curriculumId}"`));
        if (user.curriculumId !== "kr-2022") {
          assert.doesNotMatch(html, /data-onboarding-tutorial/);
          assert.doesNotMatch(html, /공통수학|다항식의 사칙연산/);
          assert.doesNotMatch(html, /href="\/(?:quick-practice|assessments|wrong-notes|private-mock-exams|war-of-masters|store)"/);
        }
        if (user.curriculumId === "ap-calculus-bc") {
          assert.match(html, /선택한 커리큘럼의 학습 콘텐츠는 준비 중입니다/);
          assert.doesNotMatch(html, /course-outline|BC 10\.15|href="\/learn\/ap-calculus-bc/);
          assert.doesNotMatch(html, /학습 기록을 불러오지 못했습니다|교육과정 데이터를 불러오지 못했습니다/);
        }
        if (user.curriculumId === ibId && page !== "/main") assert.ok(html.includes(ibTitle));
      }
    }
    const unauthenticated = await fetch(`${origin}/api/v1/curriculum`);
    assert.equal(unauthenticated.status, 401);
    console.log("Dashboard curricula real HTTP: authenticated curriculum/progress/activity, ignored query override, three web views, preparing state, navigation, and private cache headers passed.");
    if (process.env.DASHBOARD_CURRICULUM_PREVIEW === "1") {
      await fs.rm(fixturePath, { force: true });
      clearCurriculumCache();
      await User.updateMany({}, { $set: { "preferences.dashboardTutorialStatus": "COMPLETED" } });
      console.log(JSON.stringify({ previewUrl: `${origin}/__fixture/accounts`, database: "isolated-memory-only" }));
      await new Promise((resolve) => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); });
    }
  } finally {
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  }
}

async function main() {
  assert.match(String(process.env.DB), /\/matths_audit_zero_assumption_20260815(?:\?|$)/);
  const originalEnvironment = process.env.NODE_ENV;
  try {
    for (const id of CURRICULUM_IDS) {
      const catalog = loadCurriculum(id);
      assert.equal(catalog.curriculum.id, id);
      assert.equal(catalog.courses.length, id === "kr-2022" ? 13 : 1);
    }
    const document = { schemaVersion: 1, curriculum: { id: ibId, title: ibTitle }, courses: [{
      id: sharedKey.courseId, officialTitle: ibTitle, units: [{ id: sharedKey.unitId, title: "IB 전용 단원", concepts: [{
        id: sharedKey.conceptId, title: ibConcept, topics: ["IB 전용 주제"],
      }] }],
    }] };
    await fs.writeFile(fixturePath, JSON.stringify(document), { flag: "wx", mode: 0o600 });
    clearCurriculumCache();
    process.env.NODE_ENV = "production";
    assert.equal(loadCurriculum("kr-2022").courses.length, 13);
    assert.equal(loadCurriculum(ibId).courses[0].officialTitle, ibTitle);
    assert.equal(loadCurriculum("kr-2022").curriculum.id, "kr-2022");
    assert.equal(loadCurriculum("ap-calculus-bc").courses.length, 1);
    process.env.NODE_ENV = originalEnvironment;
    await mongoose.connect(process.env.DB, { autoIndex: false });
    const users = await User.create(CURRICULUM_IDS.map((curriculumId, index) => ({
      curriculumId, name: `커리큘럼대시보드${index}`, email: `dashboard-curriculum-${index}@qa.invalid`, passwordHash: "unused", role: "student",
      preferences: { dashboardTutorialStatus: "PENDING" },
    })));
    const now = new Date();
    await seed(users, now);
    await verifyServices(users, now);
    await verifyHttp(users);
    // The empty-state partial must also compile without optional fixture locals.
    const preparing = await ejs.renderFile(path.join(root, "views/partials/curriculum-status.ejs"), {
      curriculum: loadCurriculum("ap-calculus-bc").curriculum,
    });
    assert.match(preparing, /AP Calculus BC/);
    assert.doesNotMatch(preparing, /href="\/my-learning"/);
  } finally {
    process.env.NODE_ENV = originalEnvironment;
    await mongoose.disconnect();
    clearCurriculumCache();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
