const mongoose = require("mongoose");
const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { PrivateMockExamAttempt, User } = require("../models/matthsModel");
const {
  ExchangeMarket, ExchangeOrder, ExchangeWallet, ExchangeAccount, ExchangePosition, ExchangeTrade, ExchangeEvent, ExchangeReference, ExchangeTick,
  ExchangeExamBotAttempt, ExchangeSetting,
} = require("../models/exchangeModel");
const {
  error, integer, seoulDate, readWeeklyExam, weeklyExamReady, weeklyExamOpenAt, validAttempts, publicState,
  liveAttemptRows, liveStudent, pendingAttempts, exchangeAutomationDisabled, exchangeMarketMakerAutomationDisabled,
  latestPublishedMpi, publishedMpiFilter, activeBookOrders, activeLiquidityPlan, bookLevels, marketReference,
} = require("./exchangeMarketService");

const { EXCHANGE_WALLET_ID, TP_SCALE, INITIAL_TP, initialBalance, tradeFee } = require("../features/exchange/fees");
const { dueBotOrder, submittedBots } = require("./exchangeScenarioService");
const {
  isBootstrap, isHistoricalBootstrap, isLiveWeeklyBootstrap, usesIndependentTraderWallets,
  traderStopAt, tradersEnabledAt, readExamBots, traderId, traderSignal, botLabel, fadeAt, weightedMpi,
} = require("./exchangeBootstrapService");

const { loadMarketMakerForecast, recordMarketMakerForecast, captureMarketMakerHistory } = require("./exchangeMarketMakerForecastService");
const { optimizeMarketMakerQuotes, marketMakerReachableRisk } = require("../features/exchange/optimizer");
const { botDepthQuotes, botDepthOrderFilter, depthSlot, isBotDepthOrder, BOT_DEPTH_MIN_PRICE, BOT_DEPTH_MAX_PRICE } = require("./exchangeBotDepthStrategy");

const MARKET_LIMIT = 5;
const BOT_EXPOSURE_LIMIT = 5;
const INDEPENDENT_BOT_EXPOSURE_LIMIT = 20;
const BOT_INITIAL_FUNDING = 2_000 * TP_SCALE;
const BOT_HOLDING_PERIOD = 45 * 60_000;
const BOT_DEPTH_REFRESH_MS = 30_000;
const BOT_DEPTH_QUOTE_MS = 10 * 60_000;
const BOT_DEPTH_ORDER_BUCKET_MS = 5 * 60_000;
const BOT_DEPTH_POSITION_LIMIT = 3;
const BOT_DEPTH_MIN_POPULATION = 5;
const botDepthRefreshedAt = new Map();
const MM_WALLET_TP = 2000 * TP_SCALE;
const MM_LOSS_LIMIT = 1000 * TP_SCALE;
const MM_POSITION_LIMIT = 2;
const MM_SNAPSHOT_MAX_AGE = 60 * 60_000;
const MM_CLOSE_ONLY_WINDOW = 30 * 60_000;
const MM_QUOTE_LIFETIME = 20_000;
const MM_B_QUOTE_LIFETIME = 120_000;
const MM_B_HORIZON = 60_000;
const MM_MPI_HEARTBEAT_TIMEOUT = 3 * 60_000;
const LIQUIDITY_CLOSE_ONLY_MS = 5 * 60_000;

const isOperator = (order) => order.liquidityProvider === "matths";
const sourceOf = (order) => order.source ?? (order.botId ? "BOT" :
  isOperator(order) || String(order.userId) === EXCHANGE_WALLET_ID ? "MM" : "HUMAN");
const isTradingBot = (order) => sourceOf(order) === "BOT";
const automatedOrder = { $or: [{ source: "BOT" }, { liquidityProvider: "matths" }] };

function collateral(direction, price, quantity) {
  return (direction === "long" ? price : 1000 - price) * TP_SCALE * quantity;
}

function runInTransaction(session, replay, work) {
  if (session && !session.inTransaction()) throw new Error("Exchange requires an active transaction");
  if (replay && !session) throw new Error("Historical Exchange events require an active transaction");
  return session ? work(session) : mongoose.connection.transaction(work);
}

async function lockMarket(marketId, session, replay = false) {
  const market = await ExchangeMarket.findOneAndUpdate({
    _id: marketId, "historicalBootstrap.status": replay ? "replaying" : { $ne: "replaying" },
  }, { $inc: { revision: 1 } }, {
    session, returnDocument: "after",
  }).select("+botSeed");
  if (market) return market;
  if (!await ExchangeMarket.exists({ _id: marketId }).session(session)) throw error(404, "선물시장을 찾을 수 없습니다.");
  throw error(409, "이 시장의 거래 준비가 완료되지 않았습니다.");
}

async function openTradingExam(market, now, session, replay) {
  const exam = await readWeeklyExam(market.examId, session);
  return weeklyExamOpenAt(exam, now, replay) && +exam.releaseAt === +market.opensAt
    && +exam.closeAt === +market.closeAt && await weeklyExamReady(exam, session) ? exam : null;
}

async function requireOpenWeeklyExam(market, now, session, replay) {
  const exam = await openTradingExam(market, now, session, replay);
  if (!exam) throw error(409, "공개된 주간 모의고사 문제지가 있어야 시장이 열립니다.");
  return exam;
}

function botAttemptFilter(market, exam, now) {
  return { marketId: market._id, examId: exam._id, source: "BOT", reconstructedAt: null,
    score: { $gte: 0, $lte: 100 }, submittedAt: { $gte: exam.releaseAt, $lt: exam.closeAt, $lte: now } };
}

async function ensureTradeAccess(market, userId, now, session, botId, replay = false, replayContext) {
  if (publicState(market, now) !== "open") throw error(409, "주문을 접수할 수 없는 시장입니다.");
  if (market.type !== "weekly") return;
  if (!botId && String(userId) !== EXCHANGE_WALLET_ID && await User.exists({ _id: userId, $or: [{ isTestAccount: true }, { role: "test" }, { testBatchKey: { $gt: "" } }] }).session(session)) {
    throw error(403, "학생 계정으로 주문할 수 있습니다.");
  }
  const exam = replayContext?.exam ?? await requireOpenWeeklyExam(market, now, session, replay);
  if (!botId && String(userId) === EXCHANGE_WALLET_ID) return;
  const attempt = botId
    ? replayContext?.eligibleBots.has(String(botId)) ?? await ExchangeExamBotAttempt.exists({ ...botAttemptFilter(market, exam, now), botId }).session(session)
    : await PrivateMockExamAttempt.exists({ ...validAttempts(exam, now), userId }).session(session);
  if (!attempt) {
    throw error(403, "이번 주 모의고사를 완료하면 주문할 수 있습니다.");
  }
}

async function accountFor(marketId, userId, session) {
  return await ExchangeAccount.findOne({ marketId, userId }).session(session)
    || new ExchangeAccount({ marketId, userId });
}

async function debitWallet(userId, amount, session) {
  if (!amount) return;
  const debited = await ExchangeWallet.updateOne({ _id: userId, available: { $gte: amount } },
    { $inc: { available: -amount } }, { session });
  if (!debited.modifiedCount) throw error(409, "주문 담보와 수수료에 필요한 가용 TP가 부족합니다.");
}

async function reserve(market, order, session, knownFunding) {
  const account = order.action === "open" ? (knownFunding?.account ?? await accountFor(market._id, order.userId, session)) : null;
  const amount = account ? collateral(order.direction, order.price, order.quantity) : 0;
  const difference = account ? Math.max(0, amount - account.cash) : 0;
  const fees = feeReserveFor(order, "taker");
  if (!knownFunding?.wallet) {
    await ExchangeWallet.updateOne({ _id: order.userId }, { $setOnInsert: { available: initialBalance(order.userId) } },
      { session, upsert: true, setDefaultsOnInsert: false });
  }
  await debitWallet(order.userId, difference + fees, session);
  order.feeReserved = fees;
  if (account) {
    account.cash += difference - amount;
    account.allocated += difference;
    await account.save({ session });
  }
}

function feeReserveFor(order, role) {
  if (sourceOf(order) !== "HUMAN") return 0;
  if (order.action === "close") {
    // The limit price bounds any fee that the proceeds cannot cover.
    const fee = tradeFee(order.price, order.remaining, role);
    return Math.max(0, fee - collateral(order.direction, order.price, order.remaining));
  }
  const highestPrice = role === "taker" && order.side === "sell" ? 1000 : order.price;
  return tradeFee(highestPrice, order.remaining, role);
}

function feeForFill(order, price, quantity, role) {
  // Orders already on the book before fees were introduced carry no fee reservation.
  if (order.feeReserved == null || sourceOf(order) !== "HUMAN") return 0;
  return tradeFee(price, quantity, role);
}

async function releaseFeeReserve(order, keep, session) {
  if (order.feeReserved == null) return;
  const released = order.feeReserved - keep;
  if (released < 0) throw new Error("Exchange fee reserve is insufficient");
  if (released) await ExchangeWallet.updateOne({ _id: order.userId }, { $inc: { available: released } }, { session });
  order.feeReserved = keep;
}

async function collectFees(amount, session) {
  if (!amount) return;
  await ExchangeWallet.updateOne({ _id: EXCHANGE_WALLET_ID }, { $inc: { available: amount, collectedFees: amount } },
    { session, upsert: true, setDefaultsOnInsert: false });
}

async function creditMarket(marketId, userId, amount, session) {
  if (!amount) return;
  const updated = await ExchangeAccount.updateOne({ marketId, userId }, { $inc: { cash: amount } }, { session });
  if (!updated.matchedCount) throw new Error("Exchange market account is missing");
}

async function checkPositionLimit(order, session) {
  const filter = { marketId: order.marketId, userId: order.userId, botId: order.botId ?? null };
  const positions = await ExchangePosition.find({ ...filter, remaining: { $gt: 0 } }).session(session).lean();
  const orders = await ExchangeOrder.find({ ...filter, status: "working" }).session(session).lean();
  if (order.action === "close") {
    const held = positions.filter((row) => row.direction === order.direction).reduce((sum, row) => sum + row.remaining, 0);
    const reserved = orders.filter((row) => row.action === "close" && row.direction === order.direction)
      .reduce((sum, row) => sum + row.remaining, 0);
    if (order.quantity > held - reserved) throw error(409, "청산할 수 있는 계약 수량을 초과했습니다.");
    return;
  }
  const potential = positions.concat(orders.filter((row) => row.action === "open"));
  if (potential.some((row) => row.direction !== order.direction)) {
    throw error(409, "기존 방향의 보유 계약과 신규 주문을 정리한 뒤 반대 방향으로 주문할 수 있습니다.");
  }
  if (potential.reduce((sum, row) => sum + row.remaining, order.quantity) > MARKET_LIMIT) {
    throw error(409, "시장당 최대 5계약까지 주문할 수 있습니다.");
  }
}

