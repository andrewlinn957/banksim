/** Run-scoped, local agent memory and a deliberately small declarative rule language. */
export const RULE_METRICS = [
  'ratios.cet1', 'ratios.total_capital', 'ratios.leverage', 'ratios.lcr', 'ratios.nsfr',
  'balance_sheet_gbp.total_assets', 'balance_sheet_gbp.total_liabilities',
  'monthly_income_statement_gbp.net_income', 'monthly_income_statement_gbp.net_interest_income',
  'funding_gbp.customer_deposits', 'funding_gbp.gross_loans',
  'equity_market.share_price_gbp', 'equity_market.market_cap_gbp',
] as const;
export const RULE_OPERATORS = ['lt', 'lte', 'gt', 'gte', 'eq'] as const;
export const POLICY_CONTROL_IDS = [
  'policy.deposit.retail_current', 'policy.deposit.term_rate', 'policy.deposit.term_tenor',
  'policy.deposit.corporate_rate', 'policy.loan.mortgage_rate', 'policy.loan.mortgage_selectivity',
  'policy.loan.mortgage_ltv', 'policy.loan.mortgage_fixed_period', 'policy.loan.consumer_rate',
  'policy.loan.consumer_selectivity', 'policy.loan.corporate_rate', 'policy.loan.corporate_selectivity',
  'policy.capital.dividend_payout',
] as const;
export const RATE_CONTROL_IDS = [
  'policy.deposit.retail_current', 'policy.deposit.term_rate', 'policy.deposit.corporate_rate',
  'policy.loan.mortgage_rate', 'policy.loan.consumer_rate', 'policy.loan.corporate_rate',
] as const;
export type RuleMetric = typeof RULE_METRICS[number];
export type RuleOperator = typeof RULE_OPERATORS[number];
export type RulePolicyControls = Record<string, number | string>;
export interface AgentNote { key: string; text: string; updatedStep: number }
export interface DecisionRule { id: string; condition: { metric: RuleMetric; operator: RuleOperator; threshold: number }; controls: RulePolicyControls }
export interface RuleEvaluation { id: string; metricValue: number | null; matched: boolean; rule: DecisionRule; reason?: string }
export interface RuleActionResult { id: string; result: unknown }
export interface RuleAdvanceState {
  toolCallId: string;
  turnId: string;
  simulationStep: number;
  evaluations: RuleEvaluation[];
  nextRuleIndex: number;
  results: RuleActionResult[];
}
export const MAX_NOTES = 50;
export const MAX_NOTE_LENGTH = 4000;
export const MAX_RULES = 12;
// Even with deletions, cap the number of distinct rule IDs evaluated at one step.
export const MAX_EVALUATED_IDS_PER_STEP = 100;
const noteKey = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(value)) throw new Error('Use a key or ID of 1–80 letters, digits, underscores, dots, colons or hyphens.');
  return value;
};
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object.');
  return value as Record<string, unknown>;
};
const exactKeys = (value: Record<string, unknown>, allowed: readonly string[]): void => {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error('Unsupported argument or field.');
};
export const readNotes = (notes: AgentNote[], args: Record<string, unknown>) => {
  exactKeys(args, ['key']);
  if (args.key !== undefined) {
    const key = noteKey(args.key);
    return { ok: true, note: notes.find(note => note.key === key) ?? null };
  }
  return { ok: true, notes: notes.map(note => ({ key: note.key, length: note.text.length, updatedStep: note.updatedStep })) };
};
export const writeNotes = (notes: AgentNote[], args: Record<string, unknown>, step: number) => {
  exactKeys(args, ['key', 'text']);
  const key = noteKey(args.key);
  const index = notes.findIndex(note => note.key === key);
  if (args.text === null) {
    if (index >= 0) notes.splice(index, 1);
    return { ok: true, deleted: index >= 0, key };
  }
  if (typeof args.text !== 'string' || args.text.length > MAX_NOTE_LENGTH) throw new Error(`Note text must be at most ${MAX_NOTE_LENGTH} characters or null to delete.`);
  if (index < 0 && notes.length >= MAX_NOTES) throw new Error(`At most ${MAX_NOTES} notes may be stored per run.`);
  const note = { key, text: args.text, updatedStep: step };
  if (index >= 0) notes[index] = note;
  else notes.push(note);
  return { ok: true, note };
};
export const searchNotes = (notes: AgentNote[], args: Record<string, unknown>) => {
  exactKeys(args, ['query']);
  if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 200) throw new Error('Search query must be 1–200 characters.');
  const query = args.query.trim().toLowerCase();
  const matches = notes.flatMap(note => {
    const textIndex = note.text.toLowerCase().indexOf(query);
    if (textIndex < 0 && !note.key.toLowerCase().includes(query)) return [];
    const start = Math.max(0, textIndex - 80);
    return [{ key: note.key, preview: note.text.slice(start, start + 240), updatedStep: note.updatedStep }];
  });
  return { ok: true, matches: matches.slice(0, 20), total: matches.length };
};
export const parseDecisionRule = (value: unknown): DecisionRule => {
  const raw = record(value);
  exactKeys(raw, ['id', 'condition', 'controls']);
  const id = noteKey(raw.id);
  const condition = record(raw.condition);
  exactKeys(condition, ['metric', 'operator', 'threshold']);
  if (!RULE_METRICS.includes(condition.metric as RuleMetric)) throw new Error('Unsupported rule metric; use an approved compact overview field.');
  if (!RULE_OPERATORS.includes(condition.operator as RuleOperator)) throw new Error('Unsupported rule comparison operator.');
  if (typeof condition.threshold !== 'number' || !Number.isFinite(condition.threshold)) throw new Error('Rule threshold must be a finite number.');
  const rawControls = record(raw.controls);
  const controls: RulePolicyControls = {};
  const keys = Object.keys(rawControls);
  if (keys.length === 0 || keys.some(key => !POLICY_CONTROL_IDS.includes(key as typeof POLICY_CONTROL_IDS[number]))) throw new Error('Rules may change approved standing policies only.');
  for (const [key, item] of Object.entries(rawControls)) {
    const numeric = typeof item === 'number' && Number.isFinite(item);
    const spread = typeof item === 'string' && RATE_CONTROL_IDS.includes(key as typeof RATE_CONTROL_IDS[number]) && /^spread:[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(item) && item.length < 64;
    if (!numeric && !spread) throw new Error(`Invalid numeric or spread value for ${key}.`);
    controls[key] = item as number | string;
  }
  return { id, condition: { metric: condition.metric as RuleMetric, operator: condition.operator as RuleOperator, threshold: condition.threshold }, controls };
};
export const setRule = (rules: DecisionRule[], value: unknown) => {
  const rule = parseDecisionRule(value);
  const index = rules.findIndex(existing => existing.id === rule.id);
  if (index < 0 && rules.length >= MAX_RULES) throw new Error(`At most ${MAX_RULES} recurring rules may be stored per run.`);
  if (index >= 0) rules[index] = rule;
  else rules.push(rule);
  return { ok: true, rule };
};
export const deleteRule = (rules: DecisionRule[], args: Record<string, unknown>) => {
  exactKeys(args, ['id']);
  const id = noteKey(args.id);
  const index = rules.findIndex(rule => rule.id === id);
  if (index >= 0) rules.splice(index, 1);
  return { ok: true, id, deleted: index >= 0 };
};
export const evaluateRule = (rule: DecisionRule, overview: Record<string, unknown>): RuleEvaluation => {
  const [section, key] = rule.condition.metric.split('.');
  const group = section ? overview[section] : null;
  const metricValue = group && typeof group === 'object' && !Array.isArray(group) && key ? (group as Record<string, unknown>)[key] : undefined;
  if (typeof metricValue !== 'number' || !Number.isFinite(metricValue)) return { id: rule.id, metricValue: null, matched: false, rule, reason: 'metric unavailable' };
  const { operator, threshold } = rule.condition;
  const matched = operator === 'lt' ? metricValue < threshold : operator === 'lte' ? metricValue <= threshold :
    operator === 'gt' ? metricValue > threshold : operator === 'gte' ? metricValue >= threshold : metricValue === threshold;
  return { id: rule.id, metricValue, matched, rule };
};
