# Codex Conversation CLI

Small standalone CLI for inspecting and exporting Codex Desktop conversations from the local `~/.codex` runtime tree.

Compatibility note:

- The published `@effect/cli` package currently peers against `effect^3` and fails at runtime against `effect@beta` v4.
- This tool therefore uses the v4 `effect` package directly for parsing and orchestration, while keeping the command surface small and portable.

What it treats as source of truth:

- `~/.codex/session_index.jsonl`: thread metadata
- `~/.codex/sessions/**/*.jsonl`: rollout/session event streams
- `~/.codex/archived_sessions/*.jsonl`: archived session event streams

What it does **not** treat as the transcript store:

- `~/.codex/history.json`: prompt history only
- `~/.codex/logs_1.sqlite`: diagnostic logs only
- `~/Library/Application Support/Codex/codex.db`: not the active transcript source on this machine

## Install

```bash
cd /Users/af/codex-conversation-cli
npm install
npm run build
```

## Usage

```bash
npx tsx src/index.ts threads list --limit 10
npx tsx src/index.ts sessions list --limit 10
npx tsx src/index.ts sessions export --latest --include-tools
npx tsx src/index.ts sessions export 019ce14e-4d3e-7881-83f8-e51cc85d90e5 --format json
```

After build:

```bash
./dist/index.js sessions export --latest --out /tmp/codex-latest.md
```

## Research Notes

- Codex live API research: [`docs/codex-live-api-research-2026-03-16.md`](docs/codex-live-api-research-2026-03-16.md)
