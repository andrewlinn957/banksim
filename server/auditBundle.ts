import { createHash } from 'node:crypto';
import { decodePlayerSessionState } from '../src/application/sessionCodec';
import { SimulationController } from '../src/application/simulationController';
import { hashBankState, hashJson } from './store';
import { auditSequenceIssues, verifyRecordedReplay, type ReplayAuditRecord } from './replayVerifier';

type JsonRecord = Record<string, unknown>;

export interface ServerAuditExport {
  requestId?: string;
  bundleVersion: number;
  manifest: unknown;
  run: unknown;
  openingSession: unknown;
  openingSessionCodec: string;
  currentSession: unknown;
  currentSessionCodec: string;
  checkpointMode?: 'state-hashes';
  checkpoints: Array<{
    step: number;
    revision: number;
    stateHash: string;
    sessionHash?: string;
    sessionCodec?: string;
    session?: unknown;
    createdAt: string;
  }>;
  commands: unknown[];
  serverAudit: unknown[];
  integrity: JsonRecord;
}

export interface ClientAuditSource {
  rawTranscript: string | null;
  records: unknown[];
  transcriptParseErrors?: string[];
  runSummary?: unknown;
  runState?: unknown;
  playerExport?: unknown;
  note?: string;
}

export interface JoinedAuditBundle {
  format: 'banksim-joined-audit';
  formatVersion: 1;
  collectedAt: string;
  server: ServerAuditExport;
  client: {
    completeness: 'complete' | 'partial-with-gaps' | 'incomplete' | 'missing-client-transcript';
    records: unknown[];
    rawTranscript: string | null;
    transcriptParseErrors: string[];
    runSummary: unknown | null;
    runState: unknown | null;
    playerExport: unknown | null;
    note: string;
    integrity: JsonRecord;
  };
  joinIntegrity: JsonRecord;
  verification?: AuditBundleVerification;
}

export interface AuditBundleVerification {
  verified: boolean;
  integrityIssues: string[];
  replay: {
    replayed: boolean;
    matchedSteps: number;
    firstDivergence: { step: number; expected: string | null; actual: string; reason: string } | null;
    finalStateHash: string | null;
  };
  client: { transcriptPresent: boolean; transcriptHashValid: boolean; recordCount: number; completeness: string };
}

const isRecord = (value: unknown): value is JsonRecord => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const jsonSafe = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;
const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
const hashJsonSafe = (value: unknown): string => hashJson(value === undefined ? { auditUndefinedValue: true } : jsonSafe(value));

const checkpointIndex = (checkpoints: ServerAuditExport['checkpoints']) => checkpoints.map((checkpoint) => ({
  step: checkpoint.step,
  revision: checkpoint.revision,
  stateHash: checkpoint.stateHash,
  ...(checkpoint.sessionHash !== undefined ? { sessionHash: checkpoint.sessionHash } : {}),
  createdAt: checkpoint.createdAt,
}));

export const createServerAuditIntegrity = (args: {
  manifest: unknown;
  run: unknown;
  openingSession: unknown;
  currentSession: unknown;
  checkpointMode?: ServerAuditExport['checkpointMode'];
  checkpoints: ServerAuditExport['checkpoints'];
  commands: unknown[];
  serverAudit: unknown[];
  finalStateHash: string;
}) => ({
  algorithm: 'sha256',
  ...(args.checkpointMode !== undefined ? { checkpointMode: args.checkpointMode } : {}),
  checkpointCount: args.checkpoints.length,
  manifestHash: hashJsonSafe(args.manifest),
  runHash: hashJsonSafe(args.run),
  openingSessionHash: hashJsonSafe(args.openingSession),
  currentSessionHash: hashJsonSafe(args.currentSession),
  checkpointsHash: hashJsonSafe(checkpointIndex(args.checkpoints)),
  commandsHash: hashJsonSafe(args.commands),
  serverAuditHash: hashJsonSafe(args.serverAudit),
  finalStateHash: args.finalStateHash,
  schemaVersions: { bundle: 2, session: 1, command: 1, audit: 1, checkpoint: 1 },
});

