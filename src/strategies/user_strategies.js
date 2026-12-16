const { logger } = require("winston");
const { Strategy, Position, Order } = require("@models");
const { STRATEGY } = require("@constants");
const LongShortSyntheticFutures = require("./long_short_synthetic_futures");
const OptionBuyScalping = require("./option_buy_scalping");
const LongShortSyntheticFutures50200 = require("./long_short_synthetic_futures_50_200");
const OptionSellScalping = require("./option_sell_scalping");
const OptionBuyScalping1515 = require("./option_buy_scalping_15_15");
const LongShortSyntheticFutures15Min = require("./long_short_synthetic_futures_15_min");
const OptionBuyScalping0721 = require("./option_buy_scalping_7_21");
const OptionSellScalping_1_3 = require("./option_sell_scalping_1_3");
const OptionBuyScalping_1_3_Daily_Limit = require("./option_buy_scalping_1_3_daily_limit");
const OptionSellStraddle = require("./option_sell_straddle");
const OptionSellScalpingHft = require("./option_sell_scalping_hft");
const OptionSellStrangle = require("./option_sell_strangle");
const OptionSellScalpingHftTrend = require("./option_sell_scalping_hft_trend");
const OptionSellScalping_1_2 = require("./option_sell_scalping_1_2");
const OptionSellScalpingHftReal = require("./option_sell_scalping_hft_real");
const OptionSellScalpingHftRelative = require("./option_sell_scalping_hft_relative");

function UserStrategies(userId) {
  this.userId = userId;
  this.strategies = [];

  const strategiesMappings = {
    [STRATEGY.LONG_SHORT_SYNTHETIC_FUTURES]: LongShortSyntheticFutures,
    [STRATEGY.OPTION_BUY_SCALPING]: OptionBuyScalping,
    [STRATEGY.LONG_SHORT_SYNTHETIC_FUTURES_50_200]: LongShortSyntheticFutures50200,
    [STRATEGY.OPTION_SELL_SCALPING]: OptionSellScalping,
    [STRATEGY.OPTION_BUY_SCALPING_15_15]: OptionBuyScalping1515,
    [STRATEGY.LONG_SHORT_SYNTHETIC_FUTURES_15_MIN]: LongShortSyntheticFutures15Min,
    [STRATEGY.LONG_SHORT_SYNTHETIC_FUTURES_7_21]: OptionBuyScalping0721,
    [STRATEGY.OPTION_SELL_SCALPING_1_3]: OptionSellScalping_1_3,
    [STRATEGY.OPTION_BUY_SCALPING_1_3_DAILY_LIMIT]: OptionBuyScalping_1_3_Daily_Limit,
    [STRATEGY.OPTION_SELL_STRADDLE]: OptionSellStraddle,
    [STRATEGY.OPTION_SELL_SCALPING_HFT]: OptionSellScalpingHft,
    [STRATEGY.OPTION_SELL_STRANGLE]: OptionSellStrangle,
    [STRATEGY.OPTION_SELL_SCALPING_HFT_TREND]: OptionSellScalpingHftTrend,
    [STRATEGY.OPTION_SELL_SCALPING_1_2]: OptionSellScalping_1_2,
    [STRATEGY.OPTION_SELL_SCALPING_HFT_REAL]: OptionSellScalpingHftReal,
    [STRATEGY.OPTION_SELL_SCALPING_HFT_RELATIVE]: OptionSellScalpingHftRelative,
  };

  this.deployAll = async () => {
    const strategies = await Strategy.findAll({
      where: { userId },
    });

    strategies.forEach((_) => {
      const strategyFromDB = _.toJSON();
      const StrategyClass = strategiesMappings[strategyFromDB?.friendlyId];

      if (StrategyClass) {
        const strategy = new StrategyClass(strategyFromDB.id, this.userId, strategyFromDB);
        this.strategies.push(strategy);
        strategy.start();
      }
    });
  };

  this.stopAll = () => {
    this.strategies.forEach((strategy) => {
      strategy.stop();
    })
  };
}

module.exports = UserStrategies;
