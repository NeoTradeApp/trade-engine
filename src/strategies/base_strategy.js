const moment = require("moment");
const { logger } = require("winston");
const { sequelize, Position, Order } = require("@models");
const { redisService } = require("@services");
const { REDIS } = require("@constants")
const {
  generateRandomId,
  isMarketOpen,
  isEmpty,
  selectKeys,
  todayTimeIst,
  calculateCharges,
  calculateBrokerage,
  debounce
} = require("@utils");
const { getProviderOrderService } = require("./provider_services");
const { DEFAULT_SERVER_ID } = process.env;

const DEFAULT_MARKET_TICK_INTERVAL_MS = 600;

function BaseStrategy(strategyId, userId, options = {}) {
  this.strategyId = strategyId || generateRandomId(5);
  this.userId = userId;

  this.serviceProvider = getProviderOrderService(options.serviceProvider);

  this.properties = {};

  let marketFeedTimer = null;
  let entryPending = false;
  let exitPending = false;

  this.initializeProperties = () => { };
  this.isEntered = () => !isEmpty(this.position);
  this.checkEntry = () => { };
  this.checkExit = () => { };
  this.onPropertiesLoad = () => { };

  this.updatePnL = () => {
    let pnl = 0;
    this.position.orders.forEach((order) => {
      if (!order.currentData) return;

      const currentPrice = order.currentData.get("close");
      const direction = order.tnxType === "SELL" ? -1 : 1;
      const quantity = Number(order.filledQuantity || order.quantity);

      pnl += (currentPrice - order.price) * direction * quantity;
    });

    this.position.pnl = pnl;
  };

  const submitOrdersToProvider = async (orders = [], position) => {
    return await Promise.all(orders.map(async (order) => {
      if (order.tnxType === "BUY" && order.price <= 0.06) return order;

      const brokerOrder =
        await this.serviceProvider.placeMarketOrder(
          this.userId,
          order,
          async (brokerOrder) => {
            const positionOrder = position.orders.find((_) => _.orderId === brokerOrder.orderId);
            if (!positionOrder) return;

            const orderUpdate = selectKeys(brokerOrder, "price", "status", "filledQuantity");
            orderUpdate.taxes = calculateCharges(
              brokerOrder.price,
              brokerOrder.filledQuantity,
              brokerOrder.tnxType,
            );

            await Order.update(orderUpdate, { where: { id: positionOrder.id } });
            Object.assign(positionOrder, orderUpdate);

            await updatePositionFromOrders(position);
          }
        );

      return { ...order, ...brokerOrder };
    }));
  };

  const parseProperties = {
    entryTime: (time) => moment(time),
    exitTime: (time) => moment(time),
  };

  this.loadPropertiesFromRedis = async () => {
    const userDetails = await redisService.get(REDIS.KEY.USER_INFO(this.userId));
    this.serverId = userDetails?.serverId || DEFAULT_SERVER_ID;

    const propertiesFromRedis = await redisService.get(REDIS.KEY.STRATEGY_PROPERTIES(this.strategyId, this.userId));

    if (propertiesFromRedis) {
      this.properties = propertiesFromRedis;

      Object.entries(parseProperties).forEach(([key, parseFn]) => {
        this.properties[key] = parseFn(this.properties[key]);
      });

      this.onPropertiesLoad(this.properties);
    } else {
      this.initializeProperties();
      this.savePropertiesToRedis();
    }

    this.position = this.properties.position || {};
  };

  this.updateProperties = (props) => {
    Object.assign(this.properties, props);

    if (Object.prototype.hasOwnProperty.call(props, "position")) {
      this.position = props.position;
    }

    this.savePropertiesToRedis();
  };

  this.savePropertiesToRedis = () =>
    redisService.set(REDIS.KEY.STRATEGY_PROPERTIES(this.strategyId, this.userId), this.properties, "8h");

  this.processMarketTick = () => {
    try {
      if (!isMarketOpen()) {
        // stopMarketFeed();
        return;
      }

      if (this.isEntered()) {
        this.updatePnL();
        this.publishPositionToRedis();
        this.checkExit();
      } else {
        const { entryTime, exitTime } = this.properties;
        if (todayTimeIst().isBefore(entryTime) || todayTimeIst().isAfter(exitTime)) return;

        this.checkEntry();
      }
    } catch (error) {
      logger.error("Strategy Error:", this.constructor.name, error);
    }
  };

  const listenMarketFeed = () => {
    marketFeedTimer = setInterval(this.processMarketTick, this.marketTickIntervalMs || DEFAULT_MARKET_TICK_INTERVAL_MS);
  };

  const stopMarketFeed = () => {
    if (!marketFeedTimer) return;

    clearInterval(marketFeedTimer);
    marketFeedTimer = null;
  };

  this.isActive = () => !!marketFeedTimer;
  this.start = () => {
    listenMarketFeed();
  };

  this.stop = () => {
    stopMarketFeed();
  };

  this.enterPosition = async (pos) => {
    if (entryPending || this.isEntered()) return null;

    entryPending = true;
    let transaction;
    try {
      transaction = await sequelize.transaction();
      const positionInDb = await createPosition(pos, transaction);
      const position = { ...positionInDb, ...pos };
      const orders = await submitOrdersToProvider(pos.orders, position);

      const ordersInDb = await createOrders(positionInDb?.id, orders, transaction);
      await transaction.commit();

      orders.forEach((order, index) => {
        order.id = ordersInDb[index]?.id
      });
      position.orders = orders;

      this.updateProperties({ position });

      redisService.publish(REDIS.CHANNEL.POSITION.NEW(this.serverId), {
        userId: this.userId,
        position: position,
      });

      return position;
    } catch (error) {
      if (transaction) await transaction.rollback();
      logger.error("Strategy Error:", this.constructor.name, "enterPosition", error);
      // throw error;
    } finally {
      entryPending = false;
    }
  };

  this.exitPosition = async (position) => {
    if (exitPending || !position || position.status !== "ACTIVE") {
      return null;
    }

    exitPending = true;
    let transaction;
    try {
      let pnl = 0;
      const exitOrders = [];
      for (const orderDetails of position.orders) {
        const { currentData, ...entryOrder } = orderDetails;

        const reverseSide = entryOrder.tnxType === "BUY" ? "SELL" : "BUY";
        const ltp = currentData?.currentCandle?.close || entryOrder.price;

        const exitOrder = {
          ...entryOrder,
          id: undefined,
          parentId: entryOrder.id, // link to entry
          tnxType: reverseSide,
          price: ltp,
          orderId: `exit paper trade`,
          brokerage: calculateBrokerage(),
          taxes: calculateCharges(ltp, entryOrder.quantity, reverseSide),
        };

        exitOrders.push(exitOrder);

        if (entryOrder.tnxType === "BUY") {
          pnl += (exitOrder.price - entryOrder.price) * entryOrder.quantity;
        } else {
          pnl += (entryOrder.price - exitOrder.price) * entryOrder.quantity;
        }
      }

      const closedPosition = {
        status: "CLOSED",
        pnl,
        exitTime: todayTimeIst(),
        exitPrice: position.exitPrice,
      };

      transaction = await sequelize.transaction();
      await updatePosition(position.id, closedPosition, transaction);
      const submittedExitOrders = await submitOrdersToProvider(exitOrders, position);
      const exitOrdersInDb = await createOrders(position?.id, submittedExitOrders, transaction);
      await transaction.commit();

      submittedExitOrders.forEach((order, index) => {
        order.id = exitOrdersInDb[index]?.id
      });
      position.orders.push(...submittedExitOrders);

      Object.assign(position, closedPosition);
      this.position = position;
      await this.publishPositionToRedis();

      this.updateProperties({ position: undefined });
    } catch (error) {
      if (transaction) await transaction.rollback();
      logger.error("Strategy Error:", this.constructor.name, "exitPosition", error);
      // throw error;
    } finally {
      exitPending = false;
    }
  };

  this.prepareOrder = (niftyOption, tnxType, quantity) => ({
    currentData: niftyOption,
    userId: this.userId,

    name: `${niftyOption.strikePrice} ${niftyOption.optionType} ${niftyOption.optionExpiry}`,
    symbol: niftyOption.get("tradingSymbol"),
    tradingSymbol: niftyOption.get("tradingSymbol"),
    exchangeSegment: niftyOption.get("exchangeSegment"),

    type: niftyOption.optionType,
    scrip: niftyOption.scrip,
    tnxType,
    price: niftyOption.get("close"),
    brokerage: calculateBrokerage(),
    taxes: calculateCharges(niftyOption.get("close"), quantity, tnxType),
    quantity,

    filledQuantity: quantity,
    orderId: "paper trade",
    serviceProviderUserId: this.userId,
    serviceProviderName: "paper trade",
  });

  this.publishPositionToRedis = (position) => {
    if (this.serverId) {
      redisService.publish(REDIS.CHANNEL.POSITION.UPDATE(this.serverId), {
        userId: this.userId,
        position: position || this.position,
      });
    }
  };

  const calculateRealizedPnL = (orders) =>
    orders.reduce((pnl, order) => {
      if (order.tnxType !== "BUY" && order.tnxType !== "SELL") return pnl;

      const price = Number(order.price);
      const quantity = Number(order.filledQuantity || order.quantity);
      if (!Number.isFinite(price) || !Number.isFinite(quantity)) return pnl;

      const direction = order.tnxType === "SELL" ? 1 : -1;
      return pnl + direction * price * quantity;
    }, 0);

  const updatePositionFromOrders = debounce(async (position) => {
    if (position.status === "CLOSED") {
      const pnl = calculateRealizedPnL(position.orders);
      position.pnl = pnl;
      await Position.update({ pnl }, { where: { id: position.id } });
      this.publishPositionToRedis(position);
    } else {
      this.updateProperties({ position });
      this.publishPositionToRedis();
    }
  }, "1s");

  const createPosition = async (position, transaction) => {
    const positionInDb = await Position.create(
      {
        strategyId: this.strategyId,
        status: "ACTIVE",
        entryTime: todayTimeIst(),
        ...selectKeys(
          position,
          "name",
          "description",
          "entryPrice",
          "target",
          "stoploss",
          "trailingStoploss",
          "trailStoplossAt",
        ),
      },
      { transaction }
    );

    return positionInDb.toJSON();
  };

  const updatePosition = async (positionId, update, transaction) => {
    return await Position.update(
      update,
      {
        where: { id: positionId },
        transaction,
      }
    );
  };

  const createOrders = async (positionId, orders, transaction) => {
    const orderPayloads = (orders || []).map((order) => ({
      positionId,
      parentId: null, // entry orders
      exchange: "nse",
      status: "FILLED",
      productType: "NRML",
      orderType: "MARKET",
      ...order,
    }));

    return await Order.bulkCreate(orderPayloads, { transaction, returning: true });
  };

  this.loadPropertiesFromRedis();
}

module.exports = BaseStrategy;
