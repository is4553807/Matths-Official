const models = require("../models/exchangeModel");
const { ArchiveItem, PrivateMockExam, PrivateMockExamAttempt, User } = require("../models/matthsModel");
const {
  ExchangeMarket, ExchangeSetting, ExchangeOrder, ExchangeTrade, ExchangeBotReplayTrade, ExchangeTick, ExchangeWallet, ExchangeAccount, ExchangePosition, ExchangeEvent, ExchangeReference,
} = models;
const {
  publicState, validAttempts, weeklyExamReady, readWeeklyExam, readSetting, readMpiMinimum, syncWeeklyMarkets, saveObservedMpi,
  publishedMpiFilter, latestPublishedMpi, activeLiquidityPlan, bookLevels, marketReference, liveAttemptRows, pendingAttempts, sampleMinute,
  exchangeAutomationDisabled, exchangeMarketMakerAutomationDisabled,
} = require("./exchangeMarketService");
const { TP_SCALE, processMarket, maintainMarketMaker, maintainFundedBotOrders } = require("./exchangeTradingService");
const { EXCHANGE_WALLET_ID, FEE_RATES, initialBalance } = require("../features/exchange/fees");
const { withSchedulerLease } = require("./schedulerLeaseService");
const { isBootstrap, isHistoricalBootstrap, isLiveWeeklyBootstrap, traderStopAt } = require("./exchangeBootstrapService");
const { runHistoricalBootstrap } = require("./exchangeHistoricalBootstrapService");
const { recordWeeklyOpeningAudit } = require("./exchangeOpeningAuditService");
const { operatorOnlyExchange, publicMarketFilter } = require("./exchangeAccessService");

const STAGES = { scheduled: "개장 예정", waiting: "개장 조건 대기", open: "거래 중", paused: "일시 중지",
  verifying: "성적 검증 중", "awaiting-result": "성적 발표 대기", settling: "정산 중", settled: "정산 완료", void: "시장 취소" };
const { OPTIONS, WEEKLY_INTERVALS, intervalFor, bucketStart, candleWindow, aggregateCandles } = require("./exchangeChartService");

function marketView(market, now) {
  const status = publicState(market, now);
  return {
    id: String(market._id), title: market.title, type: market.type, grade: market.grade, year: market.year,
    opensAt: market.opensAt, closeAt: market.closeAt, status, statusLabel: STAGES[status],
    lastPrice: market.lastPrice ?? null,
    volume: (market.volume ?? 0) + (isHistoricalBootstrap(market) ? market.botOnlyVolume ?? 0 : 0),
    botParticipation: market.botParticipation === true || isBootstrap(market),
    bootstrap: isBootstrap(market), botOnlyVolume: market.botOnlyVolume ?? 0,
    historicalBootstrap: isHistoricalBootstrap(market),
    liveWeeklyBots: isLiveWeeklyBootstrap(market),
    replayRecordedAt: market.replayRecordedAt, replayVolume: market.replayVolume ?? 0, replayMpiCount: market.replayMpiCount ?? 0,
    settlement: status === "settled" ? market.settlement : null,
    botParticipantCount: status === "settled" ? market.botParticipantCount : undefined,
    resultUrl: status === "settled" ? market.resultUrl : undefined,
    settlementSource: status === "settled" ? market.settlementSource : undefined,
    questionCounts: market.questionCounts || null,
    examHref: market.examId ? `/private-mock-exams/${market.examId}` : null,
  };
}

async function marketList(now, { publicOnly = false } = {}) {
  const visibility = publicOnly ? publicMarketFilter() : {};
  const [current, history] = await Promise.all([
    ExchangeMarket.find({ ...visibility, phase: "scheduled", closeAt: { $gt: now } }).sort({ opensAt: 1, _id: 1 }).limit(80).lean(),
    ExchangeMarket.find({ ...visibility, $or: [{ phase: { $ne: "scheduled" } }, { closeAt: { $lte: now } }] })
      .sort({ closeAt: -1, _id: -1 }).limit(20).lean(),
  ]);
  // A deleted or unpublished weekly source may be discovered between background passes.
  const ready = [];
  for (const market of current) {
    if (market.type !== "weekly" || await weeklyExamReady(await readWeeklyExam(market.examId))) ready.push(market);
  }
  return [...ready, ...history];
}

function futuresChartInterval(requested, market, now = new Date()) {
  const hasReplay = market?.replayVolume > 0 && market.replayRecordedAt <= now;
  const fallback = isHistoricalBootstrap(market) || isLiveWeeklyBootstrap(market) ? "2h" : hasReplay ? "1h" : "1m";
  return intervalFor(requested, fallback, !market || market.type === "weekly" ? WEEKLY_INTERVALS : OPTIONS);
}

