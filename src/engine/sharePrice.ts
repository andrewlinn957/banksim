import type { BankState } from '../domain/bankState';
import type { SimulationConfig } from '../domain/config';
import type { ShareValuationDiagnostics } from '../domain/periodFlows';
import { AssetProductType, BalanceSheetSide } from '../domain/enums';
import { simulationMath } from './portableMath';
import { deriveSimulationStreamSeed } from './seedScheme';
import { createRng } from './ukMarketModel';

const MONTHS_IN_YEAR = 12;
const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(max, x));

const getCommonEquity = (state: BankState): number =>
  state.financial.capital.cet1 + state.financial.capital.accumulatedOCI;

export const ensureEquityMarketState = (state: BankState, config: SimulationConfig): void => {
  const model = config.behaviour.sharePriceModel;
  const priceFloor = Math.max(1e-4, model?.priceFloor ?? 0.05);
  const epsFloor = model?.epsFloor ?? 0.02;
  const peNeutral = model?.peNeutral ?? 8;
  const peMin = model?.peMin ?? 3;
  const peMax = model?.peMax ?? 16;

  const sharesOutstanding = Math.max(1, state.equityMarket?.sharesOutstanding ?? 1e9);
  const epsTtm = Number.isFinite(state.equityMarket?.epsTtm)
    ? (state.equityMarket?.epsTtm ?? epsFloor)
    : epsFloor;
  const peMultiple = clamp(state.equityMarket?.peMultiple ?? peNeutral, peMin, peMax);
  const fallbackPrice = Math.max(priceFloor, peNeutral * Math.max(epsFloor, epsTtm));
  const sharePrice = Math.max(priceFloor, state.equityMarket?.sharePrice ?? fallbackPrice);
  const marketCap = sharePrice * sharesOutstanding;
  const bookValuePerShare = getCommonEquity(state) / sharesOutstanding;
  const priceToBook = bookValuePerShare > 0 ? sharePrice / bookValuePerShare : 0;

  state.equityMarket = {
    ...state.equityMarket,
    sharesOutstanding,
    sharePrice,
    marketCap,
    epsTtm,
    peMultiple,
    bookValuePerShare,
    priceToBook,
    fairValuePerShare: Math.max(priceFloor, state.equityMarket?.fairValuePerShare ?? sharePrice),
  };
};

// Annual economics of the book investors can see at launch. Assume steady
// replacement of maturing loans, expected credit costs and no trading gains.
// This estimate never enters the accounts or observed earnings history.
export const initialiseSharePrice = (state: BankState, config: SimulationConfig): void => {
  const costs = config.behaviour.costModel;
  let profit = -12 * (costs?.fixedCostPerMonth ?? config.global.fixedOperatingCostPerMonth ?? 0);
  for (const item of state.financial.balanceSheet.items) {
    const { balance, productType } = item;
    profit += (item.side === BalanceSheetSide.Asset ? 1 : -1) * balance * item.interestRate;
    const params = config.productParameters[productType];
    if (!params?.loan) continue;
    const servicingWeight = productType === AssetProductType.Mortgages ? .85 :
      productType === AssetProductType.CorporateLoans ? 1.15 : 0;
    const servicing = servicingWeight * (costs?.servicingCostRateAnnual ?? config.global.operatingCostRatio);
    const replacement = (costs?.originationCostRate ?? 0) * 12 / Math.max(1, params.loan.defaultTermMonths);
    const credit = params.baseDefaultRate * (params.lossGivenDefault + (costs?.workoutCostRateOnDefaults ?? 0));
    profit += balance * (12 * config.behaviour.loanFeeRateMonthly - servicing - replacement - credit);
  }
  const coupon = state.financial.capital.at1 *
    (state.capitalMarkets?.at1CouponRateAnnual ?? config.riskLimits.capitalPolicy.at1CouponRateAnnual);
  const earnings = profit - Math.max(0, profit) * config.global.taxRate - coupon;
  const eps = earnings / Math.max(1, state.equityMarket.sharesOutstanding);
  state.equityMarket.epsTtm = eps;
  state.equityMarket.smoothedAnnualisedEps = eps;
  if (!config.behaviour.sharePriceModel) {
    // With valuation disabled, retain a usable static quote for issuance.
    const price = Math.max(.05, eps * 8);
    Object.assign(state.equityMarket, { sharePrice: price, fairValuePerShare: price, peMultiple: 8 });
    ensureEquityMarketState(state, config);
    return;
  }
  valueShares(state, config, 0);
};