export const parseClientTranscript = (raw: string | null): { records: unknown[]; errors: string[] } => {
  if (raw === null) return { records: [], errors: [] };
  const records: unknown[] = [];
  const errors: string[] = [];
  const eventIds = new Set<string>();
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (line.length === 0) continue;
    let record: unknown;
    try { record = JSON.parse(line) as unknown; }
    catch { errors.push(`Line ${index + 1} is not valid JSON`); continue; }
    if (!isRecord(record) || typeof record.type !== 'string' || typeof record.eventId !== 'string' || !record.type.trim() || !record.eventId.trim()) {
      errors.push(`Line ${index + 1} is missing its event type or ID`);
      continue;
    }
    if (eventIds.has(record.eventId)) errors.push(`Line ${index + 1} repeats an event ID`);
    eventIds.add(record.eventId);
    records.push(record);
  }
  return { records, errors };
};

const missingOutcome = (records: unknown[], state?: JsonRecord): boolean => {
  if (state?.format !== 'banksim-client-run' || !state.terminalReason) return false;
  const outcome = records.filter(isRecord).filter((record) => record.type === 'client_outcome').at(-1);
  return outcome?.terminalReason !== state.terminalReason;
};

const transcriptCompleteness = (
  raw: string | null, records: unknown[], errors: string[], state: JsonRecord | undefined,
): JoinedAuditBundle['client']['completeness'] => {
  if (raw === null) return 'missing-client-transcript';
  if (!records.length || errors.length || (Array.isArray(state?.transcriptGaps) && state.transcriptGaps.length)
    || records.some((record) => isRecord(record) && record.type === 'transcript_gap')) return 'partial-with-gaps';
  if (!state?.terminalReason || typeof state.terminalReason !== 'string') return 'incomplete';
  if (missingOutcome(records, state)) return 'partial-with-gaps';
  return 'complete';
};

export const createJoinedAuditBundle = (args: {
  server: ServerAuditExport;
  client: ClientAuditSource;
  collectedAt?: string;
}): JoinedAuditBundle => {
  if (args.server.bundleVersion !== 2) throw new Error('Unsupported server audit bundle version');
  const parsedTranscript = args.client.rawTranscript !== null && args.client.records.length === 0
    ? parseClientTranscript(args.client.rawTranscript)
    : { records: args.client.records, errors: args.client.transcriptParseErrors ?? [] };
  const records = parsedTranscript.records;
  const transcriptParseErrors = parsedTranscript.errors;
  const state = isRecord(args.client.runState) ? args.client.runState : undefined;
  const summary = isRecord(args.client.runSummary) ? args.client.runSummary : undefined;
  const runId = (args.server.run as JsonRecord | undefined)?.runId;
  if (state && state.runId !== runId) throw new Error('Client state run ID does not match server audit run ID');
  if (summary && summary.runId !== runId) throw new Error('Client summary run ID does not match server audit run ID');
  const transcriptPresent = args.client.rawTranscript !== null;
  const completeness = transcriptCompleteness(args.client.rawTranscript, records, transcriptParseErrors, state);
  const clientIntegrity = {
    algorithm: 'sha256',
    rawTranscriptHash: args.client.rawTranscript === null ? null : sha256(args.client.rawTranscript),
    recordCount: records.length,
    recordsHash: hashJsonSafe(records),
    runSummaryHash: summary ? hashJsonSafe(summary) : null,
    runStateHash: state ? hashJsonSafe(state) : null,
    playerExportHash: args.client.playerExport == null ? null : hashJsonSafe(args.client.playerExport),
  };
  const client = {
    completeness,
    records,
    rawTranscript: args.client.rawTranscript,
    transcriptParseErrors,
    runSummary: args.client.runSummary ?? null,
    runState: args.client.runState ?? null,
    playerExport: args.client.playerExport ?? null,
    note: args.client.note ?? (transcriptPresent ? 'Client-side model/provider records are harness provenance.' : 'No client transcript was supplied; the missing segment is explicit.'),
    integrity: clientIntegrity,
  } as JoinedAuditBundle['client'];
  const joinIntegrity = {
    algorithm: 'sha256',
    serverBundleHash: hashJsonSafe(args.server),
    clientHash: hashJsonSafe(client),
  };
  return {
    format: 'banksim-joined-audit',
    formatVersion: 1,
    collectedAt: args.collectedAt ?? new Date().toISOString(),
    server: args.server,
    client,
    joinIntegrity,
  };
};