async function futuresChartHistory(marketId, interval, before, now = new Date(), market) {
  const { ms } = intervalFor(interval, "1m");
  const id = ExchangeMarket.schema.path("_id").cast(marketId);
  // History cursors are exclusive candle boundaries, including for off-boundary requests.
  const tradedAt = before ? { $lt: new Date(bucketStart(before, ms)), $lte: now } : { $lte: now };
  const live = { marketId: id };
  market ??= await ExchangeMarket.findById(id).select("bootstrapPolicy.version historicalBootstrap.status").lean();
  const historical = isHistoricalBootstrap(market);
  const replay = { ...live, reconstructedAt: { $lte: now } };
  const lastFill = (model, match) => model.findOne({ ...match, tradedAt }).select("tradedAt").sort({ tradedAt: -1 }).lean();
  const [lastLive, lastReplay] = await Promise.all([
    lastFill(ExchangeTrade, live), historical ? null : lastFill(ExchangeBotReplayTrade, replay),
  ]);
  if (!lastLive && !lastReplay) return [];
  const anchor = new Date(Math.max(+(lastLive?.tradedAt ?? 0), +(lastReplay?.tradedAt ?? 0)));
  const window = { ...tradedAt, $gte: new Date(candleWindow(anchor, ms)), $lte: anchor };
  const options = { dateField: "tradedAt", priceField: "price", ms, volume: true };
  const [liveCandles, replayCandles] = await Promise.all([
    lastLive ? aggregateCandles(ExchangeTrade, { ...options, match: { ...live, tradedAt: window }, tradeSources: !historical }) : [],
    lastReplay ? aggregateCandles(ExchangeBotReplayTrade, { ...options, match: { ...replay, tradedAt: window } }) : [],
  ]);
  const buckets = new Map(replayCandles.map((candle) => [candle._id, { ...candle, source: "REPLAY" }]));
  // A live bucket replaces its reconstructed counterpart, preserving the live OHLC and volume.
  for (const { hasHuman, hasAutomated, ...candle } of liveCandles) {
    if (hasAutomated) candle.source = hasHuman ? "MIXED" : "AUTOMATED";
    buckets.set(candle._id, candle);
  }
  return [...buckets.values()].sort((a, b) => a._id - b._id);
}

function orderView(row) {
  return { id: String(row._id), action: row.action, direction: row.direction, side: row.side, price: row.price,
    quantity: row.quantity, remaining: row.remaining, feeReserved: (row.feeReserved ?? 0) / TP_SCALE,
    feesPaid: (row.feesPaid ?? 0) / TP_SCALE, status: row.status, acceptedAt: row.acceptedAt };
}

async function ownMarketState(market, userId, now) {
  if (!userId) return { eligible: false, reason: "로그인 후 주문할 수 있습니다.", available: null, orders: [], positions: [] };
  const filter = { marketId: market._id, userId };
  const [wallet, account, orders, positions] = await Promise.all([
    ExchangeWallet.findById(userId).lean(),
    ExchangeAccount.findOne(filter).lean(),
    ExchangeOrder.find(filter).sort({ acceptedAt: -1 }).limit(30).lean(),
    ExchangePosition.find(filter).sort({ _id: -1 }).limit(60).lean(),
  ]);
  let reason = "";
  if (publicState(market, now) !== "open") reason = "현재 주문을 접수하지 않습니다.";
  else if (market.type === "weekly") {
    const exam = await readWeeklyExam(market.examId);
    if (exam?.status !== "open" || !await weeklyExamReady(exam)
      || +exam.releaseAt !== +market.opensAt || +exam.closeAt !== +market.closeAt) reason = "주간 모의고사 공개를 기다리는 중입니다.";
    else if (String(userId) !== EXCHANGE_WALLET_ID && !await PrivateMockExamAttempt.exists({ ...validAttempts(exam, now), userId })) reason = "이번 주 모의고사를 완료하면 주문할 수 있습니다.";
  }
  const walletBalance = wallet?.available ?? initialBalance(userId);
  return { eligible: !reason, reason, available: (walletBalance + (account?.cash ?? 0)) / TP_SCALE,
    feeAvailable: walletBalance / TP_SCALE,
    feeRates: String(userId) === EXCHANGE_WALLET_ID ? { maker: 0, taker: 0 } : FEE_RATES,
    orders: orders.map(orderView), positions: positions.map((row) => ({
      id: String(row._id), direction: row.direction, price: row.price, quantity: row.quantity,
      remaining: row.remaining, realized: market.decision === "void" ? 0 : row.realized / TP_SCALE,
    })) };
}

