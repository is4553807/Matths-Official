"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const express = require("express");
const session = require("express-session");
const mongoose = require("mongoose");
const { User } = require("../models/matthsModel");
const { CURRICULUM_IDS, CURRICULUM_OPTIONS, DEFAULT_CURRICULUM_ID } = require("../constants/curricula");
const { validateCurriculumSelection } = require("../services/registrationCurriculumService");
const { migrateUserCurricula, parseArgs } = require("../scripts/migrateUserCurricula");
const { _testing, TERMS_VERSION, PRIVACY_VERSION } = require("../services/nativeSocialRegistrationService");
const auth = require("../middleware/authMiddleware");
const { sameOriginProtection } = require("../middleware/requestSecurity");

// No provider calls or email delivery in this isolated HTTP/DB contract.
require("../services/emailVerificationService").sendVerificationForAccount = async () => ({ sent: true });
const run = promisify(execFile);
const root = path.resolve(__dirname, "..");
const quiet = () => {};

function withoutCurriculum(row) {
  const { curriculumId, ...otherFields } = row;
  return otherFields;
}

async function verifyMigration(directory) {
  const collection = mongoose.connection.db.collection("curriculum_migration_fixture");
  const rows = [
    ...Array.from({ length: 501 }, (_, index) => ({
      name: `legacy-${index}`, role: index % 2 ? "student" : "admin",
      updatedAt: new Date("2026-01-01"), score: index,
    })),
    { name: "null", curriculumId: null },
    { name: "empty", curriculumId: "" },
    { name: "korean", curriculumId: "kr-2022" },
    { name: "international", curriculumId: "ib-aa-hl" },
    { name: "array-empty", curriculumId: [""] },
    { name: "array-null", curriculumId: [null] },
    { name: "unknown", curriculumId: "unrecognized" },
    { name: "object", curriculumId: { id: "kr-2022" } },
  ];
  await collection.insertMany(rows);
  const original = await collection.find({}).sort({ _id: 1 }).toArray();
  const backupPath = path.join(directory, "migration.json");
  const dryRun = await migrateUserCurricula({ collection, backupPath, log: quiet });
  assert.equal(dryRun.before.needsMigration, 503);
  assert.equal(dryRun.before.invalidCount, 4);
  assert.equal(dryRun.before.preserved["ib-aa-hl"], 1);
  assert.deepEqual(await collection.find({}).sort({ _id: 1 }).toArray(), original);
  await assert.rejects(fs.access(backupPath), { code: "ENOENT" });

  // A selection saved between preflight and the write must win over backfill.
  const concurrentId = rows[0]._id;
  let firstBatch = true;
  const concurrentCollection = {
    dbName: collection.dbName,
    collectionName: collection.collectionName,
    find: (...args) => collection.find(...args),
    bulkWrite: async (...args) => {
      if (firstBatch) {
        firstBatch = false;
        await collection.updateOne({ _id: concurrentId }, { $set: { curriculumId: "ib-ai-hl" } });
      }
      return collection.bulkWrite(...args);
    },
  };
  const applied = await migrateUserCurricula({
    collection: concurrentCollection, apply: true, backupPath, log: quiet,
  });
  assert.equal(applied.modifiedCount, 502);
  assert.equal(applied.skippedCount, 1);
  assert.equal(applied.after.needsMigration, 0);
  assert.equal(applied.after.invalidCount, 4);
  const after = await collection.find({}).sort({ _id: 1 }).toArray();
  assert.deepEqual(after.map(withoutCurriculum), original.map(withoutCurriculum));
  for (const row of after) {
    const old = original.find((item) => item._id.equals(row._id));
    if (row._id.equals(concurrentId)) assert.equal(row.curriculumId, "ib-ai-hl");
    else if (!Object.hasOwn(old, "curriculumId") || old.curriculumId === null || old.curriculumId === "") {
      assert.equal(row.curriculumId, DEFAULT_CURRICULUM_ID);
    } else assert.deepEqual(row.curriculumId, old.curriculumId);
  }
  const backup = JSON.parse(await fs.readFile(backupPath, "utf8"));
  assert.equal(backup.migrationId, "user-curricula-v1");
  assert.equal(backup.database, mongoose.connection.name);
  assert.equal(backup.users.length, 503);
  assert.ok(backup.users.some((row) => row.previous.present === false));
  assert.ok(backup.users.some((row) => row.previous.value === null));
  assert.ok(backup.users.some((row) => row.previous.value === ""));
  assert.equal((await fs.stat(backupPath)).mode & 0o777, 0o600);
  const rerun = await migrateUserCurricula({ collection, apply: true, backupPath, log: quiet });
  assert.equal(rerun.modifiedCount, 0);
  assert.equal(rerun.backupPath, null);
  assert.deepEqual(await collection.find({}).sort({ _id: 1 }).toArray(), after);

  const blocked = mongoose.connection.db.collection("curriculum_backup_failure_fixture");
  await blocked.insertOne({ name: "backup-must-succeed-first" });
  await assert.rejects(migrateUserCurricula({
    collection: blocked, apply: true, backupPath, log: quiet,
  }), { code: "EEXIST" });
  assert.equal(Object.hasOwn(await blocked.findOne({}), "curriculumId"), false);
  console.log("Curriculum migration: dry-run, 500-row batches, backups, concurrent selection, preservation, and idempotency passed.");
}

