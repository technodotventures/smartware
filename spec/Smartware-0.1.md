# Smartware protocol 0.1

**Status:** Draft for review, revision 0.1.2 (after two independent audits) · **Editor:** Steve Ghiassi, Techno Ventures · **Date:** October 2026

Smartware is an open protocol for how AI agents and SaaS platforms **store, govern and recall** memory and context. It defines a memory record, a small set of verbs, normative recall semantics, an access-control model that holds up in multi-tenant products, transport bindings for MCP and HTTP, and a conformance and evaluation suite. A reference engine and benchmark harness ship with the spec.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are used as in RFC 2119.

---

## 0. Why this exists

We read the source of 15 leading open-source memory and "brain" projects (Graphiti/Zep, Hindsight, mem0, Letta, Supermemory and its Company Brain, GBrain, Onyx, Cognee, Basic Memory, Sylph, the MCP reference memory server, MemOS, LangMem, MemoryOS) and benchmarked faithful reimplementations of their recall paths under identical conditions. The findings that shape this spec:

1. **There is no shared contract.** Every project invents its own record, scope model and search API. Memory written by one agent stack cannot be read, governed or audited by another.
2. **Time is mostly missing.** Only Graphiti models validity windows; most store one timestamp and push temporal reasoning onto the LLM. Several compute recency from wall-clock "now", so the same query gives different answers on different days.
3. **Supersession is invisible.** Contradiction handling is either absent (mem0 OSS drops the LLM's links; Cognee writes validity tags no retriever reads) or decided by similarity thresholds the caller never sees.
4. **Access control is bolted on, often after ranking.** We found post-limit filtering (Letta tags, Hindsight graph arm, Supermemory list), cross-tenant reads by id (mem0 REST, MemOS `/product`), shared assistant stores (MemoryOS) and no defined rule for summaries built from private sources.
5. **Recall returns lists, not context.** Few projects budget tokens, explain why an item was returned, or tell the agent when nothing relevant exists.
6. **Knobs lie.** We found parameters that are accepted but ignored in several projects (for example Onyx `hybrid_alpha`, MemOS `reference_time` and `visibility`, MemOS MCP `filter`; see Appendix C).
7. **Benchmarks are not reproducible.** Headline LoCoMo/LongMemEval numbers mostly come from hosted engines, unpinned external harnesses, generous judges or tuning on the scored set.

Smartware turns the best mechanisms we found into requirements, and turns each failure into a prohibition. (Ids M01, M63 and M64 are retired: they described this document, not engines. Ids are never reused.)

## 1. Design principles

| # | Principle | Learned from |
|---|---|---|
| P1 | **Evidence first.** The raw tier (what was actually said or written) is lossless and always retrievable. Derived memories (facts, observations, summaries, profiles) point to their evidence. | MemOS deleting raw windows; MemoryOS dropping turns; Supermemory two-layer results |
| P2 | **Three clocks.** Every record separates when it was *observed*, when the thing *happened*, and when the assertion is *valid*. Queries carry an `as_of`. | Graphiti bi-temporal edges; Hindsight `mentioned_at`; Basic Memory `@effective` |
| P3 | **Access before ranking, closed under provenance.** Admissibility is decided before any candidate is scored, and a derived memory is never more visible than its least visible source. | Onyx ACL pre-filter; Company Brain containers; leaks listed above |
| P4 | **Recall returns a budgeted, explained ContextPack.** | GBrain context budgets; Hindsight token budgets; Letta score provenance |
| P5 | **Every parameter is honoured or rejected.** Capabilities are discoverable. | Ignored knobs listed above |
| P6 | **Writes are idempotent, versioned and concurrency-safe.** | Letta shared-block lost updates; MemOS duplicate retries; Basic Memory checksums |
| P7 | **Supersession is explicit, queryable and reversible.** | Graphiti invalidation; Supermemory version chains |
| P8 | **Portable and human-readable.** A lossless export bundle and a Markdown rendering are part of the protocol. | Letta `.af` gaps; Basic Memory / Sylph files-as-memory |
| P9 | **Evaluation is part of the protocol.** Conformance tests and a pinned benchmark ship with the spec. | Non-reproducible claims across the field |

## 2. Terminology

- **Memory**: one Smartware record (§3).
- **Unit**: the smallest addressable piece of evidence (a message, a turn, a document section).
- **Thread**: an ordered container of units (a conversation, session, channel, document).
- **Principal**: the identity on whose behalf a request is made (user, agent, service), with group memberships.
- **Access token**: a string a principal holds (`principal:u7`, `group:sales`, `channel:C123`, `public`).
- **Tenant**: the hard isolation boundary (an organisation or customer). Nothing crosses tenants.
- **Scope**: a hierarchical path inside a tenant (`org/acme/team/sales/user/u7/agent/support-bot`), used for routing, quotas and soft preference, never as the only access control.
- **ContextPack**: the response to a recall: budgeted, ordered, cited context ready to place in a model's window.
- **Engine**: an implementation of Smartware. **Client**: an agent, app or connector calling it.

## 3. Data model

### 3.1 The Memory record

| Field | Type | Req | Meaning |
|---|---|---|---|
| `id` | string | MUST | Stable, engine-assigned or client-supplied, unique per tenant. [M02] Never a display name. |
| `tenant` | string | MUST | Hard isolation boundary. [M03] |
| `kind` | enum | MUST | See §3.2. [M04] |
| `content` | string | MUST | Human-readable text. [M05] For structured kinds, a faithful rendering of `claim`. |
| `claim` | object | MAY | `{subject, predicate, object, cardinality: one\|many}` for facts and preferences. |
| `scope` | string | SHOULD | Hierarchical path (§2). |
| `readers` | string[] \| null | MUST | Access tokens that may read. [M06] `null` = every principal in the tenant. |
| `writers` | string[] \| null | SHOULD | Tokens that may modify or forget. Defaults to the creator. |
| `actor` | string | SHOULD | Who said or asserted it (speaker, agent id, connector). |
| `role` | enum | SHOULD | `user \| assistant \| system \| tool \| human \| connector`. |
| `origin` | enum | MUST | `observed` (raw evidence) · `extracted` (derived by a model or rule from evidence) · `inferred` (concluded, not stated) · `human` (written or approved by a person) · `imported` · `seed`. [M07] |
| `thread`, `seq` | string, int | SHOULD | Container and position, so neighbours can be fetched. |
| `observed_at` | timestamp | MUST | Transaction time: when the engine learned it. [M08] Engine-set, never authored. |
| `event_time` | interval | SHOULD | When the described thing happened: `{start, end, granularity}`. |
| `valid_from`, `valid_to` | timestamp | SHOULD | World-time validity of the assertion. Open-ended `valid_to` = still valid. |
| `expires_at` | timestamp | MAY | Retention limit. After it the record is `expired`. |
| `status` | enum | MUST | §3.3. [M09] |
| `supersedes`, `superseded_by` | id[], id | MUST when applicable | Explicit version links (§5.6). [M10] |
| `version` | int | MUST | Increments on every change, including status changes from supersession, forget and approval; used for `if_version` concurrency. [M11] |
| `sources` | Source[] | MUST for non-`observed` | `{uri, span, hash, observed_at}`: where the evidence lives (`slack://C1/p17`, `file://notes/a.md#L10-14`, `smartware://t/mem_x`). [M12] |
| `derived_from` | id[] | MUST for `extracted`/`inferred` | Memories this was derived from. [M13] Drives ACL closure and cascade. |
| `support` | int | MAY | Count of independent sources agreeing. |
| `confidence` | number 0..1 | MAY | Engine's or author's confidence. Declared scale. |
| `labels` | string[] | MAY | Sensitivity (`pii`, `secret`, `health`, `legal`) and topical labels. |
| `load` | enum | MAY | `always \| on_scope \| on_query` (default). `always`: returned by `profile` (§4.3). `on_scope`: standing context, returned by every recall that may read it, whether or not the query matches (§5.12); standing rules and preferences. `on_query`: returned when the query matches. |
| `meta` | object | MAY | Free-form, namespaced keys (`x-acme-...`). Engines MUST round-trip it. [M14] Keys starting with `_` and the engine-derived keys `entities` and `time_refs` are reserved; an engine MAY reject meta nested deeper than 32 levels (`invalid_parameter`). |

Embeddings and index structures are **not** part of the record. They are engine internals and MUST be rebuildable from records. [M15]

### 3.2 Kinds

`event` (raw unit: message, turn, edit, tool call) · `document` (raw section of a file or page) · `fact` · `preference` · `procedure` (standing rule, skill, instruction) · `observation` (consolidated pattern over many sources) · `summary` (compression of a thread or scope) · `profile` (query-independent context about a subject) · `entity` (a person, project, product, place, with aliases).

Engines MAY add kinds as `x-<name>`. Recall requests MAY set per-kind quotas (§5.4).

### 3.3 Status state machine

```
draft ──approve──► active ──newer valid claim──► superseded
  │                  │  ▲                              │
  └──reject──► (gone)│  └──────────restore─────────────┘
                     ├──forget(retract)──► retracted  (hidden, auditable, blocks re-ingest)
                     ├──forget(redact)───► retracted + content erased
                     ├──forget(purge)────► removed (tombstone id kept, blocks re-ingest)
                     └──expires_at──────► expired
```

`draft` memories (agent proposals awaiting human approval) are never returned by recall unless the request asks for drafts and the principal may approve them.

### 3.4 Entities and edges

Entities are memories of kind `entity` with `aliases[]` in `meta.aliases` (up to 32 non-empty strings of at most 200 characters) and a normalised match key. When a recall query names an entity by its name (its `content`) or one of its aliases, as a whole phrase, the engine searches for every name that entity is known by, so "the shipping room" also finds what is written about `#eng-releases`; it finds such entities only among the asker's admissible records (§5.1), so an entity the asker cannot read never changes what they recall. [M82] A recalled entity is rendered with its aliases. Typed edges are lightweight records `{id, type, from, to, valid_from, valid_to, sources}` with `type ∈ {about, mentions, part_of, follows, causes, supports, contradicts, supersedes, derived_from, relates}` plus `x-` extensions. Edges carry their own validity and ACL (closure rule in §6.3 applies: an edge is readable only if both endpoints are).

### 3.5 Threads

A thread is identified by `thread` on its units. Engines MUST be able to return a unit's neighbours (`before`/`after` cursors) and whole threads, because answers in conversation often sit in the turn after the most "relevant" one (§5.5). [M16]

## 4. Verbs

All verbs take a `principal` (bound server-side from credentials, never from model-supplied arguments) and a `tenant`. All responses carry `degraded[]` (§5.8) and `request_id`.

| Verb | Purpose | Idempotent | Destructive |
|---|---|---|---|
| `capabilities` | Discover versions, kinds, channels, ranking parameters honoured, limits | yes | no |
| `remember` | Write one or many memories | with `idempotency_key` | no |
| `recall` | Get a ContextPack for a query | yes (same `snapshot`) | no |
| `profile` | Get `load: always` context for a subject, budgeted | yes | no |
| `get` / `get_many` | Read records by id (ACL enforced) | yes | no |
| `neighbours` | Units before/after a unit in its thread | yes | no |
| `history` | Version chain of a claim key or memory | yes | no |
| `link` | Create or end a typed edge | with key | no |
| `forget` | Retract, redact or purge, with cascade and `dry_run` | yes | **yes** |
| `feedback` | Report use, correctness, or a draft→final edit | with key | no |
| `reflect` | Start a consolidation job (observations, summaries, profiles, rule candidates) | with key | no |
| `job` | Status of async work (ingest, reflect, re-index) | yes | no |
| `changes` | Ordered change feed after a cursor (sync, subscriptions) | yes | no |
| `export` / `import` | Lossless bundle (§8.3) | yes | import may be |

### 4.1 remember

```json
{
  "memories": [{
    "kind": "event", "content": "I moved to Lisbon last month.",
    "actor": "Maya", "role": "user", "thread": "slack:C07/1712345", "seq": 41,
    "event_time": null, "readers": ["channel:C07"], "origin": "observed",
    "sources": [{"uri": "slack://C07/p1712345000041", "hash": "sha256:..."}]
  }],
  "mode": "append",
  "idempotency_key": "slack:C07:p1712345000041",
  "if_version": null,
  "wait": "indexed"
}
```

- `mode`: `append` (default) · `upsert` (by client id, requires `if_version` when the record exists) · `supersede` (explicitly replaces `supersedes[]`) · `propose` (creates `draft` for approval; a proposal MAY name `supersedes[]`, checked as for `supersede`, and the records it names change only when the draft is approved, at which point those still `active` are superseded [M83]).
- If supplied, a non-null `if_version` is a positive integer. Every target must already exist at that version, or the entire batch fails with `version_conflict`. To create a record, omit `if_version` or set it to `null`.
- Engines MUST be idempotent on `idempotency_key` (or, absent one, on content) and MUST return the original ids on replay. [M17] Content de-duplication of a positioned unit (`seq` set) includes its position, so the same words said twice in one thread are two events. Idempotency and content de-duplication MUST be scoped to the tenant and the authenticated writer, and content de-duplication also to the record's `readers` and `labels`: a write never resolves to, replaces or reveals a record another principal wrote, and never crosses tenants; the window MUST be declared in `capabilities.dedup`. [M70]
- Engines MUST reject unknown fields and unsupported enum values, at every nesting level, with `unsupported_parameter`, and values of the wrong type with `invalid_parameter`; they never ignore or coerce them (P5). [M18]
- `wait`: `accepted \| stored \| indexed`. The response states which stage was reached, so clients get read-your-writes when they need it.
- Engines SHOULD resolve relative time expressions against `observed_at` at write time and store the absolute value (e.g. "last month" observed on 2026-05-12 → `event_time ≈ 2026-04`), keeping the original text.
- `origin: observed` records are evidence and MUST NOT be rewritten by consolidation. [M19]

### 4.2 recall

Request:

```json
{
  "query": "Where does Maya live now?",
  "queries": [{"text": "Maya address city", "weight": 0.5}],
  "as_of": "2026-06-30T00:00:00Z",
  "known_at": null,
  "scope": {"prefer": ["org/acme/team/growth"], "within": "org/acme"},
  "kinds": {"fact": 10, "event": 30, "observation": 5},
  "budget": {"tokens": 1500, "items": 50, "standing": 375},
  "granularity": "auto",
  "include": {"history": false, "drafts": false, "neighbours": "auto", "explain": true},
  "mode": "balanced",
  "min_coverage": null,
  "cursor": null
}
```

- `as_of` defaults to the request time. It sets the validity view (§5.2) **and** the "now" for all relative reasoning and recency. Engines MUST NOT use wall-clock time when `as_of` is given. [M20]
- `known_at` answers "what did we know then?": records observed after it are inadmissible, and which version of a claim is current is decided among the remaining records only, so a correction learned later does not hide what was known then. [M76] A request without `as_of` is evaluated at the engine's clock; the resolved `as_of` is part of the request's identity for determinism (§5.9).
- `scope.within` narrows admissibility by path segment (`org/acme` covers `org/acme/...`, not `org/acme-x`); `scope.prefer` is a soft prior that MUST NOT filter. [M21]
- `kinds` is a list (restrict to these kinds) or a per-kind quota map (restrict to the listed kinds, at most N items of each). Engines MUST honour both forms or reject them. [M22]
- `queries` (extra weighted queries), `cursor` and `time` are optional: an engine that does not support them MUST reject them with `unsupported_parameter` (P5) and say so in `capabilities`. [M78]
- `budget.standing` is the share of `budget.tokens` reserved for standing context (§5.12); the engine's default MUST be declared in `capabilities.defaults`, and `0` turns standing context off. [M79]
- `budget.tokens` is a hard cap on the rendered pack. Engines MUST report the tokeniser they count with. [M23] If omitted, the engine's default budget applies and MUST be declared in `capabilities.defaults`. [M24]
- `granularity`: `unit \| span \| thread \| auto`. `auto` lets the engine return dialogue spans (§5.5).
- `mode`: `fast` (no second pass), `balanced` (default), `deep` (may use model-based reranking or query decomposition; MUST declare it in `explain`). [M25]

Response (ContextPack):

```json
{
  "items": [{
    "ref": "smartware://acme/mem_9f..",
    "memory_ids": ["mem_9f..", "mem_a0.."],
    "kind": "event",
    "text": "## 2026-05-12 (Tue) · #growth\nMaya: I moved to Lisbon last month. (last month = April 2026)",
    "tokens": 31,
    "score": 0.83,
    "why": {"lexical": 0.016, "dense": 0.011, "thread": 0.006, "entity": 0.004, "features": {"coverage": 0.67, "actor": 1}},
    "validity": "current",
    "event_time": {"start": "2026-04-01", "end": "2026-04-30", "granularity": "month"},
    "citations": ["slack://C07/p1712345000041"],
    "superseded": [],
    "standing": false
  }],
  "tokens": 1432,
  "budget": {"tokens": 1500},
  "coverage": 0.71,
  "uncovered": [],
  "abstain_hint": false,
  "snapshot": "snap_7c1e..",
  "degraded": [],
  "notes": ["time window 2026-04-01..2026-04-30 inferred from 'last month'"]
}
```

### 4.3 profile

Returns `load: always` memories for a subject (user, agent, team) within a token budget, ordered by kind priority (`procedure` → `preference` → `profile` → `fact`), each line individually citable and forgettable. Unbounded ambient injection is not allowed: `budget.tokens` is REQUIRED. [M26]

### 4.4 forget

```json
{"ids": ["mem_9f.."], "mode": "retract|redact|purge", "cascade": true, "dry_run": true, "reason": "user request"}
```

- `dry_run: true` MUST return the full set of ids that would be affected (including cascaded derived memories) and change nothing. [M27]
- `cascade: true` (the default) retracts or re-derives every memory whose `derived_from` includes an affected id, transitively. With `cascade: false`, derived memories that keep at least one other active source stay; those left with none are forgotten anyway. A derived memory MUST NOT keep facts its sources no longer support. [M28]
- `retract` blocks re-ingestion of the same content by new writes, and blocks `upsert` of the retracted record, unless the write sets `allow_reingest`. The block applies only to writers who could read (or wrote) the retracted record, so it never tells anyone that hidden content existed. A replay of the original write with the same `idempotency_key` still returns the original ids (now `retracted`); it does not re-create the memory.
- `purge` blocks the same content in the same way, for the same writers, and blocks an `append` under the purged id. An `upsert` under the purged id is a deliberate restore and needs no flag. A purged id can be used again by another writer: earlier blocks MUST keep the access details they were made with, and nothing about the earlier record may reach the new writer. The marker MUST NOT hold the content, or a hash of it that can be tested without the store's own key. Purged content SHOULD be cleared from the store's files; an engine that has not done so by the time it answers reports `erasure` in `degraded`.
- `dry_run` and the response list only ids the caller may read. Cascaded records the caller cannot read are still forgotten.
- Forget on records readable by others REQUIRES `writers` permission, not just read permission.
- Over MCP, engines SHOULD use elicitation to confirm destructive forgets (§8.1).

### 4.5 feedback

```json
{"target": "mem_9f..", "signal": "used|helpful|wrong|outdated|draft_final",
 "draft": "...", "final": "...", "actor": "u7", "note": "..."}
```

`draft_final` pairs are stored server-side as evidence. Engines MAY derive `procedure` rule candidates from them, which MUST be created as `draft` and require approval before `active`. [M29] Feedback MUST NOT silently change the ranking algorithm; its effect is a declared, versioned ranking feature (§5.4). [M30]

### 4.6 reflect

Starts an async job that produces derived memories (`observation`, `summary`, `profile`, rule candidates). Requirements: idempotent per `(scope, cursor)`; outputs carry `derived_from` and `origin: extracted|inferred`; outputs inherit closed ACLs (§6.3); a job MUST NOT delete or rewrite `observed` evidence; results are versioned, so a re-run supersedes the previous version rather than overwriting it. [M31] Engines MAY use the client's model through MCP sampling (§8.1), so a server needs no model key.

Extraction is a reflect job over named messages (`kinds` any of `fact`, `preference`, `procedure`; `ids` the source events): for each message the engine recalls the related memories as they stood at the message's time, asks the model what should be remembered, and writes each result with `origin: extracted`, `derived_from` the message (so its audience is closed over the message's, §6.3) and, for a change to an existing memory, `mode: supersede` of that memory. Rules and preferences are taken only from messages whose role is `user` or `human`, and are written `load: on_scope`. A change to a memory a person wrote or approved (`origin: human`) is never applied by the model alone: it is written as a proposal (`mode: propose` with `supersedes`) and takes effect on approval. The job reports what it created, replaced and proposed, and its model usage. An engine without a model rejects these kinds (P5).