async function marketSamples(market, now, limit, { forAdmin = false } = {}) {
  if (market.type !== "weekly") return [];
  const filter = forAdmin ? { marketId: market._id, kind: "observed", supersededAt: null }
    : { ...publishedMpiFilter(market._id, now), populationCount: { $gte: await readMpiMinimum(market) } };
  return ExchangeTick.find(filter).sort({ publishAt: -1 }).limit(limit)
    .select("mpi sampledAt dataCutoffAt publishAt populationCount botPopulationCount humanPopulationCount reconstructedBotPopulationCount botWeight unavailable openingBotBatch").lean();
}

async function terminalState({ marketId, userId, interval, marketType, now = new Date(), publicOnly = false } = {}) {
  const list = await marketList(now, { publicOnly });
  const choices = marketType ? list.filter((row) => row.type === marketType) : list;
  const market = marketId ? list.find((row) => String(row._id) === marketId) || await ExchangeMarket.findOne({ _id: marketId, ...(publicOnly ? publicMarketFilter() : {}) }).lean()
    : choices.find((row) => isHistoricalBootstrap(row) && publicState(row, now) === "open")
      || choices.find((row) => publicState(row, now) === "open")
      || choices.find((row) => ["scheduled", "waiting", "paused"].includes(publicState(row, now)));
  const chartInterval = futuresChartInterval(interval, market, now);
  const result = { serverNow: now, interval: chartInterval.code, markets: list.map((row) => marketView(row, now)), market: null };
  if (!market) return result;

  const view = marketView(market, now);
  const historical = isHistoricalBootstrap(market);
  const liveWeeklyBots = isLiveWeeklyBootstrap(market);
  if (view.status === "open" && market.type === "weekly") {
    const exam = await readWeeklyExam(market.examId);
    if (exam?.status !== "open" || !await weeklyExamReady(exam) || +exam.closeAt !== +market.closeAt) {
      view.status = "waiting";
      view.statusLabel = STAGES.waiting;
    }
  }
  const snapshot = market.type === "weekly" ? await latestPublishedMpi(market, now) : undefined;
  const chartEnd = new Date(Math.min(+now, +market.closeAt));
  const { ms } = chartInterval;
  const [book, trades, candles, ticks, own, references] = await Promise.all([
    view.status === "open" ? bookLevels(market._id, now, null, snapshot?._id ?? null, EXCHANGE_WALLET_ID,
      market.marketMakerEnabled !== false && Boolean(activeLiquidityPlan(market, now)), false,
      market.marketMakerEnabled !== false && market.marketMakerDecision?.mode === "B" ? market.marketMakerDecision.quoteKey : undefined) : [],
    ExchangeTrade.find({ marketId: market._id, tradedAt: { $lte: now } }).sort({ tradedAt: -1, sequence: -1 }).limit(20)
      .select("price quantity tradedAt liquidityProvider makerSource takerSource botOnly -_id").lean(),
    futuresChartHistory(market._id, chartInterval.code, undefined, now, market),
    marketSamples(market, now, 120),
    ownMarketState(market, userId, now),
    market.type === "weekly" ? ExchangeReference.find({
      marketId: market._id, at: { $gte: new Date(candleWindow(chartEnd, ms)), $lte: chartEnd },
    }).sort({ at: -1, sequence: -1 }).limit(400).select("at price -_id").lean() : [],
  ]);
  references.reverse();
  const side = (key, sign) => book.filter((row) => row._id.side === key)
    .sort((a, b) => sign * (a._id.price - b._id.price)).slice(0, 10)
    .map((row) => ({ price: row._id.price, quantity: row.quantity, operatorQuantity: row.operatorQuantity, botQuantity: row.botQuantity }));
  const bids = side("buy", -1);
  const asks = side("sell", 1);
  const { price } = marketReference(bids[0], asks[0]);
  const reference = { price };
  if (market.type === "weekly" && (reference.price !== null || references.at(-1)?.price != null)) {
    references.push({ at: chartEnd, ...reference });
  }
  const publicLevels = (levels) => levels.map(({ price, quantity, botQuantity, operatorQuantity }) => {
    if (historical) return { price, quantity, operatorQuantity: operatorQuantity - botQuantity };
    const makerQuantity = operatorQuantity - botQuantity;
    return { price, quantity, ...(botQuantity ? { botQuantity } : {}),
      ...(liveWeeklyBots && makerQuantity > 0 ? { operatorQuantity: makerQuantity } : {}) };
  });
  const publicTrades = trades.map(({ price, quantity, tradedAt, liquidityProvider, makerSource, takerSource, botOnly }) => {
    if (isBootstrap(market)) return { price, quantity, tradedAt, makerSource, takerSource, botOnly: Boolean(botOnly) };
    return liquidityProvider === "bot" ? { price, quantity, tradedAt, source: "bot" } : { price, quantity, tradedAt };
  });
  return { ...result, market: view, bids: publicLevels(bids), asks: publicLevels(asks), reference, references,
    trades: publicTrades, candles,
    ticks: ticks.reverse(), own: { ...own, eligible: own.eligible && view.status === "open" } };
}

