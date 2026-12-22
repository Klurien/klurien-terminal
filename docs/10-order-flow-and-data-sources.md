# Order-flow visuals and market-data sources

_Research note, 22 December 2026._

Question: Klurien lists a Bookmap-style liquidity heatmap, spread history and
execution quality as unavailable. Is there an open-source implementation or
dataset we can adopt instead of rebuilding everything?

## Open-source order-flow / heatmap projects reviewed

| Project | What it is | What Klurien can use |
| --- | --- | --- |
| [HannesKapsch/open-dom-heatmap](https://github.com/HannesKapsch/open-dom-heatmap) | Zero-dependency Bookmap-style DOM heatmap engine with canvas rendering and stable colouring. | Reference for the heatmap rendering model: price buckets × time columns, canvas rather than thousands of SVG nodes. |
| [mamonet/orderbook-heatmap](https://github.com/mamonet/orderbook-heatmap) | Browser L2 terminal: liquidity heatmap, delta/CVD, imbalance, absorption detection on canvas. | Reference for maintaining a local book from diffs and deriving analytics from the same snapshots. |
| [DegenSugarBoo/OpenBook](https://github.com/DegenSugarBoo/OpenBook) | Rust egui futures depth heatmap with trade tape and analytics panes. | Architecture reference for pairing a heatmap with a tape; not portable to the web stack. |
| [Azhagesan-dev/OrderFlowMap](https://github.com/Azhagesan-dev/OrderFlowMap) | Single-file Bookmap-style order-flow visualiser. | Minimal reference implementation. |
| [Nalomun/galyari](https://github.com/Nalomun/galyari) | Linux-native US equities order-flow heatmap. | Layout reference for price-on-Y, time-on-X book rendering. |
| [tradoor-terminal/tradoor](https://github.com/tradoor-terminal/tradoor) | Browser trading terminal with footprint, TPO, order-book heatmap, CVD, DOM, tape and liquidations. | Closest full product; reference for combining multiple order-flow panels. |
| [stanisic-dev/orderflow-footprint](https://github.com/stanisic-dev/orderflow-footprint) | Footprint candles from raw trades: bid × ask per price, imbalances, delta/CVD, POC, DOM. | Reference for footprint aggregation from aggressor-flagged trades. |
| [HyperQuant](https://github.com/rdemb/HyperQuant) | Open-source order-flow desk for Hyperliquid: footprint, heatmap, delta/CVD, liquidation maps. | Reference for Hyperliquid-specific order flow, which matches our execution venue. |
| [Flowsurface](https://marketmaker.cc/blog/flowsurface-open-source-orderflow/) | Rust desktop order-flow app: DOM heatmap, footprint, time & sales. | Product comparison for panel organisation. |
| [ob-analytics](https://github.com/mczielinski/ob-analytics) | Python LOB reconstruction, analytics and visualisation. | Reference for book metrics and reconstruction conventions. |
| [l4book_visualizer](https://github.com/bad-auth/l4book_visualizer) | Hyperliquid L4 order-book heatmap and depth chart. | Reference for Hyperliquid book visualisation. |
| [@rekurt/depth](https://rekurt.github.io/depth) | Canvas order-book depth chart in TypeScript. | Reference for a lightweight depth renderer. |
| [TapeFlow](https://github.com/ianfigueroa/TapeFlow) | Crypto order-flow terminal with C++ book engine, footprint, CVD, liquidations. | Reference for tape-driven analytics. |

No project is a drop-in fit: they are mostly standalone apps with their own
book engines. The useful part is their approach, not their code.

## Historical order-book data

A true historical liquidity heatmap needs recorded L2 snapshots. Free sources
are scarce:

- **Forward recording** (chosen): the terminal already streams L2 depth, so we
  sample it once per second for the session. No backfill is possible, and the UI
  says so.
- [Tardis.dev](https://tardis.dev): tick-level L2 updates and snapshots, paid;
  [tardis-machine](https://docs.tardis.dev/tardis-machine/quickstart) is an open
  local server for normalising and replaying the data. Free samples exist.
- [Crypto Lake](https://crypto-lake.com/order-book-data/): L2 snapshots, 20
  levels per side, paid; free sample data through `lakeapi`.
- Exchange public archives: Binance publishes historical **aggTrades**, which
  can feed footprint/CVD history, but not historical depth.

## Implemented in this repository

- A session book recorder in the visuals page: one sample per second, bounded
  to 600 samples, reset when the pair changes.
- A new `heatmap` visualization payload with a canvas renderer.
- Microstructure visuals now build from that recording:
  - **Liquidity heatmap**: price buckets × sampled time, colour = displayed
    resting size. Explicitly not traded volume and not historical backfill.
  - **Spread analysis**: best bid/ask spread in basis points over the same
    recorded session.
- Long daily history and a multi-pair close series are loaded automatically so
  month-scale and correlation heatmaps work without dataset selection.

## Still not solved

- **Historical liquidity heatmap**: requires a paid L2 dataset or months of
  forward recording. Tardis/Crypto Lake can be connected later behind a data
  licence.
- **Execution quality**: needs intent-time benchmark prices and reported fills
  stored together. The intent records exist; the benchmark capture does not.
- **Footprint history**: Binance aggTrades archives are free but a full day is
  too large for a serverless request path; it would need a background ingestion
  job and storage.
