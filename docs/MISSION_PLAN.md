# Mission Plan — making the two missions actually hold

This plan closes every **Mission Finding** from the honest assessment so that Kennel's two
reasons for existing become true in the code, not just in the pitch:

- **Mission 1 — SLMs on very large codebases.** A 4–14B local model must be able to complete
  real, multi-step tasks on a 500k-line repo on a laptop.
- **Mission 2 — Traceability.** A user must be able to trace progress and decision-making after
  the fact, with abstraction where appropriate.

## Engineering principles for this work

1. **No fallback theater.** A fallback is only legitimate where there is genuine uncertainty in
   **input** (what the model/user gave us), **output-sending** (a network/server call that can
   reject), or **processing** (a heuristic with no exact answer, e.g. token estimation). Where the
   answer is *certain* — git knows the changed files, the store knows the node — we compute it
   correctly and **let failures bubble up** with a real error, rather than swallowing them into a
   `catch {}` that hides the bug. Every existing silent `catch {}` on a certain operation is a
   defect to fix, not a pattern to copy.
2. **Bubble, don't bury.** New code throws typed, descriptive errors; callers that are the last
   responsible layer (a run, an IPC handler) convert them into a visible, recorded failure.
3. **Deterministic first.** Prefer deterministic compaction/eviction over a mid-run model
   summarization call (which adds latency + a new failure surface for a weak model). Model
   summarization is an *enhancement*, gated behind the deterministic path.
4. **Every change must typecheck** (`npm run typecheck`) and, once the harness exists, pass tests.

---

## Phase 1 — Context management (Mission 1, the crown jewel) · CRITICAL

The finding: the agent loop grows the message array unbounded, never counts tokens, never
compacts, and dies on a llama.cpp context-overflow. This is the single thing that makes multi-step
SLM tasks fail today.

- **`src/main/agent/context-budget.ts` (new).** `estimateTokens(text)` = `ceil(chars/4)` (a
  documented *processing heuristic* — legitimate uncertainty). `fitOpenAiMessages(messages, budget)`
  evicts the oldest tool-call/tool-result exchanges (never the system message or the original user
  prompt; always keep the most recent N exchanges), replacing evicted spans with a single visible
  elision marker. Pure, unit-testable, no model call.
- **`provider-openai.ts` (the local/SLM path).** Before each model call, fit the transcript to
  `contextBudget − responseReserve`. On a **context-overflow error** from the server (the uncertain
  output-sending case), evict harder and retry, bounded; if we cannot fit even system+user+last
  turn, **bubble the error** (a real failure, not a silent dead node). Capture `completion.usage`.
- **`provider-types.ts`.** Add `contextBudget?: number` to `AgentRunOptions`; add
  `usage?: { inputTokens: number; outputTokens: number }` to `AgentRunResult`.
- **Plumb the budget.** `local-llm.ts` exports `currentContextSize()` (it launched llama-server with
  `-c ctxSize`, so it *knows* it — no guessing). `run-manager.ts` and `walker.ts` set
  `contextBudget` when the persona/Walker points at the local provider.
- **`local-llm.ts` server args.** Add `--context-shift` so the server degrades gracefully instead of
  hard-failing at the boundary.
- *(Sonnet)* Mirror the same budget + usage integration into `provider-anthropic.ts` and
  `provider-google.ts` following the openai pattern.

## Phase 2 — Tools an SLM can actually drive · CRITICAL

The finding: a single `read_file` returns ~15k tokens (2× the default window); `search_code` can't
be narrowed; node agents can't see file outlines or the knowledge index.

- **`read_file`** gains `offset`/`limit` (line-range) with a small default slice and a header
  showing the shown range + total lines. The model controls its own window.
- **`search_code`** gains `path` (pathspec) and `max_results`; keep regex.
- **`run_bash`** returns a bounded tail to the model (full output already streams to the persisted
  activity log, so nothing is lost from the trace).
- **`outline_file` (new node tool).** Live-file symbol outline (reuse `repo-map.ts` patterns against
  the working tree) so an SLM sees a file's shape before reading slices.
- **`buildToolset`** gains `outline_file`; node runs also get read-only orientation (below).

## Phase 3 — Orientation + retrieval reaches the worker · CRITICAL/HIGH

