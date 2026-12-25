export interface LearnSection {
  heading: string;
  body: string[];
  note?: string;
}

export interface LearnTerm {
  term: string;
  definition: string;
}

export interface LearnLesson {
  id: string;
  title: string;
  kicker: string;
  minutes: number;
  summary: string;
  sections: LearnSection[];
  terms: LearnTerm[];
  checkpoint: {
    question: string;
    options: string[];
    answer: number;
    explanation: string;
  };
}

/**
 * Educational content only. It describes mechanisms and risks; it does not
 * recommend assets, predict returns or claim that any strategy is safe.
 */
export const LESSONS: LearnLesson[] = [
  {
    id: "start-here",
    title: "Start here: wallets and self-custody",
    kicker: "Foundations",
    minutes: 5,
    summary:
      "What a crypto wallet actually is, why nobody should ever ask for your seed phrase, and what Klurien can and cannot do with your keys.",
    sections: [
      {
        heading: "A wallet is a key, not a vault",
        body: [
          "A crypto wallet does not store coins. It stores the ability to sign transactions for an address. The coins live on the blockchain, associated with that address.",
          "A private key proves control. A public address is safe to share; a private key or seed phrase is not. Anyone who has the seed can move everything the wallet controls.",
        ],
      },
      {
        heading: "Custodial vs non-custodial",
        body: [
          "A custodial exchange holds your assets and you trust it to release them. A non-custodial wallet keeps signing authority with you.",
          "Klurien is non-custodial: its servers store public addresses, order intents and reported results. They never hold funds, private keys or signatures, and cannot sign or relay an order for you. You can optionally create a browser-local Klurien Wallet whose keys are encrypted only in this browser.",
        ],
        note: "No legitimate service needs your seed phrase by email or chat. Klurien servers never receive one; only the optional browser-local wallet handles a phrase, inside your browser.",
      },
      {
        heading: "Verify, don't assume",
        body: [
          "Linking a wallet proves control by asking you to sign a single-use message. That is not a transaction, moves no funds and costs no gas.",
          "Read the message before signing. A signature that authorises a transfer is different from a signature that only proves ownership.",
        ],
      },
    ],
    terms: [
      { term: "Seed phrase", definition: "12–24 words that can regenerate a wallet's private keys." },
      { term: "Address", definition: "A public identifier you can share to receive assets." },
      { term: "Signature", definition: "Cryptographic proof that a key authorised a specific message or transaction." },
    ],
    checkpoint: {
      question: "A site asks you to paste your seed phrase to 'verify' your wallet. What should you do?",
      options: ["Paste it if the site looks official", "Sign a message instead, or leave", "Send it in two halves"],
      answer: 1,
      explanation:
        "Ownership is proven with a signed message, never by revealing the seed. Any request for the seed is a red flag.",
    },
  },
  {
    id: "spot-vs-perps",
    title: "Spot versus perpetual futures",
    kicker: "Markets",
    minutes: 5,
    summary:
      "Two different exposures to the same asset: owning it, versus a margin contract that tracks it with funding and liquidation.",
    sections: [
      {
        heading: "Spot",
        body: [
          "Spot means buying or selling the asset itself. If you buy one BTC spot, you own one BTC. There is no leverage unless you borrow, and no liquidation price on a fully paid position.",
          "Spot prices come from many venues. Klurien shows venue quotes and an aggregate reference rather than pretending there is one universal price.",
        ],
      },
      {
        heading: "Perpetuals",
        body: [
          "A perpetual future is a derivative with no expiry. It tracks the underlying price through a funding mechanism paid periodically between longs and shorts.",
          "Positions are margined. If equity falls below maintenance margin, the position can be liquidated. Leverage magnifies both gains and losses, and liquidation can happen faster than a stop order fills.",
        ],
      },
      {
        heading: "Funding and basis",
        body: [
          "When perps trade above spot, longs typically pay shorts (positive funding), and the reverse when they trade below. Funding is not a fee paid to the platform; it is a transfer between position holders.",
          "Basis is the difference between the derivative and the spot price. It changes with demand, funding expectations and time.",
        ],
        note: "Klurien's Crypto Desk labels Hyperliquid perp context separately from spot books. They are not the same market.",
      },
    ],
    terms: [
      { term: "Funding", definition: "Periodic payment between long and short perpetual positions." },
      { term: "Liquidation", definition: "Forced closure when margin falls below the maintenance requirement." },
      { term: "Basis", definition: "The gap between a derivative's price and the underlying spot price." },
    ],
    checkpoint: {
      question: "What does a 10× long position do to a 5% adverse move, before fees and funding?",
      options: ["A 5% loss", "A 50% loss of margin", "Nothing until 10%"],
      answer: 1,
      explanation:
        "Ten times leverage turns a 5% move into roughly a 50% move on margin. Liquidation can occur before the full 10% move.",
    },
  },
  {
    id: "orders",
    title: "Orders, fills and execution",
    kicker: "Trading",
    minutes: 6,
    summary:
      "Limit, market, IOC, post-only and stop orders, and why the price you click is not always the price you get.",
    sections: [
      {
        heading: "The main order types",
        body: [
          "A limit order sets the worst price you will accept. It may rest in the book or fill immediately if it crosses.",
          "A market order takes whatever liquidity is available. Klurien implements market orders as IOC limit orders bounded by a maximum slippage, so a thin book cannot fill you at an unbounded price.",
        ],
      },
      {
        heading: "Liquidity and slippage",
        body: [
          "Slippage is the difference between the expected price and the average fill price. It grows with order size relative to available depth and with volatility.",
          "Post-only orders are designed to add liquidity rather than take it; they are rejected if they would cross. IOC orders cancel whatever does not fill immediately.",
        ],
      },
      {
        heading: "Stops are not guarantees",
        body: [
          "A stop order becomes an order when a trigger price is reached. It does not guarantee that price. Gaps and fast markets can fill far worse.",
          "In perps, a liquidation is not a stop. It is the venue closing a position because margin is insufficient.",
        ],
      },
    ],
    terms: [
      { term: "Slippage", definition: "Difference between expected and realised execution price." },
      { term: "IOC", definition: "Immediate-or-cancel: fill what you can now, cancel the rest." },
      { term: "Post-only", definition: "An order that may only rest as a maker, never cross the spread." },
    ],
    checkpoint: {
      question: "You submit a large market buy into a thin book. What is most likely?",
      options: ["You get the exact mid price", "Average fill is worse than the best ask", "The order is always rejected"],
      answer: 1,
      explanation:
        "Taking several ask levels fills at progressively higher prices, so the average is worse than the best ask. Slippage bounds exist for this reason.",
    },
  },
  {
    id: "order-book",
    title: "Reading the order book",
    kicker: "Microstructure",
    minutes: 6,
    summary:
      "Bids, asks, spread, depth and the difference between displayed liquidity and actual executed volume.",
    sections: [
      {
        heading: "The two sides",
        body: [
          "Bids are resting buy orders; asks are resting sell orders. The best bid is the highest bid, the best ask the lowest ask. The gap between them is the spread.",
          "A ladder shows price, size and cumulative size. Cumulative size answers 'how much could I trade before reaching this price?' better than individual rows.",
        ],
      },
      {
        heading: "Displayed is not real",
        body: [
          "Order book depth is displayed liquidity. It can be cancelled, hidden, or spoofed. Trades are what actually executed.",
          "Market buys consume asks, market sells consume bids. Aggressor-side trade data shows which side took liquidity; Klurien only shows a side when the venue supplies it.",
        ],
      },
      {
        heading: "Depth and impact",
        body: [
          "Thin books mean larger price impact and wider spreads. A depth curve plots cumulative size against price, making the shape of liquidity visible.",
          "Spread is usually quoted in absolute price and as a fraction of mid because a 1-dollar spread means something different for BTC than for a sub-dollar token.",
        ],
      },
    ],
    terms: [
      { term: "Spread", definition: "Best ask minus best bid." },
      { term: "Depth", definition: "Total resting size at and around a price." },
      { term: "Aggressor", definition: "The side that crossed the spread and took liquidity." },
    ],
    checkpoint: {
      question: "The bid is 100.00 and the ask is 100.10. What is the spread?",
      options: ["0.10", "100.05", "1%"],
      answer: 0,
      explanation:
        "Spread = ask − bid = 100.10 − 100.00 = 0.10. The mid is 100.05, and 0.10/100.05 is about 0.10%.",
    },
  },
  {
    id: "candles-time",
    title: "Candles, intervals and ranges",
    kicker: "Charting",
    minutes: 5,
    summary:
      "OHLC aggregation, why interval and visible range are different controls, and what a live candle actually represents.",
    sections: [
      {
        heading: "One candle is a bucket",
        body: [
          "A candle aggregates every trade in a fixed time bucket into open, high, low, close and volume. A 5-minute candle at 10:05 covers 10:05:00 to 10:09:59.",
          "The newest candle is still forming: its close moves with each trade. The previous candle is final. They are different objects and should be labelled differently.",
        ],
      },
      {
        heading: "Interval versus range",
        body: [
          "Interval is the aggregation size: 15s, 1m, 15m, 4H, 1D. Range is how much history is visible: 6H, 7D, 30D. They are independent. A 1H range with 5m candles shows about twelve candles.",
          "Changing the interval does not have to change the range, and vice versa. Confusing them is why charts sometimes seem to reset.",
        ],
      },
      {
        heading: "Live updates without redraws",
        body: [
          "A correct live chart folds each trade into the right bucket, de-duplicates events, keeps the window stable and only finalises a candle when its interval ends.",
          "If you pan into history, the chart should stop following the live edge. A Live control returns to the newest candle. Klurien keeps the newest candle away from the price axis so you can see what is happening.",
        ],
      },
    ],
    terms: [
      { term: "OHLC", definition: "Open, high, low, close for one aggregation bucket." },
      { term: "Heikin-Ashi", definition: "A smoothed candle transform, not raw prices." },
      { term: "Right offset", definition: "Future space reserved after the newest candle." },
    ],
    checkpoint: {
      question: "You choose 15m candles and a 1H range. Roughly how many candles fit?",
      options: ["4", "15", "60"],
      answer: 0,
      explanation: "One hour contains four 15-minute buckets.",
    },
  },
  {
    id: "volume-liquidity",
    title: "Volume, VWAP and liquidity",
    kicker: "Analysis",
    minutes: 5,
    summary:
      "What volume actually measures, why quote volume differs from base volume, and what VWAP is anchored to.",
    sections: [
      {
        heading: "Base volume vs quote volume",
        body: [
          "Base volume is measured in the asset (for example BTC). Quote volume is measured in the pricing currency (for example USD or USDT). The same trades produce different numbers depending on the unit.",
          "Compare like with like. A 24h volume of 500,000,000 USDT is a dollar figure; 12,000 BTC is a coin figure. Klurien labels quote volume as USD when the venue provides it.",
        ],
      },
      {
        heading: "VWAP",
        body: [
          "VWAP is volume-weighted average price: the sum of price × volume divided by volume. It shows where volume actually traded, not just where price ended.",
          "Anchoring matters. Session VWAP resets each UTC day. An anchored VWAP from an event date answers a different question. Klurien labels its session anchor.",
        ],
      },
      {
        heading: "Liquidity is conditional",
        body: [
          "Liquidity can vanish exactly when you need it, during volatility or news. Quiet-market depth is not a promise of executable size.",
          "Volume profile and market profile summarise where time or volume accumulated. They are descriptive summaries, not predictions.",
        ],
      },
    ],
    terms: [
      { term: "VWAP", definition: "Volume-weighted average price over an anchor period." },
      { term: "Quote volume", definition: "Traded value in the quote currency." },
      { term: "Volume profile", definition: "Volume distributed by price level." },
    ],
    checkpoint: {
      question: "Prices traded: 100 with volume 2, then 110 with volume 8. What is VWAP?",
      options: ["105", "108", "110"],
      answer: 1,
      explanation: "(100×2 + 110×8) / 10 = (200 + 880) / 10 = 108.",
    },
  },
  {
    id: "risk",
    title: "Risk, leverage and drawdown",
    kicker: "Risk",
    minutes: 7,
    summary:
      "Position sizing, liquidation math, drawdown, volatility and why a good entry does not fix a bad size.",
    sections: [
      {
        heading: "Size decides survival",
        body: [
          "Risk per trade is usually the distance to invalidation times position size. A 2% stop on a position that is 50% of your account risks 1% of the account.",
          "Leverage changes the margin required, not the underlying exposure. It raises the probability of forced liquidation and shortens the time you have to be right.",
        ],
      },
      {
        heading: "Drawdown is a path, not a number",
        body: [
          "Drawdown is the decline from a running peak. A 50% loss needs a 100% gain to recover. Depth and duration both matter, and a drawdown chart shows the path between them.",
          "Volatility measures dispersion, not direction. Two assets with equal average returns can have very different risk.",
        ],
      },
      {
        heading: "Tail risk",
        body: [
          "Value at Risk (VaR) is a loss threshold at a confidence level; Expected Shortfall (ES) is the average loss beyond it. Both are estimates from a sample and neither bounds the worst case.",
          "Historical simulation assumes the past contains representative shocks. It does not. Treat VaR as a summary, never as a guarantee.",
        ],
      },
    ],
    terms: [
      { term: "Drawdown", definition: "Decline from a running peak, as a fraction." },
      { term: "VaR", definition: "A loss quantile at a chosen confidence level." },
      { term: "Expected shortfall", definition: "Mean loss beyond VaR, also called CVaR." },
    ],
    checkpoint: {
      question: "An account falls 50%. What gain is needed to return to the prior peak?",
      options: ["50%", "75%", "100%"],
      answer: 2,
      explanation: "From half the value you need to double: 100%.",
    },
  },
  {
    id: "funding-perps",
    title: "Funding, open interest and liquidations",
    kicker: "Perps",
    minutes: 5,
    summary:
      "How perpetuals stay near spot, what open interest does and does not mean, and where liquidation data comes from.",
    sections: [
      {
        heading: "Funding keeps perps anchored",
        body: [
          "Funding is exchanged periodically between longs and shorts. Positive funding means longs pay shorts, which discourages new longs and pulls the perp toward spot.",
          "Rates are usually quoted per interval (for example 8 hours). Annualising them can be misleading because the rate changes.",
        ],
      },
      {
        heading: "Open interest",
        body: [
          "Open interest is the number of contracts currently open. It rises when new positions are opened and falls when positions close. It says nothing about whether holders are bullish or bearish.",
          "Rising price with rising OI is different from rising price with falling OI, but both are context, not a signal.",
        ],
      },
      {
        heading: "Liquidations",
        body: [
          "Liquidation happens when margin is insufficient. Engines may close positions at market, so the liquidation price is a threshold, not an exact fill.",
          "Liquidation maps and heatmaps are estimates built from leverage assumptions and public position data. They are not a record of every actual liquidation.",
        ],
      },
    ],
    terms: [
      { term: "Open interest", definition: "Total open derivative contracts." },
      { term: "Funding rate", definition: "Periodic payment rate between longs and shorts." },
      { term: "Maintenance margin", definition: "Minimum equity required to keep a position open." },
    ],
    checkpoint: {
      question: "Funding is positive and you are long. Do you pay or receive?",
      options: ["Pay", "Receive", "Neither"],
      answer: 0,
      explanation: "Positive funding means longs pay shorts.",
    },
  },
  {
    id: "honest-data",
    title: "Reading data honestly",
    kicker: "Data",
    minutes: 5,
    summary:
      "Delayed versus live, exchange time versus local time, testnet versus mainnet, and why provenance matters.",
    sections: [
      {
        heading: "Labels are part of the data",
        body: [
          "A price without a source, timestamp and delay is ambiguous. A delayed equity quote is not a live tick, and a testnet price is not a mainnet price.",
          "Klurien attaches provenance to every response: provider, retrieval time, delay, quality checks and licence notes. Missing rows stay missing instead of being filled with guesses.",
        ],
      },
      {
        heading: "Clocks and timezones",
        body: [
          "Exchange time is when the venue recorded the event. Local display time is a presentation choice. Never substitute the browser clock for the exchange timestamp.",
          "UTC is the default here because it has no daylight-saving jumps. Other zones are available and labelled when selected.",
        ],
      },
      {
        heading: "Testnet and mainnet",
        body: [
          "Testnet uses mock funds to test software. Mainnet moves real funds. The two must be visually distinct, and a mainnet action must be an explicit choice.",
          "Klurien requires an owner-authorised mainnet record and a browser wallet signature for every real-money order. No configuration value can grant that authorisation.",
        ],
      },
    ],
    terms: [
      { term: "Provenance", definition: "Where data came from and how it was handled." },
      { term: "Event time", definition: "When the exchange recorded the event." },
      { term: "Testnet", definition: "A network with mock funds for testing." },
    ],
    checkpoint: {
      question: "A chart shows a price but no timestamp or source. What is the safest reading?",
      options: ["It is live", "It is unverified context", "It must be the close"],
      answer: 1,
      explanation: "Without source and time you cannot know freshness or venue. Treat it as unverified.",
    },
  },
  {
    id: "using-klurien",
    title: "Using Klurien",
    kicker: "Product",
    minutes: 6,
    summary:
      "The workspace map, what each module is for, and how the safety gates and reproducible research fit together.",
    sections: [
      {
        heading: "Workspace modules",
        body: [
          "Overview summarises the market. Markets ranks the crypto universe. Crypto Desk compares venues and shows spot books with perp context. Trading is the chart and order ticket. Wallet links and inspects public addresses. Quant Lab runs reproducible analyses. Research stores their snapshots. News and Learn are the reading layer.",
          "The watchlist and market tape are shortcuts, not permissions. Any market can be selected through search or the tab you are in.",
        ],
      },
      {
        heading: "Safety gates",
        body: [
          "Signing in attributes an order intent to an account. Verifying a wallet proves you control the address with a signature. Every order is still signed in your wallet.",
          "Mainnet real-money execution additionally needs an explicit owner authorization recorded on the instance. Testnet remains available for practice. Klurien servers never hold funds or keys.",
        ],
      },
      {
        heading: "Reproducible research",
        body: [
          "Quant Lab runs are pinned to immutable bar snapshots with inputs, assumptions, a method version and a SHA-256 result hash. Replay recomputes from the pinned bars rather than silently fetching different data.",
          "The Visualization Studio changes the representation of a dataset without changing the dataset. Unsupported representations are disabled with a reason instead of being drawn from invented observations.",
        ],
      },
    ],
    terms: [
      { term: "Bar set", definition: "Stored OHLCV rows pinned to a research run." },
      { term: "Pinned snapshot", definition: "Immutable stored input data identified by a hash." },
      { term: "Result hash", definition: "Digest of a research result, used for replay comparison." },
    ],
    checkpoint: {
      question: "What does a mainnet authorization record prove?",
      options: [
        "That external audits are complete",
        "That the instance owner made an explicit decision for an account",
        "That an order will be profitable",
      ],
      answer: 1,
      explanation:
        "It records an owner decision. It is not an audit completion and says nothing about profitability.",
    },
  },
];

export function lessonById(id: string): LearnLesson | undefined {
  return LESSONS.find((lesson) => lesson.id === id);
}
