"use strict";

// Real Express/Mongo contracts; the OAuth provider itself is a localhost fixture.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const express = require("express");
const session = require("express-session");
const mongoose = require("mongoose");
const nodemailer = require("nodemailer");
const { MongoMemoryReplSet } = require("mongodb-memory-server-core");
const activationMails = [];
nodemailer.createTransport = () => ({ sendMail: async (mail) => {
  activationMails.push(mail);
  return { accepted: [mail.to], messageId: `fixture-${activationMails.length}` };
} });
process.env.EMAIL_VERIFICATION_BASE_URL = "https://www.matths.kr";
process.env.SUPPORT_SMTP_USER = "fixture@qa.invalid";
process.env.GMAIL_APP_PASSWORD = "fixture-password";
process.env.NODE_ENV = "test";
process.env.API_TOKEN_SECRET = crypto.randomBytes(48).toString("base64url");
process.env.DISABLE_SCHEDULERS = "1";
const { User, PrivateMockExam, PrivateMockExamAttempt } = require("../models/matthsModel");
const { ParentAccount, ParentInvite, ParentChildLink } = require("../models/parentModel");
const { Academy, AcademyAccount, AcademyStaff, AcademyStaffInvite, AcademyStudentMembership } = require("../models/academyModel");
const { MongoSessionStore } = require("../services/mongoSessionStore");
const { loginDestination } = require("../services/webLoginService");
const { setPendingSocialRegistration } = require("../services/socialAuthService");
const { getWeeklyMockInsights, getAcademyWeeklyMockInsights } = require("../features/weekly-mock/insights");
const { approveAcademyApplication } = require("../services/academyService");
const { activateAccount } = require("../services/emailVerificationService");
const { createAcademyStaffInvite } = require("../services/academyStaffInviteService");
const auth = require("../middleware/authMiddleware");
const profiles = new Map();
const cookie = r => String(r.headers.get("set-cookie") || "").match(/connect\.sid=[^;]+/)?.[0] || "";
const email = prefix => `${prefix}-${crypto.randomUUID()}@qa.invalid`;
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
async function activateLatest() {
  const token = activationMails.at(-1)?.text.match(/verify-email\?token=([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(token, "가입 인증 메일에 활성화 링크가 있어야 합니다.");
  assert.equal((await activateAccount(token)).activated, true);
}
let memory, listener;

async function main() {
  // Student registration now reserves the shared user/guest nickname and, when
  // applicable, claims guest Arena records in one MongoDB transaction. Keep
  // this HTTP contract on a replica set so the test exercises that production
  // boundary instead of failing before the controller can respond.
  memory = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
  });
  await mongoose.connect(memory.getUri(), { dbName: "portal_social_login_verify" });
  await Promise.all([User, ParentAccount, ParentInvite, ParentChildLink, AcademyAccount, AcademyStaff, AcademyStaffInvite].map(m => m.init()));
  const app = express();
  app.set("trust proxy", 1);
  app.set("view engine", "ejs"); app.set("views", path.resolve(__dirname, "..", "views"));
  app.use(express.static(path.resolve(__dirname, "..", "public")));
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use(session({ secret: crypto.randomBytes(48).toString("base64url"), store: new MongoSessionStore({ ttlSeconds: 600 }), resave: false, saveUninitialized: false, cookie: { httpOnly: true, sameSite: "lax", secure: false } }));
  app.use((_req, res, next) => { res.locals.assetVersion = "social-test"; next(); });
  app.post("/__provider/:provider/token", (req, res) => res.json({ access_token: req.body.code }));
  app.get("/__provider/:provider/profile", (req, res) => {
    const profile = profiles.get(String(req.headers.authorization || "").replace(/^Bearer /, ""));
    if (!profile) return res.status(401).json({});
    return res.json(req.params.provider === "google" ? { sub: profile.subject, email: profile.email, email_verified: profile.verified !== false, name: "소셜 가입 테스트" } : { id: profile.subject, kakao_account: { email: profile.email, is_email_valid: true, is_email_verified: profile.verified !== false, email_needs_agreement: false, profile: { nickname: "소셜 가입 테스트" } } });
  });
  app.get("/__fixture/session", (req, res) => res.json({ userRole: req.session.user?.role || null, accountType: req.session.user?.accountType || null, parentId: req.session.parent?.id || null, pendingType: req.session.pendingSocialRegistration?.accountType || null }));
  app.get("/__fixture/student", auth.requireStudentAccount, auth.isLoggedIn, (_req, res) => res.send("student-only"));
  if (process.env.PORTAL_SOCIAL_PREVIEW === "1") {
    // Local, disposable DB only: preview an already verified profile without submitting an account.
    app.get("/__fixture/social-registration/:type", (req, res) => {
      if (!["academy", "parent"].includes(req.params.type)) return res.sendStatus(404);
      setPendingSocialRegistration(req, { provider: "google", providerUserId: crypto.randomUUID(), email: "preview@qa.invalid", emailVerified: true, displayName: "소셜 가입 미리보기" }, { accountType: req.params.type });
      return req.session.save(() => res.redirect(`/${req.params.type}/register`));
    });
  }
  app.use("/", require("../routes/parent-routes"));
  app.use("/", require("../routes/goat-arena-routes"));
  app.use("/", require("../routes/academy-routes"));
  app.use("/", require("../routes/matths-routes"));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ message: error.message }));
  listener = await new Promise(resolve => { const server = app.listen(0, "127.0.0.1", () => resolve(server)); });
  const origin = `http://127.0.0.1:${listener.address().port}`;
  for (const [provider, prefix, key] of [["google", "GOOGLE_OAUTH", "GOOGLE_OAUTH_CLIENT_ID"], ["kakao", "KAKAO_OAUTH", "KAKAO_OAUTH_REST_API_KEY"]]) {
    process.env[key] = "fixture-client";
    process.env[`${prefix}_CLIENT_SECRET`] = "fixture-secret";
    process.env[`${prefix}_REDIRECT_URI`] = `${origin}/auth/${provider}/callback`;
    process.env[`${prefix}_TEST_TOKEN_URL`] = `${origin}/__provider/${provider}/token`;
    process.env[`${prefix}_TEST_PROFILE_URL`] = `${origin}/__provider/${provider}/profile`;
  }
  let clientNumber = 0;
  const get = (pathname, sessionCookie = "") => fetch(origin + pathname, { redirect: "manual", headers: sessionCookie ? { Cookie: sessionCookie } : {} });
  const post = (pathname, fields, sessionCookie = "") => fetch(origin + pathname, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin, "X-Forwarded-For": `192.0.2.${++clientNumber}`, ...(sessionCookie ? { Cookie: sessionCookie } : {}) }, body: new URLSearchParams(fields) });
  const identity = async sessionCookie => (await get("/__fixture/session", sessionCookie)).json();
  async function oauth(provider, type, address, options = {}) {
    const start = await get(`/auth/${provider}?accountType=${type}${options.invite ? "&invite=" + options.invite : ""}${options.staff ? "&path=staff" : ""}&next=${encodeURIComponent(options.next || "/admin/users")}`);
    assert.equal(start.status, 302);
    assert.equal(start.headers.get("referrer-policy"), "no-referrer");
    const authUrl = new URL(start.headers.get("location"));
    const state = authUrl.searchParams.get("state");
    const code = crypto.randomUUID();
    const subject = options.subject || `${provider}-${crypto.randomUUID()}`;
    profiles.set(code, { email: address, subject, verified: options.verified });
    const sessionCookie = cookie(start);
    const response = await get(`/auth/${provider}/callback?code=${code}&state=${options.invalidState ? "wrong-state" : state}${options.callbackType ? "&accountType=" + options.callbackType : ""}`, sessionCookie);
    return { response, cookie: cookie(response) || sessionCookie, oldCookie: sessionCookie, state, code, subject };
  }

  for (const provider of ["google", "kakao"]) for (const accountType of ["parent", "academy"]) {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const start = await get(`/auth/portal-app/${provider}?accountType=${accountType}&code_challenge=${challenge}`);
    assert.equal(start.status, 302);
    const authorization = new URL(start.headers.get("location"));
    const code = crypto.randomUUID(), subject = crypto.randomUUID();
    profiles.set(code, { email: email("native-role"), subject, verified: true });
    const result = await get(`/auth/${provider}/callback?code=${code}&state=${authorization.searchParams.get("state")}&accountType=admin`, cookie(start));
    const returned = new URL(result.headers.get("location"));
    assert.equal(returned.protocol, "matths:"); assert.equal(returned.hostname, "portal-auth");
    const ticket = returned.searchParams.get("ticket"); assert.match(ticket || "", /^[A-Za-z0-9_-]{43}$/);
    const native = await require("../services/nativePortalSocialService").exchangePortalProof(ticket, verifier);
    assert.equal(native.status, "registration_required"); assert.equal(native.accountType, accountType);
  }

  for (const type of ["academy", "parent"]) for (const page of ["login", "register"]) {
    const response = await get(`/${type}/${page}`); assert.equal(response.status, 200);
    const html = await response.text();
    for (const provider of ["google", "kakao"]) assert.match(html, new RegExp(`/auth/${provider}\\?accountType=${type}`));
  }
  const admin = await User.create({ name: "소셜 운영자", email: email("admin"), passwordHash: "unused", role: "admin" });
  const student = await User.create({ name: "소셜 학생", email: email("student"), passwordHash: "unused", role: "student" });
  const teacher = await User.create({ name: "소셜 교사", email: email("teacher"), passwordHash: "unused", role: "teacher" });
  await AcademyAccount.create({ teacherUserId: teacher._id, displayName: teacher.name, email: teacher.email, passwordHash: "unused" });
  const parent = await ParentAccount.create({ username: "소셜 학부모", usernameNormalized: crypto.randomUUID().slice(0, 30), email: email("parent"), passwordHash: "unused" });
  let adminCookie;
  for (const provider of ["google", "kakao"]) {
    for (const source of ["student", "academy", "parent"]) for (const [account, role, destination] of [[admin, "admin", "/admin"], [student, "student", "/main"], [teacher, "teacher", "/academy"], [parent, "parent", "/parent"]]) {
      const result = await oauth(provider, source, account.email, { subject: `${provider}-${account._id}`, next: role === "admin" ? "/main" : "/admin/users" });
      assert.equal(result.response.status, 302);
      assert.equal(result.response.headers.get("location"), destination);
      const data = await identity(result.cookie);
      assert.equal(role === "parent" ? data.parentId : data.userRole, role === "parent" ? String(parent._id) : role);
      assert.equal(data.accountType, role === "parent" ? null : role === "teacher" ? "academy" : role);
      if (role === "admin") adminCookie = result.cookie;
      if (["parent", "teacher"].includes(role)) assert.notEqual((await get("/__fixture/student", result.cookie)).status, 200);
      if (role !== "admin") assert.notEqual((await get("/admin/users", result.cookie)).status, 200);
    }
    const studentEmail = email("new-student");
    const studentSignup = await oauth(provider, "student", studentEmail);
    assert.equal(studentSignup.response.headers.get("location"), "/student/register");
    const studentRegistered = await post("/student/register", {
      realName: "소셜 신규 학생", name: `소셜학생${crypto.randomUUID().slice(0, 6)}`,
      email: studentEmail, birthDate: "1990-01-01", schoolGrade: "15", termsAccepted: "on",
      curriculumId: "ib-aa-hl",
    }, studentSignup.cookie);
    assert.equal(studentRegistered.status, 202, await studentRegistered.text());
    const newStudent = await User.findOne({ email: studentEmail });
    assert.equal(newStudent.curriculumId, "ib-aa-hl");
    assert.ok(newStudent.emailVerificationRequiredAt);
    assert.equal(newStudent.emailVerifiedAt, null);
    assert.equal((await identity(studentSignup.cookie)).userRole, null);
    assert.notEqual((await get("/__fixture/student", studentSignup.cookie)).status, 200);
    const pendingStudentLogin = await oauth(provider, "student", studentEmail, { subject: studentSignup.subject });
    assert.equal(pendingStudentLogin.response.headers.get("location"), "/verify-email");
    assert.match(await (await get("/verify-email", pendingStudentLogin.cookie)).text(), /이메일 인증이 필요합니다/);
    assert.equal((await identity(pendingStudentLogin.cookie)).userRole, null);
    await activateLatest();
    const verifiedStudentLogin = await oauth(provider, "student", studentEmail, { subject: studentSignup.subject });
    assert.equal(verifiedStudentLogin.response.headers.get("location"), "/main");
    assert.equal((await identity(verifiedStudentLogin.cookie)).userRole, "student");

    const address = email("new-parent");
    const signup = await oauth(provider, "parent", address, { callbackType: "academy" });
    assert.equal(signup.response.headers.get("location"), "/parent/register", "callback query must not change the state-bound signup role");
    const form = await get("/parent/register", signup.cookie); const html = await form.text();
    assert.match(html, /인증 완료/); assert.doesNotMatch(html, /name="password"/);
    const rejected = await post("/parent/register", { displayName: "소셜 학부모" }, signup.cookie); assert.equal(rejected.status, 400);
    const created = await post("/parent/register", { displayName: "소셜 학부모", email: "forged@qa.invalid", role: "admin", termsAccepted: "1" }, signup.cookie);
    assert.equal(created.status, 202, await created.text());
    const newParent = await ParentAccount.findOne({ email: address }); assert.ok(newParent); assert.equal(newParent.childUserId, null);
    assert.equal(await User.exists({ email: address }), null);
    assert.equal((await identity(signup.cookie)).parentId, null);
    assert.equal((await identity(signup.cookie)).pendingType, null);
    const pendingParentLogin = await oauth(provider, "parent", address, { subject: signup.subject });
    assert.equal(pendingParentLogin.response.headers.get("location"), "/verify-email");
    assert.equal((await identity(pendingParentLogin.cookie)).parentId, null);
    await activateLatest();
    const verifiedParentLogin = await oauth(provider, "parent", address, { subject: signup.subject });
    assert.equal(verifiedParentLogin.response.headers.get("location"), "/parent");
    assert.equal((await identity(verifiedParentLogin.cookie)).parentId, String(newParent._id));

    const academyEmail = email("new-academy");
    const academySignup = await oauth(provider, "academy", academyEmail);
    assert.equal(academySignup.response.headers.get("location"), "/academy/register");
    const academyForm = await get("/academy/register", academySignup.cookie); assert.doesNotMatch(await academyForm.text(), /name="password"/);
    const academyRegistered = await post("/academy/register", { displayName: "소셜 학원 담당자", academyName: "소셜 검증 학원", address: "서울시 강남구 테스트로 10", contactPhone: "02-1234-5678", termsAccepted: "1", authorityConfirmed: "1", role: "admin", registrationFlow: "new" }, academySignup.cookie);
    assert.equal(academyRegistered.status, 202, await academyRegistered.text());
    const newTeacher = await User.findOne({ email: academyEmail }); assert.equal(newTeacher.role, "teacher");
    const institution = await Academy.findOne({ createdByUserId: newTeacher._id }); assert.equal(institution.status, "PENDING");
    assert.equal((await identity(academySignup.cookie)).userRole, null);
    await activateLatest();
    const registered = (await oauth(provider, "academy", academyEmail, { subject: academySignup.subject })).response;
    assert.equal(registered.headers.get("location"), "/academy");
    assert.equal((await get("/academy", cookie(registered))).headers.get("location"), "/academy/setup");
    assert.equal((await get("/__fixture/student", cookie(registered))).status, 403);

    const invitedParentEmail = email("invited-social-parent");
    const childToken = crypto.randomBytes(32).toString("base64url");
    const child = await User.create({ name: "소셜 초대 자녀", email: email("invited-child"), role: "student", passwordHash: "unused" });
    const childInvite = await ParentInvite.create({ childUserId: child._id, parentEmail: invitedParentEmail, productCode: "PRO_MONTHLY", tokenHash: digest(childToken), expiresAt: new Date(Date.now() + 3600000) });
    const parentInviteSignup = await oauth(provider, "parent", invitedParentEmail, { invite: childToken });
    assert.equal(parentInviteSignup.response.headers.get("location"), `/parent/register?invite=${childToken}`);
    for (const overrides of [{ linkConsent: "" }, { relationship: "" }]) {
      assert.equal((await post("/parent/register", { displayName: "초대 소셜 학부모", termsAccepted: "1", inviteToken: childToken, relationship: "MOTHER", linkConsent: "1", ...overrides }, parentInviteSignup.cookie)).status, 400);
      assert.equal(await ParentAccount.exists({ email: invitedParentEmail }), null);
    }
    const linkedParentRegistration = await post("/parent/register", { displayName: "초대 소셜 학부모", termsAccepted: "1", inviteToken: childToken, relationship: "MOTHER", linkConsent: "1" }, parentInviteSignup.cookie);
    assert.equal(linkedParentRegistration.status, 202, await linkedParentRegistration.text());
    const linkedParent = await ParentAccount.findOne({ email: invitedParentEmail });
    const link = await ParentChildLink.findOne({ parentAccountId: linkedParent._id, childUserId: child._id });
    assert.equal(link.status, "ACTIVE"); assert.ok(link.linkConsentAt);
    assert.equal((await ParentInvite.findById(childInvite._id)).status, "ACCEPTED");
    assert.equal((await identity(parentInviteSignup.cookie)).parentId, null);
    await activateLatest();
    const linkedParentSignup = (await oauth(provider, "parent", invitedParentEmail, { subject: parentInviteSignup.subject })).response;
    assert.equal(linkedParentSignup.headers.get("location"), "/parent");
    const otherInviteToken = crypto.randomBytes(32).toString("base64url");
    const otherInviteChild = await User.create({ name: "다른 학부모 초대 자녀", email: email("other-invite-child"), role: "student", passwordHash: "unused" });
    await ParentInvite.create({ childUserId: otherInviteChild._id, parentEmail: email("other-invite-parent"), productCode: "PRO_MONTHLY", tokenHash: digest(otherInviteToken), expiresAt: new Date(Date.now() + 3600000) });
    const wrongParentInvite = await get(`/parent/invite/${otherInviteToken}`, cookie(linkedParentSignup));
    assert.equal(wrongParentInvite.status, 403);
    assert.match((await wrongParentInvite.text()), /현재 로그인된 계정은 이 이메일 링크의 대상 계정이 아니므로/);

    const contractEndsAt = new Date(Date.now() + 30 * 86400000);
    await User.updateOne({ _id: newTeacher._id }, { $set: { teacherAccessExpiresAt: contractEndsAt } });
    await Academy.updateOne({ _id: institution._id }, { $set: { contractStartsAt: new Date(), contractEndsAt } });
    await approveAcademyApplication({ adminUserId: admin._id, academyId: institution._id });
    const staffEmail = email("invited-social-staff");
    const staffInvite = await createAcademyStaffInvite({ teacherUserId: newTeacher._id, email: staffEmail });
    const wrongTeacherInvite = await get(`/academy/staff-invite/${staffInvite.token}`, cookie(registered));
    assert.equal(wrongTeacherInvite.status, 403);
    assert.match((await wrongTeacherInvite.text()), /현재 로그인된 계정은 이 이메일 링크의 대상 계정이 아니므로/);
    assert.equal((await get(`/academy/staff-invite/${staffInvite.token}`, cookie(linkedParentSignup))).status, 403);
    const staffSignup = await oauth(provider, "academy", staffEmail, { invite: staffInvite.token, staff: true });
    assert.equal(staffSignup.response.headers.get("location"), `/academy/register?invite=${staffInvite.token}&path=staff`);
    const staffRegistration = await post("/academy/register", { displayName: "소셜 초대 교사", termsAccepted: "1", registrationFlow: "staff", inviteToken: staffInvite.token, role: "OWNER", academyId: crypto.randomUUID() }, staffSignup.cookie);
    assert.equal(staffRegistration.status, 202, await staffRegistration.text());
    const staffUser = await User.findOne({ email: staffEmail }); assert.equal(staffUser.role, "teacher");
    const staff = await AcademyStaff.findOne({ userId: staffUser._id });
    assert.equal(String(staff.academyId), String(institution._id)); assert.equal(staff.role, "TEACHER"); assert.equal(staff.status, "PENDING");
    assert.equal((await identity(staffSignup.cookie)).userRole, null);
    await activateLatest();
    const staffRegistered = (await oauth(provider, "academy", staffEmail, { subject: staffSignup.subject })).response;
    assert.equal(staffRegistered.headers.get("location"), "/academy");
    assert.equal((await get("/academy", cookie(staffRegistered))).headers.get("location"), "/academy/setup");

    const denied = await oauth(provider, "parent", email("unverified"), { verified: false });
    assert.equal(denied.response.headers.get("location"), "/parent/login"); assert.equal((await identity(denied.cookie)).parentId, null);
    const invalid = await oauth(provider, "academy", email("invalid-state"), { invalidState: true });
    assert.equal(invalid.response.headers.get("location"), "/academy/login"); assert.equal((await identity(invalid.cookie)).pendingType, null);
    const replay = await get(`/auth/${provider}/callback?code=${academySignup.code}&state=${academySignup.state}`, academySignup.oldCookie);
    assert.notEqual((await identity(cookie(replay) || academySignup.oldCookie)).userRole, "admin");
    const conflicting = await oauth(provider, "student", student.email, { subject: `different-${provider}` });
    assert.equal(conflicting.response.headers.get("location"), "/student/login"); assert.equal((await identity(conflicting.cookie)).userRole, null);
    await AcademyAccount.updateOne({ teacherUserId: teacher._id }, { $set: { isActive: false } });
    const inactiveTeacher = await oauth(provider, "parent", teacher.email, { subject: `${provider}-${teacher._id}` });
    assert.equal(inactiveTeacher.response.headers.get("location"), "/parent/login"); assert.equal((await identity(inactiveTeacher.cookie)).userRole, null);
    await AcademyAccount.updateOne({ teacherUserId: teacher._id }, { $set: { isActive: true } });
    await ParentAccount.updateOne({ _id: parent._id }, { $set: { isActive: false } });
    const inactiveParent = await oauth(provider, "academy", parent.email, { subject: `${provider}-${parent._id}` });
    assert.equal(inactiveParent.response.headers.get("location"), "/academy/login"); assert.equal((await identity(inactiveParent.cookie)).parentId, null);
    await ParentAccount.updateOne({ _id: parent._id }, { $set: { isActive: true } });
    await User.updateOne({ _id: student._id }, { $set: { isActive: false, accountStatus: "suspended" } });
    const suspendedStudent = await oauth(provider, "academy", student.email, { subject: `${provider}-${student._id}` });
    assert.equal(suspendedStudent.response.headers.get("location"), "/academy/login"); assert.equal((await identity(suspendedStudent.cookie)).userRole, null);
    await User.updateOne({ _id: student._id }, { $set: { isActive: true, accountStatus: "active" } });
  }

  const questionConcepts = Array.from({ length: 21 }, (_, i) => ({ conceptId: `admin-concept-${i}`, conceptTitle: `운영자 분석 개념 ${String(i + 1).padStart(2, "0")}`, courseTitle: "공통수학", unitTitle: "개별 강약점" }));
  const examId = new mongoose.Types.ObjectId();
  const flaggedExamId = new mongoose.Types.ObjectId(), pendingExamId = new mongoose.Types.ObjectId();
  await PrivateMockExam.collection.insertMany([examId, flaggedExamId, pendingExamId].map((_id, i) => ({ _id, archiveItemId: new mongoose.Types.ObjectId(), weekKey: `admin-verify-${i}`, title: "운영자 개별 분석 검증", status: "open", isTest: false, releaseAt: new Date(Date.now() - (i + 1) * 86400000), questionCount: 21, questionConcepts })));
  await PrivateMockExamAttempt.collection.insertMany([
    { examId, userId: student._id, status: "submitted", score: 60, correctByQuestion: questionConcepts.map((_, i) => i >= 10), integrityStatus: "CLEAR" },
    { examId, userId: new mongoose.Types.ObjectId(), status: "submitted", score: 0, correctByQuestion: questionConcepts.map(() => false), integrityStatus: "CLEAR" },
    { examId: flaggedExamId, userId: student._id, status: "submitted", score: 100, correctByQuestion: questionConcepts.map(() => true), integrityStatus: "FLAGGED" },
    { examId: pendingExamId, userId: student._id, status: "submitted", score: 100, correctByQuestion: questionConcepts.map(() => true), integrityStatus: "CLEAR", submissionFinalization: { status: "pending" } },
  ]);
  const insight = await getWeeklyMockInsights({ studentUserIds: [student._id] });
  const metricAcademyId = new mongoose.Types.ObjectId();
  await AcademyStudentMembership.create({ academyId: metricAcademyId, studentUserId: student._id, status: "APPROVED", dataConsentAt: new Date(), approvedAt: new Date() });
  const academyInsight = (await getAcademyWeeklyMockInsights({ academyId: metricAcademyId })).overall;
  for (const key of ["participantCount", "submissionCount", "averageScore", "conceptCount", "examCount", "concepts", "hardestConcept"]) assert.deepEqual(insight[key], academyInsight[key], `Admin and academy ${key} must use identical metrics`);
  assert.equal(insight.participantCount, 1); assert.equal(insight.submissionCount, 1); assert.equal(insight.averageScore, 60); assert.equal(insight.conceptCount, 21);
  assert.equal(insight.concepts.find(c => c.conceptId === "admin-concept-20").difficulty, 0);
  assert.equal(insight.concepts.find(c => c.conceptId === "admin-concept-0").difficulty, 100);
  const userDetail = await get(`/admin/users/${student._id}`, adminCookie); assert.equal(userDetail.status, 200, await userDetail.clone().text());
  const userDetailHtml = await userDetail.text();
  assert.match(userDetailHtml, /주간 모의고사 개념 강·약점/); assert.match(userDetailHtml, /운영자 분석 개념 21/); assert.match(userDetailHtml, /60점/);
  assert.doesNotMatch(userDetailHtml, /상위 18개 개념/);
  console.log("Administrator per-user weekly mock verified: academy's canonical metrics, scoped student only, all 21 strong/weak concepts, flagged/pending exclusion, and real admin-only detail page.");

  for (const next of ["//evil.invalid", "/\\evil.invalid", "/academy/../admin", "/academy/%2e%2e/admin", "/academy/login", "/parent/register", "/student/login"]) {
    assert.equal(loginDestination({ kind: "user", user: teacher }, next), "/academy");
    assert.equal(loginDestination({ kind: "parent", parent }, next), "/parent");
  }
  console.log("Portal social login verified: Google/Kakao signup waits for email activation across student/academy/parent portals; existing login, approval, consent, replay, conflicts, and role destinations verified.");
  if (process.env.PORTAL_SOCIAL_PREVIEW === "1") {
    app.get("/__fixture/admin-preview", async (req, res, next) => {
      try { await require("../services/webLoginService").establishWebSession(req, { kind: "user", user: admin }); return res.redirect(`/admin/users/${student._id}`); } catch (error) { return next(error); }
    });
    console.log(JSON.stringify({ origin, academyLogin: origin + "/academy/login", parentLogin: origin + "/parent/login", academySignup: origin + "/academy/register", parentSignup: origin + "/parent/register" }));
    await new Promise(resolve => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); });
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (listener) await new Promise(resolve => listener.close(resolve));
  await mongoose.disconnect(); if (memory) await memory.stop();
});