### 4.7 changes and subscriptions

`changes(cursor)` returns an ordered, gap-free feed `{cursor, op, id, version, status}` per tenant. Subscriptions are per listen request, fire only on real change, and never deliver records the subscriber cannot read.

## 5. Recall semantics (normative)

### 5.1 Admissibility comes first

Before any channel scores a candidate, the engine MUST compute the admissible set: same tenant; [M32] `readers ∩ principal.tokens ≠ ∅` (or `readers = null`); status admissible under §5.2; `observed_at ≤ known_at` if given; within `scope.within`; matching `kinds`. Every channel (lexical, dense, graph, temporal, entity, neighbour expansion, profile) MUST draw only from the admissible set, and collection statistics used for scoring (document frequencies, average lengths, thread and window aggregates, feature normalisers) MUST be computed over the admissible set, so that inadmissible memories cannot change the ranking an asker sees. [M33] Neighbour relations used for ranking or expansion MUST be computed over admissible units only (a unit's neighbour is the nearest admissible unit in thread order), so that the existence of hidden units is not revealed either. [M66] Equivalently: for any principal, recall over a store MUST return exactly what it would return over the same store with every memory that principal cannot read removed. [M67] Filtering after a top-k cut is non-conformant: it leaks information through ranking and, when the asker can read only a small share of memory, it silently loses recall. Smartware Gov (§10) measures both effects.

### 5.2 Validity view

By default recall returns only memories that are `active` and valid at `as_of` (`valid_from ≤ as_of < valid_to`, open bounds allowed). With `include.history: true`, superseded versions MAY be returned and MUST be labelled `validity: superseded` with a link to the current version. [M34] A memory that was valid at `as_of` (time travel) MUST be returned with `validity: current` for that request, even if it has since been superseded. [M35] `event` and `document` records are evidence: they MUST NOT be superseded (engines MUST reject `mode: supersede` on them); facts derived from them can be. [M36] Evidence is valid from its `event_time` (or `observed_at`) onwards, so events after `as_of` are not returned.

### 5.3 Channels

A conforming engine MUST provide at least a lexical channel with IDF and length normalisation, and a dense channel. [M37] Each channel MUST be able to nominate candidates independently (no channel may only re-rank another channel's pool). [M38] Engines SHOULD provide: sentence- or span-level max-pooling for long units, thread-level relevance, entity match, temporal windows, and pseudo-relevance feedback. Fusion MUST be declared in `capabilities` (e.g. [M39] `rrf(k=60)` with weights). Scores returned to clients MUST be higher-is-better with a declared scale. [M40]

### 5.4 Ranking features

Engines MAY apply declared features after fusion: query coverage, actor/subject match, role match ("what did you recommend" → assistant), temporal fit, order intent (earliest/latest), current-state intent ("now", "still", "currently" → latest valid), feedback, support count. Every applied feature MUST appear in `why`. [M41] Recency and popularity boosts MUST be gated on independent relevance evidence, never applied to everything. [M42]

### 5.5 Packing

- The engine MUST NOT exceed `budget.tokens`. [M43]
- Granularity: `unit` returns single units; `span` returns dialogue spans (when a unit is a question the engine SHOULD include its reply, and when a unit is a short reply it SHOULD include the prompt it answers; a span counts as one item); `thread` returns whole admissible threads; `auto` lets the engine choose and MUST be declared in `capabilities`. [M44] Expansion MUST only add admissible units. [M45]
- Thread headers (date, thread label) SHOULD be emitted once per thread per pack, not per line.
- Relative time expressions SHOULD be rendered with their resolved absolute value.
- Long units MAY be snippeted to their most relevant sentences; snippets MUST be marked with `…` and keep `memory_ids` of the full unit so the client can fetch it. [M46]
- Superseded versions, when included, MUST be marked. [M47]

### 5.6 Supersession

When two `fact` or `preference` memories share a claim key `(subject, predicate)` with `cardinality: one` and different objects, the one with the later `valid_from` (then later `observed_at`) supersedes the other, subject to two conditions. Ordering MUST use event or validity time, not ingestion order, so backfilled old data never overrides newer facts. [M48] A version may supersede another only if whoever wrote the later-written of the two may write the superseded record; recall applies such pairs over the asker's admissible set, so an asker who can read both versions sees the newer one. The stored status (`superseded`, `superseded_by`, `valid_to`, which every reader of the old version inherits) changes only when, in addition, every reader of the older version can read the newer one. Nobody can hide a fact they cannot write, and no reader loses a fact without seeing its replacement. [M69] Engines MUST NOT supersede on similarity alone without exposing the decision (a `supersedes` link plus `why.superseded_by_rule`). [M49] `cardinality: many` claims never supersede each other. Retracting a superseding version restores the version it replaced.

### 5.7 Coverage and abstention

Every pack carries `coverage` (0..1, declared method) estimating whether memory contains an answer. Clients MAY set `min_coverage`; below it the engine returns an empty pack with `abstain_hint: true` rather than padding with noise.

Every pack also carries `uncovered`: the content words of the query (stopwords removed, one per stem, in query order) that no returned item contains, where a word naming an entity (§3.4) counts as covered when an item contains every word of one of that entity's names; it is computed over the returned items only, so a memory the asker cannot read never covers a word. [M81] `coverage` says how likely the pack holds an answer; `uncovered` says which part of the question it does not speak to, so an agent can ask about that part ("this data has no ad spend") instead of guessing.

### 5.8 Degradation

If any channel, index or model is unavailable, the response MUST list it in `degraded[]`. [M50] An engine that reports degradation remains conformant for that response (`dense_unavailable`, `index_stale`, `reranker_skipped`, `partial_scope`, `budget_truncated`). An engine MUST NOT return an empty success when a scorer failed. [M51]

### 5.9 Determinism

Given the same request and `snapshot`, an engine MUST return the same pack. [M52] `snapshot` identifies the index state used and changes on every write, forget, approval, ACL change or retention expiry in the tenant. Snapshots and change-feed cursors MUST be per tenant and MUST NOT reveal anything about other tenants (for example a global write counter). [M73] Ties MUST be broken by a rule that does not depend on inadmissible memories (e.g. by position among admissible units). [M68]

### 5.10 Declared rankers

If an engine uses a learned or model-based ranker, `capabilities` MUST name it with a version (`ranker: "smartware-linear-1"`), list its input features, and state what data it was fitted on. [M53] Engines SHOULD also offer an unlearned mode (`mode: fast`) so clients can compare. Learned rankers MUST NOT use features that bypass admissibility (e.g. statistics computed over inadmissible memories). [M54]

### 5.11 Multi-scope recall (SaaS)

A single recall MAY span several scopes the principal can read (organisation, team, channel, user, agent). Engines MUST rank all admissible candidates on one scale rather than merging per-scope result lists by raw score, MUST return each item's `scope`, and SHOULD honour `scope.prefer` as a soft prior. [M55] Per-scope quotas, when needed, are expressed with `kinds`-style quota maps on scopes.

### 5.12 Standing context

A memory with `load: on_scope` is standing context: rules, preferences and constraints that should shape every action in their scope, including requests that never mention them ("post the changelog" must still meet "release notes go only to #eng-releases"). For every recall, the engine MUST select standing context only from the admissible set (§5.1, so access, validity, claim view, `known_at`, `scope.within` and `kinds` all apply first) restricted to `load: on_scope` [M80], ranks it against the query with the same channels, and packs it first within `budget.standing` tokens; the rest of the budget goes to the query results, which never repeat a standing item. Standing items are marked `standing: true`. The claim view is decided before the restriction, so a newer version of a standing preference supersedes an older one whatever its `load`.

## 6. Access control and governance

### 6.1 Principals and tokens

Credentials bind to a principal server-side. Access tokens have the form `principal:<id>`, `public`, or `<namespace>:<value>` with namespace `group`, `channel`, `role`, `label`, `team` or `org` (engines MAY declare more in `capabilities.tokens`). A principal holds `principal:<its id>`, `public`, `group:<g>` for each group membership, and every namespaced membership it holds as written (membership `channel:C07` is token `channel:C07`). Engines MUST compute tokens this way. [M77] Clients MUST NOT be able to assert tokens through tool arguments. [M56] The engine records the authenticated writer of every record (`written_by`); `actor` is client-asserted attribution. Connectors MUST write source-system ACLs into `readers` at ingest and keep them in sync through `remember(mode: upsert)` with metadata-only updates (no re-embedding). [M57]

### 6.2 Read and write are separate

`readers` controls recall, get, neighbours, profile, export. `writers` controls upsert, supersede, forget, approve. A read-only credential (an empty write-scope list) is refused by every verb that changes state. Get-by-id, neighbours and history MUST check `readers` exactly like recall. [M58] Responses MUST NOT contain ids of records the caller cannot read, including links (`supersedes`, `superseded_by`, `derived_from`), `forget` results and change feeds. [M74]

### 6.3 Provenance-closed access (the laundering rule)

For any derived memory `d` with sources `S = derived_from(d)`:

```
readers(d) ⊆ ⋂_{s ∈ S} readers(s)
```

with `null` treated as the universal set. Engines MUST enforce this at write time (narrowing `readers(d)`) and on every source ACL change (re-narrowing or retracting `d`). [M59] Derived memories also inherit their sources' sensitivity labels (§6.4), at write time and whenever a source's labels change. [M72] A summary, profile, observation, edge or entity description built from a private DM can therefore never surface in a shared channel. A consolidation job MUST NOT supersede a derived memory whose audience differs from its output's. [M31]

### 6.4 Labels and redaction

Memories labelled `secret` MUST NOT be returned by any verb unless the request includes the label (`include.labels`, or `labels` on `get`) and the principal holds `label:secret`; export requires `label:secret`. [M60] `redact` erases content in the record and every derived record and index (including claim fields, source spans and hashes, and embedding caches), keeping an auditable tombstone.

### 6.5 Audit

Every write, forget, approval and ACL change is appended to a tenant audit log `{at, principal, op, ids, reason}`, readable only by principals holding the tenant's `auditor` role.

## 7. Lifecycle

- **Tiers.** Raw evidence (`event`, `document`) is lossless and never rewritten. Derived tiers (`fact`, `preference`, `procedure`, `observation`, `summary`, `profile`) are rebuildable.
- **Consolidation** runs as `reflect` jobs with declared triggers (`every N units`, `on thread close`, `nightly`, `on compaction`), never inline in `remember` unless `wait: indexed` asks for it.
- **Forgetting** is explicit (`forget`), time-based (`expires_at`) or policy-based (declared per scope). Silent FIFO or LFU deletion is non-conformant. Reads MUST NOT mutate state (no heat counters on read); usage signals go through `feedback(used)`. [M61]
- **Retention** is enforced in real time: a record past its `expires_at` is never returned, whatever the request's `as_of`. Time travel is a view over validity, not a way round retention. [M75] (This is the one place an engine reads its clock during recall; it changes the snapshot, §5.9.)
- **Procedures** (standing rules, skills) are versioned memories with `load: always|on_scope`. A rule a person wrote or approved (`origin: human`) is active when written. A rule an agent writes is created through `propose` and activated by approval, with two exceptions a binding MAY offer: the person confirms it in the client before it is written (MCP elicitation, §8.1), or the deployment opts in to activating a rule that cites, in `derived_from`, a message the user wrote (an `event` or `document` with role `user` or `human` the writer can read). A rule an agent inferred on its own is always a draft.

## 8. Bindings

### 8.1 MCP binding

Smartware uses [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog).
Each request carries `params._meta` with `"io.modelcontextprotocol/protocolVersion": "2026-07-28"` and
`"io.modelcontextprotocol/clientCapabilities": {}` or the client's advertised capabilities. Use `server/discover`
for capabilities and instructions. Tool definitions and annotations are published in [the schema pack](../schema/mcp-tools.json).

- **Identity** comes from the configured stdio principal or the authenticated HTTP request. HTTP clients POST
  to `/mcp`, accept both `application/json` and `text/event-stream`, and send `MCP-Protocol-Version` and
  `Mcp-Method` matching the body. `Mcp-Name` carries the name for `tools/call` or `prompts/get` and the URI for `resources/read`.
- **Tools** return text and structured content. The safe set includes recall, remember, forget, profile, history,
  get and neighbours. The full set also exposes feedback and reflect. Use `idempotency_key` for retries of remember.
- **Confirmation** uses `resultType: "input_required"` when form elicitation is advertised. Resubmit the same call
  with the returned `requestState` and the user's `inputResponses`. Confirmation state is single-use.
- **Resources** include `smartware://{tenant}/capabilities`, `smartware://{tenant}/mem/{id}` and
  `smartware://{tenant}/thread/{thread}`. Percent-encode each variable separately.
- **Subscriptions** use `subscriptions/listen` with `notifications.resourceSubscriptions`. The server acknowledges
  the subscription and sends `notifications/resources/updated` for changes visible to the principal.
- **Jobs** are scoped to the requesting principal. Read job status through the HTTP binding.

### 8.2 HTTP binding

`POST /v1/{tenant}/recall`, `/remember`, `/forget`, `/feedback`, `/reflect`, `/profile`, `/link`; `GET /v1/{tenant}/memories/{id}`, `/memories/{id}/history`, `/threads/{thread}/neighbours`, `/changes?cursor=`, `/jobs/{id}`, `/capabilities`. JSON bodies as in §4. `ETag` and `If-Match` carry a single strong quoted version such as `"2"`. On `remember`, a non-null `if_version` must match the supplied header. Errors use `{code, message, details}` with codes `unsupported_parameter`, `version_conflict`, `forbidden`, `not_found`, `budget_too_small`, `degraded`, `rate_limited`.

### 8.3 Bundle format

A Smartware bundle is a directory or `.smartware` zip containing `manifest.json` (spec version, tenant, counts, hashes, engine capabilities, consolidation config), `memories.jsonl` (records in insertion order to preserve ranking ties), `edges.jsonl`, `audit.jsonl` (optional) and `render/` (optional Markdown rendering: one file per thread or entity, frontmatter = record fields). Import is restricted to tenant administrators, because bundles carry engine-set fields such as `observed_at`; every record and edge MUST belong to the importing tenant, edges MUST connect records of that tenant, and closure, labels, de-duplication and claim chains MUST be re-applied. [M71] Import MUST be lossless: `export → import → export` yields identical `memories.jsonl` modulo engine-assigned ids, which are remapped through `manifest.id_map`. [M62] Secrets in `meta` are scrubbed unless the exporter holds `label:secret`.

## 9. Conformance

| Level | Name | Requires |
|---|---|---|
| L1 | Core | Record model, `remember`, `recall` (lexical + dense, independent nomination), `get`, `forget(retract)`, idempotency, budget cap, `capabilities`, unknown-parameter rejection |
| L2 | Temporal | `observed_at`/`event_time`/validity, `as_of`, `known_at`, explicit supersession with links, `history`, relative-time resolution |
| L3 | Governed | Pre-ranking admissibility on every channel and verb, removal equivalence, provenance-closed ACL, read/write separation, redact with cascade, `dry_run`, audit, per-request subscriptions |
| L4 | Adaptive | `reflect` jobs with lineage, `feedback` incl. draft→final, `profile` with budget, rule proposals via `draft`, bundle export/import round-trip |

`spec/MUSTS.md` lists every requirement in this document with its stable id, level and the conformance tests (`tests/conformance/`) that check it, and marks requirements without a test as untested. An engine claims a level only if it passes every test at that level, and MUST NOT claim a level containing a MUST it knowingly violates. [M65]

## 10. Evaluation (Smartware Bench)

Recall quality is measured by **evidence recall inside a fixed token budget**: the fraction of gold evidence units contained in the context an agent would actually receive at 500, 1,000, 2,000 and 4,000 tokens, plus answer-token recall (does the packed context contain the answer's content words), session recall (LongMemEval `recall_all@k`), MRR and latency. Charging every item its rendered token cost makes systems of different granularity (facts, turns, chunks, pages) comparable. Tokens are counted as characters divided by four, and packing is greedy (an item that does not fit is skipped and the next one tried), so no format or item size is penalised by the counter.

**Smartware Gov** measures permission-aware recall in a multi-tenant setting: recall for permitted askers, text leakage, answer leakage to forbidden askers, and how often an asker's ranking changes when memories they cannot read are removed.

Rules: pinned dataset versions; dev/test splits with all tuning on dev for every system, Smartware and baselines alike; per-category n; every system run with the same encoders; LLM-free retrieval numbers reported separately from LLM-in-the-loop QA numbers; the harness, configs, raw per-query results and a log of every test-split run published with any claim.

---

## Appendix A. How Smartware maps to the 15 projects

| Project | Closest Smartware concepts it already has | What Smartware adds for it |
|---|---|---|
| Graphiti / Zep | bi-temporal edges, invalidation by event time | explicit `superseded_by` links, ACL closure, budgets, `as_of` default view |
| Hindsight | kinds (world/experience/observation), token budget, temporal arm | pre-ranking scope in every arm, honest fusion, validity |
| mem0 | scope tuple, entity index | supersession links (dropped today), event time, independent channel nomination |
| Letta | blocks (`load: always`), compaction | ACL before limit, enforced limits, lossless export |
| Supermemory + Company Brain | versions, latest flag, containers as permission graph | event time, `as_of`, calibrated multi-scope fusion, write ACL |
| GBrain | page/chunk split, budgets, dream cycle | `as_of` instead of wall-clock, searchable facts, scope |
| Onyx | principal ACL pre-filter, connectors | validity, supersession, memory kinds |
| Cognee | typed DataPoints, lineage | retrieval that honours validity, ACL closure |
| Basic Memory | human-readable files, `@effective` validity | supersession, ACL, recall budgets |
| Sylph | draft→final learning, files-as-memory | enforced ACL, record model, search |
| MCP memory server | entities/relations/observations over MCP | ids, time, search, scope, pagination |
| MemOS | memory states, scheduler | enforced tenancy, no FIFO deletion |
| LangMem | typed kinds, procedural memory | lexical channel, time, history |
| MemoryOS | tiers and promotion | side-effect-free reads, scope, lossless raw tier |

## Appendix C. Evidence for the claims in §0

Each claim about another project comes from a code-level review of that project. The review notes (`reports/<project>.md`) are not yet published in this repository; until they are, treat these claims as unverified. The LLM-free re-implementations of each project's recall path are in `baselines/`. Claims: mem0 dropped supersession links (`mem0.md` §4, §12); Cognee writes validity tags no retriever reads (`cognee.md` §12); Letta tag filters run after the result limit (`letta.md` §12); Hindsight's graph arm filters tags after its cut (`hindsight.md` §12); mem0 REST checks the key but not the user (`mem0.md` §12); MemOS `/product` has no ownership checks (`memos.md` §12); MemoryOS shares the assistant store across users (`memoryos.md` §12); Onyx `hybrid_alpha` is ignored (`onyx.md` §5); MemOS `reference_time`, `visibility` and MCP `filter` are ignored (`memos.md` §12).

## Appendix B. Reference engine recall algorithm

The reference engine (`smartware/engine.py`) implements §5 without any language model. It ships three declared rankers, selected by `Params.ranker`: `rrf` (weighted reciprocal-rank fusion plus multiplicative features, hand-tuned on public dev splits; used by `mode: fast`), `linear` (a logistic-regression ranker over declared features) and `gbdt` (a gradient-boosted tree ensemble exported as JSON). The shipped default is `smartware-linear-1` over 34 of the 39 features in `Engine.FEATURES`: grouped five-fold cross-validation on the dev splits chose it over the GBDT and over the same model with five position- and length-correlated features (`log_tokens`, `is_question`, `prev_is_question`, `next_reply`, `order_pos`), which are therefore dropped and not listed in `capabilities`. Every model is fitted only on public dev splits (`results/smartware_params.json`). Steps:

1. Admissibility mask (§5.1, §5.2).
2. Query analysis: content terms, named entities resolved against known actors and entities, temporal intent (window, order, current, when, count, span) relative to `as_of`, role intent.
3. Channels, each nominating its own top 200: BM25 over units; BM25 over three-unit windows; BM25 over two-sentence segments max-pooled to units; dense over units, windows and segments; thread relevance (BM25 + dense over whole threads, rank-fused); entity match with hub damping; temporal window; RM3 pseudo-relevance feedback.
4. Weighted reciprocal-rank fusion (declared weights, `k` declared) to form a 300-candidate pool.
5. Ranking over the pool: either multiplicative features (`rrf`) or the learned model (`linear` or `gbdt`) over per-channel reciprocal ranks, normalised lexical and dense scores, query coverage of the unit and its neighbours, actor and role match, temporal window and order position, dialogue cues (question, reply, prompt), answer-type cues (a "when" question and a unit with a time expression; a "how many" question and a unit with a number; a "where" question and a unit naming a place) and query-type flags.
6. Thread interleaving for count/span questions (aggregation needs breadth).
7. Packing per §5.5: dialogue spans, once-per-thread headers, resolved dates, snippeted long units, hard budget.

All weights are tuned on development splits only and published with the engine version.
