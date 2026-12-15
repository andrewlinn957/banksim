import { memo } from 'react';
import type { BankState } from '../domain/bankState';
import { buildIltrReport } from '../presentation/reports/iltr';
import { formatPct } from '../utils/formatters';

const money = (value: number) => '£' + (value / 1e6).toLocaleString('en-GB', { maximumFractionDigits: 2 }) + 'm';

export const IltrMarket = memo(function IltrMarket({ bank }: { bank: BankState }) {
  const { history, latest, received, averageSpreadBps, positions, due } = buildIltrReport(bank);
  return <section aria-label="ILTR market">
    <dl className="deal-details">
      <div><dt>Bank Rate</dt><dd>{formatPct(bank.market.baseRate)}</dd></div>
      <div><dt>ILTR due next close</dt><dd>{money(due)}</dd></div>
      {latest && <>
        <div><dt>Last Level A spread</dt><dd>+{latest.spreadBps}bp</dd></div>
        <div><dt>Last auction size</dt><dd>{money(latest.total)}</dd></div>
        <div><dt>Fill at clearing spread</dt><dd>{formatPct(latest.marginal, 1)}</dd></div>
      </>}
    </dl>
    {latest && <>
      {latest.monthTarget > 0 && <p role="status">
        Last close · received <strong>{money(received)}</strong> of {money(latest.monthTarget)} requested
        {averageSpreadBps !== undefined && <> · average spread +{averageSpreadBps.toFixed(2)}bp</>}
      </p>}
      <details className="transaction-receipt"><summary>Weekly ILTR results</summary>
        <p>Each weekly request can include unfilled bids from earlier weeks. Amounts in £m.</p>
        <div className="iltr-scroll"><table className="data-table">
          <thead><tr><th>Auction</th><th>Settles</th><th>Requested</th><th>Received</th><th>Level A</th><th>Marginal fill</th><th>System total</th></tr></thead>
          <tbody>{history.slice().reverse().map(row => <tr key={row.auctionDate}>
            <td>{row.auctionDate}</td><td>{row.settlementDate}</td>
            <td>{money(row.requested)}</td><td>{money(row.allocated)}</td><td>+{row.spreadBps}bp</td>
            <td>{formatPct(row.marginal, 1)}</td><td>{money(row.total)}</td>
          </tr>)}</tbody>
        </table></div>
      </details>
    </>}
    {positions.length > 0 && <details className="transaction-receipt"><summary>ILTR refinancing calendar</summary>
      <p>Repayment is due even if new bids fail. Queue fresh bids to refinance.</p>
      <div className="iltr-scroll"><table className="data-table">
        <thead><tr><th>Due</th><th>Principal</th><th>Spread</th><th>Gilts pledged</th></tr></thead>
        <tbody>{positions.map((row, index) => <tr key={index}>
          <td>{row.maturityDate ?? `${row.monthsToMaturity}m`}</td><td>{money(row.notional)}</td>
          <td>{row.spreadBps === undefined ? '—' : `+${row.spreadBps}bp`}</td>
          <td>{row.pledgedGilts === undefined ? '—' : money(row.pledgedGilts)}</td>
        </tr>)}</tbody>
      </table></div>
    </details>}
  </section>;
});
