import { ConfigError } from '../config/config-error.mjs';
import { normalizeSymbol } from '../domain/proposal.mjs';
import { evaluateTrade } from '../risk/risk-engine.mjs';
import { assertKillSwitch, createKillSwitch } from '../risk/kill-switch.mjs';
import { toRiskInstrumentView } from '../market/instrument-info.mjs';
import { toRiskAccountView } from '../state/paper-account.mjs';
import { assertExecutionAdapter } from '../execution/execution-adapter.mjs';

/** DEMO port parity: submit/reducePosition/account/position/kill-switch. */
export async function createDemoSession(options) {
  if (!options?.adapter) throw new ConfigError('createDemoSession requires a DEMO ExecutionAdapter');
  const adapter = assertExecutionAdapter(options.adapter);
  if (adapter.kind() !== 'DEMO') throw new ConfigError('createDemoSession requires a DEMO adapter');
  // Demo entries are exchange orders. The engine must be able to reserve and
  // replay their dedupe identities before an order can be submitted; accepting
  // an in-memory-only DEMO session would lose that safety boundary on restart.
  const journal = options.journal;
  if (!journal || typeof journal.record !== 'function' || typeof journal.read !== 'function') {
    throw new ConfigError('createDemoSession requires a durable journal with record() and read()');
  }
  const killSwitch = assertKillSwitch(options.killSwitch ?? createKillSwitch()); let tradesToday = 0;
  const view = (market) => ({ markPrice: market.markPrice, bestBid: market.bid, bestAsk: market.ask, instrument: market.instrument ? toRiskInstrumentView(market.instrument) : undefined });
  return Object.freeze({ mode: 'DEMO', adapterKind: 'DEMO', journal, getAccountState: () => adapter.getAccountState(), getOpenPositions: () => adapter.getOpenPositions(), async getPosition(symbol) { const normalized = normalizeSymbol(symbol); return normalized.ok ? adapter.getPosition(normalized.value) : null; },
    async submit({ proposal, market } = {}) { const account = { ...toRiskAccountView(await adapter.getAccountState()), tradesToday }; const riskResult = evaluateTrade({ proposal, account, market: view(market), riskConfig: options.riskConfig, killSwitchEngaged: killSwitch.isEngaged() }); if (!riskResult.approved) return { approved: false, executed: false, riskResult, reasonCode: riskResult.reasonCode, message: riskResult.message }; const executionResult = await adapter.openPosition({ proposal, riskResult, market }); if (!executionResult.ok) return { approved: true, executed: false, riskResult, executionResult, reasonCode: executionResult.reasonCode, message: executionResult.message }; tradesToday += 1; return { approved: true, executed: true, riskResult, executionResult }; },
    reducePosition: (input) => adapter.reducePosition(input), onMarketUpdate: (market) => adapter.onMarketUpdate(market), engageKillSwitch: async (reason) => killSwitch.engage(reason), disengageKillSwitch: async () => killSwitch.disengage(), killSwitchState: () => killSwitch.snapshot(),
  });
}