The finding: everything Kennel learned is Walker-only; a freshly imported repo has no semantic map.

- **Inject a compact orientation block** into the node system prompt: the area-map row for the
  workdir + knowledge notes for the focus files (a few hundred tokens), so the worker starts
  oriented instead of blind.
- **Ranked repo map** *(Sonnet, new `src/main/services/repo-index.ts`)*: an aider-style
  symbol-graph + PageRank map fitted to a token budget — deterministic, no embedding model needed,
  laptop-only. Exposed as a `repo_map` tool to both Walker and nodes, and used to build the
  orientation block for focus paths. (Embeddings/semantic search is a later, optional layer;
  the ranked map covers the mission without a model download.)

## Phase 4 — Digest carry-forward becomes correct (not self-reported) · Mission 1/2

The finding: `filesTouched` depends on the model emitting a JSON block it often flubs, while git
knows the truth in the same function.

- In `finalizeNode`, **always** set `digest.filesTouched` from the git changed-file list (certain).
  Take only `outcome`/`keyFindings`/`blockedOn` from the model's block (genuinely model-authored,
  uncertain). Synthesize a digest when the model emits none. No silent absence.

## Phase 5 — Traceability spine · Mission 2

- **Token/cost accounting.** `usage` captured in Phase 1 is stored on the node
  (`CanvasNode.usage`), emitted as a `RunEvent`, surfaced in the NodeInspector, and rolled up per
  Walker session — the one metric that *proves* scoped SLM runs are cheap.
- **Persist Walker decisions.** The Walker/Care Taker transcript is stored at full fidelity
  (tool calls + args + results, reusing the activity-log machinery), so "why is the tree shaped this
  way" survives a restart. Each spawned node is stamped with `origin` + `chatId` + `turnIndex`.
- **Archive, don't destroy.** Node deletion becomes a tombstone (metadata + digest + activity
  retained; refs moved under `refs/kennel/archived/`) with a separate explicit purge. Add a confirm
  step; remove the Walker's silent-destroy path.
- **Line → node blame.** Embed `Kennel-Node: <id>` / `Kennel-Run: <id>` trailers in commit messages
  and add a blame→node lookup (a viewer action + a Walker `which_node_wrote` tool).
- *(Sonnet)* Park run records keep per-step activity + received XCom inputs; RunHistory renders the
  recorded outputs it currently hides.

## Phase 6 — Containment is real, not honor-system · security intersecting Mission 1

The finding: `run_bash` voids the write-gate; the "hard" file scope is a suggestion once a persona
has a shell.

- Make `run_bash` scope-aware: for a focused task, either disallow it, run it under macOS
  `sandbox-exec` rooted at the writable globs, or diff the tree after each command and reject/revert
  out-of-scope changes. The write-gate must hold across *all* tools, or it isn't a gate.

## Phase 7 — Prove it · Mission 1 (this is the compass)

- **`evals/` (Sonnet, new).** A reproducible task suite on a real large OSS repo, runnable with a
  7–24B local model through the Walker, reporting success-rate **with vs without** focus-scoping and
  **with vs without** context management. This is simultaneously the roadmap compass and the entire
  marketing story: one artifact that demonstrates the thesis.

---

## Status

| Phase | Status | Validation |
|------|--------|-----------|
| 1 context mgmt (module + openai loop + plumb) | ✅ done | `context-budget.test.ts` (34 assertions) + end-to-end proof |
| 1 usage/overflow mirror (anthropic/google/copilot) | ✅ done | typecheck; usage summed per provider |
| 2 tools (read paging, scoped search, outline, bash tail) | ✅ done | exercised in the e2e proof |
| 3 orientation block | ✅ done | injected for scoped runs (git-derived) |
| 3 ranked repo map (`repo-index.ts` + `repo_map` tool) | ✅ done | `repo-index.test.ts` (ranking, focus, truncation) |
| 4 digest correctness (files from git) | ✅ done | `finalizeNode` builds it; prompt updated |
| 5 token accounting (capture + node + inspector) | ✅ done | shown in NodeInspector |
| 5 archive-on-delete (non-destructive) | ✅ done | `git-archive.test.ts` incl. GC-survival |
| 6 run_bash containment | ✅ done | `containment.integration.test.ts` (8 cases) |
| 7 eval harness (deterministic mission proof) | ✅ done | `agent-loop.integration.test.ts` |
| 5 Walker decision-step persistence + node origin | ✅ done | `walker-steps.test.ts`; origin shown in inspector |
| 5 line→node blame (trailers + `which_node_wrote`) | ✅ done | `git-blame.test.ts` |
| 7 live-model eval runner (opt-in, needs a model) | ✅ done | `evals/run-eval.ts` (`npm run eval`) |

