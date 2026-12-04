import type { FunctionToolDefinition, JsonObject, ToolDefinitionOverrides } from './types.js';

export const PLAYER_TOOL_NAMES = [
  'get_overview', 'get_controls', 'list_reports', 'get_report', 'list_help_topics', 'get_help', 'get_player_export',
  'update_decisions', 'queue_transaction', 'cancel_transaction', 'set_risk_appetite', 'set_safety_pause', 'advance_time',
] as const;
const playerToolNameSet = new Set<string>(PLAYER_TOOL_NAMES);
const retiredPlayerToolNames = new Set<string>(['preview_next_close']);

export const parseToolDefinitionOverrides = (value: unknown): ToolDefinitionOverrides => {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Tool-definition overrides must be an object keyed by BankSim player-tool name');
  const result: ToolDefinitionOverrides = {};
  for (const [name, raw] of Object.entries(value)) {
    // Ignore persisted overrides for the retired preview tool without re-exposing it.
    if (retiredPlayerToolNames.has(name)) continue;
    if (!playerToolNameSet.has(name)) throw new Error(`Tool-definition override ${name} is not a BankSim player tool`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Tool-definition override ${name} must be an object`);
    const item = raw as Record<string, unknown>;
    if (Object.keys(item).some((key) => !['enabled', 'description', 'parameters'].includes(key))) throw new Error(`Tool-definition override ${name} may contain only enabled, description and parameters`);
    const override: ToolDefinitionOverrides[string] = {};
    if (item.enabled !== undefined) {
      if (typeof item.enabled !== 'boolean') throw new Error(`Tool-definition override ${name}.enabled must be boolean`);
      override.enabled = item.enabled;
    }
    if (item.description !== undefined) {
      if (typeof item.description !== 'string' || item.description.length > 10_000) throw new Error(`Tool-definition override ${name}.description must be text no longer than 10000 characters`);
      override.description = item.description;
    }
    if (item.parameters !== undefined) {
      if (!item.parameters || typeof item.parameters !== 'object' || Array.isArray(item.parameters)) throw new Error(`Tool-definition override ${name}.parameters must be a JSON schema object`);
      if (JSON.stringify(item.parameters).length > 100_000) throw new Error(`Tool-definition override ${name}.parameters exceeds 100 KB`);
      override.parameters = item.parameters as JsonObject;
    }
    result[name] = override;
  }
  return result;
};

export const applyPlayerToolDefinitionOverrides = (tools: FunctionToolDefinition[], overrides: ToolDefinitionOverrides = {}): FunctionToolDefinition[] => tools.flatMap((tool) => {
  const override = overrides[tool.function.name];
  if (!override) return [tool];
  if (override.enabled === false) return [];
  return [{
    ...tool,
    function: {
      ...tool.function,
      ...(override.description !== undefined ? { description: override.description } : {}),
      ...(override.parameters !== undefined ? { parameters: structuredClone(override.parameters) } : {}),
    },
  }];
});

const objectSchema = (properties: Record<string, JsonObject>, required: string[] = []): JsonObject => ({
  type: 'object', properties, ...(required.length > 0 ? { required } : []), additionalProperties: false,
});
const partialObjectSchema = (properties: Record<string, JsonObject>): JsonObject => ({
  ...objectSchema(properties), minProperties: 1,
});
const stringSchema = (description: string): JsonObject => ({ type: 'string', description });
const numberSchema = (description: string): JsonObject => ({ type: 'number', description });
const numberOrClearSchema = (description: string): JsonObject => ({
  anyOf: [numberSchema(description), { type: 'string', const: '', description: 'Use an empty string to clear this GUI text field.' }],
});
const functionTool = (name: string, description: string, parameters: JsonObject): FunctionToolDefinition => ({ type: 'function', function: { name, description, parameters } });

const policyControls: Record<string, JsonObject> = Object.fromEntries([
  'policy.deposit.retail_current', 'policy.deposit.term_rate', 'policy.deposit.term_tenor',
  'policy.deposit.corporate_rate', 'policy.loan.mortgage_rate', 'policy.loan.mortgage_selectivity',
  'policy.loan.mortgage_ltv', 'policy.loan.mortgage_fixed_period', 'policy.loan.consumer_rate',
  'policy.loan.consumer_selectivity', 'policy.loan.corporate_rate', 'policy.loan.corporate_selectivity',
  'policy.capital.dividend_payout',
].map((id) => [id, ['policy.deposit.retail_current', 'policy.deposit.term_rate', 'policy.deposit.corporate_rate', 'policy.loan.mortgage_rate', 'policy.loan.consumer_rate', 'policy.loan.corporate_rate'].includes(id)
  ? { anyOf: [numberSchema('Absolute annual rate as a ratio, e.g. 0.035 = 3.5%.'), { type: 'string', pattern: '^spread:[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)

const draftSchemas: Record<string, JsonObject> = {
  capitalMarkets: partialObjectSchema({
    area: stringSchema('GUI ticket area, such as Capital or Treasury.'),
    instrument: stringSchema('GUI instrument ID, or none to clear the selection.'),
    targetAmountGbp: numberOrClearSchema('Ticket target amount in GBP.'),
    maxDiscountRatio: numberOrClearSchema('Maximum discount ratio; empty restores the ticket default.'),
    maxSpreadBps: numberOrClearSchema('Maximum spread in basis points; empty restores the ticket default.'),
    tenorMonths: numberSchema('Instrument tenor in months.'),
  }),
  gilt: partialObjectSchema({
    direction: { type: 'string', enum: ['buy', 'sell', 'none'], description: 'Buy gilts, sell proportionally, or clear the selection.' },
    amountGbp: numberOrClearSchema('Gilt transaction amount in GBP; BankSim applies current Treasury limits.'),
    tenorMonths: numberSchema('Buy tenor in months; ignored for proportional sales.'),
  }),
  boeFunding: partialObjectSchema({
    facility: { type: 'string', enum: ['STR', 'ILTR', 'none'], description: 'Funding facility, or none to clear the selection.' },
    amountGbp: numberOrClearSchema('Requested drawing in GBP; BankSim applies current collateral and funding limits.'),
  }),
  hedge: partialObjectSchema({
    direction: { type: 'string', enum: ['payFixedReceiveFloat', 'receiveFixedPayFloat', 'none'], description: 'Swap direction, or none to clear the selection.' },
    notionalGbp: numberOrClearSchema('Swap notional in GBP.'),
    maturityMonths: numberSchema('Swap maturity in months.'),
  }),
};

const reportToolParameters = objectSchema({
  report_id: stringSchema('Player-visible report ID; use list_reports for current availability.'),
  query: objectSchema({
    offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 500 },
    department: { type: 'string', enum: ['Customers', 'Lending', 'Treasury', 'Capital'] },
    unit: { type: 'string', enum: ['ratio', 'amount'] },
    selected: { type: 'array', items: { type: 'string' } },
    years: { type: 'string', enum: ['all', '1', '3', '5'] },
    periodMonths: { type: 'integer' }, portfolio: { type: 'string' },
  }),
  detail: { type: 'boolean', description: 'Default false returns a compact view; true returns the full report.' },
}, ['report_id']);

/** Fixed for every request in every Eval. Current state and limits belong in tool results. */
export const buildPlayerTools = (): FunctionToolDefinition[] => [
  functionTool('get_overview', 'Compact current state: numeric financials, ratios, period and compliance. Full detail: get_report.', objectSchema({})),
  functionTool('get_controls', 'Read current values, valid choices, current transaction and risk limits, pending actions, months remaining and control rules.', objectSchema({})),
  functionTool('list_reports', 'List player-visible reports and current availability.', objectSchema({})),
  functionTool('get_report', 'Read a player-visible report. Default is compact; set detail=true for the complete human-equivalent report.', reportToolParameters),
  functionTool('list_help_topics', 'List help topic IDs and titles; fetch only a needed topic with get_help.', objectSchema({})),
  functionTool('get_help', 'Read one complete player help topic by ID.', objectSchema({ topic_id: stringSchema('Topic ID from list_help_topics.') }, ['topic_id'])),
  functionTool('get_player_export', 'Read the existing player-accessible BankSim run extract. This is not the private administrator audit bundle.', objectSchema({})),
  functionTool('update_decisions', 'Update standing policies and/or GUI-shaped transaction drafts. Drafts remain unqueued. Current state-dependent validation and limits are returned by get_controls and enforced by BankSim.', {
    ...objectSchema({
      controls: { ...objectSchema(policyControls), minProperties: 1, description: 'Standing policy changes keyed by registered control ID.' },
      drafts: { ...partialObjectSchema(draftSchemas), description: 'Partial GUI-shaped draft edits. Omitted fields stay unchanged; empty strings clear text fields; none clears a selector.' },
    }),
    anyOf: [{ required: ['controls'] }, { required: ['drafts'] }],
  }),
  functionTool('queue_transaction', 'Submit a current GUI-shaped transaction draft to the queue for the next close. BankSim validates current availability and limits.', objectSchema({
    kind: { type: 'string', enum: ['capitalMarkets', 'giltTrade', 'boeFunding', 'hedge'], description: 'Transaction draft kind to submit.' },
  }, ['kind'])),
  functionTool('cancel_transaction', 'Remove a transaction queued for the next close. Read get_controls for current queued IDs.', objectSchema({
    transaction_id: { type: 'integer', minimum: 1, description: 'Stable queued item ID from get_controls.' },
  }, ['transaction_id'])),
  functionTool('set_risk_appetite', 'Queue GUI-validated internal risk targets for the next close. Current floors and accepted bounds are reported by get_controls. Pass null to restore automatic targets.', objectSchema({
    targets: { anyOf: [objectSchema({
      cet1: numberSchema('Internal CET1 ratio target.'),
      leverage: numberSchema('Internal leverage ratio target.'),
      lcr: numberSchema('Internal LCR target; ratio (1.10 means 110%).'),
      nsfr: numberSchema('Internal NSFR target; ratio.'),
      irrbbEveLimit: { ...numberSchema('Internal IRRBB EVE loss limit in GBP.'), exclusiveMinimum: 0 },
    }, ['cet1', 'leverage', 'lcr', 'nsfr', 'irrbbEveLimit']), { type: 'null' }] },
  }, ['targets'])),
  functionTool('set_safety_pause', 'Set the player safety-pause preference for automatic time advancement.', objectSchema({ enabled: { type: 'boolean' } }, ['enabled'])),
  functionTool('advance_time', 'Advance monthly closes. BankSim enforces the current simulation horizon, operational limit, stop reasons and safety pause; get_controls reports the remaining horizon and close boundaries.', objectSchema({
    months: { type: 'integer', minimum: 1 },
  }, ['months'])),
];
, description: 'Persistent signed basis-point spread, e.g. spread:-50 or spread:+125. Effective rate follows market each month, capped to 0–100%.' }] }
  : numberSchema(`Numeric value for ${id}; BankSim validates current GUI rules and limits.`)]));

const draftSchemas: Record<string, JsonObject> = {
  capitalMarkets: partialObjectSchema({
    area: stringSchema('GUI ticket area, such as Capital or Treasury.'),
    instrument: stringSchema('GUI instrument ID, or none to clear the selection.'),
    targetAmountGbp: numberOrClearSchema('Ticket target amount in GBP.'),
    maxDiscountRatio: numberOrClearSchema('Maximum discount ratio; empty restores the ticket default.'),
    maxSpreadBps: numberOrClearSchema('Maximum spread in basis points; empty restores the ticket default.'),
    tenorMonths: numberSchema('Instrument tenor in months.'),
  }),
  gilt: partialObjectSchema({
    direction: { type: 'string', enum: ['buy', 'sell', 'none'], description: 'Buy gilts, sell proportionally, or clear the selection.' },
    amountGbp: numberOrClearSchema('Gilt transaction amount in GBP; BankSim applies current Treasury limits.'),
    tenorMonths: numberSchema('Buy tenor in months; ignored for proportional sales.'),
  }),
  boeFunding: partialObjectSchema({
    facility: { type: 'string', enum: ['STR', 'ILTR', 'none'], description: 'Funding facility, or none to clear the selection.' },
    amountGbp: numberOrClearSchema('Requested drawing in GBP; BankSim applies current collateral and funding limits.'),
  }),
  hedge: partialObjectSchema({
    direction: { type: 'string', enum: ['payFixedReceiveFloat', 'receiveFixedPayFloat', 'none'], description: 'Swap direction, or none to clear the selection.' },
    notionalGbp: numberOrClearSchema('Swap notional in GBP.'),
    maturityMonths: numberSchema('Swap maturity in months.'),
  }),
};

const reportToolParameters = objectSchema({
  report_id: stringSchema('Player-visible report ID; use list_reports for current availability.'),
  query: objectSchema({
    offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 500 },
    department: { type: 'string', enum: ['Customers', 'Lending', 'Treasury', 'Capital'] },
    unit: { type: 'string', enum: ['ratio', 'amount'] },
    selected: { type: 'array', items: { type: 'string' } },
    years: { type: 'string', enum: ['all', '1', '3', '5'] },
    periodMonths: { type: 'integer' }, portfolio: { type: 'string' },
  }),
  detail: { type: 'boolean', description: 'Default false returns a compact view; true returns the full report.' },
}, ['report_id']);

/** Fixed for every request in every Eval. Current state and limits belong in tool results. */
export const buildPlayerTools = (): FunctionToolDefinition[] => [
  functionTool('get_overview', 'Compact current state: numeric financials, ratios, period and compliance. Full detail: get_report.', objectSchema({})),
  functionTool('get_controls', 'Read current values, valid choices, current transaction and risk limits, pending actions, months remaining and control rules.', objectSchema({})),
  functionTool('list_reports', 'List player-visible reports and current availability.', objectSchema({})),
  functionTool('get_report', 'Read a player-visible report. Default is compact; set detail=true for the complete human-equivalent report.', reportToolParameters),
  functionTool('list_help_topics', 'List help topic IDs and titles; fetch only a needed topic with get_help.', objectSchema({})),
  functionTool('get_help', 'Read one complete player help topic by ID.', objectSchema({ topic_id: stringSchema('Topic ID from list_help_topics.') }, ['topic_id'])),
  functionTool('get_player_export', 'Read the existing player-accessible BankSim run extract. This is not the private administrator audit bundle.', objectSchema({})),
  functionTool('update_decisions', 'Update standing policies and/or GUI-shaped transaction drafts. Drafts remain unqueued. Current state-dependent validation and limits are returned by get_controls and enforced by BankSim.', {
    ...objectSchema({
      controls: { ...objectSchema(policyControls), minProperties: 1, description: 'Standing policy changes keyed by registered control ID.' },
      drafts: { ...partialObjectSchema(draftSchemas), description: 'Partial GUI-shaped draft edits. Omitted fields stay unchanged; empty strings clear text fields; none clears a selector.' },
    }),
    anyOf: [{ required: ['controls'] }, { required: ['drafts'] }],
  }),
  functionTool('queue_transaction', 'Submit a current GUI-shaped transaction draft to the queue for the next close. BankSim validates current availability and limits.', objectSchema({
    kind: { type: 'string', enum: ['capitalMarkets', 'giltTrade', 'boeFunding', 'hedge'], description: 'Transaction draft kind to submit.' },
  }, ['kind'])),
  functionTool('cancel_transaction', 'Remove a transaction queued for the next close. Read get_controls for current queued IDs.', objectSchema({
    transaction_id: { type: 'integer', minimum: 1, description: 'Stable queued item ID from get_controls.' },
  }, ['transaction_id'])),
  functionTool('set_risk_appetite', 'Queue GUI-validated internal risk targets for the next close. Current floors and accepted bounds are reported by get_controls. Pass null to restore automatic targets.', objectSchema({
    targets: { anyOf: [objectSchema({
      cet1: numberSchema('Internal CET1 ratio target.'),
      leverage: numberSchema('Internal leverage ratio target.'),
      lcr: numberSchema('Internal LCR target; ratio (1.10 means 110%).'),
      nsfr: numberSchema('Internal NSFR target; ratio.'),
      irrbbEveLimit: { ...numberSchema('Internal IRRBB EVE loss limit in GBP.'), exclusiveMinimum: 0 },
    }, ['cet1', 'leverage', 'lcr', 'nsfr', 'irrbbEveLimit']), { type: 'null' }] },
  }, ['targets'])),
  functionTool('set_safety_pause', 'Set the player safety-pause preference for automatic time advancement.', objectSchema({ enabled: { type: 'boolean' } }, ['enabled'])),
  functionTool('advance_time', 'Advance monthly closes. BankSim enforces the current simulation horizon, operational limit, stop reasons and safety pause; get_controls reports the remaining horizon and close boundaries.', objectSchema({
    months: { type: 'integer', minimum: 1 },
  }, ['months'])),
];