async function applyFill(order, trade, fee, session) {
  const { marketId, userId, direction } = order;
  const { price, quantity } = trade;
  const payout = collateral(direction, price, quantity);
  if (order.action === "open") {
    const improvement = collateral(direction, order.price, quantity) - payout;
    if (improvement < 0) throw new Error("Exchange fill exceeds reserved collateral");
    await creditMarket(marketId, userId, improvement, session);
    await new ExchangePosition({ marketId, userId, direction, price, quantity, remaining: quantity, tradeId: trade._id,
      botId: order.botId, openedAt: trade.tradedAt })
      .save({ session });
  } else {
    const positions = await ExchangePosition.find({ marketId, userId, direction, botId: order.botId ?? null, remaining: { $gt: 0 } })
      .sort({ _id: 1 }).session(session);
    let left = quantity;
    for (const position of positions) {
      if (!left) break;
      const closed = Math.min(left, position.remaining);
      position.remaining -= closed;
      position.realized += collateral(direction, price, closed) - collateral(direction, position.price, closed);
      if (!position.remaining) position.closedAt = trade.tradedAt;
      await position.save({ session });
      left -= closed;
    }
    if (left) throw new Error("Exchange close exceeds reserved position");
    await creditMarket(marketId, userId, Math.max(0, payout - fee), session);
  }
  if (fee) {
    const fromReserve = order.action === "open" ? fee : Math.max(0, fee - payout);
    if (fromReserve > order.feeReserved) throw new Error("Exchange fill exceeds fee reserve");
    order.feeReserved -= fromReserve;
    order.feesPaid = (order.feesPaid ?? 0) + fee;
  }
  order.remaining -= quantity;
  if (!order.remaining) order.status = "filled";
  await order.save({ session });
}

function normalizedOrder(input) {
  const action = String(input.action);
  const direction = String(input.direction);
  const commandId = String(input.commandId || "");
  if (!["open", "close"].includes(action) || !["long", "short"].includes(direction)
    || !/^[a-zA-Z0-9_-]{16,80}$/.test(commandId)) throw error(400, "유효한 주문 정보를 입력해 주세요.");
  const side = (action === "open") === (direction === "long") ? "buy" : "sell";
  return { action, direction, side, commandId, price: integer(input.price, 0, 1000, "지정가"),
    quantity: integer(input.quantity, 1, MARKET_LIMIT, "수량") };
}

async function placeOrder({ marketId, userId, actorId, input, clock = () => new Date(), session, replay = false }) {
  return submitOrder({ marketId, userId, actorId, input, clock, session, replay });
}

async function submitOrder({ marketId, userId, actorId, input, clock, bot, session: existingSession, replay = false, replayContext }) {
  if (String(userId) === EXCHANGE_WALLET_ID && !actorId && !bot) throw error(403, "운영 월렛 주문에는 관리자 계정이 필요합니다.");
  const orderInput = normalizedOrder(input);
  return runInTransaction(existingSession, replay, async (session) => {
    const market = await lockMarket(marketId, session, replay);
    // Replay checks the entire publication's commands together in this same
    // transaction, before placing any new command. Live checks each command.
    const existing = replayContext ? null : await ExchangeOrder.findOne({ userId, commandId: orderInput.commandId }).session(session);
    if (existing) {
      if (String(existing.marketId) !== String(marketId) ||
          ["action", "direction", "price", "quantity"].some((field) => existing[field] !== orderInput[field])) {
        throw error(409, "같은 요청 ID에 다른 주문을 사용할 수 없습니다.");
      }
      return existing;
    }
    if (bot && await exchangeAutomationDisabled(session, market)) return;
    const bootstrapOrder = bot && isBootstrap(market);
    const independentTrader = bootstrapOrder && usesIndependentTraderWallets(market);
    if (bootstrapOrder) {
      const at = clock();
      if (!tradersEnabledAt(market, at)) return;
      const published = replayContext?.at === +at ? replayContext.snapshot : await latestPublishedMpi(market, at, session);
      if (!published || !published._id.equals(bot.snapshotId)) return;
      if (bot.passive && (!botDepthAvailable(market, published, at) || orderInput.action !== "open"
        || orderInput.quantity !== 1 || orderInput.price < BOT_DEPTH_MIN_PRICE || orderInput.price > BOT_DEPTH_MAX_PRICE)) return;
    }
    if (bot && ((!bootstrapOrder && (!market.botParticipation || market.marketMakerEnabled === false))
      || bot.expiresAt <= clock())) return;
    const accessAt = clock();
    await ensureTradeAccess(market, userId, accessAt, session, bootstrapOrder ? bot.botId : undefined, replay,
      replayContext?.at === +accessAt ? replayContext : undefined);
    const order = new ExchangeOrder({ ...orderInput, marketId, userId, actorId, remaining: orderInput.quantity,
      status: "working", sequence: market.revision, acceptedAt: clock(), botId: bot?.botId, expiresAt: bot?.expiresAt,
      source: bot ? "BOT" : String(userId) === EXCHANGE_WALLET_ID ? "MM" : "HUMAN",
      botLabel: bot?.label, mpiSnapshotId: bot?.snapshotId });
    const opposite = order.side === "buy" ? "sell" : "buy";
    const crossing = { ...activeBookOrders(market._id, order.acceptedAt), userId: EXCHANGE_WALLET_ID,
      side: opposite, price: order.side === "buy" ? { $lte: order.price } : { $gte: order.price } };
    if (bot?.passive && await ExchangeOrder.exists({
      ...activeBookOrders(market._id, order.acceptedAt), side: opposite, price: crossing.price,
    }).session(session)) return;
    if (bot && !bootstrapOrder) {
      if (await ExchangeOrder.exists({ ...crossing, botId: null }).session(session)) return;
      await cancelFundedBotOrders(marketId, session, order.acceptedAt, { side: opposite, price: crossing.price });
      const filter = { marketId, userId, botId: { $ne: null } };
      const open = await ExchangePosition.countDocuments({ ...filter, remaining: { $gt: 0 } }).session(session);
      const working = await ExchangeOrder.countDocuments({ ...filter, status: "working" }).session(session);
      if (open + working >= BOT_EXPOSURE_LIMIT) return;
    } else {
      if (bootstrapOrder && await ExchangeOrder.exists({
        ...activeBookOrders(market._id, order.acceptedAt), userId: { $in: [userId, EXCHANGE_WALLET_ID] },
        ...(replay ? { $and: [automatedOrder] } : {}),
        side: opposite, price: crossing.price,
      }).session(session)) return;
      if (bootstrapOrder && order.action === "open") {
        const filter = { marketId, source: "BOT" };
        const open = await ExchangePosition.countDocuments({ marketId, botId: { $ne: null }, remaining: { $gt: 0 } }).session(session);
        const working = await ExchangeOrder.countDocuments({ ...filter, status: "working", action: "open" }).session(session);
        const limit = independentTrader ? INDEPENDENT_BOT_EXPOSURE_LIMIT : BOT_EXPOSURE_LIMIT;
        if (open + working >= limit) return;
      }
      if (String(userId) === EXCHANGE_WALLET_ID && (market.botParticipation || isBootstrap(market)) &&
        await ExchangeOrder.exists({ ...crossing, botId: { $ne: null } }).session(session)) {
        throw error(409, "반대 방향의 운영 봇 주문을 먼저 취소해 주세요.");
      }
      try {
        await checkPositionLimit(order, session);
      } catch (cause) {
        if (bootstrapOrder && cause.status === 409) return;
        throw cause;
      }
      if (bootstrapOrder && !independentTrader && order.action === "open") await fundTrader(marketId, userId, order, session);
    }
    try {
      await reserve(market, order, session);
    } catch (cause) {
      // These traders spend their own starting TP.
      if (independentTrader && cause.status === 409) return;
      throw cause;
    }
    order.acceptedAt = clock();
    if (publicState(market, order.acceptedAt) !== "open") throw error(409, "시장 거래가 마감되었습니다.");
    await order.save({ session });

    const bid = order.side === "buy";
    const counterparty = bootstrapOrder ? { userId: { $ne: userId } } : bot
      ? { userId: { $nin: [EXCHANGE_WALLET_ID, ...(market.marketMakerId ? [market.marketMakerId] : [])] },
      liquidityProvider: { $ne: "matths" } } : String(userId) === EXCHANGE_WALLET_ID ? { botId: null } : {};
    while (!bot?.passive && order.remaining) {
      const maker = await ExchangeOrder.findOne({
        ...activeBookOrders(market._id, clock()), ...counterparty, side: bid ? "sell" : "buy",
        ...(replay ? { $and: [automatedOrder] } : {}),
        price: bid ? { $lte: order.price } : { $gte: order.price },
      }).sort({ price: bid ? 1 : -1, acceptedAt: 1, sequence: 1 }).session(session);
      if (!maker) break;
      if (String(maker.userId) === String(userId)) throw error(409, "자신의 반대 주문을 취소한 후 다시 시도해 주세요.");
      const tradedAt = clock();
      if (isOperator(maker) && String(userId) === EXCHANGE_WALLET_ID) {
        await cancel(maker, session, tradedAt);
        continue;
      }
      if (isTradingBot(maker) && ((isBootstrap(market) ? !tradersEnabledAt(market, tradedAt) : market.marketMakerEnabled === false)
        || maker.expiresAt <= tradedAt || await exchangeAutomationDisabled(session, market))) {
        await cancel(maker, session, tradedAt);
        continue;
      }
      if (isBotDepthOrder(maker)) {
        const latest = await latestPublishedMpi(market, tradedAt, session);
        if (!botDepthAvailable(market, latest, tradedAt) || !maker.mpiSnapshotId?.equals(latest._id)) {
          await cancel(maker, session, tradedAt);
          continue;
        }
      }
      if (isBootstrap(market) && isTradingBot(maker) && sourceOf(order) === "HUMAN"
        && !await User.exists({ _id: userId, ...liveStudent }).session(session)) {
        throw error(403, "유효 응시 학생만 운영 봇 주문과 체결할 수 있습니다.");
      }
      if (bootstrapOrder && sourceOf(maker) === "HUMAN" && !await User.exists({ _id: maker.userId, ...liveStudent }).session(session)) {
        await cancel(maker, session, tradedAt);
        continue;
      }
      if (!isBootstrap(market) && (bot || maker.botId) && !await User.exists({ _id: bot ? maker.userId : userId, ...liveStudent }).session(session)) {
        if (!bot) throw error(403, "유효 응시 학생만 운영 봇 주문과 체결할 수 있습니다.");
        await cancel(maker, session, tradedAt);
        continue;
      }
      if (bot && bot.expiresAt <= tradedAt) {
        await cancel(order, session, tradedAt);
        break;
      }
      if (publicState(market, tradedAt) !== "open") throw error(409, "시장 거래가 마감되었습니다.");
      if (isOperator(maker)) {
        if (!await canExecuteOperatorOrder(market, maker, tradedAt, session, replayContext)) {
          if (market.marketMakerDecision?.reason === "ledger-inconsistent" && maker.action === "open"
            && !await ExchangeAccount.exists({ marketId, userId: maker.userId }).session(session)) {
            throw error(409, "운영자 호가의 담보를 확인하는 중입니다.");
          }
          await cancel(maker, session, tradedAt);
          continue;
        }
      } else if (!isTradingBot(maker) && market.type === "weekly" && String(maker.userId) !== EXCHANGE_WALLET_ID && await User.exists({ _id: maker.userId, $or: [{ isTestAccount: true }, { role: "test" }, { testBatchKey: { $gt: "" } }] }).session(session)) {
        await cancel(maker, session, tradedAt);
        continue;
      }
      const quantity = Math.min(order.remaining, maker.remaining);
      const makerFee = feeForFill(maker, maker.price, quantity, "maker");
      const takerFee = feeForFill(order, maker.price, quantity, "taker");
      const totalFee = makerFee + takerFee;
      const makerSource = sourceOf(maker);
      const takerSource = sourceOf(order);
      const botOnly = isBootstrap(market) && makerSource !== "HUMAN" && takerSource !== "HUMAN";
      market.tradeSequence = (market.tradeSequence ?? market.volume) + 1;
      const trade = await new ExchangeTrade({
        marketId, makerOrderId: maker._id, takerOrderId: order._id, makerFee, takerFee, feeCollected: totalFee > 0,
        makerSource, takerSource, botOnly,
        price: maker.price, quantity, tradedAt, sequence: market.tradeSequence,
        liquidityProvider: maker.botId || bot ? "bot" : isOperator(maker) || String(maker.userId) === EXCHANGE_WALLET_ID
          || String(userId) === EXCHANGE_WALLET_ID ? "matths" : undefined,
      }).save({ session });
      await applyFill(maker, trade, makerFee, session);
      await applyFill(order, trade, takerFee, session);
      if (isOperator(maker) && maker.action === "open") {
        if (maker.scheduledLiquidity) market.liquidityPlan.openingFilledAt = tradedAt;
        else if (!maker.marketMakerQuoteKey) market.marketMakerUsedSnapshot = maker.mpiSnapshotId;
        await cancelOperatorOrders(market, session, tradedAt, { action: "open" });
      }
      await collectFees(totalFee, session);
      const opens = Number(maker.action === "open") + Number(order.action === "open");
      market.escrow += (opens - 1) * 1000 * TP_SCALE * trade.quantity;
      if (botOnly) market.botOnlyVolume = (market.botOnlyVolume ?? 0) + quantity;
      else market.volume += quantity;
      if ((!botOnly || usesIndependentTraderWallets(market))
        && (!market.lastTradeAt || market.lastTradeAt <= trade.tradedAt)) {
        market.lastPrice = trade.price;
        market.lastTradeAt = trade.tradedAt;
      }
    }
    if (!bot?.passive) {
      const referenceAt = clock();
      await recordReference(market, referenceAt, session, replay,
        replayContext?.at === +referenceAt ? replayContext.snapshot : undefined);
    }
    if (order.status !== "cancelled") await releaseFeeReserve(order, feeReserveFor(order, "maker"), session);
    if (!replay || order.isModified()) await order.save({ session });
    if (!replay || market.isModified()) await market.save({ session });
    return order;
  });
}

