const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mongoose = require("mongoose");
const models = require("../models/exchangeModel");
const { ArchiveItem, PrivateMockExam, PrivateMockExamAttempt, User } = require("../models/matthsModel");
const { WebSession } = require("../models/sessionModel");
const { serviceHostRedirectLocation } = require("../middleware/serviceHostRouting");
const { saveSchedule, saveMinimum, syncWeeklyMarkets, seoulInput } = require("../services/exchangeMarketService");
const { terminalState, runExchangeTick } = require("../services/exchangeService");
const { placeOrder, cancelOrder, registerResult, voidMarket, processMarket, maintainMarketMaker } = require("../services/exchangeTradingService");
const { ExchangeMarket, ExchangeWallet, ExchangeTrade, ExchangeTick, ExchangeOrder, ExchangeAccount } = models;

const time = (value) => new Date(value);
const weekOpen = new Date();
weekOpen.setUTCDate(weekOpen.getUTCDate() + 7 - weekOpen.getUTCDay());
weekOpen.setUTCHours(6, 0, 0, 0);
const weekClose = new Date(+weekOpen + 141 * 60 * 60 * 1000);
const midweek = new Date(+weekOpen + 70 * 60 * 60 * 1000);
const points = [...Array(3).fill(2), ...Array(14).fill(3), ...Array(13).fill(4)];
const objectId = () => new mongoose.Types.ObjectId();

function order(market, userId, direction, price, quantity, at, options = {}) {
  return placeOrder({ marketId: market._id, userId, clock: () => at,
    input: { commandId: randomUUID(), action: "open", direction, price, quantity, ...options } });
}

async function testHttp() {
  process.env.SESSION_COOKIE_DOMAIN = "";
  const { server } = require("../server");
  const signature = require("cookie-signature");
  const http = await new Promise((resolve) => {
    const listener = server.listen(0, "127.0.0.1", () => resolve(listener));
  });
  const origin = `http://127.0.0.1:${http.address().port}`;
  const nextYear = new Date().getUTCFullYear() + 1;
  process.env.APP_BASE_URL = origin;
  process.env.PUBLIC_BASE_URL = origin;

  async function signedIn(role) {
    const user = await User.create({ name: `exchange-${role}`, role, email: `${role}@exchange.fixture.invalid`, passwordHash: "test" });
    const sid = randomUUID();
    await WebSession.create({ sid, expiresAt: new Date(Date.now() + 60_000), session: {
      cookie: { path: "/", httpOnly: true }, user: { id: String(user._id), role, tokenVersion: 0 },
    } });
    return `connect.sid=${encodeURIComponent("s:" + signature.sign(sid, process.env.SECRET))}`;
  }

  try {
    const student = await signedIn("student");
    const admin = await signedIn("admin");
    const response = await fetch(`${origin}/exchange`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /이번 주 시장이 아직 열리지 않았습니다/);
    assert.match(html, /value="long" disabled/);
    assert.doesNotMatch(html, /dashboard-sidebar/);
    const unauthenticated = await fetch(`${origin}/api/exchange/markets/${objectId()}/orders`, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: "{}",
    });
    assert.equal(unauthenticated.status, 401);
    assert.equal((await fetch(`${origin}/admin/exchange`, { headers: { Cookie: student } })).status, 403);

    const adminResponse = await fetch(`${origin}/admin/exchange?year=${nextYear}&grade=3`, { headers: { Cookie: admin } });
    assert.equal(adminResponse.status, 200);
    const adminHtml = await adminResponse.text();
    assert.match(adminHtml, /등록된 정규 시험이 없습니다/);
    assert.match(adminHtml, />10모<\/strong>[\s\S]+>수능<\/strong>/);
    assert.match(adminHtml, /name="minimumAttempts" value="0"/);

    const registered = await fetch(`${origin}/admin/exchange/schedules`, {
      method: "POST", redirect: "manual", headers: { Cookie: admin, Origin: origin },
      body: new URLSearchParams({ year: nextYear, grade: "3", round: "csat",
        examDate: `${nextYear}-11-18`, closeAt: `${nextYear}-11-21T12:00` }),
    });
    assert.equal(registered.status, 303);
    const csat = await ExchangeMarket.findOne({ key: `${nextYear}:3:csat` });
    assert.equal(seoulInput(csat.opensAt), `${nextYear}-11-18T16:00`);
    const blocked = await fetch(`${origin}/api/exchange/markets/${csat._id}/orders`, {
      method: "POST", headers: { Cookie: student, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "open", direction: "long", price: 650, quantity: 1, commandId: randomUUID() }),
    });
    assert.equal(blocked.status, 409);
    await ExchangeMarket.deleteOne({ _id: csat._id });
  } finally {
    await new Promise((resolve) => http.close(resolve));
  }
}

