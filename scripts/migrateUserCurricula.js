"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const mongoose = require("mongoose");
const { CURRICULUM_IDS, DEFAULT_CURRICULUM_ID } = require("../constants/curricula");

const MIGRATION_ID = "user-curricula-v1";
const BATCH_SIZE = 500;

function parseArgs(args) {
  let apply = false;
  let dryRun = false;
  let backupPath;
  for (const arg of args) {
    if (arg === "--apply" && !apply) apply = true;
    else if (arg === "--dry-run" && !dryRun) dryRun = true;
    else if (arg.startsWith("--backup=") && !backupPath && arg.slice(9).trim()) {
      backupPath = path.resolve(arg.slice(9));
    } else throw new Error(`지원하지 않는 옵션: ${arg}`);
  }
  if (apply && dryRun) throw new Error("--apply와 --dry-run은 함께 사용할 수 없습니다.");
  return { apply, backupPath };
}

async function inspectUserCurricula(collection) {
  const targets = [];
  const summary = {
    totalUsers: 0,
    needsMigration: 0,
    missing: 0,
    nullValues: 0,
    emptyValues: 0,
    preserved: Object.fromEntries(CURRICULUM_IDS.map((id) => [id, 0])),
    invalidCount: 0,
    invalidSampleIds: [],
  };
  // Raw BSON values are required: Mongoose defaults would hide missing fields.
  for await (const row of collection.find({}, {
    projection: { _id: 1, curriculumId: 1 },
  }).sort({ _id: 1 })) {
    summary.totalUsers += 1;
    const present = Object.hasOwn(row, "curriculumId");
    if (!present || row.curriculumId === null || row.curriculumId === "") {
      summary.needsMigration += 1;
      if (!present) summary.missing += 1;
      else if (row.curriculumId === null) summary.nullValues += 1;
      else summary.emptyValues += 1;
      targets.push({
        _id: row._id,
        previous: { present, ...(present ? { value: row.curriculumId } : {}) },
      });
    } else if (typeof row.curriculumId === "string" && CURRICULUM_IDS.includes(row.curriculumId)) {
      summary.preserved[row.curriculumId] += 1;
    } else {
      // Unknown IDs, arrays, and objects require review; never overwrite them.
      summary.invalidCount += 1;
      if (summary.invalidSampleIds.length < 10) summary.invalidSampleIds.push(String(row._id));
    }
  }
  return { targets, summary };
}

async function writeBackup(collection, targets, backupPath) {
  await fs.mkdir(path.dirname(backupPath), { recursive: true, mode: 0o700 });
  const handle = await fs.open(backupPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({
      migrationId: MIGRATION_ID,
      createdAt: new Date().toISOString(),
      database: collection.conn?.name || collection.dbName,
      collection: collection.collectionName,
      defaultCurriculumId: DEFAULT_CURRICULUM_ID,
      users: targets.map((row) => ({ id: String(row._id), previous: row.previous })),
    }, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function unchangedSourceFilter(row) {
  // $type inside $expr compares the field itself, including distinguishing an
  // array containing null/empty from a scalar null/empty value.
  const sourceType = !row.previous.present ? "missing"
    : row.previous.value === null ? "null" : "string";
  return {
    _id: row._id,
    $expr: {
      $and: [
        { $eq: [{ $type: "$curriculumId" }, sourceType] },
        ...(sourceType === "string" ? [{ $eq: ["$curriculumId", ""] }] : []),
      ],
    },
  };
}

async function migrateUserCurricula({ collection, apply = false, backupPath, log = console.log }) {
  const before = await inspectUserCurricula(collection);
  log(JSON.stringify({ phase: "preflight", mode: apply ? "apply" : "dry-run", ...before.summary }));
  if (!apply) return { mode: "dry-run", before: before.summary, modifiedCount: 0 };

  let savedBackupPath = null;
  let matchedCount = 0;
  let modifiedCount = 0;
  if (before.targets.length) {
    savedBackupPath = path.resolve(backupPath || path.join(
      __dirname, "..", "backups", `user-curricula-${new Date().toISOString().replace(/[:.]/g, "-")}.json`
    ));
    // A durable, exclusive backup is completed before the first database write.
    await writeBackup(collection, before.targets, savedBackupPath);
    log(JSON.stringify({ phase: "backup", path: savedBackupPath, users: before.targets.length }));
    for (let offset = 0; offset < before.targets.length; offset += BATCH_SIZE) {
      const result = await collection.bulkWrite(before.targets.slice(offset, offset + BATCH_SIZE).map((row) => ({
        updateOne: {
          filter: unchangedSourceFilter(row),
          update: { $set: { curriculumId: DEFAULT_CURRICULUM_ID } },
        },
      })), { ordered: false });
      matchedCount += result.matchedCount;
      modifiedCount += result.modifiedCount;
    }
  }

  const after = await inspectUserCurricula(collection);
  const result = {
    mode: "apply",
    before: before.summary,
    after: after.summary,
    backupPath: savedBackupPath,
    matchedCount,
    modifiedCount,
    skippedCount: before.targets.length - matchedCount,
  };
  log(JSON.stringify({ phase: "verified", ...result }));
  if (after.summary.needsMigration) {
    throw new Error("미설정 계정이 남아 있습니다. 동시 가입·변경을 확인하고 다시 실행해주세요.");
  }
  return result;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  require("dotenv").config({ path: path.join(__dirname, "..", "config.env"), quiet: true });
  if (!process.env.DB) throw new Error("DB 환경변수 또는 config.env의 DB 연결 정보가 필요합니다.");
  await mongoose.connect(process.env.DB, { autoCreate: false, autoIndex: false });
  try {
    const { User } = require("../models/matthsModel");
    await migrateUserCurricula({ collection: User.collection, ...options });
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) main().catch((error) => {
  console.error(`회원 커리큘럼 마이그레이션 중단: ${error.message}`);
  process.exitCode = 1;
});

module.exports = { inspectUserCurricula, migrateUserCurricula, parseArgs };
