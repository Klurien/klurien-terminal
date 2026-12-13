# Klurien Terminal Web

Next.js 16 App Router frontend for KLURIEN TERMINAL (M1: market dashboard,
instrument search, charting, provenance rail).

## Run

```bash
npm install
npm run dev        # http://127.0.0.1:3000
```

The API is expected at `http://127.0.0.1:8000`. Override with
`NEXT_PUBLIC_KLURIEN_API`.

## Verify

```bash
npm run lint
npx tsc --noEmit
npm run build
```

See the repository root [README](../../README.md) and
[docs](../../docs/02-architecture.md) for the full architecture and the data
provenance contract.