async function cancel(order, session, at, actorId) {
  if (order.status !== "working") return;
  if (order.action === "open") {
    await creditMarket(order.marketId, order.userId, collateral(order.direction, order.price, order.remaining), session);
  }
  await releaseFeeReserve(order, 0, session);
  order.status = "cancelled";
  order.cancelledAt = at;
  if (actorId) order.cancelledBy = actorId;
  await order.save({ session });
  if (sourceOf(order) === "BOT") await returnUnusedTraderFunds(order, session);
}

async function returnUnusedTraderFunds(order, session) {
  const { marketId, userId } = order;
  const wallet = await ExchangeWallet.findById(userId).session(session).lean();
  if (String(wallet?.parentWalletId) !== EXCHANGE_WALLET_ID) return;
  if (await ExchangePosition.exists({ marketId, userId }).session(session)) return;
  if (await ExchangeOrder.exists({ marketId, userId, status: "working" }).session(session)) return;
  const account = await ExchangeAccount.findOne({ marketId, userId, releasedAt: null }).session(session);
  if (!account?.cash) return;
  const released = account.cash;
  account.allocated -= released;
  account.cash = 0;
  await account.save({ session });
  await ExchangeWallet.updateOne({ _id: EXCHANGE_WALLET_ID }, { $inc: { available: released } }, { session });
}

async function cancelFundedBotOrders(marketId, session, at, filter = {}) {
  const orders = await ExchangeOrder.find({ marketId, botId: { $ne: null },
    status: "working", ...filter }).session(session);
  for (const order of orders) await cancel(order, session, at);
  return orders.length > 0;
}

async function initializeBotFunding(marketId, now, existingSession, replay = false) {
  await runInTransaction(existingSession, replay, async (session) => {
    const market = await lockMarket(marketId, session, replay);
    if (await exchangeAutomationDisabled(session, market)) return;
    await ExchangeWallet.updateOne({ _id: EXCHANGE_WALLET_ID },
      { $setOnInsert: { available: 0, collectedFees: 0 } }, { upsert: true, session });
    const result = await ExchangeWallet.updateOne({ _id: EXCHANGE_WALLET_ID, botFundingAt: null },
      { $set: { botFundingAt: now }, $inc: { available: BOT_INITIAL_FUNDING } }, { session });
    if (result.modifiedCount) await ExchangeEvent.create([{
      marketId, at: now, action: "bot-initial-funding", detail: { amountTp: BOT_INITIAL_FUNDING / TP_SCALE },
    }], { session });
  });
}

async function maintainFundedBotOrders(market, now, clock = () => now, options = {}) {
  if (isBootstrap(market)) {
    const changed = await maintainBootstrapTraders(market, now, clock, options);
    if (isLiveWeeklyBootstrap(market) && !options.replay && !options.session && publicState(market, now) === "open") {
      const depthChanged = await maintainBotDepth(market, clock);
      return changed || depthChanged;
    }
    return changed;
  }
  if (options.replay) throw new Error("Historical Exchange events require a bootstrap market");
  if (!market.botParticipation) return;
  const marketId = market._id;
  const closed = publicState(market, now) !== "open" || market.marketMakerEnabled === false;
  const filter = { marketId, userId: EXCHANGE_WALLET_ID, botId: { $ne: null }, status: "working",
    ...(closed ? {} : { expiresAt: { $lte: now } }) };
  if (await ExchangeOrder.exists(filter)) {
    await mongoose.connection.transaction(async (session) => {
      const current = await lockMarket(marketId, session);
      const at = clock();
      const cancelAll = publicState(current, at) !== "open" || current.marketMakerEnabled === false;
      await cancelFundedBotOrders(marketId, session, at, cancelAll ? {} : { expiresAt: { $lte: at } });
    });
  }
  if (closed) return;
  const scheduled = dueBotOrder(market, now);
  if (!scheduled) return;
  const commandId = `weekly-bot-${scheduled.botId}`;
  if (await ExchangeOrder.exists({ userId: EXCHANGE_WALLET_ID, commandId })) return;
  const snapshot = await latestPublishedMpi(market, now);
  const bot = snapshot ? dueBotOrder(market, now, snapshot.mpi) : scheduled;
  if (!await ExchangeWallet.exists({ _id: EXCHANGE_WALLET_ID, botFundingAt: { $ne: null } })) {
    await initializeBotFunding(marketId, now);
  }
  try {
    await submitOrder({ marketId, userId: EXCHANGE_WALLET_ID, clock, bot,
      input: { commandId, action: "open", direction: bot.direction, price: bot.price, quantity: 1 } });
  } catch (cause) {
    if (cause.status !== 409) throw cause;
  }
}

async function fundTrader(marketId, userId, order, session) {
  const wallet = await ExchangeWallet.findById(userId).session(session).lean();
  if (wallet && String(wallet.parentWalletId) !== EXCHANGE_WALLET_ID) throw new Error("Trading bot wallet owner mismatch");
  const account = await ExchangeAccount.findOne({ marketId, userId, releasedAt: null }).session(session).lean();
  const required = collateral(order.direction, order.price, order.quantity);
  const transfer = Math.max(0, required - (wallet?.available ?? 0) - (account?.cash ?? 0));
  if (!transfer) return;
  await debitWallet(EXCHANGE_WALLET_ID, transfer, session);
  await ExchangeWallet.updateOne({ _id: userId }, {
    $setOnInsert: { parentWalletId: EXCHANGE_WALLET_ID }, $inc: { available: transfer },
  }, { upsert: true, session, setDefaultsOnInsert: false });
}

function botDepthEnd(market, snapshot) {
  return Math.min(+snapshot.sampledAt + MM_SNAPSHOT_MAX_AGE, +traderStopAt(market) - BOT_HOLDING_PERIOD);
}

function botDepthAvailable(market, snapshot, now) {
  return isLiveWeeklyBootstrap(market) && publicState(market, now) === "open" && tradersEnabledAt(market, now)
    && !mpiPipelineStale(market, now) && (market.marketMakerEnabled === false || market.marketMakerDecision?.mode !== "halted")
    && snapshot?.populationCount >= BOT_DEPTH_MIN_POPULATION
    && snapshot.mpi >= BOT_DEPTH_MIN_PRICE && snapshot.mpi <= BOT_DEPTH_MAX_PRICE
    && +now < botDepthEnd(market, snapshot);
}

