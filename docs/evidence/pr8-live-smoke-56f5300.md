# PR #8 adapter-driven Bybit Demo live smoke

- Environment: Bybit Demo only (`https://api-demo.bybit.com`), BTCUSDT.
- Run: 2026-12-03.
- Runner revision: `56f5300` (`scripts/demo_smoke.mjs`), using `DemoSession-v2` and `DemoExecutionAdapter`.
- Entry order: `dcad3d0b-e180-47af-a8d2-4803a10a67ad` (minimal `0.002` BTCUSDT Demo quantity).

## Protection exchange re-read validation

- Initial request: SL `55956.7`, TP `57087.1`; exchange re-read: SL `55956.7`, TP `57087.1`.
- Modified request: SL `56012.7`, TP `57030.0`; exchange re-read: SL `56012.7`, TP `57030`.
- Both comparisons passed the adapter's tick-size tolerance before the smoke continued.

## Confirmed exit-fill journal events

The Demo journal's canonical fill ID is its exchange `orderId` metadata.

- `POSITION_PARTIALLY_CLOSED`: fill/order ID `feb6bb5b-6a9a-4f50-9bf3-c72aebe9fa09`; exchange status `Filled`; quantity `0.001`; fill price `56496.4`; remaining position `0.001`.
- `POSITION_CLOSED`: fill/order ID `30db7ffb-553a-4144-b9f8-e8805694e379`; exchange status `Filled`; quantity `0.001`; fill price `56502.3`.

The final exchange position poll returned no open BTCUSDT position (FLAT verified).

No credentials, account balances, or raw account payloads are recorded here.
