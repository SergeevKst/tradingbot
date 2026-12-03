# PAPER engine loop runbook

This command is PAPER-only. It creates no authenticated Bybit client and invokes no
Codex inference. Its purpose is continuous public-market refresh and deterministic
protection/recovery for already-persisted PAPER positions and plans.

    TRADING_MODE=PAPER npm run paper:loop

The loop reads public Bybit linear tickers, reselects the top liquid USDT symbols
by 24-hour turnover, and requires a complete M1, M5, M15, H1 and H4 set for every
selected symbol. An incomplete or stale set fails the cycle closed: no partial
universe is passed to the engine.

Configuration:

- `PAPER_ENGINE_INTERVAL_MS` — cadence; default `60000`, minimum `1000`.
- `PAPER_ENGINE_TOP_N` — selected USDT symbols; default `10`, maximum `20`.
- `PAPER_ENGINE_SNAPSHOT_MAX_AGE_MS` — maximum accepted snapshot age; default `30000`.
- `PAPER_ENGINE_MAX_BACKOFF_MS` — exponential retry ceiling for failed Trader calls; default `900000`.
- `PAPER_ENGINE_MAX_CALLS_PER_HOUR` — durable cap on spent Trader calls; default `6`.
- `PAPER_ENGINE_MAX_CALLS_PER_DAY` — durable cap on spent Trader calls; default `30`.
- `PAPER_ENGINE_MAX_COST_PER_DAY` — durable cap on spent Trader token units; default `100000`.
- `PAPER_ENGINE_KILL_SWITCH_FILE` — default `data/paper/KILL_SWITCH`.

Create the kill-switch file to stop new admissions while retaining stop/target and
plan protection. The command checks it both when a cycle starts and immediately
before handing an entry to the Risk Engine:

    mkdir -p data/paper && touch data/paper/KILL_SWITCH

Remove it only after an explicit operator review. Send `SIGTERM` or `SIGINT` to
stop gracefully; the command persists PAPER state and flushes the journal before
exit. `SIGKILL` cannot flush, so restart with the same state and journal paths;
the engine replays durable plan and entry-deduplication state before its first
cycle.

The operator loop deliberately keeps the Trader disabled until the scripted
provider E2E harness is landed. It is not a command for live inference or exchange
authentication.