async function maintainBotDepth(market, clock) {
  const marketKey = String(market._id);
  const now = clock();
  if (+now - (botDepthRefreshedAt.get(marketKey) ?? -Infinity) < BOT_DEPTH_REFRESH_MS) return false;
  const changed = await mongoose.connection.transaction(async (session) => {
    const current = await lockMarket(market._id, session);
    const at = clock();
    const filter = { marketId: current._id, ...botDepthOrderFilter, status: "working" };
    const existing = await ExchangeOrder.find(filter).sort({ acceptedAt: 1, sequence: 1 }).session(session);
    const snapshot = await exchangeAutomationDisabled(session, current) ? null : await latestPublishedMpi(current, at, session);
    const exam = botDepthAvailable(current, snapshot, at) ? await openTradingExam(current, at, session, false) : null;
    if (!exam) {
      for (const order of existing) await cancel(order, session, at);
      if (existing.length) await recordReference(current, at, session);
      return existing.length > 0;
    }

    const orders = await ExchangeOrder.find(activeBookOrders(current._id, at)).session(session).lean();
    const quotes = botDepthQuotes(snapshot.mpi, snapshot.populationCount, orders.filter((order) => !isBotDepthOrder(order)));
    const retained = new Set();
    const retainedIds = new Set();
    const endsAt = botDepthEnd(current, snapshot);
    let changed = false;
    for (const order of existing) {
      const key = depthSlot(order);
      if (retained.has(key) || order.expiresAt <= at || !quotes.some((quote) => depthSlotForQuote(quote) === key && quote.price === order.price)) {
        await cancel(order, session, at);
        changed = true;
        continue;
      }
      retained.add(key);
      retainedIds.add(String(order._id));
      const needsRenewal = +order.expiresAt - +at < BOT_DEPTH_QUOTE_MS / 2;
      const expiresAt = new Date(Math.min(needsRenewal ? +at + BOT_DEPTH_QUOTE_MS : +order.expiresAt, endsAt));
      if (!order.mpiSnapshotId?.equals(snapshot._id) || +order.expiresAt !== +expiresAt) {
        order.set({ mpiSnapshotId: snapshot._id, expiresAt });
        await order.save({ session });
      }
    }
    const missing = quotes.filter((quote) => !retained.has(depthSlotForQuote(quote)));
    if (!missing.length) {
      if (changed) await recordReference(current, at, session, false, snapshot);
      return changed;
    }

    const bucket = Math.floor(+at / BOT_DEPTH_ORDER_BUCKET_MS);
    const commands = new Map(missing.map((quote) => [depthSlotForQuote(quote),
      `bot-depth-${depthSlotForQuote(quote)}-${current._id}-${bucket}`]));
    const attempts = await ExchangeOrder.find({ marketId: current._id, source: "BOT", commandId: { $in: Array.from(commands.values()) } })
      .select("commandId").session(session).lean();
    const submitted = new Set(attempts.map(({ commandId }) => commandId));
    const roster = await readExamBots(current, snapshot.dataCutoffAt ?? snapshot.sampledAt, session);
    const holdings = await ExchangePosition.find({ marketId: current._id, botId: { $ne: null }, remaining: { $gt: 0 } })
      .select("botId direction remaining").session(session).lean();
    const exposure = new Map();
    for (const row of holdings.concat(orders.filter((order) => order.source === "BOT" && order.action === "open"
      && (!isBotDepthOrder(order) || retainedIds.has(String(order._id)))))) {
      const key = String(row.botId);
      const prior = exposure.get(key);
      exposure.set(key, { quantity: (prior?.quantity ?? 0) + row.remaining,
        direction: !prior || prior.direction === row.direction ? row.direction : "mixed" });
    }
    const eligible = await ExchangeExamBotAttempt.find(botAttemptFilter(current, exam, at)).select("botId").session(session).lean();
    const eligibleBots = new Set(eligible.map(({ botId }) => String(botId)));
    const expiresAt = new Date(Math.min(+at + BOT_DEPTH_QUOTE_MS, endsAt));
    for (const quote of missing) {
      const commandId = commands.get(depthSlotForQuote(quote));
      if (submitted.has(commandId)) continue;
      const traders = roster.filter((bot) => {
        const held = exposure.get(String(bot.botId));
        return eligibleBots.has(String(bot.botId)) &&
          (!held || (held.direction === quote.direction && held.quantity < BOT_DEPTH_POSITION_LIMIT));
      }).sort((left, right) => {
        const leftExposure = exposure.get(String(left.botId));
        const rightExposure = exposure.get(String(right.botId));
        // A trader already exposed on this side cannot quote the other side.
        // Use it before assigning a flat trader that can still quote either side.
        return Number(!leftExposure) - Number(!rightExposure)
          || (leftExposure?.quantity ?? 0) - (rightExposure?.quantity ?? 0)
          || (quote.side === "buy" ? right.score - left.score : left.score - right.score)
          || right.number - left.number;
      });
      for (const trader of traders) {
        const bot = { botId: trader.botId, label: botLabel("TraderBot", trader.number), snapshotId: snapshot._id, expiresAt, passive: true };
        const order = await submitOrder({ marketId: current._id, userId: traderId(trader.botId), clock, bot, session,
          input: { commandId, action: "open", direction: quote.direction, price: quote.price, quantity: 1 } });
        if (!order) continue;
        current.revision = order.sequence;
        const key = String(trader.botId);
        exposure.set(key, { direction: quote.direction, quantity: (exposure.get(key)?.quantity ?? 0) + order.remaining });
        changed = true;
        break;
      }
    }
    if (changed) await recordReference(current, clock(), session);
    return changed;
  });
  if (botDepthRefreshedAt.size >= 100) botDepthRefreshedAt.clear();
  botDepthRefreshedAt.set(marketKey, +now);
  return changed;
}

function depthSlotForQuote({ side, rung }) {
  return `${side}-${rung}`;
}

async function maintainBootstrapTraders(market, now, clock, { session = null, replay = false }) {
  if (replay && (!session?.inTransaction() || market.historicalBootstrap?.status !== "replaying")) {
    throw new Error("Historical Exchange events require an active market transaction");
  }
  const marketId = market._id;
  const managedLive = isLiveWeeklyBootstrap(market);
  const enabled = publicState(market, now) === "open" && tradersEnabledAt(market, now)
    && (!managedLive || !await exchangeAutomationDisabled(session, market));
  const expired = { expiresAt: { $lte: now } };
  let changed = false;
  if (replay) {
    // The historical checkpoint already holds the market lock and uses a fixed clock.
    changed = await cancelFundedBotOrders(marketId, session, now, enabled ? expired : {});
  } else if (await ExchangeOrder.exists({ marketId, source: "BOT", status: "working", ...(enabled ? expired : {}) }).session(session)) {
    changed = await runInTransaction(session, replay, async (transaction) => {
      const current = await lockMarket(marketId, transaction, replay);
      const at = clock();
      const open = publicState(current, at) === "open" && tradersEnabledAt(current, at)
        && (!managedLive || !await exchangeAutomationDisabled(transaction, current));
      return cancelFundedBotOrders(marketId, transaction, at, open ? expired : {});
    });
  }
  if (!enabled) return changed;
  const snapshot = await latestPublishedMpi(market, now, session);
  if (!snapshot || +now - +snapshot.publishAt >= 5 * 60_000) return changed;
  const previous = await ExchangeTick.findOne({ ...publishedMpiFilter(marketId, now), unavailable: { $ne: true },
    publishAt: { $lt: snapshot.publishAt }, mpi: { $ne: null } }).sort({ publishAt: -1 }).select("mpi").session(session).lean();
  const current = managedLive ? await ExchangeMarket.findById(marketId)
    .select("marketMakerDecision marketMakerEnabled").session(session).lean() : null;
  const decision = current?.marketMakerDecision;
  const makerKey = current?.marketMakerEnabled !== false && decision?.mode === "B" && snapshot._id.equals(decision.bookSnapshotId)
    ? decision.quoteKey : undefined;
  const levels = await bookLevels(marketId, now, session, snapshot._id, EXCHANGE_WALLET_ID, false, replay, makerKey);
  const roster = await readExamBots(market, snapshot.dataCutoffAt ?? snapshot.sampledAt, session);
  const holdings = await ExchangePosition.find({ marketId, botId: { $ne: null }, remaining: { $gt: 0 } })
    .select("botId direction openedAt createdAt").sort({ _id: -1 }).session(session).lean();
  const bids = levels.filter((row) => row._id.side === "buy").map((row) => row._id.price);
  const asks = levels.filter((row) => row._id.side === "sell").map((row) => row._id.price);
  const book = { bid: bids.length ? Math.max(...bids) : null, ask: asks.length ? Math.min(...asks) : null };
  const heldByBot = new Map(holdings.map((row) => [String(row.botId), row]));
  const recentlySubmitted = new Set(roster.slice(-4).map((row) => String(row.botId)));
  // Older bots with positions can react too, so they can close before maturity.
  const participants = roster.filter((row) => !row.reconstructedAt
    && (heldByBot.has(String(row.botId)) || recentlySubmitted.has(String(row.botId))));
  const requests = participants.flatMap((examBot) => {
    const held = heldByBot.get(String(examBot.botId));
    const closeDue = held && usesIndependentTraderWallets(market)
      && +now - +(held.openedAt ?? held.createdAt) >= BOT_HOLDING_PERIOD;
    const exit = held?.direction === "long"
      ? { direction: "short", price: book.bid ?? Math.max(1, Math.floor(snapshot.mpi) - 8) }
      : { direction: "long", price: book.ask ?? Math.min(999, Math.ceil(snapshot.mpi) + 8) };
    const signal = closeDue ? exit : traderSignal(examBot, snapshot, previous, book);
    if (!signal || held?.direction === signal.direction) return [];
    const userId = traderId(examBot.botId);
    const commandId = `bootstrap-${snapshot._id}-${userId}`;
    const expiresAt = new Date(Math.min(+snapshot.publishAt + 30 * 60_000, +traderStopAt(market)));
    const bot = { botId: examBot.botId, label: botLabel("TraderBot", examBot.number), snapshotId: snapshot._id, expiresAt };
    const input = { commandId, action: held ? "close" : "open", direction: held?.direction ?? signal.direction,
      price: signal.price, quantity: 1 };
    return [{ userId, bot, input }];
  });
  if (!requests.length) return changed;

  let replayContext;
  let submittedCommands;
  if (replay) {
    const existing = await ExchangeOrder.find({ userId: { $in: requests.map(({ userId }) => userId) },
      commandId: { $in: requests.map(({ input }) => input.commandId) } }).select("userId commandId").session(session).lean();
    submittedCommands = new Set(existing.map(({ userId, commandId }) => `${userId}:${commandId}`));
    if (requests.every(({ userId, input }) => submittedCommands.has(`${userId}:${input.commandId}`))) return changed;
    const exam = await requireOpenWeeklyExam(market, now, session, true);
    const attempts = await ExchangeExamBotAttempt.find({ ...botAttemptFilter(market, exam, now),
      botId: { $in: requests.map(({ bot }) => bot.botId) } }).select("botId").session(session).lean();
    replayContext = { at: +now, snapshot, exam, eligibleBots: new Set(attempts.map(({ botId }) => String(botId))) };
  }

  for (const { userId, bot, input } of requests) {
    if (submittedCommands ? submittedCommands.has(`${userId}:${input.commandId}`)
      : await ExchangeOrder.exists({ userId, commandId: input.commandId }).session(session)) continue;
    if (!usesIndependentTraderWallets(market)
      && !await ExchangeWallet.exists({ _id: EXCHANGE_WALLET_ID, botFundingAt: { $ne: null } }).session(session)) {
      await initializeBotFunding(marketId, now, session, replay);
    }
    try {
      const order = await submitOrder({ marketId, userId, clock, bot, input, session, replay, replayContext });
      changed ||= Boolean(order);
    } catch (cause) {
      // A shared transaction must abort if an order changed state and then failed.
      if (session || cause.status !== 409) throw cause;
    }
  }
  return changed;
}

