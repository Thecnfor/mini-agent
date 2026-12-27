# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

Requires Node.js 22.13+ (uses built-in `node:sqlite`, unflagged since 22.13) and `pnpm`.

```bash
pnpm install
pnpm cli                 # run the Ink TUI (tsx src/cli/index.tsx)
pnpm typecheck           # tsc --noEmit
pnpm build               # tsc -p tsconfig.json → dist/
pnpm test                # vitest run; offline, zero API key (tests/bench excluded)
pnpm test tests/parser.test.ts          # single test file
pnpm test -t "pattern"                  # single test by name
RUN_LIVE_LLM_TESTS=1 LLM_API_KEY=... pnpm test   # optional live smoke test

pnpm bench:scale         # deterministic 10k-turn / 500k-context benchmark, no API
pnpm bench:live          # real API: 100 serial + 10×10 concurrent turns
```

Benchmarks live in `tests/bench/`, use `vitest.bench.config.ts`, and never run under plain `pnpm test`. Results default to `/tmp/mini-agent-bench-*.json` (`BENCH_OUT` overrides). CI (`.github/workflows/ci.yml`) runs typecheck, build, and test on Node 22.

## Architecture

An agent harness written from scratch (no agent frameworks) with a TypeScript core in `src/` and an Ink 8 / React 19 terminal UI in `src/cli/`. Public API is re-exported from `src/index.ts`. No mock LLM providers or hardcoded keys exist in `src/`; tests use `tests/helpers/stub-llm.ts`.

**Turn flow**: `src/runtime/agent.ts` is a thin facade over `turn-runner.ts` (per-turn loop, CAS session appends, steering, memory recall), `circuit-breaker.ts`, and `todo-access.ts`. A turn: `ContextEngine` builds the wire messages → `LLMProvider` streams → `ToolExecutor` runs tool calls → results are appended to the session store → repeat until final answer, `maxStepsPerTurn`, or circuit breaker.

**Prefix KV-cache invariant** (the main design constraint — read `docs/ai-prompt-and-problem-solving.md` before changing context/prompt code):
- System prompt (`src/prompts/catalog.ts`, the single versioned prompt source) is frozen and static: no timestamps, todos, or memories.
- `ToolRegistry.freeze()` sorts tool schemas deterministically and caches them.
- Wire messages are append-only; old tool outputs are never rewritten during normal turns. Compaction only mutates the prefix at checkpoint time.
- Memory recall happens once on turn 1 and is persisted on the first `UserStoredMessage.memoryAttachments`; later turns use the `memory` tool on demand. Never put memory in the system prompt.
- On max-steps/breaker wrap-up, keep frozen `tools` and pass `toolChoice: 'none'` (the provider memoizes a 400 fallback that drops `tools`).

**Two-phase compaction** (`src/context/compactor.ts`, water marks 75% → 35%): Phase A persists a `mask_checkpoint` of oversized old tool outputs (no LLM call); Phase B, if still over the low mark, drops old turns on atomic turn boundaries and summarizes with `COMPACTION_SYSTEM_PROMPT` (falls back to a rule summary on failure). `computeEffectiveWaterMarks` subtracts fixed prefix cost from the budget.

**Tools / ACI** (`src/tools/`): tools are defined with `z.object(...).superRefine(...)` (top-level JSON Schema stays `type: 'object'` for gateway compatibility). `ToolExecutor.executeBatch` does barrier-segmented causal scheduling: consecutive `read` calls run concurrently, `write` calls are serial barriers. Idempotency is three-tier (`natural` / `keyed` / `non_idempotent`); `keyed` uses `IdempotencyStore.claim()`, and ambiguous timeouts on non-idempotent writes return `AMBIGUOUS_OUTCOME` instead of retrying. Tools flagged `untrustedOutput` (`search`, `read_docs`) are wrapped in `<untrusted_tool_output>` by the executor.

**Persistence** (`src/storage/`, `src/session/`, `src/trace/`, `src/context/sqlite-memory.ts`): one `node:sqlite` database `data/mini-agent.db` (WAL, `busy_timeout`, `SAVEPOINT` transactions) backs sessions (optimistic locking via `UPDATE ... WHERE version=?`), FTS5 memory search with Chinese bigram tokenization, the idempotency ledger, and trace spans. In-memory implementations exist alongside each SQLite store; `createSqliteStores()` wires the bundle.

**LLM layer** (`src/llm/`): `OpenAICompatibleProvider` speaks OpenAI-compatible SSE via the `openai` SDK, splits `<think>` tags across chunks, retains `reasoning_content` within a turn only, and reads both OpenAI `cached_tokens` and DeepSeek `prompt_cache_hit_tokens`. `provider-detection.ts` handles DeepSeek-specific behavior (search backend, reasoning models). Errors use `AgentError` codes in `src/types/errors.ts`.

**CLI** (`src/cli/`): `App.tsx` plus `hooks/useAgentController.ts` and `hooks/useSlashCommands.ts`. Config is stored encrypted via `conf` in `data/config.enc.json` (`src/cli/secret-store.ts`) — a corrupt existing file must throw, never be silently overwritten. Switching model/profile must abort active turns on the old bundle first (`swapBundle`).

## Conventions

- ESM with `NodeNext`: relative imports must use `.js` extensions even in `.ts`/`.tsx` files.
- TypeScript strict + `noUncheckedIndexedAccess`; `tests/` is excluded from `tsconfig.json`.
- User-facing CLI/docs text and code comments are in Chinese; LLM prompts remain in English.
- `docs/ai-prompt-and-problem-solving.md` records AI prompts and problem-solving notes; `docs/benchmarks.md` holds measured benchmark numbers.