async function leaderboard({ publicOnly = false } = {}) {
  const visibility = publicOnly ? { "market.historicalBootstrap.status": null, "market.replayRecordedAt": null } : {};
  const rows = await ExchangePosition.aggregate([
    { $lookup: { from: ExchangeMarket.collection.name, localField: "marketId", foreignField: "_id", as: "market" } },
    { $match: { "market.phase": "settled", ...visibility } },
    { $group: { _id: "$userId", profit: { $sum: "$realized" } } },
    { $lookup: { from: ExchangeWallet.collection.name, localField: "_id", foreignField: "_id", as: "wallet" } },
    { $match: { "wallet.rankingVisible": true } },
    { $sort: { profit: -1, _id: 1 } },
    { $limit: 50 },
  ]);
  const users = await User.find({ _id: { $in: rows.map((row) => row._id) } })
    .select("name").lean();
  const names = new Map(users.map((user) => [String(user._id), user.name]));
  return rows.filter((row) => names.has(String(row._id))).map((row) => ({ name: names.get(String(row._id)), profit: row.profit / TP_SCALE }));
}

async function adminState(year, grade, now = new Date()) {
  const scheduleGrades = grade === 3 ? [3] : [1, 2];
  const [markets, settings, minimumMpiAttempts, events, schedules, sourceExams, makerSetting] = await Promise.all([
    marketList(now), readSetting(), readMpiMinimum(), ExchangeEvent.find().sort({ createdAt: -1 }).limit(25).lean(),
    ExchangeMarket.find({ year, grade: { $in: scheduleGrades }, type: { $in: ["mock", "csat"] } }).lean(),
    PrivateMockExam.find({ formCode: "WEEKLY", isTest: { $ne: true }, closeAt: { $gt: now } })
      .select("title status releaseAt closeAt questionCount archiveItemId +answerKey +points").sort({ releaseAt: 1 }).limit(12).lean(),
    ExchangeSetting.findById("default")
      .select("marketMakerPolicy marketMakerExpectedLossLimitTp marketMakerTailLossLimitTp").lean(),
  ]);
  const controls = [];
  for (const market of markets) {
    const [openOrders, [latestTick], pending] = await Promise.all([
      ExchangeOrder.countDocuments({ marketId: market._id, status: "working" }),
      marketSamples(market, now, 1, { forAdmin: true }),
      market.type === "weekly" && publicState(market, now) === "verifying"
        ? readWeeklyExam(market.examId).then((exam) => exam ? pendingAttempts(exam, now) : []) : [],
    ]);
    controls.push({ ...marketView(market, now), openOrders, latestTick, appliedMinimum: market.appliedMinimum, marketMakerEnabled: market.marketMakerEnabled !== false,
      marketMakerPolicy: makerSetting?.marketMakerPolicy ?? "baseline",
      marketMakerDecision: market.marketMakerDecision,
      bootstrapPolicy: market.bootstrapPolicy, mpiFade: market.mpiFade, botWeight: market.botWeight,
      tradingBotsEnabled: market.tradingBotsEnabled !== false, internalBotCount: market.internalBotCount,
      tradingBotsStopAt: isBootstrap(market) ? traderStopAt(market) : null,
      tradingBotsWindowEnded: isBootstrap(market) && now >= traderStopAt(market),
      pendingVerification: pending.length > 0, internalMpiCount: market.internalMpiCount, liquidityPlan: market.liquidityPlan,
      liquidityPlanPending: market.liquidityPlan?.endsAt > now && !market.liquidityPlan?.stoppingAt,
      minimumAttempts: market.minimumAttempts ?? settings,
      minimumMpiAttempts: market.minimumMpiAttempts == null ? minimumMpiAttempts : await readMpiMinimum(market),
      mpiMinimumOverride: market.minimumMpiAttempts,
      escrow: market.escrow / TP_SCALE, reason: market.reason,
      settlementSource: market.settlementSource, population: market.population });
  }
  const exams = [];
  for (const exam of sourceExams) {
    const [ready, count, file] = await Promise.all([
      weeklyExamReady(exam), liveAttemptRows(validAttempts(exam, now)).append({ $count: "count" }).then(([row]) => row?.count ?? 0),
      exam.archiveItemId ? ArchiveItem.exists({ _id: exam.archiveItemId, deletedAt: null }) : null,
    ]);
    exams.push({ id: String(exam._id), title: exam.title, status: exam.status, releaseAt: exam.releaseAt, count, ready, file: Boolean(file) });
  }
  return { markets: controls, settings, minimumMpiAttempts, events, scheduleGrades, schedules, exams, makerSetting };
}