async function setTradingBotsEnabled(marketId, enabled, actorId, reason, now = new Date()) {
  reason = String(reason || "").trim().slice(0, 300);
  if (!reason) throw error(400, "변경 사유를 입력해 주세요.");
  return mongoose.connection.transaction(async (session) => {
    const market = await lockMarket(marketId, session);
    if (!isBootstrap(market) || market.phase !== "scheduled" || now >= market.closeAt) {
      throw error(409, "마감 전 Bootstrap 회차만 거래 봇을 설정할 수 있습니다.");
    }
    if (enabled && await exchangeAutomationDisabled(session, market)) throw error(409, "Exchange 자동 거래가 중지되었습니다.");
    if (enabled && now >= traderStopAt(market)) throw error(409, "이 회차의 Trading Bot 운영 시간이 끝났습니다.");
    if (market.tradingBotsEnabled === enabled) return;
    market.tradingBotsEnabled = enabled;
    await market.save({ session });
    if (!enabled) await cancelFundedBotOrders(marketId, session, now);
    await ExchangeEvent.create([{ marketId, actorId, at: now, action: enabled ? "trading-bots-enable" : "trading-bots-disable",
      detail: { reason } }], { session });
  });
}

async function cancelOperatorOrders(market, session, at, filter = {}) {
  if (!market.marketMakerId) return;
  const working = await ExchangeOrder.find({
    marketId: market._id, userId: market.marketMakerId, status: "working", ...filter,
  }).session(session);
  for (const order of working) await cancel(order, session, at);
}

function operatorOpenUntil(market, snapshot, plan) {
  const referenceEndsAt = snapshot ? +snapshot.sampledAt + MM_SNAPSHOT_MAX_AGE : +plan.endsAt;
  return Math.min(referenceEndsAt, +market.closeAt - MM_CLOSE_ONLY_WINDOW);
}

function canFillOperatorOrder(market, order, snapshot, plan, now) {
  if (order.marketMakerQuoteKey) return false;
  const matchingReference = snapshot ? order.mpiSnapshotId?.equals(snapshot._id) : plan && order.scheduledLiquidity;
  if (!matchingReference) return false;
  if (order.action === "close") return true;
  if (+now >= operatorOpenUntil(market, snapshot, plan)) return false;
  return snapshot ? !market.marketMakerUsedSnapshot?.equals(snapshot._id) : !plan.openingFilledAt && !plan.stoppingAt;
}

async function recordReference(market, now, session, replay = false, knownSnapshot) {
  if (market.type !== "weekly") return;
  const open = publicState(market, now) === "open";
  const snapshot = open ? (knownSnapshot === undefined ? await latestPublishedMpi(market, now, session) : knownSnapshot) : null;
  const book = open ? await bookLevels(market._id, now, session, snapshot?._id ?? null, EXCHANGE_WALLET_ID,
    Boolean(activeLiquidityPlan(market, now)), replay,
    market.marketMakerEnabled !== false && market.marketMakerDecision?.mode === "B" ? market.marketMakerDecision.quoteKey : undefined) : [];
  const side = (name, sign) => book.filter((row) => row._id.side === name)
    .map((row) => ({ ...row, price: row._id.price })).sort((a, b) => sign * (a.price - b.price));
  const bids = side("buy", -1);
  const asks = side("sell", 1);
  const reference = marketReference(bids[0], asks[0]);
  if (isHistoricalBootstrap(market)) {
    const depth = (levels) => levels.slice(0, 10).map(({ price, quantity }) => ({ price, quantity }));
    reference.bids = depth(bids);
    reference.asks = depth(asks);
  }
  const previous = await ExchangeReference.findOne({ marketId: market._id, at: { $lte: now } })
    .sort({ at: -1, sequence: -1 }).session(session).lean();
  if ((previous?.price ?? null) === reference.price && (previous?.source ?? null) === reference.source
    && isDeepStrictEqual(previous?.bids, reference.bids) && isDeepStrictEqual(previous?.asks, reference.asks)) return;
  await ExchangeReference.create([{ marketId: market._id, at: now, sequence: market.revision, ...reference }], { session });
}

function operatorRiskAllows(positions, candidate) {
  const realized = positions.reduce((sum, row) => sum + row.realized, 0);
  const open = positions.filter((row) => row.remaining > 0);
  const closed = candidate.action === "close" ? open.find((row) => row.direction === candidate.direction) : null;
  if (candidate.action === "close" && !closed) return false;
  if (candidate.action === "open" && open.reduce((sum, row) => sum + row.remaining, 1) > MM_POSITION_LIMIT) return false;
  // From flat, the first opening fill cancels the opposite opening quote. With
  // inventory, an opening and closing fill have opposite P&L effects at each endpoint.
  return [0, 1000].every((settlement) => {
    const pnl = open.reduce((sum, row) => sum + collateral(row.direction, settlement, row.remaining)
      - collateral(row.direction, row.price, row.remaining), realized);
    const change = candidate.action === "open"
      ? collateral(candidate.direction, settlement, 1) - collateral(candidate.direction, candidate.price, 1)
      : collateral(candidate.direction, candidate.price, 1) - collateral(candidate.direction, settlement, 1);
    return pnl >= -MM_LOSS_LIMIT && pnl + change >= -MM_LOSS_LIMIT;
  });
}

function mpiPipelineStale(market, now) {
  return market.mpiCheckedAt ? now - market.mpiCheckedAt > MM_MPI_HEARTBEAT_TIMEOUT
    : now - market.openedAt > MM_MPI_HEARTBEAT_TIMEOUT;
}

async function canExecuteOperatorOrder(market, maker, at, session, replayContext) {
  if (market.marketMakerEnabled === false || !maker.expiresAt || maker.expiresAt <= at
    || await exchangeMarketMakerAutomationDisabled(session, market)) return false;
  const decision = market.marketMakerDecision;
  if (!maker.marketMakerQuoteKey) {
    if (decision?.mode === "halted" || (isLiveWeeklyBootstrap(market) && mpiPipelineStale(market, at))) return false;
    const snapshot = replayContext?.at === +at ? replayContext.snapshot : await latestPublishedMpi(market, at, session);
    return canFillOperatorOrder(market, maker, snapshot, snapshot ? null : activeLiquidityPlan(market, at), at);
  }
  if (decision?.mode !== "B" || maker.marketMakerQuoteKey !== decision.quoteKey || mpiPipelineStale(market, at)
    || !maker.userId.equals(market.marketMakerId) || maker.action === "open" && +at >= +market.closeAt - MM_CLOSE_ONLY_WINDOW) return false;

  const setting = await readMakerSetting(session);
  const budget = setting?.marketMakerPolicy === "B" && riskBudget(setting);
  if (!budget || decision.policyKey !== budgetKey(budget)) return false;
  const latest = await latestPublishedMpi(market, at, session);
  if (String(latest?._id ?? "") !== String(decision.bookSnapshotId ?? "")) return false;
  const exam = await readWeeklyExam(market.examId, session);
  if (!weeklyExamOpenAt(exam, at, false) || +exam.releaseAt !== +market.opensAt
    || +exam.closeAt !== +market.closeAt || !await weeklyExamReady(exam, session)) return false;

  const filter = { marketId: market._id, userId: maker.userId };
  const positions = await ExchangePosition.find(filter).sort({ _id: 1 }).session(session).lean();
  const others = await ExchangeOrder.find({
    ...activeBookOrders(market._id, at), userId: maker.userId, marketMakerQuoteKey: decision.quoteKey, _id: { $ne: maker._id },
  }).session(session).lean();
  const risk = marketMakerReachableRisk({ positions, quotes: [maker, ...others] });
  if (risk.hardLoss <= MM_LOSS_LIMIT && risk.peakPosition <= MM_POSITION_LIMIT) return true;
  if (decision.reason !== "close-only" || maker.action !== "close") return false;
  const held = marketMakerReachableRisk({ positions, quotes: [] });
  return risk.hardLoss <= held.hardLoss && risk.peakPosition <= held.peakPosition;
}

async function makerDecision(market, at, detail, session) {
  const { at: lastAt, ...last } = market.marketMakerDecision.toObject();
  const comparable = (value) => JSON.parse(JSON.stringify(value));
  const changed = !isDeepStrictEqual(comparable(last), comparable(detail));
  if (!changed && lastAt && at - lastAt < MM_B_HORIZON) return;
  market.marketMakerDecision = { at, ...detail };
  await market.save({ session });
  if (changed) await ExchangeEvent.create([{
    marketId: market._id, at, action: "market-maker-decision", detail,
  }], { session });
}

function readMakerSetting(session) {
  return ExchangeSetting.findById("default")
    .select("marketMakerPolicy marketMakerExpectedLossLimitTp marketMakerTailLossLimitTp").session(session).lean();
}

function riskBudget(setting) {
  const mean = setting.marketMakerExpectedLossLimitTp;
  const tail = setting.marketMakerTailLossLimitTp;
  if (!Number.isFinite(mean) || !Number.isFinite(tail) || mean < 0 || tail < mean || tail > MM_LOSS_LIMIT / TP_SCALE) return null;
  return { expectedLossLimit: Math.round(mean * TP_SCALE), tailLossLimit: Math.round(tail * TP_SCALE) };
}

function budgetKey({ expectedLossLimit, tailLossLimit }) {
  return `${expectedLossLimit}:${tailLossLimit}`;
}