export const updateSharePrice = (state: BankState, config: SimulationConfig, dtMonths: number) =>
  valueShares(state, config, Math.max(1, Math.round(dtMonths)));

const valueShares = (
  state: BankState,
  config: SimulationConfig,
  months: number
): ShareValuationDiagnostics | null => {
  ensureEquityMarketState(state, config);
  const model = config.behaviour.sharePriceModel;
  if (!model) return null;

  const opening = months === 0;
  const epsSmoothing = clamp(model.epsSmoothingMonthly, 0, 1);
  const meanReversion = clamp(model.meanReversionSpeedMonthly, 0, 1);
  const maxMonthlyMove = clamp(model.maxMonthlyMove ?? 0.18, 0.02, 0.6);
  const epsAlpha = 1 - simulationMath.pow(1 - epsSmoothing, months);
  const kappa = 1 - simulationMath.pow(1 - meanReversion, months);

  const shares = Math.max(1, state.equityMarket.sharesOutstanding);
  const commonEquity = getCommonEquity(state);
  const bvps = commonEquity / shares;
  // Capital issues execute before period accrual, so the closing share count applies
  // throughout this simulated period. Unknown pre-save history is never backfilled.
  const commonIncome = state.financial.incomeStatement.netIncome - (state.financial.incomeStatement.at1CouponExpense ?? 0);
  const annualisedEps = opening ? state.equityMarket.epsTtm : (commonIncome * MONTHS_IN_YEAR) / (shares * months);
  const epsTtmOpening = state.equityMarket.smoothedAnnualisedEps ?? state.equityMarket.epsTtm;
  const epsTtm = epsTtmOpening * (1 - epsAlpha) + annualisedEps * epsAlpha;
  const earningsHistory = (state.equityMarket.earningsHistory ?? []).map(observation => ({ ...observation }));
  if (!opening) earningsHistory.push({ months, netIncome: state.financial.incomeStatement.netIncome, commonIncome, shares });
  let excessMonths = earningsHistory.reduce((sum, observation) => sum + observation.months, 0) - MONTHS_IN_YEAR;
  while (excessMonths > 0 && earningsHistory.length) {
    const oldest = earningsHistory[0];
    if (oldest.months <= excessMonths) {
      excessMonths -= oldest.months;
      earningsHistory.shift();
    } else {
      // Multi-month steps have no intra-period earnings path: allocate their total pro rata.
      const retainedFraction = (oldest.months - excessMonths) / oldest.months;
      oldest.netIncome *= retainedFraction;
      oldest.commonIncome *= retainedFraction;
      oldest.months -= excessMonths;
      excessMonths = 0;
    }
  }
  const trailingEarningsMonths = earningsHistory.reduce((sum, observation) => sum + observation.months, 0);
  const trailingNetIncome = earningsHistory.reduce((sum, observation) => sum + observation.netIncome, 0);
  const trailingCommonIncome = earningsHistory.reduce((sum, observation) => sum + observation.commonIncome, 0);
  const trailingWeightedAverageShares = earningsHistory.reduce((sum, observation) => sum + observation.shares * observation.months, 0) / Math.max(1, trailingEarningsMonths);
  const trailingEps = trailingEarningsMonths >= MONTHS_IN_YEAR ? trailingCommonIncome / trailingWeightedAverageShares : null;
  const meanAnnualisedEps = earningsHistory.reduce((sum, observation) => sum + observation.commonIncome * MONTHS_IN_YEAR / observation.shares, 0) / Math.max(1, trailingEarningsMonths);
  const variance = earningsHistory.reduce((sum, observation) => sum + observation.months * simulationMath.pow(observation.commonIncome * MONTHS_IN_YEAR / (observation.shares * observation.months) - meanAnnualisedEps, 2), 0) / Math.max(1, trailingEarningsMonths);
  const earningsVolatility = simulationMath.sqrt(variance) / Math.max(model.epsFloor, Math.abs(meanAnnualisedEps));
  const earningsDownsideSurprise = Math.max(0, epsTtmOpening - annualisedEps) / Math.max(model.epsFloor, Math.abs(epsTtmOpening));
  // One observation cannot establish that earnings are stable. Fade the
  // prior over a year, discount windfalls and charge extra for misses.
  const historyWeight = trailingEarningsMonths / MONTHS_IN_YEAR;
  const surprise = Math.abs(annualisedEps - epsTtmOpening) / Math.max(model.epsFloor, Math.abs(epsTtmOpening));
  const earningsUncertainty = (1 - historyWeight) * (model.openingEarningsUncertainty ?? .15) +
    historyWeight * earningsVolatility + .25 * surprise + .5 * earningsDownsideSurprise;
  const earningsPersistence = clamp(model.excessEarningsRetention ?? .55, 0, 1) / (1 + (model.abnormalEarningsPersistenceSensitivity ?? 1) * earningsUncertainty);

  const cet1Headroom = state.risk.riskMetrics.cet1Ratio - state.risk.riskMetrics.cet1Requirement;
  const leverageHeadroom = state.risk.riskMetrics.leverageRatio - config.riskLimits.minLeverageRatio;
  // Softsign preserves marginal differentiation beyond the old +/-1 cut-offs.
  const smoothScore = (signal: number): number => signal / (1 + Math.abs(signal));
  const capitalSignal = 0.7 * (cet1Headroom / Math.max(1e-6, model.capitalCet1Scale)) +
    0.3 * (leverageHeadroom / Math.max(1e-6, model.capitalLeverageScale));
  const capitalScore = smoothScore(capitalSignal);
  const creditSpreadPremium = (model.creditSpreadEquityBeta ?? 1.5) * (state.market.creditSpread - model.macroCreditSpreadNeutral);
  const uncertaintyPremium = (model.earningsUncertaintyPremium ?? 0.03) * earningsUncertainty / (1 + earningsUncertainty);
  const liquidityShortfall = Math.max(0, 1 - state.risk.riskMetrics.lcr, 1 - state.risk.riskMetrics.nsfr);
  const capitalRiskPremium = (model.capitalShortfallPremium ?? 0.04) * (Math.max(0, -capitalScore) + liquidityShortfall);
  const costOfEquity = clamp(model.costOfEquity + creditSpreadPremium + uncertaintyPremium + capitalRiskPremium,
    model.costOfEquityMin ?? 0.06, model.costOfEquityMax ?? 0.25);
  const roeProxy = bvps > 0 ? epsTtm / bvps : -1;
  // Do not capitalise a temporary excess return twice through both
  // an expanding multiple and a higher earnings base.
  const profitabilitySignal = (roeProxy - costOfEquity) * (roeProxy > costOfEquity ? earningsPersistence : 1) / Math.max(1e-6, model.roeScale);
  const profitabilityScore = smoothScore(profitabilitySignal);
  const macroSignal = 0.5 * (state.market.gdpGrowthMoM / Math.max(1e-6, model.macroGdpScale)) -
    0.3 * ((state.market.unemploymentRate - model.macroUnemploymentNeutral) / Math.max(1e-6, model.macroUnemploymentScale)) -
    0.2 * ((state.market.creditSpread - model.macroCreditSpreadNeutral) / Math.max(1e-6, model.macroCreditSpreadScale));
  const macroScore = smoothScore(macroSignal);
  const franchiseSignal = (state.behaviour.depositFranchiseStrength - model.franchiseNeutral) / Math.max(1e-6, model.franchiseScale);
  const franchiseScore = smoothScore(franchiseSignal);

  const weightedProfitability = model.profitabilityWeight * profitabilityScore;
  const weightedCapital = model.capitalWeight * capitalScore;
  const weightedMacro = model.macroWeight * macroScore;
  const weightedFranchise = model.franchiseWeight * franchiseScore;
  const rawScore = weightedProfitability + weightedCapital + weightedMacro + weightedFranchise;
  const weightDenom = Math.max(
    1e-9,
    Math.abs(model.profitabilityWeight) +
      Math.abs(model.capitalWeight) +
      Math.abs(model.macroWeight) +
      Math.abs(model.franchiseWeight)
  );
  const normalizedScore = rawScore / weightDenom;

  const peMultiple = clamp(
    model.peNeutral * simulationMath.exp(model.peScoreSensitivity * normalizedScore),
    model.peMin,
    model.peMax
  );
  const pbMultiple = clamp(
    model.pbNeutral * simulationMath.exp((model.pbScoreSensitivity ?? model.peScoreSensitivity) * normalizedScore),
    model.pbMin ?? 0.2,
    model.pbMax ?? 1.8
  );
  const normalEarnings = Math.max(0, bvps * costOfEquity);
  const persistentEps = epsTtm - (1 - earningsPersistence) * Math.max(0, epsTtm - normalEarnings);
  const stressedEarningsBase =
    persistentEps >= model.epsFloor
      ? persistentEps
      : model.epsFloor * clamp(0.4 + persistentEps / Math.max(1e-6, model.epsFloor), 0.05, 0.4);
  // A higher required return reduces the earnings component directly as well as the ROE score.
  const discountRateFactor = model.costOfEquity / costOfEquity;
  const earningsValue = peMultiple * stressedEarningsBase * discountRateFactor;
  const metrics = state.risk.riskMetrics;
  const cet1Target = Math.max(metrics.cet1Requirement, metrics.internalCet1TargetRatio ?? metrics.cet1Requirement);
  const leverageTarget = Math.max(config.riskLimits.minLeverageRatio, metrics.internalLeverageTargetRatio ?? 0,
    metrics.leverageApplicableThresholdRate ?? 0);
  // Regulatory capital headroom is a valuation proxy, not legally distributable reserves.
  const distributableCapitalProxy = Math.max(0, Math.min(commonEquity,
    (metrics.cet1Ratio - cet1Target) * metrics.rwa,
    (metrics.leverageRatio - leverageTarget) * metrics.leverageExposure));
  const excessCapitalPerShare = distributableCapitalProxy / shares;
  const bookValue = bvps > 0 ? excessCapitalPerShare + pbMultiple * (bvps - excessCapitalPerShare) : model.priceFloor;
  const earningsWeightBase = Math.max(0, model.earningsValuationWeight ?? 0.45);
  const bookWeightBase = Math.max(0, model.bookValuationWeight ?? 0.55);
  const earningsReliability = clamp((epsTtm + model.epsFloor) / Math.max(1e-6, model.epsFloor * 2), 0.2, 1) /
    (1 + earningsUncertainty);
  const earningsWeight = earningsWeightBase * earningsReliability;
  const bookWeight = bookWeightBase + earningsWeightBase * (1 - earningsReliability);
  const fairValueBeforeStress =
    (earningsValue * earningsWeight + bookValue * bookWeight) / Math.max(1e-9, earningsWeight + bookWeight);
  const hardCapitalBreach =
    state.risk.compliance.cet1Breached ||
    state.risk.compliance.leverageBreached ||
    state.risk.riskMetrics.cet1Ratio < config.riskLimits.minCet1Ratio;
  const capitalDiscount = hardCapitalBreach ? clamp(1 - (model.capitalBreachDiscount ?? 0.35), 0.25, 1) : 1;
  const failureDiscount = state.status.hasFailed ? clamp(model.failurePriceFactor ?? 0.25, 0.05, 1) : 1;
  const prevPrice = Math.max(model.priceFloor, state.equityMarket.sharePrice);
  const priorFair = Math.max(model.priceFloor, state.equityMarket.fairValuePerShare ?? prevPrice);
  const failed = state.status.hasFailed;
  // Once the mandate fails, mark directly to distressed recovery. A normal
  // trading band must not protect the final valuation of a failed bank.
  const fairPrice = Math.max(model.priceFloor, failureDiscount *
    Math.min(failed ? prevPrice : Infinity, fairValueBeforeStress * capitalDiscount));
  const revision = simulationMath.log(fairPrice / priorFair);
  const newsWeight = clamp(model.fairValueRevisionWeight ?? .35, 0, 1);
  const fundamentalLogReturn = failed ? simulationMath.log(fairPrice / prevPrice) :
    kappa * simulationMath.log(fairPrice / prevPrice) + (1 - kappa) * newsWeight * revision;
  // Use an independent, reproducible draw. Valuation never consumes a macro
  // draw and competing decisions in the same simulated month face the same news.
  const sigma = Math.max(0, model.sentimentVolatilityMonthly ?? .04) * simulationMath.sqrt(months);
  const sentimentSeed = deriveSimulationStreamSeed(state.market.macroModel.rngSeed, 'equity:' + state.time.step);
  const sentimentLogReturn = failed || opening ? 0 : sigma * createRng(sentimentSeed).normal() - .5 * sigma * sigma;
  const unconstrainedPrice = opening || failed ? fairPrice :
    Math.max(model.priceFloor, prevPrice * simulationMath.exp(fundamentalLogReturn + sentimentLogReturn));
  const moveLimit = simulationMath.pow(1 + maxMonthlyMove, months);
  const sharePrice = opening || failed ? fairPrice :
    Math.max(model.priceFloor, clamp(unconstrainedPrice, prevPrice / moveLimit, prevPrice * moveLimit));

  state.equityMarket = {
    ...state.equityMarket,
    epsTtm,
    smoothedAnnualisedEps: epsTtm,
    trailingEps,
    trailingEarningsMonths,
    trailingNetIncome,
    trailingCommonIncome,
    trailingWeightedAverageShares,
    earningsHistory,
    peMultiple,
    bookValuePerShare: bvps,
    priceToBook: bvps > 0 ? sharePrice / bvps : 0,
    fairValuePerShare: fairPrice,
    sharePrice,
    marketCap: sharePrice * shares,
  };

  return {
    gdpGrowthMoM: state.market.gdpGrowthMoM,
    unemploymentRate: state.market.unemploymentRate,
    creditSpread: state.market.creditSpread,
    epsTtmOpening,
    annualisedEps,
    epsAlpha,
    epsTtm,
    bvps,
    roeProxy,
    costOfEquity,
    baseCostOfEquity: model.costOfEquity,
    creditSpreadPremium,
    uncertaintyPremium,
    capitalRiskPremium,
    profitabilitySignal,
    capitalSignal,
    macroSignal,
    franchiseSignal,
    trailingEps,
    trailingEarningsMonths,
    trailingNetIncome,
    trailingCommonIncome,
    trailingWeightedAverageShares,
    earningsVolatility,
    earningsDownsideSurprise,
    earningsUncertainty,
    earningsPersistence,
    persistentEps,
    discountRateFactor,
    distributableCapitalProxy,
    excessCapitalPerShare,
    quotedPeTtm: trailingEps !== null && trailingEps > 0 ? sharePrice / trailingEps : null,
    profitabilityScore,
    cet1Headroom,
    leverageHeadroom,
    capitalScore,
    macroScore,
    franchiseStrength: state.behaviour.depositFranchiseStrength,
    franchiseScore,
    weightedProfitability,
    weightedCapital,
    weightedMacro,
    weightedFranchise,
    rawWeightedScore: rawScore,
    scoreWeightDenominator: weightDenom,
    normalizedScore,
    modelPe: peMultiple,
    modelPb: pbMultiple,
    stressedEarningsBase,
    earningsValue,
    bookValue,
    earningsReliability,
    earningsWeight,
    bookWeight,
    fairValueBeforeStress,
    capitalDiscount,
    failureDiscount,
    fairValue: fairPrice,
    fundamentalLogReturn,
    sentimentLogReturn,
    priorSharePrice: prevPrice,
    unconstrainedSharePrice: unconstrainedPrice,
    moveLimitFactor: moveLimit,
    sharePrice,
    quotedPe: epsTtm > 0 ? sharePrice / epsTtm : null,
  };
};
