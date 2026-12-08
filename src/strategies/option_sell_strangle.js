const moment = require("moment");
const { logger } = require("winston");
const { sequelize, Position, Order } = require("@models");
const { REDIS, STRATEGY } = require("@constants");
const {
  redisService,
  niftyIndexWatchService: niftyIndex,
  NiftyOptionsWatchService,
} = require("@services");
const {
  todayTimeIst,
  getNiftyWeeklyExpiry,
  isMarketOpen,
  calculateCharges,
  calculateBrokerage,
} = require("@utils");
const BaseStrategy = require("./base_strategy");

const { NIFTY_WEEKLY_EXPIRY } = process.env;

function OptionSellStrangle(strategyId, userId, options) {
  BaseStrategy.call(this, strategyId, userId, options);

  this.strategyName = STRATEGY.OPTION_SELL_STRANGLE;

  const LOT_SIZE = 65;
  const NO_OF_LOTS = 1;
  const QUANTITY = LOT_SIZE * NO_OF_LOTS;

  const OTM_POINTS = 200;
  const TARGET_POINTS = 15;
  const STOPLOSS_POINTS = 15;
  const REENTRY_DELAY_MINUTES = 1;

  const OPTION_TYPES = ["CE", "PE"];

  const watchers = { CE: null, PE: null };
  const legs = { CE: null, PE: null };
  const nextEntryAt = { CE: null, PE: null };

  let processing = false;
  let startRequested = false;
  let resolveInitialization;
  const initializationPromise = new Promise((resolve) => {
    resolveInitialization = resolve;
  });

  const getStrikePrice = (type, indexPrice) => {
    const atm = Math.round(indexPrice / 100) * 100;
    return type === "CE" ? atm + OTM_POINTS : atm - OTM_POINTS;
  };

  const getPremium = (watcher) => {
    const value = watcher?.get("close");
    return Number.isFinite(value) && value > 0 ? value : null;
  };

  const submitMarketOrder = (watcher, tnxType, price) => {
    const tradingSymbol = watcher.get("tradingSymbol");
    const order = {
      tradingSymbol,
      symbol: tradingSymbol,
      exchangeSegment: watcher.get("exchangeSegment"),
      type: watcher.optionType,
      scrip: watcher.scrip,
      tnxType,
      price,
      quantity: QUANTITY,
      productType: "NRML",
      orderType: "MARKET",
    }

    if (tnxType === "BUY" && price <= 0.06) return order;

    return this.serviceProvider.placeMarketOrder(this.userId, order);
  };

  const destroyWatcher = (type) => {
    if (watchers[type]) {
      watchers[type].destroy();
      watchers[type] = null;
    }
  };

  const toPlainObject = (record) =>
    record && (record.toJSON ? record.toJSON() : record);

  const withoutCurrentData = (order) => {
    const { currentData, ...persistedOrder } = order || {};
    return persistedOrder;
  };

  const publishPosition = (channel, position) => {
    if (!this.serverId || !position) return;

    redisService.publish(channel(this.serverId), {
      userId: this.userId,
      position,
    });
  };

  const positionPayload = (leg, updates = {}) => ({
    ...leg.position,
    orders: [leg.entryOrder],
    ...updates,
  });

  const calculateMarkToMarketPnL = (orders) =>
    orders.reduce((pnl, order) => {
      if (!order.currentData) return pnl;

      const currentPrice = order.currentData.get("close");
      const direction = order.tnxType === "SELL" ? -1 : 1;
      const orderPnL = (currentPrice - order.price) * direction;

      const quantity = Number(order.filledQuantity || order.quantity);

      return pnl + orderPnL * quantity;
    }, 0);

  const calculateRealizedPnL = (orders) =>
    orders.reduce((pnl, order) => {
      if (order.tnxType !== "BUY" && order.tnxType !== "SELL") return pnl;

      const quantity = Number(order.filledQuantity || order.quantity);
      const direction = order.tnxType === "SELL" ? 1 : -1;

      return pnl + direction * order.price * quantity;
    }, 0);

  const updatePositionFromOrders = async (leg) => {
    const orders = leg.closedOrders || [leg.entryOrder];
    const isClosed = leg.position.status === "CLOSED";
    const pnl = isClosed
      ? calculateRealizedPnL(orders)
      : calculateMarkToMarketPnL(orders);

    leg.position.pnl = pnl;

    if (isClosed) {
      await Position.update(
        { pnl },
        { where: { id: leg.positionId, status: "CLOSED" } }
      );
    } else if (legs[leg.entryOrder.type] === leg) {
      await saveState();
    }

    publishPosition(
      REDIS.CHANNEL.POSITION.UPDATE,
      positionPayload(leg, { orders, pnl })
    );
  };

  const scheduleOrderUpdate = (data, order, leg) => {
    const orderId = data?.nOrdNo || data?.orderId;
    if (!orderId || typeof this.serviceProvider.getOrder !== "function") return;

    setTimeout(async () => {
      try {
        const session = this.serviceProvider.getTradingSession
          ? await this.serviceProvider.getTradingSession(this.userId)
          : undefined;
        const brokerOrder = await this.serviceProvider.getOrder(orderId, session);
        if (!brokerOrder) {
          throw new Error(`Broker order ${orderId} was not found`);
        }

        const brokerStatus = String(
          brokerOrder.stat || brokerOrder.status || ""
        ).toUpperCase();
        const status = {
          COMPLETE: "FILLED",
          FILLED: "FILLED",
          OPEN: "OPEN",
          PARTIAL: "PARTIAL",
          "PARTIALLY FILLED": "PARTIAL",
          CANCELLED: "CANCELLED",
          REJECTED: "REJECTED",
        }[brokerStatus];
        const executionPrice = Number(brokerOrder.avgPrc || brokerOrder.price);
        const filledQuantity = Number(
          brokerOrder.fldQty || brokerOrder.filledQuantity
        );
        const orderUpdates = {};

        if (status) orderUpdates.status = status;
        if (Number.isFinite(executionPrice) && executionPrice > 0) {
          orderUpdates.price = executionPrice;
          orderUpdates.taxes = calculateCharges(
            executionPrice,
            Number.isFinite(filledQuantity)
              ? filledQuantity
              : order.quantity,
            order.tnxType
          );
        }
        if (Number.isFinite(filledQuantity) && filledQuantity >= 0) {
          orderUpdates.filledQuantity = filledQuantity;
        }

        await Order.update(orderUpdates, { where: { id: order.id } });
        Object.assign(order, orderUpdates);
        await updatePositionFromOrders(leg);
      } catch (error) {
        logger.error("OptionSellStrangle broker order update error:", error);
      }
    }, 2000);
  };

  const getWatcher = (type, strikePrice) => {
    if (
      watchers[type] &&
      watchers[type].strikePrice === strikePrice
    ) {
      return watchers[type];
    }

    destroyWatcher(type);

    watchers[type] = new NiftyOptionsWatchService(
      strikePrice,
      type,
      getNiftyWeeklyExpiry()
    );

    return watchers[type];
  };

  const saveState = async () => {
    this.properties.strangle = {
      legs: Object.fromEntries(
        OPTION_TYPES.map((type) => {
          const leg = legs[type];

          return [
            type,
            leg
              ? {
                positionId: leg.positionId,
                position: leg.position,
                entryOrder: withoutCurrentData(leg.entryOrder),
                strikePrice: leg.strikePrice,
                entryPremium: leg.entryPremium,
                entryTime: leg.entryTime,
              }
              : null,
          ];
        })
      ),
      nextEntryAt: Object.fromEntries(
        OPTION_TYPES.map((type) => [
          type,
          nextEntryAt[type]
            ? nextEntryAt[type].toISOString()
            : null,
        ])
      ),
    };

    await this.savePropertiesToRedis();
  };

  this.initializeProperties = () => {
    this.properties = {
      entryTime: todayTimeIst({ hour: 10, minute: 0 }),
      exitTime: todayTimeIst({ hour: 15, minute: 14 }),
      strangle: {
        legs: { CE: null, PE: null },
        nextEntryAt: { CE: null, PE: null },
      },
    };

    resolveInitialization();
  };

  this.onPropertiesLoad = async (properties) => {
    const state = properties.strangle || {};

    try {
      for (const type of OPTION_TYPES) {
        const savedLeg = state.legs?.[type];

        if (savedLeg?.positionId) {
          const positionRecord = await Position.findOne({
            where: { id: savedLeg.positionId, status: "ACTIVE" },
          });

          if (!positionRecord) {
            nextEntryAt[type] = state.nextEntryAt?.[type]
              ? moment(state.nextEntryAt[type])
              : null;
            continue;
          }

          let entryOrder = savedLeg.entryOrder;
          if (!entryOrder) {
            const entryOrderRecord = await Order.findOne({
              where: {
                positionId: savedLeg.positionId,
                parentId: null,
                tnxType: "SELL",
              },
              order: [["createdAt", "ASC"]],
            });
            entryOrder = toPlainObject(entryOrderRecord);
          }

          if (!entryOrder) continue;
          const watcher = getWatcher(type, savedLeg.strikePrice);

          legs[type] = {
            ...savedLeg,
            positionId: positionRecord.id,
            position: toPlainObject(positionRecord),
            entryOrder: {
              ...entryOrder,
              currentData: watcher,
            },
            watcher,
          };

          publishPosition(
            REDIS.CHANNEL.POSITION.UPDATE,
            positionPayload(legs[type]),
          );
        }

        nextEntryAt[type] = state.nextEntryAt?.[type]
          ? moment(state.nextEntryAt[type])
          : null;
      }
    } catch (error) {
      logger.error("OptionSellStrangle state restore error:", error);
    } finally {
      resolveInitialization();
    }
  };

  const enterLeg = async (type, indexPrice) => {
    if (legs[type]) return;

    const strikePrice = getStrikePrice(type, indexPrice);
    const watcher = getWatcher(type, strikePrice);
    const premium = getPremium(watcher);

    if (premium === null || premium < 2) return;

    const now = todayTimeIst();

    const transaction = await sequelize.transaction();

    try {
      const positionRecord = await Position.create(
        {
          strategyId: this.strategyId,
          status: "ACTIVE",
          name: `OPTION SELL STRANGLE ${type}`,
          description: `SELL ${watcher.scrip}`,
          entryPrice: indexPrice,
          entryTime: now,
          target: TARGET_POINTS * QUANTITY,
          stoploss: -STOPLOSS_POINTS * QUANTITY,
        },
        { transaction }
      );

      const brokerOrder = await submitMarketOrder(watcher, "SELL", premium);
      const orderRecord = await Order.create(
        {
          positionId: positionRecord.id,
          parentId: null,
          exchange: watcher.get("exchangeSegment") || "nse",
          status: "FILLED",
          productType: "NRML",
          orderType: "MARKET",
          userId: this.userId,
          name: `${strikePrice} ${type} ${watcher.optionExpiry}`,
          symbol: watcher.get("tradingSymbol"),
          type,
          scrip: watcher.scrip,
          tnxType: "SELL",
          price: premium,
          brokerage: calculateBrokerage(),
          taxes: calculateCharges(premium, QUANTITY, "SELL"),
          quantity: QUANTITY,
          filledQuantity: QUANTITY,
          serviceProviderUserId: this.userId,
          serviceProviderName: "paper trade",
          ...brokerOrder,
        },
        { transaction }
      );

      await transaction.commit();

      legs[type] = {
        positionId: positionRecord.id,
        position: toPlainObject(positionRecord),
        entryOrder: {
          ...orderRecord.toJSON(),
          currentData: watcher,
        },
        strikePrice,
        entryPremium: premium,
        entryTime: now.toISOString(),
        watcher,
      };

      scheduleOrderUpdate(brokerOrder, legs[type].entryOrder, legs[type]);

      nextEntryAt[type] = null;
      await saveState();
      publishPosition(
        REDIS.CHANNEL.POSITION.NEW,
        positionPayload(legs[type]),
      );

      logger.info(
        `OptionSellStrangle: Entered ${type} ${strikePrice} @ ${premium}`
      );
    } catch (error) {
      if (!transaction.finished) {
        await transaction.rollback();
      }

      logger.error("OptionSellStrangle enterLeg error:", error);
      throw error;
    }
  };

  const exitLeg = async (
    type,
    indexPrice,
    premium,
    allowReentry = true
  ) => {
    const leg = legs[type];
    if (!leg) return;

    const entryOrder = leg.entryOrder;

    const transaction = await sequelize.transaction();

    try {
      const brokerOrder = await submitMarketOrder(leg.watcher, "BUY", premium);
      // Explicit exit-order payload: no copied IDs or timestamps.
      const exitOrderRecord = await Order.create(
        {
          positionId: leg.positionId,
          parentId: entryOrder.id,
          exchange: entryOrder.exchange || "nse",
          status: "FILLED",
          productType: entryOrder.productType || "NRML",
          orderType: entryOrder.orderType || "MARKET",
          userId: this.userId,
          name: entryOrder.name,
          symbol: entryOrder.symbol,
          type: entryOrder.type,
          scrip: entryOrder.scrip,
          tnxType: "BUY",
          price: premium,
          brokerage: calculateBrokerage(),
          taxes: calculateCharges(premium, QUANTITY, "BUY"),
          quantity: QUANTITY,
          filledQuantity: QUANTITY,
          serviceProviderUserId: this.userId,
          serviceProviderName: "paper trade",
          ...brokerOrder,
        },
        { transaction }
      );
      const exitOrder = {
        ...toPlainObject(exitOrderRecord),
        currentData: leg.watcher,
      };
      const closedOrders = [entryOrder, exitOrder];
      const grossPnl = calculateRealizedPnL(closedOrders);

      await Position.update(
        {
          status: "CLOSED",
          pnl: grossPnl,
          exitTime: todayTimeIst(),
          exitPrice: indexPrice,
        },
        {
          where: {
            id: leg.positionId,
            status: "ACTIVE",
          },
          transaction,
        }
      );

      await transaction.commit();

      const closedPosition = positionPayload(leg, {
        status: "CLOSED",
        pnl: grossPnl,
        exitTime: todayTimeIst(),
        exitPrice: indexPrice,
        orders: closedOrders,
      });

      Object.assign(leg.position, {
        status: "CLOSED",
        pnl: grossPnl,
        exitTime: closedPosition.exitTime,
        exitPrice: indexPrice,
      });
      leg.closedOrders = closedOrders;
      scheduleOrderUpdate(brokerOrder, exitOrder, leg);

      legs[type] = null;
      destroyWatcher(type);

      nextEntryAt[type] = allowReentry
        ? todayTimeIst().add(REENTRY_DELAY_MINUTES, "minutes")
        : null;

      await saveState();
      publishPosition(REDIS.CHANNEL.POSITION.UPDATE, closedPosition);

      logger.info(
        `OptionSellStrangle: Exited ${type}, ` +
        `position=${leg.positionId}, pnl=${grossPnl.toFixed(2)}`
      );
    } catch (error) {
      if (!transaction.finished) {
        await transaction.rollback();
      }

      logger.error("OptionSellStrangle exitLeg error:", error);
      throw error;
    }
  };

  const processLeg = async (type, indexPrice, now) => {
    const leg = legs[type];

    if (leg) {
      const premium = getPremium(leg.watcher);
      if (premium === null) return;

      const pnl = calculateMarkToMarketPnL(positionPayload(leg).orders);
      const pnlPoints = pnl / QUANTITY;

      publishPosition(
        REDIS.CHANNEL.POSITION.UPDATE,
        positionPayload(leg, {
          pnl,
          exitPrice: indexPrice,
          currentPrice: premium,
        }),
      );

      if (
        pnlPoints >= TARGET_POINTS ||
        pnlPoints <= -STOPLOSS_POINTS
      ) {
        await exitLeg(type, indexPrice, premium);
      }

      return;
    }

    const { entryTime, exitTime } = this.properties;

    if (now.isBefore(entryTime) || now.isAfter(exitTime)) {
      return;
    }

    if (nextEntryAt[type] && now.isBefore(nextEntryAt[type])) {
      return;
    }

    await enterLeg(type, indexPrice);
  };

  const closeAllLegs = async (indexPrice) => {
    for (const type of OPTION_TYPES) {
      const leg = legs[type];
      if (!leg) continue;

      // Do not fabricate an exit price when a quote is unavailable.
      const premium = getPremium(leg.watcher);
      if (premium === null) continue;

      await exitLeg(type, indexPrice, premium, false);
    }
  };

  this.processMarketTick = async () => {
    if (processing) return;
    processing = true;

    try {
      if (!isMarketOpen()) return;

      const indexPrice = niftyIndex.get("close");
      if (!Number.isFinite(indexPrice) || indexPrice <= 0) return;

      const now = todayTimeIst();

      if (now.isAfter(this.properties.exitTime)) {
        await closeAllLegs(indexPrice);
        return;
      }

      for (const type of OPTION_TYPES) {
        await processLeg(type, indexPrice, now);
      }
    } catch (error) {
      logger.error("OptionSellStrangle strategy error:", error);
    } finally {
      processing = false;
    }
  };

  const baseStart = this.start;
  this.start = () => {
    if (startRequested) return;
    startRequested = true;

    initializationPromise
      .then(baseStart)
      .catch((error) => {
        logger.error("OptionSellStrangle initialization error:", error);
      });
  };

  const baseStop = this.stop;

  this.stop = () => {
    baseStop();

    for (const type of OPTION_TYPES) {
      destroyWatcher(type);
    }
  };
}

module.exports = OptionSellStrangle;
