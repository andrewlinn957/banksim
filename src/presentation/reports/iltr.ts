import type { BankState } from '../../domain/bankState';
import { boeProduct } from '../../engine/boeCollateral';

export function buildIltrReport(bank: BankState) {
  const history = (bank.iltr?.history ?? []).map(({ peerAwards, ...result }) => result);
  const latest = history.at(-1);
  const month = latest ? history.filter(row => row.month === latest.month) : [];
  const received = month.reduce((sum, row) => sum + row.allocated, 0);
  const weighted = month.reduce((sum, row) => sum + row.allocated * row.spreadBps, 0);
  const positions = (bank.fundingLadders[boeProduct] ?? [])
    .filter(row => row.facility === 'ILTR' || (!row.facility && row.tenorMonths === 6))
    .sort((a, b) => a.monthsToMaturity - b.monthsToMaturity || (a.maturityDate ?? '').localeCompare(b.maturityDate ?? ''));
  const due = positions.reduce((sum, row) => sum + (row.monthsToMaturity <= 1 ? row.notional : 0), 0);
  return { history, latest, received, averageSpreadBps: received > 0 ? weighted / received : undefined, positions, due };
}