async function applyMarketMakerB(market, { snapshot, now, clock, setting, session }) {
  // Current limits apply only to new quotes. Existing positions are read in their
  // ledger order and stay in the same market and wallet.
  if (mpiPipelineStale(market, now)) {
    await cancelOperatorOrders(market, session, now);
    await makerDecision(market, now, { mode: "halted", reason: "pipeline-stale", quoteKey: market.marketMakerDecision?.quoteKey }, session);
    return true;
  }
  const forecast = await loadMarketMakerForecast({ market, snapshot, now, horizonMs: MM_B_HORIZON, session });
  const forecastRow = await recordMarketMakerForecast({ market, snapshot, forecast, at: now, session });
  const detail = {
    mode: "baseline",
    forecastId: forecastRow?._id,
    mark: forecast.mark ?? null,
    p10: forecast.p10 ?? null,
    p90: forecast.p90 ?? null,
    scenarioCount: forecast.validScenarioCount,
    restorableRoundCount: forecast.restorableRoundCount,
    flowWindowCount: forecast.flowWindowCount,
    calibratedRoundCount: forecast.calibratedRoundCount,
    flowOrderCount: forecast.flowOrderCount,
  };
  const budget = riskBudget(setting);
  if (forecast.mark == null || !forecast.flowReady || !budget) {
    detail.reason = forecast.mark == null ? "insufficient-history" : !forecast.flowReady ? "flow-unvalidated" : "risk-policy-unavailable";
    // A market already using B stays fail-closed if a previously valid input is lost.
    // Rollout standby preserves the baseline liquidity policy until B is ready.
    const wasB = Boolean(market.marketMakerDecision?.quoteKey);
    if (wasB) {
      detail.mode = "halted";
      detail.quoteKey = market.marketMakerDecision.quoteKey;
      await cancelOperatorOrders(market, session, now);
    }
    await makerDecision(market, now, detail, session);
    return wasB;
  }

  const userId = market.marketMakerId ?? new mongoose.Types.ObjectId();
  const filter = { marketId: market._id, userId };
  const positions = await ExchangePosition.find(filter).sort({ _id: 1 }).session(session).lean();
  const working = await ExchangeOrder.find({ ...filter, liquidityProvider: "matths", status: "working" }).session(session);
  const bookOrders = await ExchangeOrder.find({ ...activeBookOrders(market._id, now), userId: { $ne: userId } }).session(session).lean();
  const wallet = await ExchangeWallet.findById(userId).session(session).lean();
  const account = await ExchangeAccount.findOne(filter).session(session);
  const balances = [wallet?.available ?? 0, account?.cash ?? 0, account?.allocated ?? 0];
  const reserved = working.reduce((sum, order) => sum + (order.action === "open"
    ? collateral(order.direction, order.price, order.remaining) : 0), 0);
  const tiedUp = positions.reduce((sum, row) => sum + collateral(row.direction, row.price, row.remaining), reserved);
  const realized = positions.reduce((sum, row) => sum + row.realized, 0);
  const missingAccount = !account && reserved > 0;
  const unreconciled = market.marketMakerId
    && (!wallet || wallet.available + (account?.cash ?? 0) + tiedUp !== MM_WALLET_TP + realized);
  if (unreconciled || balances.some((amount) => !Number.isSafeInteger(amount) || amount < 0)
    || missingAccount || account?.releasedAt || working.length > 2
    || working.some((order) => order.remaining !== 1)
    || new Set(working.map((order) => order.side)).size !== working.length) {
    // Mark the decision non-fillable immediately. Where the collateral account is
    // missing, do not fabricate a refund to make the corrupted ledger look whole.
    if (!missingAccount) await cancelOperatorOrders(market, session, now);
    await makerDecision(market, now, { ...detail, mode: "halted", reason: "ledger-inconsistent",
      quoteKey: market.marketMakerDecision?.quoteKey }, session);
    return true;
  }
  const risk = optimizeMarketMakerQuotes({
    forecast, positions, working, bookOrders, now, ...budget, available: (wallet?.available ?? MM_WALLET_TP) + (account?.cash ?? 0),
    hardLossLimit: MM_LOSS_LIMIT, positionLimit: MM_POSITION_LIMIT, opensAllowed: +now < +market.closeAt - MM_CLOSE_ONLY_WINDOW,
  });
  const quoteKey = createHash("sha256").update(JSON.stringify([forecast.inputKey, risk.quotes.map(({ side, action, direction, price, quantity }) =>
    [side, action, direction, price, quantity]), risk.reason])).digest("hex");
  const matches = (order, candidate) => order.status === "working" && order.expiresAt > now
    && order.side === candidate.side && order.action === candidate.action && order.direction === candidate.direction
    && order.price === candidate.price && order.remaining === candidate.quantity;
  for (const order of working) {
    if (!risk.quotes.some((candidate) => matches(order, candidate))) await cancel(order, session, now);
  }
  if (risk.quotes.length && !market.marketMakerId) {
    market.marketMakerId = userId;
    await ExchangeWallet.create([{ _id: userId, available: MM_WALLET_TP }], { session });
  }

  const at = clock();
  for (const candidate of risk.quotes) {
    const until = +market.closeAt - (candidate.action === "open" ? MM_CLOSE_ONLY_WINDOW : 0);
    if (at >= until) continue;
    const expiresAt = new Date(Math.min(+at + MM_B_QUOTE_LIFETIME, until));
    const existing = working.find((order) => matches(order, candidate));
    if (existing) {
      existing.set({ expiresAt, marketMakerQuoteKey: quoteKey, mpiSnapshotId: snapshot?._id, scheduledLiquidity: undefined });
      await existing.save({ session });
      continue;
    }
    market.revision++;
    const order = new ExchangeOrder({ ...candidate, marketId: market._id, userId,
      commandId: `mm-b-${market._id}-${market.revision}-${candidate.side}`,
      remaining: candidate.quantity, status: "working", sequence: market.revision, acceptedAt: at,
      liquidityProvider: "matths", source: "MM", botLabel: "MM1", marketMakerQuoteKey: quoteKey, mpiSnapshotId: snapshot?._id, expiresAt });
    await reserve(market, order, session);
    await order.save({ session });
  }
  const tp = (amount) => Number.isFinite(amount) ? amount / TP_SCALE : undefined;
  await makerDecision(market, now, {
    ...detail, mode: "B", reason: risk.reason, quoteKey, policyKey: budgetKey(budget),
    bookSnapshotId: snapshot?._id, quotes: risk.quotes,
    expectedLossTp: tp(risk.expectedLoss), cvarTp: tp(risk.tailLoss), hardLossTp: tp(risk.hardLoss),
    expectedQuantity: risk.expectedQuantity, collateralRequiredTp: tp(risk.collateralRequired), collateralReleasedTp: tp(risk.collateralReleased),
  }, session);
  if (market.isModified()) await market.save({ session });
  await recordReference(market, at, session, false);
  return true;
}

async function maintainMarketMaker(marketId, clock = () => new Date(), {
  session: existingSession, replay = false, quoteThrough, includeExisting = false,
} = {}) {
  if (quoteThrough != null && (!replay || !Number.isFinite(+quoteThrough))) {
    throw new Error("Only historical Exchange events can extend the quote clock");
  }
  const automatedOnly = replay && !includeExisting;
  return runInTransaction(existingSession, replay, async (session) => {
    const market = await lockMarket(marketId, session, replay);
    const now = clock();
    if (market.type !== "weekly" || !market.openedAt) return;
    const exam = await readWeeklyExam(market.examId, session);
    const liveWeekly = isLiveWeeklyBootstrap(market);
    const enabled = market.marketMakerEnabled !== false && publicState(market, now) === "open"
      && weeklyExamOpenAt(exam, now, replay) && +exam.releaseAt === +market.opensAt && +exam.closeAt === +market.closeAt
      && !await exchangeMarketMakerAutomationDisabled(session, market) && await weeklyExamReady(exam, session);
    if (enabled && liveWeekly && mpiPipelineStale(market, now)) {
      await cancelOperatorOrders(market, session, now);
      await makerDecision(market, now, { mode: "halted", reason: "pipeline-stale", quoteKey: market.marketMakerDecision?.quoteKey }, session);
      return;
    }
    const snapshot = enabled ? await latestPublishedMpi(market, now, session) : null;
    const setting = replay ? null : await readMakerSetting(session);
    if (setting?.marketMakerPolicy === "B") {
      if (!enabled) {
        if (market.marketMakerDecision?.mode === "B") {
          await makerDecision(market, now, { mode: "halted", reason: "market-unavailable", quoteKey: market.marketMakerDecision.quoteKey }, session);
        }
      } else if (liveWeekly && fadeAt(market, market.closeAt).weight > 0) {
        await makerDecision(market, now, { mode: "baseline", reason: "weighted-settlement-unvalidated" }, session);
      } else if (await applyMarketMakerB(market, { snapshot, now, clock, setting, session })) return;
    } else if (!replay && market.marketMakerDecision?.mode && market.marketMakerDecision.reason !== "baseline-selected") {
      await makerDecision(market, now, { mode: "baseline", reason: "baseline-selected" }, session);
    }
    const plan = enabled && !snapshot ? activeLiquidityPlan(market, now) : null;
    if (!snapshot && !plan) {
      await cancelOperatorOrders(market, session, now);
      await recordReference(market, now, session, automatedOnly, enabled && replay ? snapshot : undefined);
      return;
    }

    const userId = market.marketMakerId || new mongoose.Types.ObjectId();
    const filter = { marketId: market._id, userId };
    const positions = await ExchangePosition.find(filter).sort({ _id: 1 }).session(session).lean();
    const working = await ExchangeOrder.find({ ...filter, status: "working" }).session(session);
    if (working.some((order) => order.expiresAt <= now)) {
      await recordReference(market, now, session, automatedOnly, replay ? snapshot : undefined);
    }
    const levels = await bookLevels(market._id, now, session, snapshot?._id ?? null, undefined, Boolean(plan), automatedOnly);
    const manualOrders = await ExchangeOrder.find({ ...activeBookOrders(market._id, now),
      $and: [automatedOnly ? { source: "BOT" } : { $or: [{ userId: EXCHANGE_WALLET_ID }, { source: "BOT" }] }] })
      .select("side price").session(session).lean();
    const net = positions.reduce((sum, row) => sum + (row.direction === "long" ? row.remaining : -row.remaining), 0);
    const center = (snapshot?.mpi ?? plan.referencePrice) - 4 * net;
    const halfSpread = snapshot ? Math.max(8, Math.ceil(40 / Math.sqrt(snapshot.populationCount))) : 40;
    const reference = snapshot ? { mpiSnapshotId: snapshot._id } : { scheduledLiquidity: true };
    let candidates = [
      { side: "buy", direction: net < 0 ? "short" : "long", action: net < 0 ? "close" : "open", price: Math.floor(center - halfSpread) },
      { side: "sell", direction: net > 0 ? "long" : "short", action: net > 0 ? "close" : "open", price: Math.ceil(center + halfSpread) },
    ];
    if (liveWeekly && snapshot) {
      // If an ordinary quote already owns the top price, join the depth
      // one tick behind it rather than removing this side entirely.
      candidates = candidates.map((candidate) => {
        const buy = candidate.side === "buy";
        const students = levels.filter((row) => row.quantity > row.operatorQuantity);
        const sameSide = students.filter((row) => row._id.side === candidate.side).map((row) => row._id.price);
        const bestSame = (buy ? Math.max : Math.min)(...sameSide);
        const oppositePrices = students.filter((row) => row._id.side !== candidate.side).map((row) => row._id.price)
          .concat(manualOrders.filter((row) => row.side !== candidate.side).map((row) => row.price));
        const bestOpposite = (buy ? Math.min : Math.max)(...oppositePrices);
        const oneTick = buy ? -1 : 1;
        const bounds = [bestSame, bestOpposite].filter(Number.isFinite).map((value) => value + oneTick);
        const price = (buy ? Math.min : Math.max)(candidate.price, ...bounds);
        return { ...candidate, price };
      }).filter((candidate) => Math.abs(candidate.price - center) <= Math.max(halfSpread * 2, 24));
    }
    candidates = candidates.filter((candidate) => {
      if (candidate.price < 1 || candidate.price > 999 || !operatorRiskAllows(positions, candidate)) return false;
      if (!canFillOperatorOrder(market, { ...candidate, ...reference }, snapshot, plan, now)) return false;
      if (manualOrders.some((row) => row.side !== candidate.side
        && (candidate.side === "buy" ? row.price <= candidate.price : row.price >= candidate.price))) return false;
      return !levels.some((row) => row.quantity > row.operatorQuantity && (
        row._id.side === candidate.side
          ? candidate.side === "buy" ? row._id.price >= candidate.price : row._id.price <= candidate.price
          : candidate.side === "buy" ? row._id.price <= candidate.price : row._id.price >= candidate.price
      ));
    });
    if (liveWeekly && candidates.length) {
      const safe = (quotes) => {
        const risk = marketMakerReachableRisk({ positions, quotes });
        return risk.hardLoss <= MM_LOSS_LIMIT && risk.peakPosition <= MM_POSITION_LIMIT;
      };
      const asQuotes = (quotes) => quotes.map((quote) => ({ ...quote, quantity: 1 }));
      if (!safe(asQuotes(candidates))) candidates = candidates.filter((candidate) => candidate.action === "close"
        && safe(asQuotes([candidate])));
    }

    for (const order of working) {
      const candidate = candidates.find((row) => row.side === order.side);
      if (order.expiresAt <= now || !candidate || order.action !== candidate.action || order.direction !== candidate.direction
        || order.price !== candidate.price || !canFillOperatorOrder(market, order, snapshot, plan, now)) {
        await cancel(order, session, now);
      }
    }
    if (candidates.length && !market.marketMakerId) {
      market.marketMakerId = userId;
      await market.save({ session });
      await ExchangeWallet.create([{ _id: userId, available: MM_WALLET_TP }], { session });
    }

    for (const candidate of candidates) {
      const at = clock();
      if (publicState(market, at) !== "open") break;
      // Between scheduled replay events the existing quote receives the same
      // renewals it would have received from the live maintenance loop.
      const renewedThrough = Math.max(+at, +(quoteThrough ?? at));
      const expiresAt = new Date(Math.min(renewedThrough + MM_QUOTE_LIFETIME, +market.closeAt, plan ? +plan.endsAt : Infinity,
        candidate.action === "open" ? operatorOpenUntil(market, snapshot, plan) : Infinity));
      if (expiresAt <= at) continue;
      const existing = working.find((order) => order.status === "working" && order.side === candidate.side);
      if (existing) {
        if (replay && +existing.expiresAt === +expiresAt) continue;
        existing.expiresAt = expiresAt;
        await existing.save({ session });
        continue;
      }
      const order = new ExchangeOrder({ ...candidate, marketId: market._id, userId, commandId: randomUUID(),
        quantity: 1, remaining: 1, status: "working", sequence: market.revision, acceptedAt: at,
        liquidityProvider: "matths", source: "MM", botLabel: "MM1", ...reference, expiresAt });
      if (candidate.action === "open") {
        const account = await ExchangeAccount.findOne(filter).session(session);
        const wallet = await ExchangeWallet.findById(userId).session(session).lean();
        if (collateral(order.direction, order.price, 1) > (account?.cash ?? 0) + (wallet?.available ?? 0)) continue;
        const knownFunding = replay ? { account: account ?? new ExchangeAccount(filter), wallet } : undefined;
        await reserve(market, order, session, knownFunding);
      }
      await order.save({ session });
    }
    const at = clock();
    await recordReference(market, at, session, automatedOnly, replay && +at === +now ? snapshot : undefined);
  });
}