async function verifyCli(directory) {
  const inserted = await User.collection.insertOne({
    name: "마이그레이션 기존 회원", email: "curriculum-cli@qa.invalid", passwordHash: "unused",
    role: "student", accountStatus: "active", updatedAt: new Date("2026-01-01"),
  });
  const before = await User.collection.find({}).sort({ _id: 1 }).toArray();
  const cli = path.join(root, "scripts", "migrateUserCurricula.js");
  const execute = (args) => run(process.execPath, [cli, ...args], { cwd: root, env: process.env });
  const preview = await execute([]);
  assert.match(preview.stdout, /"mode":"dry-run"/);
  assert.deepEqual(await User.collection.find({}).sort({ _id: 1 }).toArray(), before);
  const backupPath = path.join(directory, "cli.json");
  const applied = await execute(["--apply", `--backup=${backupPath}`]);
  assert.match(applied.stdout, /"modifiedCount":1/);
  assert.equal((await User.collection.findOne({ _id: inserted.insertedId })).curriculumId, "kr-2022");
  const repeated = await execute(["--apply", `--backup=${backupPath}`]);
  assert.match(repeated.stdout, /"modifiedCount":0/);
  await assert.rejects(execute(["--unknown"]), { code: 1 });
  assert.equal(parseArgs([]).apply, false);
  assert.throws(() => parseArgs(["--apply", "--dry-run"]));
  console.log("Curriculum migration CLI: default read-only, explicit apply, repeat apply, and invalid options passed.");
}