const addIntegrityIssue = (issues: string[], label: string, expected: unknown, actual: unknown): void => {
  if (expected !== actual) issues.push(`${label} hash mismatch`);
};

const decodeSession = (encoded: unknown, label: string, issues: string[]) => {
  if (typeof encoded !== 'string') {
    issues.push(`${label} session codec is missing`);
    return undefined;
  }
  try { return decodePlayerSessionState(encoded); }
  catch (error) {
    issues.push(`${label} session codec is invalid: ${error instanceof Error ? error.message : 'decode failed'}`);
    return undefined;
  }
};

const verifyServerIntegrity = (server: ServerAuditExport, issues: string[]) => {
  const integrity = server.integrity;
  if (server.bundleVersion !== 2 || integrity.algorithm !== 'sha256') issues.push('Unsupported server audit bundle or integrity version');
  if (server.checkpointMode !== undefined && server.checkpointMode !== 'state-hashes') issues.push('Unsupported checkpoint mode');
  if (server.checkpointMode !== integrity.checkpointMode) issues.push('Checkpoint mode mismatch');
  addIntegrityIssue(issues, 'manifest', integrity.manifestHash, hashJsonSafe(server.manifest));
  addIntegrityIssue(issues, 'run', integrity.runHash, hashJsonSafe(server.run));
  addIntegrityIssue(issues, 'opening session', integrity.openingSessionHash, hashJsonSafe(server.openingSession));
  addIntegrityIssue(issues, 'current session', integrity.currentSessionHash, hashJsonSafe(server.currentSession));
  addIntegrityIssue(issues, 'checkpoints', integrity.checkpointsHash, hashJsonSafe(checkpointIndex(server.checkpoints)));
  addIntegrityIssue(issues, 'commands', integrity.commandsHash, hashJsonSafe(server.commands));
  addIntegrityIssue(issues, 'server audit', integrity.serverAuditHash, hashJsonSafe(server.serverAudit));
  if (integrity.checkpointCount !== server.checkpoints.length) issues.push('Checkpoint count mismatch');
  if (server.serverAudit.some((record) => !isRecord(record) || !Number.isInteger(record.sequence) || typeof record.kind !== 'string' || !('payload' in record))) {
    issues.push('Server audit contains a malformed record');
  }
  issues.push(...auditSequenceIssues(server.serverAudit.filter(isRecord).map((record) => ({
    ...(typeof record.sequence === 'number' ? { sequence: record.sequence } : {}),
    kind: typeof record.kind === 'string' ? record.kind : 'unknown',
    payload: record.payload,
  }))));

  const opening = decodeSession(server.openingSessionCodec, 'Opening', issues);
  const current = decodeSession(server.currentSessionCodec, 'Current', issues);
  const run = isRecord(server.run) ? server.run : undefined;
  if (!run || typeof run.runId !== 'string' || !run.runId) issues.push('Missing server run ID');
  if (opening && current) {
    if (opening.runId !== run?.runId || current.runId !== run?.runId) issues.push('Session run ID mismatch');
    if (current.status !== run?.status || current.revision !== run?.revision) issues.push('Current session status or revision mismatch');
    addIntegrityIssue(issues, 'session opening state', hashBankState(opening.openingState), hashBankState(current.openingState));
    addIntegrityIssue(issues, 'session configuration', hashJsonSafe(opening.config), hashJsonSafe(current.config));
  }
  if (opening) {
    addIntegrityIssue(issues, 'opening session codec', hashJsonSafe(server.openingSession), hashJsonSafe(opening));
  }
  if (current) {
    addIntegrityIssue(issues, 'current session codec', hashJsonSafe(server.currentSession), hashJsonSafe(current));
    addIntegrityIssue(issues, 'final state', integrity.finalStateHash, hashBankState(current.bankState));
  }
  for (const checkpoint of server.checkpoints) {
    if (server.checkpointMode === 'state-hashes') {
      // verifyRecordedReplay checks the opening hash and every subsequent monthly state.
      if ('session' in checkpoint || 'sessionHash' in checkpoint || 'sessionCodec' in checkpoint) {
        issues.push(`Checkpoint ${checkpoint.step} contains unexpected session fields`);
      }
      continue;
    }
    if (!isRecord(checkpoint.session)) issues.push(`Checkpoint ${checkpoint.step} session JSON is missing or invalid`);
    const decoded = decodeSession(checkpoint.sessionCodec, `Checkpoint ${checkpoint.step}`, issues);
    if (decoded) {
      addIntegrityIssue(issues, `checkpoint ${checkpoint.step} session`, checkpoint.sessionHash, hashJsonSafe(decoded));
      if (checkpoint.session !== undefined) addIntegrityIssue(issues, `checkpoint ${checkpoint.step} JSON`, checkpoint.sessionHash, hashJsonSafe(checkpoint.session));
      if (decoded.runId !== run?.runId || decoded.revision !== checkpoint.revision) issues.push(`Checkpoint ${checkpoint.step} run ID or revision mismatch`);
      if (decoded.bankState.time.step !== checkpoint.step) issues.push(`Checkpoint ${checkpoint.step} session step mismatch`);
      addIntegrityIssue(issues, `checkpoint ${checkpoint.step} state`, checkpoint.stateHash, hashBankState(decoded.bankState));
    }
  }
  return { opening, current };
};