async function main() {
  assert.match(process.env.DB || "", /^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+\/matths_audit_/);
  await mongoose.connect(process.env.DB);
  try {
    await Promise.all([...Object.values(models), User, WebSession, ArchiveItem, PrivateMockExam, PrivateMockExamAttempt].map((model) => model.init()));
    assert.equal(serviceHostRedirectLocation({ hostname: "app.matths.kr", originalUrl: "/exchange",
      environment: { NODE_ENV: "production", EXCHANGE_BASE_URL: "https://exchange.matths.kr" } }), "https://exchange.matths.kr/");
    await runExchangeTick(midweek);
    assert.equal(await ExchangeMarket.countDocuments(), 0, "No weekly upload must create zero markets");
    assert.equal((await terminalState({ now: midweek })).market, null);
    await testHttp();

    const admin = objectId();
    const exam = await PrivateMockExam.create({
      title: "Exchange 주간 검증", weekKey: seoulInput(weekOpen).slice(0, 10), formCode: "WEEKLY", attemptNumber: 1, status: "open",
      releaseAt: weekOpen, closeAt: weekClose, aggregationStartsAt: weekClose, rankingPublishesAt: weekClose,
      archiveAt: weekClose, reviewPublishesAt: weekClose, questionCount: points.length, points, answerKey: points.map(() => "1"),
      archiveItemId: objectId(), createdBy: admin,
    });
    await syncWeeklyMarkets(midweek);
    assert.equal(await ExchangeMarket.countDocuments(), 0, "Missing uploaded asset must not open a market");

    await ArchiveItem.create({ _id: exam.archiveItemId, title: "테스트 문제지", storedName: "exchange-test.pdf", originalName: "fixture.pdf",
      mimeType: "application/pdf", sizeBytes: 100, uploadedBy: admin, storageProvider: "R2", r2ObjectKey: "audit/fixture.pdf", isPublished: false });
    await saveMinimum({ value: 1, actorId: admin });
    await syncWeeklyMarkets(midweek);
    let weekly = await ExchangeMarket.findOne({ examId: exam._id });
    assert.equal((await terminalState({ marketId: String(weekly._id), now: midweek })).market.status, "waiting");
    await assert.rejects(order(weekly, admin, "long", 650, 1, midweek), { status: 409 });

    await saveMinimum({ marketId: weekly._id, value: 0, actorId: admin });
    await syncWeeklyMarkets(midweek);
    weekly = await ExchangeMarket.findById(weekly._id);
    assert.equal((await terminalState({ marketId: String(weekly._id), now: midweek })).market.status, "open");
    await assert.rejects(order(weekly, admin, "long", 650, 1, midweek), { status: 403 });

    const students = await User.create(Array.from({ length: 10 }, (_, index) => ({
      name: `exchange-student-${index}`, email: `student-${index}@exchange.fixture.invalid`,
      role: "student", passwordHash: "test",
    })));
    const [buyer, seller, nextBuyer] = students.map((student) => student._id);
    const cohort = [buyer, seller, nextBuyer, students[3]._id, students[4]._id];
    await PrivateMockExamAttempt.create(cohort.map((userId, index) => ({
      userId, examId: exam._id, weekKey: exam.weekKey, formCode: "WEEKLY", attemptNumber: 1,
      status: "submitted", submittedAt: new Date(+midweek - 1000), score: [70, 60, 80, 70, 70][index],
      exchangeMmrGrade: index + 1, submissionFinalization: { status: "completed" },
    })));
    const excludedStudent = await User.create({ name: "excluded-student", email: "excluded@exchange.fixture.invalid",
      role: "student", passwordHash: "test", isTestAccount: true });
    await PrivateMockExamAttempt.create([
      { userId: excludedStudent._id },
      { userId: students[9]._id, demoBatchKey: "isolated-fixture" },
    ].map((row) => ({
      ...row, examId: exam._id, weekKey: exam.weekKey, formCode: "WEEKLY", attemptNumber: 1,
      status: "submitted", submittedAt: new Date(+midweek - 1000), score: 0,
    })));
    await assert.rejects(order(weekly, excludedStudent._id, "short", 640, 1, midweek), { status: 403 });
    await assert.rejects(order(weekly, students[9]._id, "short", 640, 1, midweek), { status: 403 });
    await ArchiveItem.updateOne({ _id: exam.archiveItemId }, { $set: { deletedAt: midweek } });
    assert.equal((await terminalState({ now: midweek })).market, null);
    await assert.rejects(order(weekly, buyer, "long", 650, 1, midweek), { status: 409 });
    await ArchiveItem.updateOne({ _id: exam.archiveItemId }, { $set: { deletedAt: null } });
    await runExchangeTick(midweek, false);
    assert.equal(await ExchangeTick.countDocuments(), 1);
    const beforePublication = await terminalState({ marketId: String(weekly._id), now: midweek });
    assert.deepEqual(beforePublication.ticks, []);
    assert.equal(beforePublication.market.internalMpi, undefined);
    assert.equal((await ExchangeMarket.findById(weekly._id)).internalMpi, 700);
    const publicAt = new Date(+midweek + 30 * 60 * 1000);
    const published = await terminalState({ marketId: String(weekly._id), now: publicAt });
    assert.equal(published.ticks[0].mpi, 700);
    assert.equal(published.ticks[0].populationCount, 5);
    assert.equal(published.ticks[0].contributions, undefined);

    const sell = await order(weekly, seller, "short", 640, 2, midweek);
    const commandId = randomUUID();
    const buy = await order(weekly, buyer, "long", 650, 1, midweek, { commandId });
    const replay = await order(weekly, buyer, "long", 650, 1, midweek, { commandId });
    assert.equal(String(replay._id), String(buy._id));
    assert.equal(buy.status, "filled");
    assert.equal(await ExchangeTrade.countDocuments(), 1);
    assert.equal((await ExchangeMarket.findById(weekly._id)).lastPrice, 640);
    await cancelOrder({ orderId: sell._id, userId: seller, clock: () => midweek });
    await order(weekly, nextBuyer, "long", 680, 1, midweek);
    await order(weekly, buyer, "long", 680, 1, midweek, { action: "close" });
    const view = await terminalState({ marketId: String(weekly._id), userId: buyer, now: midweek });
    assert.deepEqual(view.candles.map((row) => [row.open, row.high, row.low, row.close, row.volume]), [[640, 680, 640, 680, 2]]);
    assert.equal(view.own.positions[0].realized, 40);
    await assert.rejects(order(weekly, nextBuyer, "long", 650, 1, weekClose), { status: 409 });

    await maintainMarketMaker(weekly._id, () => new Date(+publicAt - 1));
    assert.equal(await ExchangeOrder.countDocuments({ liquidityProvider: "matths" }), 0);
    await runExchangeTick(publicAt);
    const makerView = await terminalState({ marketId: String(weekly._id), now: publicAt });
    assert.deepEqual(makerView.reference, { price: 700, source: "operator" });
    assert.equal(makerView.market.volume, 2);
    assert.equal(makerView.asks[0].operatorQuantity, 1);
    const mmFill = await order(weekly, students[3]._id, "long", makerView.asks[0].price, 1, publicAt);
    assert.equal(mmFill.status, "filled");
    await maintainMarketMaker(weekly._id, () => publicAt);
    assert.equal(await ExchangeOrder.countDocuments({ liquidityProvider: "matths", status: "working", action: "open" }), 0);
    assert.equal(await ExchangeTrade.countDocuments({ liquidityProvider: "matths" }), 1);
    const oneSided = await terminalState({ marketId: String(weekly._id), now: publicAt });
    assert.equal(oneSided.reference.price, null);
    assert.equal(oneSided.references.at(-1).price, null);
    assert.equal(oneSided.bids[0].operatorQuantity, 1);
    const expiredAt = new Date(+publicAt + 21_000);
    const expiredView = await terminalState({ marketId: String(weekly._id), now: expiredAt });
    assert.equal(expiredView.bids.length, 0);
    const afterExpiry = await order(weekly, students[4]._id, "short", oneSided.bids[0].price, 1, expiredAt);
    assert.equal(afterExpiry.status, "working");
    await cancelOrder({ orderId: afterExpiry._id, userId: students[4]._id, clock: () => expiredAt });

    await PrivateMockExamAttempt.updateOne({ examId: exam._id, userId: students[4]._id }, { $set: { score: 75 } });
    await runExchangeTick(new Date(+publicAt + 60_000), false);
    assert.equal(await ExchangeTick.countDocuments(), 1);
    await PrivateMockExamAttempt.updateOne({ examId: exam._id, userId: students[4]._id }, { $set: { score: 70 } });
    const nextSnapshotAt = new Date(+publicAt + 120_000);
    await PrivateMockExamAttempt.updateMany({ examId: exam._id, userId: { $in: cohort } }, { $inc: { score: 1 } });
    await runExchangeTick(nextSnapshotAt, false);
    const nextPublicAt = new Date(+nextSnapshotAt + 30 * 60_000);
    await maintainMarketMaker(weekly._id, () => new Date(+nextPublicAt - 1));
    assert.equal(await ExchangeOrder.countDocuments({ liquidityProvider: "matths", status: "working", action: "open" }), 0);
    await maintainMarketMaker(weekly._id, () => nextPublicAt);
    assert.equal(await ExchangeOrder.countDocuments({ liquidityProvider: "matths", status: "working", action: "open" }), 1);
    const staleAt = new Date(+nextSnapshotAt + 60 * 60_000);
    await maintainMarketMaker(weekly._id, () => staleAt);
    assert.equal(await ExchangeOrder.countDocuments({ liquidityProvider: "matths", status: "working", action: "open" }), 0);
    assert.equal(await ExchangeOrder.countDocuments({ liquidityProvider: "matths", status: "working", action: "close" }), 1);
    await PrivateMockExamAttempt.updateMany({ examId: exam._id, userId: { $in: cohort } }, { $inc: { score: -1 } });

    const lateAttempt = await PrivateMockExamAttempt.create({
      examId: exam._id, userId: students[5]._id, weekKey: exam.weekKey, formCode: "WEEKLY", attemptNumber: 1,
      status: "submitted", submittedAt: new Date(+weekClose - 60_000),
      score: 100, integrityStatus: "PENDING_INTEGRITY_REVIEW", submissionFinalization: { status: "pending" },
    });
    await PrivateMockExam.updateOne({ _id: exam._id }, { $set: { status: "locked", settlementCompletedAt: weekClose } });
    await processMarket(await ExchangeMarket.findById(weekly._id), weekClose);
    assert.equal((await ExchangeMarket.findById(weekly._id)).phase, "scheduled");
    await PrivateMockExamAttempt.updateOne({ _id: lateAttempt._id }, { $set: { "submissionFinalization.status": "completed" } });
    await processMarket(await ExchangeMarket.findById(weekly._id), new Date(+weekClose + 30_000));
    assert.equal((await ExchangeMarket.findById(weekly._id)).phase, "scheduled");
    await PrivateMockExamAttempt.updateOne({ _id: lateAttempt._id }, { $set: { integrityStatus: "CLEAR" } });
    await processMarket(await ExchangeMarket.findById(weekly._id), new Date(+weekClose + 60_000));
    await processMarket(await ExchangeMarket.findById(weekly._id), new Date(+weekClose + 60_000));
    const result = await ExchangeMarket.findById(weekly._id);
    assert.equal(result.phase, "settled");
    assert.equal(result.settlement, 750);
    assert.equal(result.escrow, 0);
    const balances = await Promise.all([...cohort.slice(0, 4), result.marketMakerId].map((userId) => ExchangeWallet.findById(userId)));
    assert.deepEqual(balances.map((wallet) => wallet.available / 100), [2040, 1890, 2070, 2032, 1968]);

    const externalInput = { year: "2026", grade: "1", round: "3", examDate: "2026-03-26", closeAt: "2026-03-30T20:00",
      settlementSource: "회차별 성적 집계", population: "고1 응시자", count2: "3", count3: "14", count4: "13" };
    const external = await saveSchedule(externalInput, admin, time("2026-03-01T00:00:00Z"));
    assert.equal(seoulInput(external.opensAt), "2026-03-26T12:10");
    await assert.rejects(order(external, admin, "long", 600, 1, time("2026-03-26T03:09:59Z")), { status: 409 });
    const open = time("2026-03-26T03:10:00Z");
    await order(external, buyer, "long", 600, 1, open);
    await order(external, seller, "short", 600, 1, open);
    const end = time("2026-03-30T11:00:00Z");
    await registerResult({ marketId: external._id, input: { average: "65.125", resultUrl: "https://example.test/scores",
      publishedAt: "2026-03-30T19:30" }, actorId: admin, now: end });
    await processMarket(await ExchangeMarket.findById(external._id), end);
    assert.equal((await ExchangeMarket.findById(external._id)).settlement, 651.25);
    assert.equal((await ExchangeWallet.findById(buyer)).available, 209125);

    const other = await saveSchedule({ ...externalInput, grade: "2" }, admin, time("2026-03-01T00:00:00Z"));
    const voidCohort = [buyer, seller, nextBuyer, students[3]._id];
    const beforeVoid = await Promise.all(voidCohort.map(async (userId) => (await ExchangeWallet.findById(userId)).available));
    await order(other, buyer, "long", 650, 1, open);
    await order(other, seller, "short", 650, 1, open);
    await order(other, nextBuyer, "long", 700, 1, open);
    await order(other, buyer, "long", 700, 1, open, { action: "close" });
    await order(other, buyer, "long", 700, 1, open);
    await order(other, students[3]._id, "short", 700, 1, open);
    assert.equal((await ExchangeAccount.findOne({ marketId: other._id, userId: buyer })).allocated, 65000);
    assert.equal((await ExchangeWallet.findById(buyer)).available, beforeVoid[0] - 65000);
    await voidMarket(other._id, admin, "테스트 취소");
    await processMarket(await ExchangeMarket.findById(other._id), end);
    await processMarket(await ExchangeMarket.findById(other._id), end);
    assert.equal((await ExchangeMarket.findById(other._id)).phase, "void");
    assert.deepEqual(await Promise.all(voidCohort.map(async (userId) => (await ExchangeWallet.findById(userId)).available)), beforeVoid);
    console.log("Exchange verified: public MPI, excluded accounts, MM quote limits, cutoff verification, TP settlement and void.");
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