async function verifyHttp() {
  const app = express();
  app.set("trust proxy", 1);
  app.set("view engine", "ejs");
  app.set("views", path.join(root, "views"));
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());
  app.use(session({ secret: "curriculum-isolated-fixture", resave: false, saveUninitialized: false }));
  app.use(sameOriginProtection);
  app.use((req, res, next) => {
    res.locals.user = req.session.user || null;
    res.locals.assetVersion = "curriculum-test";
    next();
  });
  app.get("/__fixture/session", auth.isLoggedIn, (req, res) => res.json(req.session.user));
  app.use("/api/v1", require("../routes/api-routes"));
  app.use("/", require("../routes/matths-routes"));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ message: error.message }));
  const listener = await new Promise((resolve) => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
  });
  const origin = `http://127.0.0.1:${listener.address().port}`;
  let requestNumber = 0;
  const request = (url, options = {}) => fetch(`${origin}${url}`, {
    redirect: "manual", ...options,
    headers: { origin, "x-forwarded-for": `192.0.2.${++requestNumber}`, ...options.headers },
  });
  const jsonPost = (url, body, headers = {}) => request(url, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const formPost = (body) => request("/student/register", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body instanceof URLSearchParams ? body : new URLSearchParams(body),
  });
  let accountNumber = 0;
  const account = (overrides = {}) => ({
    realName: "커리큘럼 가입 학생", name: `커리큘럼학생${++accountNumber}`,
    email: `curriculum-${accountNumber}@qa.invalid`,
    birthDate: "1990-01-01", schoolGrade: 15,
    password: "Curriculum123!", passwordConfirm: "Curriculum123!",
    termsAccepted: true, ...overrides,
  });
  try {
    const page = await request("/student/register");
    assert.equal(page.status, 200);
    const html = await page.text();
    const select = html.match(/<select\s[^>]*name="curriculumId"[^>]*>[\s\S]*?<\/select>/)?.[0];
    assert.ok(select);
    assert.match(select, /required/);
    assert.doesNotMatch(select, /multiple/);
    assert.match(select, /value="" selected/);
    const choices = await (await request("/api/v1/auth/curricula")).json();
    assert.equal(choices.selectionMode, "single");
    assert.deepEqual(choices.curricula, CURRICULUM_OPTIONS);

    for (const curriculumId of CURRICULUM_IDS) {
      assert.ok(select.includes(`value="${curriculumId}"`));
      const body = account({ curriculumId });
      const web = await formPost(body);
      assert.equal(web.status, 202, await web.text());
      assert.equal((await User.findOne({ email: body.email }).lean()).curriculumId, curriculumId);

      const nativeBody = account({ curriculumId });
      const native = await jsonPost("/api/v1/auth/register", nativeBody);
      assert.equal(native.status, 202, await native.clone().text());
      const payload = await native.json();
      assert.equal(payload.curriculumId, curriculumId);
      assert.equal(payload.accessToken, undefined, "selection must not bypass email verification");
      const stored = await User.findOne({ email: nativeBody.email }).lean();
      assert.equal(stored.curriculumId, curriculumId);
      const model = new User({ ...nativeBody, passwordHash: "unused" });
      await model.validate();
    }

    for (const curriculumId of [undefined, "", "invalid", ["kr-2022"], { id: "kr-2022" }, null]) {
      const body = account({ curriculumId });
      const web = await jsonPost("/student/register", body);
      assert.equal(web.status, 400, await web.clone().text());
      assert.equal(await User.exists({ email: body.email }), null);
      if (curriculumId !== undefined) {
        const native = await jsonPost("/api/v1/auth/register", body);
        assert.equal(native.status, 400);
        assert.equal((await native.json()).code, "INVALID_CURRICULUM");
        await assert.rejects(new User({ ...body, passwordHash: "unused" }).validate(),
          (error) => Boolean(error.errors?.curriculumId));
      }
    }
    const duplicated = new URLSearchParams(account());
    duplicated.append("curriculumId", "kr-2022");
    duplicated.append("curriculumId", "ib-aa-hl");
    assert.equal((await formPost(duplicated)).status, 400);

    const invalidPassword = await formPost(account({ curriculumId: "ib-aa-sl", passwordConfirm: "wrong" }));
    assert.equal(invalidPassword.status, 400);
    assert.match(await invalidPassword.text(), /value="ib-aa-sl"\s+selected/);

    const overseasBody = account({
      curriculumId: "ib-ai-hl", schoolGrade: 10, birthDate: "2008-05-17",
      schoolRegion: "해외", schoolCode: "OVERSEAS_HIGH_SCHOOL", overseasSchoolName: "Singapore Test School",
    });
    const overseas = await formPost(overseasBody);
    assert.equal(overseas.status, 202, await overseas.text());
    assert.equal((await User.findOne({ email: overseasBody.email }).lean()).school.isOverseas, true);

    const legacyBody = account();
    const legacy = await jsonPost("/api/v1/auth/register", legacyBody, { "X-Matths-Client-Version": "1" });
    assert.equal(legacy.status, 403);
    assert.equal((await legacy.json()).curriculumId, "kr-2022");
    const legacyUser = await User.findOne({ email: legacyBody.email }).lean();
    assert.equal(legacyUser.curriculumId, "kr-2022");
    // An actual pre-migration BSON document must still be able to sign in.
    await User.collection.updateOne({ _id: legacyUser._id }, {
      $unset: { curriculumId: "" }, $set: { emailVerifiedAt: new Date() },
    });
    const oldAccountLogin = await jsonPost("/api/v1/auth/login", {
      email: legacyBody.email, password: "Curriculum123!",
    });
    assert.equal(oldAccountLogin.status, 200, await oldAccountLogin.clone().text());
    assert.equal((await oldAccountLogin.json()).user.curriculumId, "kr-2022");
    await User.collection.updateOne({ _id: legacyUser._id }, { $set: { curriculumId: "kr-2022" } });

    const selected = await User.findOne({ curriculumId: "ib-aa-hl" }).lean();
    await User.updateOne({ _id: selected._id }, { $set: { emailVerifiedAt: new Date() } });
    const login = await jsonPost("/api/v1/auth/login", { email: selected.email, password: "Curriculum123!" });
    assert.equal(login.status, 200, await login.clone().text());
    const loggedIn = await login.json();
    assert.equal(loggedIn.user.curriculumId, "ib-aa-hl");
    const me = await request("/api/v1/me", { headers: { authorization: `Bearer ${loggedIn.accessToken}` } });
    assert.equal(me.status, 200, await me.clone().text());
    assert.equal((await me.json()).user.curriculumId, "ib-aa-hl");
    const webLogin = await request("/student/login", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: selected.email, password: "Curriculum123!" }),
    });
    const cookie = webLogin.headers.get("set-cookie")?.match(/connect\.sid=[^;]+/)?.[0];
    assert.ok(cookie, await webLogin.text());
    const sessionResponse = await request("/__fixture/session", { headers: { cookie } });
    assert.equal(sessionResponse.status, 200, await sessionResponse.clone().text());
    assert.equal((await sessionResponse.json()).curriculumId, "ib-aa-hl");
    assert.equal((await User.findById(selected._id).lean()).curriculumId, "ib-aa-hl");
    console.log("Curriculum HTTP: seven selections, web/API persistence, invalid/multiple input, overseas school, legacy app, login/me/session, and form redisplay passed.");
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
}