async function runExchangeTick(now = new Date(), maintain = true, sample = true, clock = () => now) {
  if (maintain) await syncWeeklyMarkets(now);
  if (sample) {
    const weekly = await ExchangeMarket.find({ type: "weekly", phase: "scheduled", opensAt: { $lte: now }, closeAt: { $gt: now }, "historicalBootstrap.status": { $ne: "replaying" } }).select("+botSeed").lean();
    for (const market of weekly) {
      try { await saveObservedMpi(market, now, clock); }
      catch (cause) { console.error("[exchange] MPI update failed", String(market._id), cause.message); }
    }
  }
  if (!maintain) return;
  const markets = await ExchangeMarket.find({ "historicalBootstrap.status": { $ne: "replaying" }, $or: [
    { phase: "settling" },
    { phase: "scheduled", bookClosedAt: null, closeAt: { $lte: now } },
    { phase: "scheduled", type: "weekly", opensAt: { $lte: now } },
  ] }).sort({ updatedAt: 1 }).limit(50).select("+botSeed").lean();
  for (const market of markets) {
    try { await processMarket(market, now); }
    catch (cause) {
      console.error("[exchange] market maintenance failed", String(market._id), cause.message);
      continue;
    }
    if (market.type !== "weekly" || !market.openedAt || market.phase !== "scheduled" || now >= market.closeAt) continue;
    if ((!market.botParticipation || isBootstrap(market)) && !await exchangeMarketMakerAutomationDisabled(null, market)) {
      try { await maintainMarketMaker(market._id, clock); }
      catch (cause) { console.error("[exchange] MM maintenance failed", String(market._id), cause.message); }
    }
    if (isLiveWeeklyBootstrap(market) || ((market.botParticipation || isBootstrap(market)) && !await exchangeAutomationDisabled(null, market))) {
      try { await maintainFundedBotOrders(market, isLiveWeeklyBootstrap(market) ? clock() : now, clock); }
      catch (cause) { console.error("[exchange] Trading Bot maintenance failed", String(market._id), cause.message); }
    }
  }
  for (const market of markets) {
    try { await recordWeeklyOpeningAudit(market, clock()); }
    catch (cause) { console.error("[exchange] weekly opening check failed", String(market._id), cause.message); }
  }
}

async function startExchangeScheduler() {
  await Promise.all(Object.values(models).map((model) => model.init()));
  await ExchangeWallet.updateOne({ _id: EXCHANGE_WALLET_ID },
    { $setOnInsert: { available: 0, collectedFees: 0 } }, { upsert: true, setDefaultsOnInsert: false });
  if (process.env.DISABLE_SCHEDULERS === "1") return;
  let running = false;
  let lastMaintenance = 0;
  let lastSampleMinute;
  let lastBootstrapCheck = 0;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const now = new Date();
      const maintain = +now - lastMaintenance >= 5000;
      const minute = +sampleMinute(now);
      const sample = minute !== lastSampleMinute;
      if (!maintain && !sample) return;
      await withSchedulerLease({ name: "exchange", leaseMs: 10_000 }, async () => {
        if (operatorOnlyExchange() && +now - lastBootstrapCheck >= 30_000) {
          lastBootstrapCheck = +now;
          try {
            if (await ExchangeSetting.exists({ _id: "default", historicalBootstrapEnabled: true })) {
              await runHistoricalBootstrap();
            }
          }
          catch (cause) { console.error("[exchange] weekly bootstrap failed", cause.message); }
        }
        const liveNow = new Date();
        await runExchangeTick(liveNow, maintain, sample, () => new Date());
        if (maintain) lastMaintenance = +liveNow;
        if (sample) lastSampleMinute = +sampleMinute(liveNow);
      });
    } catch (cause) {
      console.error("[exchange] scheduler failed", cause.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(run, 1000);
  timer.unref();
  void run();
}

module.exports = { marketList, marketView, terminalState, futuresChartInterval, futuresChartHistory, orderView, adminState, leaderboard, runExchangeTick, startExchangeScheduler };
