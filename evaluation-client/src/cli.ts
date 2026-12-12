#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { loadClientConfig, parseClientConfig } from './config.js';
import { createProvider } from './providers.js';
import { EvaluationRunner, CLIENT_VERSION } from './runner.js';
import { openRunFiles, readRunState } from './state.js';
import { startStudio } from './studio/server.js';

const usage = `BankSim evaluation client ${CLIENT_VERSION}

Usage:
  banksim-eval run <config.json>
  banksim-eval resume <config.json>
  banksim-eval inspect <config.json>
  banksim-eval collect <config.json>
  banksim-eval batch <config.json>...
  banksim-eval studio [--port <number>] [--data-dir <path>] [--admin-token-env <name>]

run creates a new local attempt for an owner-created run.
resume reconciles saved command IDs and continues an interrupted attempt.
inspect reads the local result and does not need API credentials.
collect downloads the player export for an existing attempt.
batch runs owner-created configs sequentially and retains each result.
`;

const exitStatus = (reason: string | null): number => {
  if (reason === 'model_finished' || reason === 'horizon_reached' || reason === 'bank_failure' || reason === 'owner_stopped') return 0;
  return reason ? 2 : 0;
};

const printSummary = (state: ReturnType<EvaluationRunner['getState']>, outputDirectory: string): void => {
  process.stdout.write(`${JSON.stringify({
    runId: state.runId,
    terminalReason: state.terminalReason,
    serverStatus: state.serverStatus,
    simulationStep: state.simulationStep,
    revision: state.revision,
    modelTurns: state.modelTurns,
    toolCalls: state.toolCalls,
    transcriptGaps: state.transcriptGaps.length,
    scenarioScore: state.scenarioEvaluation ? state.scenarioEvaluation.score ?? null : null,
    outputDirectory,
  }, null, 2)}\n`);
};

const readLocalState = (configPath: string) => {
  const absolutePath = resolve(configPath);
  const source = JSON.parse(readFileSync(absolutePath, 'utf8')) as unknown;
  const config = parseClientConfig(source);
  const outputPath = isAbsolute(config.outputDirectory)
    ? config.outputDirectory
    : resolve(dirname(absolutePath), config.outputDirectory);
  const files = openRunFiles(outputPath, config.runId, true);
  const state = readRunState(files);
  if (state.runId !== config.runId) throw new Error('Saved client state belongs to a different run ID.');
  return { files, state };
};

let interrupted = false;
const execute = async (command: string, configPath: string): Promise<number> => {
  if (command === 'inspect') {
    const { files, state } = readLocalState(configPath);
    printSummary(state, files.directory);
    return exitStatus(state.terminalReason);
  }

  const loaded = loadClientConfig(configPath, process.env, { requireModelApiKey: command !== 'collect' });
  if (command === 'collect') {
    const runner = EvaluationRunner.attach(loaded, {
      info: { name: loaded.config.provider.providerName ?? 'configured provider', api: 'offline-export-collector', adapter: 'offline-export-collector', adapterVersion: '1.0.0' },
      complete: async () => { throw new Error('Provider must not be called for export collection'); },
    }, { verifyPrompt: false });
    await runner.collectPlayerExport();
    const scenarioEvaluation = await runner.collectScenarioEvaluation();
    process.stdout.write(`Saved player export to ${runner.files.exportFile}\n`);
    if (scenarioEvaluation) process.stdout.write(`Saved scenario evaluation to ${runner.files.scenarioFile}\n`);
    return 0;
  }
  const provider = createProvider({
    adapter: loaded.config.provider.adapter,
    ...(loaded.config.provider.baseUrl ? { baseUrl: loaded.config.provider.baseUrl } : {}),
    ...(loaded.modelApiKey ? { apiKey: loaded.modelApiKey } : {}),
    ...(loaded.config.provider.providerName ? { providerName: loaded.config.provider.providerName } : {}),
  });

  const runner = command === 'resume'
    ? await EvaluationRunner.resume(loaded, provider)
    : await EvaluationRunner.start(loaded, provider);
  const onInterrupt = () => { interrupted = true; runner.requestStop(); };
  process.on('SIGINT', onInterrupt);
  try {
    const state = await runner.run();
    try {
      await runner.collectPlayerExport();
    } catch (error) {
      process.stderr.write(`Player export collection failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    }
    try {
      await runner.collectScenarioEvaluation();
    } catch (error) {
      process.stderr.write(`Scenario evaluation collection failed: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    }
    printSummary(state, runner.files.directory);
    return exitStatus(state.terminalReason);
  } finally {
    process.off('SIGINT', onInterrupt);
  }
};

const main = async (): Promise<void> => {
  const [, , command, configPath] = process.argv;
  if (command === '--help' || command === '-h' || command === undefined) {
    process.stdout.write(usage);
    return;
  }
  if (command === 'studio') {
    const args = process.argv.slice(3);
    if (args.includes('--help') || args.includes('-h')) {
      process.stdout.write('Usage: banksim-eval studio [--port <1024-65535>] [--data-dir <path>] [--admin-token-env <name>]\n');
      return;
    }
    const options: { port?: number; dataDirectory?: string; adminTokenEnv?: string } = {};
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i];
      const value = args[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
      if (flag === '--port') {
        const port = Number(value);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('--port must be an integer from 1024 to 65535');
        options.port = port;
      } else if (flag === '--data-dir') options.dataDirectory = value;
      else if (flag === '--admin-token-env') options.adminTokenEnv = value;
      else { process.stderr.write(usage); process.exitCode = 64; return; }
      i += 1;
    }
    try { await startStudio(options); }
    catch (error) { process.stderr.write(`${error instanceof Error ? error.message : 'Could not start Eval Studio'}\n`); process.exitCode = 1; }
    return;
  }
  if (command === 'batch') {
    const configs = process.argv.slice(3);
    if (configs.length === 0 || configs.some((path) => path.startsWith('-'))) {
      process.stderr.write(usage);
      process.exitCode = 64;
      return;
    }
    let failure = false;
    for (const path of configs) {
      if (interrupted) break;
      process.stdout.write(`Starting configured run from ${path}\n`);
      try {
        if (await execute('run', path) !== 0) failure = true;
      } catch (error) {
        failure = true;
        process.stderr.write(`${path}: ${error instanceof Error ? error.message : 'BankSim evaluation client failed'}\n`);
      }
    }
    process.exitCode = interrupted ? 130 : failure ? 2 : 0;
    return;
  }
  if (!['run', 'resume', 'inspect', 'collect'].includes(command) || !configPath || configPath.startsWith('-')) {
    process.stderr.write(usage);
    process.exitCode = 64;
    return;
  }
  try {
    process.exitCode = await execute(command, configPath);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'BankSim evaluation client failed'}\n`);
    process.exitCode = 1;
  }
};

await main();
