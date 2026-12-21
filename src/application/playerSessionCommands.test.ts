import { encodePlayerSessionState, decodePlayerSessionState } from './sessionCodec';
import { describe, expect, it } from 'vitest';
import { prepareScenarioSession } from './scenarioSession';
import { SimulationController } from './simulationController';
import { closePlayerSessionMonth, createPlayerSessionState } from './playerSession';
import { cancelPlayerSessionTransaction, queuePlayerSessionTransaction, updatePlayerSessionDecisions } from './playerSessionCommands';

const makeSession = () => {
  const prepared = prepareScenarioSession(null, { seed: 444 });
  const controller = new SimulationController(prepared.config);
  return { session: createPlayerSessionState({ runId: 'command-test', scenarioId: null, prepared, controller }), controller };
};

describe('shared player session commands', () => {
  it('rejects hidden raw engine controls and preserves GUI corporate deposit grouping', () => {
    const { session, controller } = makeSession();
    const rejected = updatePlayerSessionDecisions(session, { 'deposit.corporateOperatingRate': 0.025 });
    expect(rejected.accepted).toBe(false);
    if (rejected.accepted) return;
    expect(rejected.session).toBe(session);

    const updated = updatePlayerSessionDecisions(session, { 'policy.deposit.corporate_rate': 0.025 });
    expect(updated.accepted).toBe(true);
    if (!updated.accepted) return;
    expect(updated.session.bankState).toBe(session.bankState);
    expect(updated.session.timeline).toHaveLength(0);
    const closed = closePlayerSessionMonth(updated.session, controller);
    expect(closed.accepted).toBe(true);
    if (closed.accepted) {
      const rates = closed.actions.filter((action) => action.type === 'adjustRate' &&
        ['CorporateOperatingDeposits', 'CorporateNonOperatingDeposits'].includes(action.productType));
      expect(rates).toHaveLength(2);
      expect(rates.every((action) => action.type === 'adjustRate' && action.newRate === 0.025)).toBe(true);
    }
  });

  it('matches the GUI exact selectivity input rather than enforcing its slider step', () => {
    const { session } = makeSession();
    const result = updatePlayerSessionDecisions(session, { 'policy.loan.consumer_selectivity': 0.123 });
    expect(result.accepted).toBe(true);
  });

  it('keeps drafts separate from queued actions, enforces one ticket per kind, and removes queued items by ID', () => {
    const { session, controller } = makeSession();
    const policy = updatePlayerSessionDecisions(session, { 'policy.deposit.retail_current': 0.03 });
    expect(policy.accepted).toBe(true);
    if (!policy.accepted) return;

    const draft = updatePlayerSessionDecisions(policy.session, {}, {
      gilt: { direction: 'buy', amountGbp: 50e6, tenorMonths: 60 },
    });
    expect(draft.accepted).toBe(true);
    if (!draft.accepted) return;
    expect(draft.session.actionForm.giltTradeDirection).toBe('buy');
    expect(draft.session.queuedTransactions).toHaveLength(0);
    const closeBeforeQueue = closePlayerSessionMonth(draft.session, controller);
    expect(closeBeforeQueue.accepted).toBe(true);
    if (closeBeforeQueue.accepted) expect(closeBeforeQueue.actions.some((action) => action.type === 'buySellAsset')).toBe(false);

    const queued = queuePlayerSessionTransaction(draft.session, 'giltTrade');
    expect(queued.accepted).toBe(true);
    if (!queued.accepted) return;
    expect(queued.session.bankState).toBe(session.bankState);
    expect(queued.session.timeline).toHaveLength(0);
    expect(queued.session.actionForm.giltTradeDirection).toBe('none');
    expect(queued.session.queuedTransactions).toHaveLength(1);
    expect(queued.session.queuedTransactions[0].id).toBe(1);
    const duplicate = queuePlayerSessionTransaction(queued.session, 'giltTrade');
    expect(duplicate.accepted).toBe(false);
    const cancelled = cancelPlayerSessionTransaction(queued.session, queued.session.queuedTransactions[0].id);
    expect(cancelled.accepted).toBe(true);
    if (!cancelled.accepted) return;
    expect(cancelled.session.actionForm.retailCurrentAccountRate).toBe('0.03');
    expect(cancelled.session.queuedTransactions).toHaveLength(0);
    expect(cancelled.session.timeline).toHaveLength(0);

    const closedQueued = closePlayerSessionMonth(queued.session, controller);
    expect(closedQueued.accepted).toBe(true);
    if (closedQueued.accepted) expect(closedQueued.actions.some((action) => action.type === 'buySellAsset')).toBe(true);
  });

  it('validates and saves the full ILTR ladder, reserving collateral for all tranches', () => {
    const { session } = makeSession();
    const draft = { facility: 'ILTR', amountGbp: 60e6, spreadBps: 25, amountGbp2: 30e6, spreadBps2: 10,
      amountGbp3: 10e6, spreadBps3: 3, strategy: 'frontLoaded' } as const;
    const queue = (boeFunding: Parameters<typeof updatePlayerSessionDecisions>[2]['boeFunding']) =>
      queuePlayerSessionTransaction(updatePlayerSessionDecisions(session, {}, { boeFunding }).session, 'boeFunding');
    expect(queue({ ...draft, amountGbp2: 2.5e6 }).accepted).toBe(false);
    expect(queue({ ...draft, spreadBps3: 2 }).accepted).toBe(false);
    expect(queue({ ...draft, spreadBps: 5.5 }).accepted).toBe(false);
    expect(queue({ ...draft, amountGbp2: 1150e6 }).accepted).toBe(false);
    expect(updatePlayerSessionDecisions(session, {}, { boeFunding: { ...draft, facility: 'STR' } }).accepted).toBe(false);
    const queued = queue(draft);
    expect(queued.accepted).toBe(true);
    const restored = decodePlayerSessionState(encodePlayerSessionState(queued.session));
    expect(restored.actionForm).toMatchObject({ boeFacility: 'none', iltrAmount2: '', iltrAmount3: '', iltrStrategy: 'even' });
    expect(restored.queuedTransactions[0].action).toEqual({
      type: 'drawBoeFunding', facility: 'ILTR', amount: 100e6, strategy: 'frontLoaded',
      bids: [{ amount: 60e6, spreadBps: 25 }, { amount: 30e6, spreadBps: 10 }, { amount: 10e6, spreadBps: 3 }],
    });
    const sale = updatePlayerSessionDecisions(restored, {}, { gilt: { direction: 'sell', amountGbp: 1100e6 } });
    expect(queuePlayerSessionTransaction(sale.session, 'giltTrade').accepted).toBe(false);
    const action = restored.queuedTransactions[0].action;
    if (action.type === 'drawBoeFunding') action.amount = 60e6;
    expect(() => encodePlayerSessionState(restored)).toThrow(/ILTR/);
  });

  it('releases collateral when a queued sale is cancelled, and reserves it when a drawing is queued first', () => {
    const { session, controller } = makeSession();
    const sale = (current: typeof session, amountGbp: number) => queuePlayerSessionTransaction(
      updatePlayerSessionDecisions(current, {}, { gilt: { direction: 'sell', amountGbp } }).session,
      'giltTrade',
    );
    const sold = sale(session, 1.2e9);
    expect(sold.accepted).toBe(true);
    const draft = updatePlayerSessionDecisions(sold.session, {}, { boeFunding: { facility: 'ILTR', amountGbp: 485e6 } });
    expect(draft.accepted).toBe(true);
    const blocked = queuePlayerSessionTransaction(draft.session, 'boeFunding');
    expect(blocked).toMatchObject({ accepted: false, issues: [{ field: 'boeFundingAmount' }] });
    expect(blocked.session).toBe(draft.session);

    const cancelled = cancelPlayerSessionTransaction(blocked.session, sold.session.queuedTransactions[0].id);
    const drawn = queuePlayerSessionTransaction(cancelled.session, 'boeFunding');
    expect(drawn.accepted).toBe(true);
    // £485m requires £500m of the £1.2bn of gilts at a 3% haircut.
    expect(sale(drawn.session, 700e6 + 1).accepted).toBe(false);
    const compatible = sale(drawn.session, 700e6);
    expect(compatible.accepted).toBe(true);
    const close = closePlayerSessionMonth(compatible.session, controller);
    expect(close.accepted).toBe(true);
    expect(close.session.eventLog.some(event => /drawing (rejected|clipped)/i.test(event.message))).toBe(false);
  });

  it('applies the same dependent-field effects as the GUI selectors', () => {
    const { session } = makeSession();
    const tier2 = updatePlayerSessionDecisions(session, {}, {
      capitalMarkets: { area: 'Capital', instrument: 'tier2', targetAmountGbp: '10m', tenorMonths: 84 },
    });
    expect(tier2.accepted).toBe(true);
    if (!tier2.accepted) return;

    const cleared = updatePlayerSessionDecisions(tier2.session, {}, { capitalMarkets: { instrument: 'none' } });
    expect(cleared.accepted).toBe(true);
    if (!cleared.accepted) return;
    expect(cleared.session.actionForm.capitalMarketsTargetAmount).toBe('');
    expect(cleared.session.capitalMarketsDraftArea).toBeNull();

    const senior = updatePlayerSessionDecisions(cleared.session, {}, {
      capitalMarkets: { area: 'Treasury', instrument: 'senior' },
    });
    expect(senior.accepted).toBe(true);
    if (!senior.accepted) return;
    expect(senior.session.actionForm.capitalMarketsTenorMonths).toBe('36');

    const drafts = updatePlayerSessionDecisions(senior.session, {}, {
      gilt: { direction: 'buy', amountGbp: '10m' },
      boeFunding: { facility: 'STR', amountGbp: '10m' },
      hedge: { direction: 'payFixedReceiveFloat', notionalGbp: '10m' },
    });
    expect(drafts.accepted).toBe(true);
    if (!drafts.accepted) return;
    const discarded = updatePlayerSessionDecisions(drafts.session, {}, {
      gilt: { direction: 'none' },
      boeFunding: { facility: 'none' },
      hedge: { direction: 'none' },
    });
    expect(discarded.accepted).toBe(true);
    if (!discarded.accepted) return;
    expect(discarded.session.actionForm.giltTradeAmount).toBe('');
    expect(discarded.session.actionForm.boeFundingAmount).toBe('');
    expect(discarded.session.actionForm.hedgeNotional).toBe('');
    expect(discarded.session.actionForm.hedgeFixedRate).toBe('');
  });
});