async function main() {
  assert.match(String(process.env.DB), /\/matths_audit_zero_assumption_20260815(?:\?|$)/);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "matths-curricula-"));
  try {
    await mongoose.connect(process.env.DB);
    await User.init();
    assert.equal(validateCurriculumSelection(undefined).valid, false);
    assert.equal(validateCurriculumSelection(undefined, { allowLegacyDefault: true }).curriculumId, "kr-2022");
    assert.equal(validateCurriculumSelection(["kr-2022"], { allowLegacyDefault: true }).valid, false);
    const legacyProfile = {
      realName: "레거시학생", name: "레거시닉네임", birthDate: "1990-01-01", schoolGrade: 15,
      termsAccepted: true, privacyAccepted: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION,
    };
    const legacyFingerprint = _testing.normalizeRegistrationProfile(legacyProfile).fingerprint;
    assert.equal(_testing.normalizeRegistrationProfile({ ...legacyProfile, curriculumId: "kr-2022" }).fingerprint, legacyFingerprint);
    assert.notEqual(_testing.normalizeRegistrationProfile({ ...legacyProfile, curriculumId: "ib-aa-hl" }).fingerprint, legacyFingerprint);
    await verifyHttp();
    await verifyMigration(directory);
    await verifyCli(directory);
  } finally {
    await mongoose.disconnect();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
