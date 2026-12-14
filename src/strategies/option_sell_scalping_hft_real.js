const { STRATEGY } = require("@constants")
const { niftyIndexWatchService: niftyIndex, NiftyOptionsWatchService } = require("@services");
const { todayTimeIst, getNiftyWeeklyExpiry } = require("@utils");
const BaseStrategy = require("./base_strategy");

function OptionSellScalpingHftReal(strategyId, userId, options) {
  BaseStrategy.call(this, strategyId, userId, options);

  this.strategyName = STRATEGY.OPTION_SELL_SCALPING_HFT_REAL;

  const LONG_POSITION = "LONG";
  const SHORT_POSITION = "SHORT";
  const LOT_SIZE = 65;
  const noOfLots = 1;
  const TARGET = 15;
  const STOPLOSS = -15;
  const EMA_DISTANCE_THRESHOLD = 5;
  const TRADE_INTERVAL_IN_MINUTES = 1;
  let niftyOption = null;

  this.marketTickIntervalMs = 200;

  const pointsToAmount = (point) => point * noOfLots * LOT_SIZE;

  this.initializeProperties = () => {
    this.properties = {
      entryTime: todayTimeIst({ hour: 9, minute: 30 }),
      exitTime: todayTimeIst({ hour: 15, minute: 14 }),
      previousTradeDirection: "",
      softOrderPrices: {},
    };
  };

  this.onPropertiesLoad = (properties) => {
    const position = properties.position;

    if (position) {
      if (!niftyOption) {
        const optionType = position.direction === LONG_POSITION ? "PE" : "CE";
        const niftyWeeklyExpiry = getNiftyWeeklyExpiry();
        niftyOption = new NiftyOptionsWatchService(position.strikePrice, optionType, niftyWeeklyExpiry);
      }

      position.orders.forEach((order) => {
        if (niftyOption) {
          order.currentData = niftyOption;
        }
      });
    }
  };

  const selectOTMOption = (strikePrice, direction) => {
    if (!strikePrice) return;

    if (!niftyOption) {
      const niftyWeeklyExpiry = getNiftyWeeklyExpiry();
      if (direction === LONG_POSITION) {
        niftyOption = new NiftyOptionsWatchService(strikePrice - 100, "PE", niftyWeeklyExpiry);
      } else {
        niftyOption = new NiftyOptionsWatchService(strikePrice + 100, "CE", niftyWeeklyExpiry);
      }
    }
  };

  this.updatePnL = () => {
    let pnl = 0;
    this.position.orders.forEach((order) => {
      if (!order.currentData) return;

      const currentPrice = order.currentData.get("close");
      const direction = order.tnxType === "SELL" ? -1 : 1;
      const quantity = Number(order.filledQuantity || order.quantity);

      const softPrice = this.properties.softOrderPrices?.[order.id];
      pnl += (currentPrice - (softPrice || order.price)) * direction * quantity;
    });

    this.position.pnl = pnl;
  };

  this.checkEntry = () => {
    const price = niftyIndex.get("close");
    if (!price) return;

    const { ema, trend } = niftyIndex.get("indicators") || {};
    const distance = Math.abs(price - ema);

    if (distance > EMA_DISTANCE_THRESHOLD) return;

    let direction;
    // Reverse the position direction based on previous trade else follow the trend.
    if (this.properties.previousTradeDirection === LONG_POSITION) {
      direction = SHORT_POSITION;
    } else if (this.properties.previousTradeDirection === SHORT_POSITION) {
      direction = LONG_POSITION;
    } else if (trend === STRATEGY.TREND.UPTREND) {
      direction = LONG_POSITION;
    } else if (trend === STRATEGY.TREND.DOWNTREND) {
      direction = SHORT_POSITION;
    }

    if (!direction) return;

    const atmStrikePrice = Math.round(price / 100) * 100;
    selectOTMOption(atmStrikePrice, direction);
    if (!niftyOption.get("close")) return;

    const premium = niftyOption?.get("close");
    if (!premium || premium < 2) return;

    this.enterPosition({
      ...preparePosition(),
      direction: direction,
      name: `SHORT SCALPING (${direction})`,
      description: `Sell ${niftyOption.scrip}`,
      orders: [
        this.prepareOrder(niftyOption, "SELL", noOfLots * LOT_SIZE),
      ],
    }).then((position) => {
      let softOrderPrices = {};
      (position?.orders || []).forEach((order) => {
        if (order?.id) {
          softOrderPrices[order?.id] = order?.price;
        }
      });

      this.updateProperties({ softOrderPrices });
    });
  };

  this.checkExit = () => {
    const { exitTime } = this.properties;
    const { pnl, target, stoploss } = this.position;

    if (pnl <= stoploss || pnl >= target || todayTimeIst().isAfter(exitTime)) {
      const previousTradeDirection = this.position.direction;

      this.exitPosition({
        ...this.position,
        exitPrice: niftyIndex.get("close"),
      });

      niftyOption?.destroy();
      niftyOption = null;

      this.updateProperties({
        previousTradeDirection,
        entryTime: todayTimeIst().add(TRADE_INTERVAL_IN_MINUTES, "minutes"),
        softOrderPrices: {},
      });
    }
  };

  const preparePosition = () => {
    return {
      strikePrice: niftyOption?.strikePrice,
      entryPrice: niftyIndex.get("close"),

      target: pointsToAmount(TARGET),
      stoploss: pointsToAmount(STOPLOSS),
    };
  };

  const baseStop = this.stop;
  this.stop = () => {
    baseStop();
    // niftyIndex.destroy();
    niftyOption?.destroy();
  };
}

module.exports = OptionSellScalpingHftReal;