async function reconcileHistoricalBook(marketId, clock, { session, replay } = {}) {
  if (replay !== true || !session?.inTransaction()) {
    throw new Error("Historical Exchange handoff requires an active replay transaction");
  }
  const market = await lockMarket(marketId, session, true);
  const at = clock();
  const existing = { ...activeBookOrders(marketId, at), $nor: automatedOrder.$or };
  const bid = await ExchangeOrder.findOne({ ...existing, side: "buy" }).sort({ price: -1 }).select("price").session(session).lean();
  const ask = await ExchangeOrder.findOne({ ...existing, side: "sell" }).sort({ price: 1 }).select("price").session(session).lean();
  const conflicts = [{ expiresAt: { $lte: at } }];
  if (bid) conflicts.push({ side: "sell", price: { $lte: bid.price } });
  if (ask) conflicts.push({ side: "buy", price: { $gte: ask.price } });
  const orders = await ExchangeOrder.find({
    marketId, status: "working", $and: [automatedOrder, { $or: conflicts }],
  }).session(session);
  for (const order of orders) await cancel(order, session, at);
  await maintainMarketMaker(market._id, clock, { session, replay: true, includeExisting: true });
}

async function scheduleMarketLiquidity(marketId, input, actorId, clock = () => new Date()) {
  const startsAt = seoulDate(input.startsAt);
  const endsAt = seoulDate(input.endsAt);
  const referencePrice = integer(input.referencePrice, 1, 999, "운영자 기준가");
  const reason = String(input.reason || "").trim().slice(0, 300);
  if (!reason || startsAt >= endsAt) throw error(400, "호가 시작·종료 시각과 설정 사유를 확인해 주세요.");

  return mongoose.connection.transaction(async (session) => {
    const market = await lockMarket(marketId, session);
    const now = clock();
    if (await exchangeMarketMakerAutomationDisabled(session, market)) throw error(409, "Market Maker 자동 호가가 중지되었습니다.");
    if (market.botParticipation && !isBootstrap(market) && !await exchangeAutomationDisabled(session, market)) {
      throw error(409, "운영 봇 참여 회차는 시간별 운영 봇이 호가를 공급합니다.");
    }
    if (market.type !== "weekly" || market.phase !== "scheduled" || startsAt < market.opensAt
      || endsAt > market.closeAt || endsAt <= now) {
      throw error(409, "주간 시장 거래 시간 안에서 호가 일정을 설정해 주세요.");
    }
    if (!await User.exists({ _id: actorId, role: "admin" }).session(session)) {
      throw error(403, "관리자 계정으로 운영자 호가 일정을 설정할 수 있습니다.");
    }
    const openingFilledAt = market.liquidityPlan?.openingFilledAt;
    await cancelOperatorOrders(market, session, now, { scheduledLiquidity: true });
    market.liquidityPlan = { startsAt, endsAt, referencePrice, openingFilledAt };
    await market.save({ session });
    await recordReference(market, now, session);
    await ExchangeEvent.create([{ marketId, actorId, at: now, action: "liquidity-scheduled",
      detail: { startsAt, endsAt, referencePrice, reason } }], { session });
  });
}

async function stopMarketLiquidity(marketId, actorId, clock = () => new Date()) {
  return mongoose.connection.transaction(async (session) => {
    const market = await lockMarket(marketId, session);
    const now = clock();
    const plan = market.liquidityPlan;
    if (market.type !== "weekly" || market.phase !== "scheduled" || !plan?.endsAt || plan.endsAt <= now
      || market.closeAt <= now) throw error(409, "종료할 운영자 호가 일정이 없습니다.");
    if (!await User.exists({ _id: actorId, role: "admin" }).session(session)) {
      throw error(403, "관리자 계정으로 운영자 호가를 종료할 수 있습니다.");
    }
    if (plan.stoppingAt) return;
    plan.stoppingAt = now;
    plan.endsAt = new Date(Math.min(+plan.endsAt, +market.closeAt, +now + LIQUIDITY_CLOSE_ONLY_MS));
    await cancelOperatorOrders(market, session, now, {
      scheduledLiquidity: true, ...(plan.startsAt <= now ? { action: "open" } : {}),
    });
    if (plan.startsAt > now) plan.endsAt = now;
    await market.save({ session });
    await recordReference(market, now, session);
    await ExchangeEvent.create([{ marketId, actorId, at: now, action: "liquidity-stop",
      detail: { endsAt: plan.endsAt } }], { session });
  });
}

async function saveMarketMakerBudgets(input, actorId, now = new Date()) {
  const parse = (value) => /^\d+(?:\.\d{1,2})?$/.test(String(value).trim()) ? Number(value) : null;
  const marketMakerExpectedLossLimitTp = parse(input.expectedLossTp);
  const marketMakerTailLossLimitTp = parse(input.tailLossTp);
  const reason = String(input.reason ?? "").trim().slice(0, 300);
  const budget = { marketMakerExpectedLossLimitTp, marketMakerTailLossLimitTp };
  if (!reason || !riskBudget(budget)) throw error(400, "0에서 1,000 TP 사이의 기대 손실·CVaR 한도와 설정 사유를 확인해 주세요.");
  return mongoose.connection.transaction(async (session) => {
    if (!await User.exists({ _id: actorId, role: "admin" }).session(session)) throw error(403, "운영자만 위험 한도를 설정할 수 있습니다.");
    const result = await ExchangeSetting.updateOne({ _id: "default", marketMakerPolicy: "B" },
      { $set: budget }, { session });
    if (!result.matchedCount) throw error(409, "Market Maker B 정책이 선택된 상태에서 위험 한도를 설정할 수 있습니다.");
    if (result.modifiedCount) await ExchangeEvent.create([{
      actorId, at: now, action: "market-maker-risk-budget", detail: { ...budget, reason },
    }], { session });
  });
}