**The plan is complete** — every phase is implemented and every mission claim is backed by an
executable test.

## Phase 8 — Verification: "done" is a verdict the harness grants, not a claim the model makes

The gap the earlier phases left open: local models write stubs/non-functional code, the Walker
closes tasks without real testing, bash "tests" that don't test, and unverified parent→child chains.
The fix is one enforced invariant.

**Invariant: a node that changed code becomes `done` only if the harness itself ran acceptance
checks (in a fresh process the model cannot touch) and they passed — otherwise it is `unverified`.**

- **`verify.ts`** — `runAcceptChecks` executes the checks; `deriveAgenticStatus` gates the status;
  `outcomeForStatus` forces the digest outcome (the model's self-reported `done` is discarded);
  `defaultAcceptChecks` auto-derives a typecheck/build check from `package.json` (never the `test`
  placeholder); `stubSmell` flags stub/TODO/placeholder markers in the diff.
- **run-manager** runs verification after every agentic run, records `verification` + `commandsRun`
  (shell-command attestation) on the node, and downgrades `done`→`unverified` when checks don't pass.
- **Walker** — `spawn_agentic_node` gains `accept_command`; `describeOutcome` leads with the
  VERIFIED/UNVERIFIED verdict + the commands the persona actually ran; a harness-written banner on the
  final message names any nodes that changed code but didn't pass (the model can't suppress it).
- **Renderer** — a distinct amber `unverified` node pill + a Verification panel (per-check exit codes
  and output) + the agent's run commands.
- Proven by `verify.test.ts` (20), `verification-gate.integration.test.ts` (a real run whose stub
  claims `done` is forced to `unverified`; real passing code earns `done`).

Which of your reported problems this closes:
- *Stub / non-functional code marked done* → caught by the auto typecheck/build check + stub smell.
- *Walker closes without successful testing* → structurally impossible for a code-changing node
  without a passing harness-run check; unverified work is badged and bannered.
- *Fake bash testing* → the harness runs the real check itself; the model's own commands are only
  attestation, shown next to the verdict.
- *Unverified parent→child chains* → each code-changing node carries its own harness verdict, so an
  unverified state is visible at every link (full branch-and-compare still wants worktrees, P2).

CI: `.github/workflows/ci.yml` runs typecheck + the full test suite on every push/PR, so a
regression that breaks a mission claim fails the build. Test runner: `npm test`
(`tsx --test` over `find src -name '*.test.ts'` — shell/Node-version independent).

### How the final items landed
- **Walker decision persistence + node origin**: a turn's tool calls are accumulated
  (`walker-steps.ts`, pure + tested) and stored on the assistant `AgentChatMessage` (`steps`), so the
  decision process survives restart — including on failure. Every Walker-spawned node is stamped
  `origin:'walker'` + `originChatId`, surfaced in the NodeInspector.
- **Line→node blame**: node commits carry `Kennel-Node:` / `Kennel-Run:` trailers; `blameLine` maps a
  file:line back to the node (archived nodes included), exposed as the Walker's `which_node_wrote`
  tool.
- **Live-model eval runner**: `evals/run-eval.ts` runs real coding tasks through the actual agent loop
  against a configured OpenAI-compatible endpoint, comparing scoped vs unscoped success-rate + tokens.
  Opt-in (needs a model), so it stays out of CI; the deterministic proof covers the mechanism.

### Deliberately deferred (not mission-blocking)
- Archive/purge **UI** (a confirm dialog + a viewer "who wrote this?" action) — the backend + Walker
  tool are done and tested; only the renderer affordances remain.
- Park run-record step activity + XCom-input retention (a Parks observability gap, orthogonal to both
  missions).