const verifyReplay = (
  server: ServerAuditExport,
  decoded: { opening?: ReturnType<typeof decodePlayerSessionState>; current?: ReturnType<typeof decodePlayerSessionState> },
) => {
  const empty = { replayed: false, matchedSteps: 0, firstDivergence: null, finalStateHash: null } as AuditBundleVerification['replay'];
  const opening = decoded.opening;
  const current = decoded.current;
  if (!opening || !current) return empty;
  const auditRecords: ReplayAuditRecord[] = server.serverAudit.filter(isRecord).map((record) => ({
    ...(typeof record.sequence === 'number' ? { sequence: record.sequence } : {}),
    kind: typeof record.kind === 'string' ? record.kind : 'unknown',
    payload: record.payload,
  }));
  return verifyRecordedReplay({
    runId: current.runId,
    openingState: opening.openingState,
    finalState: current.bankState,
    timeline: current.timeline,
    checkpoints: server.checkpoints.map(({ step, stateHash }) => ({ step, stateHash })),
    serverAudit: auditRecords,
    controller: new SimulationController(opening.config),
  });
};

const verifyBundle = (bundle: JoinedAuditBundle): AuditBundleVerification => {
  const integrityIssues: string[] = [];
  if (bundle.format !== 'banksim-joined-audit' || bundle.formatVersion !== 1) integrityIssues.push('Unsupported joined audit bundle version');
  const decoded = verifyServerIntegrity(bundle.server, integrityIssues);
  addIntegrityIssue(integrityIssues, 'server bundle', bundle.joinIntegrity.serverBundleHash, hashJsonSafe(bundle.server));
  addIntegrityIssue(integrityIssues, 'joined client payload', bundle.joinIntegrity.clientHash, hashJsonSafe(bundle.client));
  addIntegrityIssue(integrityIssues, 'client records', bundle.client.integrity.recordsHash, hashJsonSafe(bundle.client.records));
  addIntegrityIssue(integrityIssues, 'client record count', bundle.client.integrity.recordCount, bundle.client.records.length);
  const { rawTranscript, runState, runSummary, playerExport, integrity } = bundle.client;
  if (bundle.joinIntegrity.algorithm !== 'sha256' || integrity.algorithm !== 'sha256') integrityIssues.push('Unsupported joined audit integrity algorithm');
  const parsed = parseClientTranscript(rawTranscript);
  const state = isRecord(runState) ? runState : undefined;
  const serverRunId = isRecord(bundle.server.run) ? bundle.server.run.runId : undefined;
  const completeness = transcriptCompleteness(rawTranscript, parsed.records, parsed.errors, state);
  if (bundle.client.completeness !== completeness) integrityIssues.push('Client transcript completeness mismatch');
  addIntegrityIssue(integrityIssues, 'client transcript', integrity.rawTranscriptHash, rawTranscript === null ? null : sha256(rawTranscript));
  addIntegrityIssue(integrityIssues, 'client transcript records', integrity.recordsHash, hashJsonSafe(parsed.records));
  addIntegrityIssue(integrityIssues, 'client transcript record count', integrity.recordCount, parsed.records.length);
  if (hashJsonSafe(parsed.errors) !== hashJsonSafe(bundle.client.transcriptParseErrors)) integrityIssues.push('Client transcript parse-error inventory mismatch');
  if (parsed.errors.length > 0 || (rawTranscript !== null && !parsed.records.length)) integrityIssues.push('Client transcript contains incomplete or malformed records');
  if (rawTranscript !== null && missingOutcome(parsed.records, state)) integrityIssues.push('Client transcript missing or inconsistent final outcome');
  if (parsed.records.some((record) => isRecord(record) && (
    ('runId' in record && record.runId !== serverRunId) ||
    (isRecord(record.responseBody) && 'runId' in record.responseBody && record.responseBody.runId !== serverRunId)
  ))) integrityIssues.push('Client transcript run ID differs from server run ID');
  for (const [label, value, expected] of [
    ['client run state', runState, integrity.runStateHash],
    ['client summary', runSummary, integrity.runSummaryHash],
    ['player export', playerExport, integrity.playerExportHash],
  ] as const) {
    addIntegrityIssue(integrityIssues, label, expected, value === null ? null : hashJsonSafe(value));
    if (value !== null && (!isRecord(value) || value.runId !== serverRunId)) integrityIssues.push(`${label} run ID differs from server run ID`);
  }
  const prompt = state?.prompt;
  if (isRecord(prompt) && typeof prompt.bytesBase64 === 'string') {
    const bytes = Buffer.from(prompt.bytesBase64, 'base64');
    if (sha256(bytes) !== prompt.sha256 || new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== prompt.text) integrityIssues.push('Saved client prompt does not match its original bytes');
  }
  const replay = verifyReplay(bundle.server, decoded);
  const transcriptPresent = bundle.client.rawTranscript !== null;
  const client = {
    transcriptPresent,
    transcriptHashValid: transcriptPresent && !integrityIssues.some((issue) => /^client (transcript|record)/i.test(issue)),
    recordCount: bundle.client.records.length,
    completeness,
  };
  return { verified: integrityIssues.length === 0 && replay.replayed, integrityIssues, replay, client };
};

// The CLI accepts untrusted JSON. Structural failures must fail verification just like hash mismatches.
export const verifyJoinedAuditBundle = (bundle: JoinedAuditBundle): AuditBundleVerification => {
  try {
    return verifyBundle(bundle);
  } catch (error) {
    return {
      verified: false,
      integrityIssues: [`Invalid audit bundle: ${error instanceof Error ? error.message : 'invalid structure'}`],
      replay: { replayed: false, matchedSteps: 0, firstDivergence: null, finalStateHash: null },
      client: { transcriptPresent: false, transcriptHashValid: false, recordCount: 0, completeness: 'unknown' },
    };
  }
};