async function setMarketMakerEnabled(marketId, enabled, actorId, reason, now = new Date()) {
  reason = String(reason || "").trim().slice(0, 300);
  if (!reason) throw error(400, "변경 사유를 입력해 주세요.");
  return mongoose.connection.transaction(async (session) => {
    const market = await lockMarket(marketId, session);
    if (market.type !== "weekly" || market.phase !== "scheduled" || now >= market.closeAt) {
      throw error(409, "마감 전 주간 시장에서 운영자 호가를 설정할 수 있습니다.");
    }
    if (enabled && await exchangeMarketMakerAutomationDisabled(session, market)) throw error(409, "Market Maker 자동 호가가 중지되었습니다.");
    market.marketMakerEnabled = enabled;
    await market.save({ session });
    if (!enabled) {
      await cancelOperatorOrders(market, session, now);
      if (market.botParticipation && !isBootstrap(market)) await cancelFundedBotOrders(marketId, session, now);
    }
    await recordReference(market, now, session);
    await ExchangeEvent.create([{ marketId, actorId, at: now, action: enabled ? "mm-enable" : "mm-disable", detail: { reason } }], { session });
  });
}

async function setPaused(marketId, paused, actorId, reason) {
  reason = String(reason || "").trim().slice(0, 300);
  if (!reason) throw error(400, "중지·재개 사유를 입력해 주세요.");
  return mongoose.connection.transaction(async (session) => {
    const market = await lockMarket(marketId, session);
    const now = new Date();
    if (market.phase !== "scheduled" || now >= market.closeAt) {
      throw error(409, "종료된 시장은 중지·재개할 수 없습니다.");
    }
    market.set({ paused, reason });
    await market.save({ session });
    if (paused) {
      await cancelOperatorOrders(market, session, now);
      if (market.botParticipation || isBootstrap(market)) await cancelFundedBotOrders(marketId, session, now);
    }
    await recordReference(market, now, session);
    await ExchangeEvent.create([{ marketId, actorId, at: now, action: paused ? "pause" : "resume", detail: { reason } }], { session });
  });
}

async function cancelOrder({ orderId, userId, actorId, clock = () => new Date(), session: existingSession, replay = false }) {
  if (String(userId) === EXCHANGE_WALLET_ID && !actorId) throw error(403, "운영 월렛 주문에는 관리자 계정이 필요합니다.");
  return runInTransaction(existingSession, replay, async (session) => {
    const order = await ExchangeOrder.findOne({ _id: orderId, userId }).session(session);
    if (!order) throw error(404, "주문을 찾을 수 없습니다.");
    const market = await lockMarket(order.marketId, session, replay);
    const at = clock();
    await cancel(order, session, at, actorId);
    await recordReference(market, at, session, replay);
    return order;
  });
}

async function expireOrders(marketId, now) {
  const working = await ExchangeOrder.find({ marketId, status: "working" }).select("_id").limit(50).lean();
  if (!working.length) return;
  await mongoose.connection.transaction(async (session) => {
    const market = await lockMarket(marketId, session);
    if (market.phase === "scheduled" && now < market.closeAt) return;
    const orders = await ExchangeOrder.find({ _id: { $in: working.map((row) => row._id) }, status: "working" }).session(session);
    for (const order of orders) await cancel(order, session, now);
  });
}

async function recordDecision(market, decision, actorId, now, session) {
  market.set({ ...decision, decisionAt: now, phase: "settling", paused: true });
  await cancelOperatorOrders(market, session, now);
  await market.save({ session });
  await ExchangeEvent.create([{
    marketId: market._id, actorId, at: now, action: decision.decision, detail: decision,
  }], { session });
  return market;
}

async function decide(marketId, decision, actorId, now = new Date()) {
  return mongoose.connection.transaction(async (session) => {
    const market = await lockMarket(marketId, session);
    if (market.phase !== "scheduled") throw error(409, "정산 또는 취소 결정이 이미 등록되었습니다.");
    if (decision.decision === "normal" && now < market.closeAt) throw error(409, "거래 마감 뒤에만 정산할 수 있습니다.");
    return recordDecision(market, decision, actorId, now, session);
  });
}

async function registerResult({ marketId, input, actorId, now = new Date() }) {
  const market = await ExchangeMarket.findById(marketId).lean();
  if (!market) throw error(404, "선물시장을 찾을 수 없습니다.");
  if (market.type === "weekly") throw error(409, "주간 시장은 공식 채점 기록으로 정산합니다.");
  const average = String(input.average || "").trim();
  const population = market.population || String(input.population || "").trim().slice(0, 200);
  const settlementSource = market.settlementSource || String(input.source || "").trim().slice(0, 200);
  const resultPublishedAt = seoulDate(input.publishedAt);
  let resultUrl;
  try { resultUrl = new URL(String(input.resultUrl)); } catch { throw error(400, "성적 발표 링크를 확인해 주세요."); }
  if (!/^\d{1,3}(?:\.\d{1,3})?$/.test(average) || Number(average) > 100 || !population || !settlementSource
    || !/^https?:$/.test(resultUrl.protocol) || resultUrl.username || resultUrl.password || resultUrl.href.length > 1000
    || !Number.isFinite(+resultPublishedAt) || resultPublishedAt > now || resultPublishedAt < market.opensAt) {
    throw error(400, "평균 원점수(0–100점), 출처, 모집단, 유효한 발표 시각을 입력해 주세요.");
  }
  return decide(marketId, { decision: "normal", settlement: Math.round(Number(average) * 1000) / 100,
    settlementSource, population, resultUrl: resultUrl.href, resultPublishedAt }, actorId, now);
}

async function voidMarket(marketId, actorId, reason) {
  reason = String(reason || "").trim().slice(0, 300);
  if (!reason) throw error(400, "시장 취소 사유를 입력해 주세요.");
  return decide(marketId, { decision: "void", reason }, actorId);
}

async function settleAccount(marketId, accountId, now) {
  await mongoose.connection.transaction(async (session) => {
    const market = await lockMarket(marketId, session);
    if (market.phase !== "settling") return;
    const account = await ExchangeAccount.findOne({ _id: accountId, marketId, releasedAt: null }).session(session);
    if (!account) return;
    const positions = await ExchangePosition.find({ marketId, userId: account.userId, remaining: { $gt: 0 } }).session(session);
    let payout = 0;
    for (const position of positions) {
      if (market.decision === "normal") {
        const perContract = Math.round(market.settlement * TP_SCALE);
        const proceeds = (position.direction === "long" ? perContract : 1000 * TP_SCALE - perContract) * position.remaining;
        position.realized += proceeds - collateral(position.direction, position.price, position.remaining);
        payout += proceeds;
      }
      position.remaining = 0;
      position.closedAt = now;
      await position.save({ session });
    }
    const credited = market.decision === "void" ? account.allocated : account.cash + payout;
    if (market.decision === "normal") market.escrow -= payout;
    const wallet = await ExchangeWallet.findById(account.userId).session(session).lean();
    await ExchangeWallet.updateOne({ _id: wallet?.parentWalletId ?? account.userId }, { $inc: { available: credited } }, { session });
    account.releasedAt = now;
    account.credited = credited;
    account.cash = 0;
    await account.save({ session });
    await market.save({ session });
  });
}

async function decideWeeklyMarket(marketId, now) {
  return mongoose.connection.transaction(async (session) => {
    const market = await lockMarket(marketId, session);
    if (market.phase !== "scheduled") return market;
    const exam = await readWeeklyExam(market.examId, session);
    if (!await weeklyExamReady(exam, session) || +exam.releaseAt !== +market.opensAt || +exam.closeAt !== +market.closeAt) {
      return recordDecision(market, { decision: "void", reason: "정규 모의고사 또는 문제지가 취소되었습니다." }, null, now, session);
    }
    if (now < market.closeAt || !exam.settlementCompletedAt || exam.settlementCompletedAt > now) return market;
    if ((await pendingAttempts(exam, now, session)).length) return market;
    const [summary] = await liveAttemptRows(validAttempts(exam, now), session)
      .append({ $group: { _id: null, total: { $sum: "$score" }, count: { $sum: 1 } } });
    const liveWeekly = isLiveWeeklyBootstrap(market);
    const botWeight = liveWeekly ? fadeAt(market, market.closeAt).weight : isBootstrap(market) ? 0 : 1;
    let bots = [];
    if (botWeight > 0) {
      bots = liveWeekly ? await ExchangeExamBotAttempt.find({
        ...botAttemptFilter(market, exam, market.closeAt), botId: { $ne: null },
      }).select("score").session(session).lean() : submittedBots(market, market.closeAt);
    }
    const humanCount = summary?.count ?? 0;
    const humanScoreSum = summary?.total ?? 0;
    const botScoreSum = bots.reduce((sum, bot) => sum + bot.score, 0);
    const settlement = weightedMpi(humanScoreSum, humanCount, botScoreSum, bots.length, botWeight);
    const decision = settlement !== null ? {
      decision: "normal", settlement, participantCount: humanCount + bots.length, botParticipantCount: bots.length,
      ...(liveWeekly ? { settlementBotWeight: botWeight } : {}),
      settlementSource: bots.length ? "주간 모의고사 채점 기록 및 공개 운영 봇 점수" : "맵쓰 주간 모의고사 채점 기록",
    } : { decision: "void", reason: "정산할 유효 응시가 없습니다." };
    await captureMarketMakerHistory(market, { exam, decision, decidedAt: now, session });
    return recordDecision(market, decision, null, now, session);
  });
}

async function processMarket(market, now = new Date()) {
  if (market.phase === "scheduled" && market.type === "weekly") {
    market = await decideWeeklyMarket(market._id, now);
  }
  if (market.phase === "scheduled" && now < market.closeAt) return;
  await expireOrders(market._id, now);
  if (await ExchangeOrder.exists({ marketId: market._id, status: "working" })) return;
  if (market.phase !== "settling") {
    await ExchangeMarket.updateOne({ _id: market._id, phase: "scheduled", closeAt: { $lte: now }, bookClosedAt: null },
      { $set: { bookClosedAt: now } });
    return;
  }

  const accounts = await ExchangeAccount.find({ marketId: market._id, releasedAt: null }).select("_id").limit(50).lean();
  for (const account of accounts) await settleAccount(market._id, account._id, now);

  await mongoose.connection.transaction(async (session) => {
    const current = await lockMarket(market._id, session);
    if (current.phase !== "settling" || await ExchangeAccount.exists({ marketId: current._id, releasedAt: null }).session(session)) return;
    if (current.decision === "normal" && current.escrow !== 0) throw new Error("Exchange settlement escrow does not reconcile");
    current.phase = current.decision === "void" ? "void" : "settled";
    current.settledAt = now;
    current.escrow = 0;
    await current.save({ session });
  });
}

module.exports = { INITIAL_TP, TP_SCALE, collateral, ensureTradeAccess, placeOrder, cancelOrder, registerResult, voidMarket, processMarket, maintainMarketMaker, reconcileHistoricalBook, maintainFundedBotOrders, saveMarketMakerBudgets, setTradingBotsEnabled, scheduleMarketLiquidity, stopMarketLiquidity, setMarketMakerEnabled, setPaused };
