import type { ReportingState } from '../domain/monthlyReportingRecord';
import { BankState } from '../domain/bankState';
import { baseConfig } from '../config/baseConfig';
import { Department, departmentSummary } from '../game/departments';
import ActionsPanel from './ActionsPanel';
import type { ActionFormState } from '../application/playerControls';
import { periodHistory } from '../game/management';
import { nelsonSiegelYield } from '../engine/ukMarketModel';
import type { RegulatoryMetric } from './RegMetricsPanel';
import type { PlayerCapitalMarketsQuote } from '../presentation/quotes';
import { buildTreasuryTransactionLimits } from '../presentation/treasuryLimits';
import type { SimulationConfig } from '../domain/config';
import { summarizeQueuedPlayerTransactions, type QueuedPlayerTransaction, type PlayerTransactionKind } from '../application/playerTransactions';

interface Props {
 department:Department; state:BankState; history:ReportingState[]; form:ActionFormState;
 errors:Partial<Record<keyof ActionFormState,string>>; hasErrors:boolean;
 onChange:(form:ActionFormState)=>void;
 onReport:(tab:string,metric?:RegulatoryMetric,origin?:Department)=>void; onHelp:(id:string)=>void;
 capitalMarketsQuote?:PlayerCapitalMarketsQuote;
 config?:SimulationConfig;
 queuedTransactions?:QueuedPlayerTransaction[];
 onQueueTransaction?:(kind:PlayerTransactionKind)=>void; onCancelQueuedTransaction?:(id:number)=>void;
}

const labels:Record<Department,string>={Customers:'Deposits',Lending:'Lending',Capital:'Finance & Capital',Treasury:'Treasury & Funding'};
const treasuryReports:Array<[string,string,RegulatoryMetric]>=[['Regulatory','Liquidity coverage','lcr'],['Regulatory','Stable funding','nsfr']];
const helpLinks:Record<Department,[string,string]>={
 Customers:['deposit-behaviour','How deposit pricing works'],
 Lending:['loan-pipeline','How pricing and selectivity affect lending'],
 Treasury:['funding-ladder-and-rollover','How funding and maturities work'],
 Capital:['tier2-and-equity','How capital instruments differ'],
};

export default function DepartmentOffice({department,state,history,form,errors,hasErrors,onChange,onReport,onHelp,capitalMarketsQuote,config=baseConfig,queuedTransactions=[],onQueueTransaction,onCancelQueuedTransaction}:Props) {
 const summary=departmentSummary(department,state,history);
 const period=periodHistory(history,3).at(-1);
 const selectedGiltMaturity = Math.max(.25, Number(form.giltDurationYears) || 5);
 const giltQuotedYield = department==='Treasury' ? nelsonSiegelYield(state.market.giltCurve.nelsonSiegel, selectedGiltMaturity) : undefined;
 const treasuryLimits=buildTreasuryTransactionLimits(state,config,form,queuedTransactions);
 const [helpId,helpLabel]=helpLinks[department];
 return <div className="department-office">
  <p className="office-status">{summary.status}<small>{period?`${period.label} · ${period.months}/3 months closed`:'Opening position · no months closed'}</small></p>
  <dl className="department-metrics">{summary.metrics.map(m=><div key={m.label}><dt>{m.label}</dt><dd>{m.value}</dd></div>)}</dl>

  <ActionsPanel department={department} bankState={state} state={form} onChange={onChange} disabled={state.status.hasFailed} errors={errors} hasValidationErrors={hasErrors} giltQuotedYield={giltQuotedYield} capitalMarketsQuote={capitalMarketsQuote} maxGiltSaleAmount={treasuryLimits.maxGiltSaleAmount} maxBoeFundingAmount={treasuryLimits.maxBoeFundingAmount} collateralAfterHaircut={treasuryLimits.collateralAfterHaircut} queuedTransactions={summarizeQueuedPlayerTransactions(queuedTransactions)} onQueueTransaction={onQueueTransaction} onCancelQueuedTransaction={onCancelQueuedTransaction}/>
  <section className="department-guidance" aria-label={`${labels[department]} decision guide`}><div><strong>Decision guide</strong></div><button className="button ghost" onClick={()=>onHelp(helpId)}>{helpLabel} →</button>{department==='Treasury'&&<button className="button ghost" onClick={()=>onHelp('boe-secured-funding')}>How ILTR bids work →</button>}</section>
  {department==='Treasury'&&<nav className="area-report-links" aria-label="Treasury reports"><div><strong>Reports</strong></div>{treasuryReports.map(([tab,label,metric])=><button key={metric} className="button ghost" onClick={()=>onReport(tab,metric,'Treasury')}>{label} →</button>)}</nav>}
 </div>;
}
