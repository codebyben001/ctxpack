# ctxpack

## For a new task

The active product is one skill from [codebyben001/codebyben.dev](https://github.com/codebyben001/codebyben.dev). For a new task, use Review or Plan on the verified install page at [https://codebyben.dev/plugin](https://codebyben.dev/plugin). Related local request:

```
Find the changed code, callers and tests for this task. List what you left out.
```

The model selects evidence from the authorized workspace. Deterministic token accounting is a separate packer count. The skill never starts this repository, uploads your work here, or requires this checkout. Skills deliver instructions and bundled static resources. They do not install a CLI, provision a Worker or run a checkout.

Public marketplace commands still install v1 until a separately approved release. Do not treat v2 as live. Source for this packer remains at [codebyben001/ctxpack](https://github.com/codebyben001/ctxpack).

The hosted playground at [ctxpack.codebyben.dev](https://ctxpack.codebyben.dev) shows one precomputed ky sample. Use **View example**. It does not take a private repository or a custom query.

Published samples are invented and scripted. No live model was scored. The invented migration stays BLOCK because its checkpoint is stale. A person decides production. Passing checks grant no release authority.

## Historical release path

On the [release path](https://codebyben.dev/path), ctxpack selected the backfill context during the research stage. Before it, define names the stages, the checks, and the human gate. After it, triage asks what is unfinished. runcard stops the stale checkpoint, then Baton shows the task waiting on a person. The combined command is `node catalog/release-path.mjs` in the codebyben.dev repository. The count is estimate-v1, and the graph is lexical.

ctxpack packs a codebase into a token budget for a coding agent. It parses the code, ranks the symbols that matter for a task, and spends the budget on those symbols.

Symbols that rank highest get full source, and the rest get signatures. Packs are Markdown, XML, or JSON. The same packer runs as a CLI, a library, an MCP tool, and a Cloudflare Worker. Those surfaces stay specialist and maintainer sources.

Keep reachable: [https://codebyben.dev/plugin](https://codebyben.dev/plugin), [https://codebyben.dev/ctxpack](https://codebyben.dev/ctxpack), [https://codebyben.dev/docs/ctxpack](https://codebyben.dev/docs/ctxpack), [https://codebyben.dev/agents/ctxpack](https://codebyben.dev/agents/ctxpack), [https://ctxpack.codebyben.dev](https://ctxpack.codebyben.dev), [https://ctxpack.codebyben.dev/api/health](https://ctxpack.codebyben.dev/api/health), and [https://ctxpack.codebyben.dev/api/pack](https://ctxpack.codebyben.dev/api/pack) (`GET` returns 405).

## Scope

On 2026-12-19 the hosted demo at [ctxpack.codebyben.dev](https://ctxpack.codebyben.dev) answered `GET /api/health` with `{"ok":true,"livePack":false}`. `POST /api/pack` for `sindresorhus/ky`, query `add retry to the http client`, budget `8k`, returned HTTP 200 with `sample: true` and `timing.parseMs` 0. The rendered Markdown matched the committed sample: used 7997 of 8000, 1 full symbol, 91 signatures, 18 files. `POST /api/pack` for `https://github.com/codebyben001/ctxpack` returned HTTP 403 with code `UNAVAILABLE`. The host publishes no commit or version endpoint.

`CTXPACK_LIVE_PACK` is `false` in the committed config, so this tree serves that same sample and refuses every other repository. The public page shows the ky repository, query, format and budget as text. Parsing a repository stays on the CLI, the library, and the MCP server for maintainers. Live packing on the Worker is a Paid-plan flag, documented under Deploy. An explicitly operated live configuration is separate from the public sample.

## Why

Pasting a repository into an agent prompt wastes the window on files the task does not touch, and it is not repeatable. ctxpack makes the selection explicit: a query, a budget, a symbol graph, and a reason on every included symbol. The output is deterministic for the same sources, query, budget, and packer version.

The graph is lexical: definitions, imports, and references from tree-sitter, not a typechecker. Ambiguous names are left unlinked. That is weaker than a compiler. A ky pack uses 2395.9ms of CPU cold and 811.7ms warm, measured in [benchmarks/CPU.md](benchmarks/CPU.md), so the hosted demo serves a precomputed sample.

## Architecture

```mermaid
flowchart LR
  subgraph surfaces
    CLI[CLI]
    MCP[MCP pack_context]
    UI[Playground]
  end
  CLI --> Core[ctxpack core]
  MCP --> Core
  UI --> Worker[Worker]
  Worker --> Core
  Worker --> GitHub[github.com tarball]
  Worker --> KV[KV meta]
  Worker --> R2[R2 blobs]
  Core --> Parse[tree-sitter]
  Core --> Rank[BM25 + graph]
  Rank --> Fit[budget fit]
  Fit --> Out[Markdown / XML / JSON]
```

Details, ranking weights, and cache keys are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Reproduce the example

Requires Node 22 and pnpm 10. This section reproduces the historical fixture pack. It is not the path for a new private task.

```bash
pnpm install
pnpm build
pnpm ctxpack -- fixtures/migration --query "resume backfill from a stale checkpoint" --budget 500 --no-cache
```

That command packs the migration fixture. The Markdown starts:

```markdown
# ctxpack

- query: resume backfill from a stale checkpoint
- budget: 500 estimate-v1
- used: 475
- included: 1 full, 2 signatures, 2 files
- truncated: yes
```

The body contains the full `backfill` function and the `isStale` signature. It does not contain `invoiceTotal`.

The older shop fixture still works, including the documented `--` separator:

```bash
pnpm ctxpack -- fixtures/shop --query "add retry to the http client" --budget 400 --no-cache
```

That shop pack starts:

```markdown
# ctxpack

- query: add retry to the http client
- budget: 400 estimate-v1
- used: 366
- included: 1 full, 1 signatures, 2 files
- truncated: yes
```

The body contains the full `withRetry` function and the `HttpClient` signature. It does not contain `invoiceTotal`. A stderr line reports `used 366/400 estimate-v1 tokens` and a wall-clock time that varies by machine.

```bash
pnpm ctxpack -- . --query "add retry to http client" --budget 32k
```

The CLI writes the pack to stdout and a one-line summary to stderr. `--format xml` or `--format json` changes the document. `--out pack.md` writes a file. `--embed hash` adds the local hashing embedder. `--no-cache` parses every file again.

```bash
pnpm exec ctxpack ./src --query "where is the budget enforced" --budget 8k --format json
```

This repository is not published to npm. The public registry name `ctxpack` belongs to another project, so do not run `npx ctxpack`. Use `pnpm ctxpack --` from a checkout. A later publish would need an available name. Do not advertise an npm or npx package the owner does not own.

## Existing integrations

### Library

```typescript
import { initGrammars, packSources } from "@ctxpack/core";
import { loadGrammarBytes } from "@ctxpack/core/node";

await initGrammars(await loadGrammarBytes());
const output = await packSources([{ path: "src/client.ts", text }], {
  query: "add retry to the http client",
  budget: 8000,
});
```

`@ctxpack/core` does not import `node:fs`. The Worker uses that entry. Directory walking and the on-disk cache are `@ctxpack/core/node`.

### MCP

`ctxpack-mcp` speaks MCP over stdio and exposes one tool, `pack_context`.

```bash
pnpm exec ctxpack-mcp
```

Arguments: `path`, `query`, optional `budget` (`32000` or `32k`), optional `format` (`markdown`, `xml`, `json`), optional `embed` (`none` or `hash`).

### Playground

With `CTXPACK_LIVE_PACK` left at `false`, the page shows the precomputed ky repository, query, format and budget as text with one **View example** action. That action sends only those canonical sample parameters. `POST /api/pack` returns the precomputed ky sample and does not initialize the parser. Any other repository gets 403. The response field `timing.parseMs` is the parser wall clock for this request (0 for the sample and for a cache hit). `timing.handlerMs` is the rest of the request. `GET /api/pack` returns 405. The sample count is estimate-v1. It is not a token guarantee.

```bash
curl -s https://ctxpack.codebyben.dev/api/health
curl -s https://ctxpack.codebyben.dev/api/pack \
  -H 'content-type: application/json' \
  -d '{"repo":"https://github.com/sindresorhus/ky","query":"add retry to the http client","budget":"8k"}'
```

The curl above matches the live host as of 2026-12-19. Health reports `livePack: false`. The ky request returns the precomputed sample with `parseMs` 0. Any other repository returns 403.

Caps if live packing is turned on: 8 MiB compressed, 16 MiB uncompressed, 800 tar entries, 200 KiB per file, 6 MiB of text, budget at most 64k. Per client, 8 packs per 10 minutes. Across all clients, 40 packs per 10 minutes. The KV pointer for a branch expires after 10 minutes, and a 40-character commit SHA expires after 7 days. R2 source and pack objects have no TTL. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Design decisions

- **One parser, two WASM loaders.** `web-tree-sitter` parses JavaScript, TypeScript, TSX, Python, Go, and Rust. Node reads the `.wasm` files and compiles them with `WebAssembly.instantiate`. Workers disallow that. The Worker imports each file as a `WebAssembly.Module` (`CompiledWasm`) and instantiates those modules with `Parser.init({ instantiateWasm })` and `Language.loadSync`.
- **The budget counts the rendered document.** `estimate-v1` is a deterministic counter, not tiktoken. On the packs in [benchmarks/RESULTS.md](benchmarks/RESULTS.md) it sits about 40–48% above `cl100k_base`, so a budget is a ceiling in `estimate-v1` units. Asking for 8k does not mean 8k OpenAI tokens.
- **Rank, then fit.** BM25 (k1 1.2, b 0.75) on names, paths, signatures, docs, and bodies, mixed with a file-level score. Graph proximity is a seeded walk with decay 0.65. The top symbols get full bodies (at most 12). Everything else in those files starts as a signature or an outline. The fitter drops outlines, then symbols, until the rendered document fits.
- **Embeddings are off unless you ask.** `HashingEmbedder` is a 256-d FNV bag-of-tokens. It is local and deterministic. It is not a semantic model. A real model can implement the same `Embedder` interface later.
- **Ignore rules match git, with a denylist on top.** Nested `.gitignore` files apply. `dist` can be re-included with a negation. `.env`, private keys, and `node_modules` cannot.
- **The public fetcher has one origin.** URLs must be `https://github.com/owner/repo`. Downloads follow redirects only to `github.com`, `www.github.com`, and `codeload.github.com`, and they reject credentials. See [SECURITY.md](SECURITY.md).

## Benchmarks

Measured by `pnpm bench` on 2026-12-16. Node v22.24.0, Intel Xeon, x64, 16 GiB RAM. Grammar init was 30.1 ms and is not included. Download time is not included. Cold is a full parse. Warm is a second pack with the parse cache filled. Embeddings were off. Method, commits, and the `cl100k_base` comparison are in [benchmarks/RESULTS.md](benchmarks/RESULTS.md).

| Repo                                | Budget |      Cold |     Warm | estimate-v1 | cl100k |
| ----------------------------------- | -----: | --------: | -------: | ----------: | -----: |
| sindresorhus/ky @ `1feef4d077`      |   8000 | 2051.3 ms | 657.3 ms |        7997 |   5692 |
| sindresorhus/ky @ `1feef4d077`      |  32000 | 2021.2 ms | 720.7 ms |       31786 |  22166 |
| go-chi/chi @ `7a71d40988`           |   8000 |  826.1 ms | 374.5 ms |        7969 |   5457 |
| go-chi/chi @ `7a71d40988`           |  32000 |  990.5 ms | 606.5 ms |       31986 |  21780 |
| dtolnay/anyhow @ `d31ea48146`       |   8000 |  474.7 ms | 222.6 ms |        7968 |   5480 |
| dtolnay/anyhow @ `d31ea48146`       |  32000 |  266.6 ms |  69.4 ms |       31894 |  21696 |
| pallets/itsdangerous @ `672971d66a` |   8000 |  156.9 ms |  75.5 ms |        7988 |   5503 |
| pallets/itsdangerous @ `672971d66a` |  32000 |   70.1 ms |  25.3 ms |       15847 |  10675 |

`itsdangerous` at 32k is under budget because the repository fit. The other rows sit on the budget. All four repositories were inside the public size caps at measurement time.

## Deploy

The Worker name is `ctxpack`. The route is `ctxpack.codebyben.dev` with `custom_domain: true`. On 2026-12-19 that host returned HTTP 200, `livePack: false`, the precomputed ky sample, and 403 for every other repository. `wrangler.jsonc` does not contain a KV id. `pnpm setup:cf` is existing-only: it checks the reviewed account and KV id, confirms the `ctxpack-meta` namespace and `ctxpack-blobs` bucket from account metadata, then atomically writes the gitignored `apps/worker/wrangler.deploy.jsonc`. It never provisions resources. Missing credentials, missing or ambiguous metadata, a mismatched identity or configuration drift stop setup with a nonzero exit; a cached generated config is not reused. Every returned KV ID and title and R2 bucket name must be unique; R2 creation timestamps must be valid full RFC3339/ISO calendar timestamps. Setup rejects symlinked config directories or source files and observed path or source changes. The path checks are not a sandbox against hostile concurrent filesystem changes; use an isolated build checkout.

Use the existing authorized `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and supply the separately reviewed `CTXPACK_EXPECTED_ACCOUNT_ID` and `CTXPACK_EXPECTED_KV_NAMESPACE_ID` in the build environment. Do not commit their values. If an existing resource is absent, stop; provisioning is a separate, owner-approved operation, not a setup fallback. The generated config does not itself authorize a deploy or prove the resources still exist at deploy time.

Workers Builds publishes main. Review its production trigger, exact pinned deploy command and existing resource identities before authorizing a merge; checks on a branch do not establish production safety.

1. Verify the reviewed account already owns the existing Worker and its `ctxpack.codebyben.dev` custom domain. If either is absent or mismatched, stop; attaching a domain or creating a Worker is outside this setup.
2. Keep `CTXPACK_LIVE_PACK` at `false` on the Free plan. The demo then serves the sample; setup rejects public mode drift. A paid, live-packing configuration would require a separately reviewed release, not editing the generated config. Measured Node CPU for sindresorhus/ky is in [benchmarks/CPU.md](benchmarks/CPU.md): grammar init 30.5ms, cold pack 2395.9ms, warm pack 811.7ms. Each exceeds the Free plan's 10ms and fits in 30000ms. A retrieval check on `fixtures/shop` is in [benchmarks/RETRIEVAL.md](benchmarks/RETRIEVAL.md).
3. Run `pnpm test:setup` for the offline, synthetic metadata controls. After separate production authorization and exact existing-resource review, run `pnpm setup:cf` from the repository root before using the pinned Worker deployment command.

`pnpm --filter @ctxpack/worker dry-run` bundles the Worker without an account. The last local dry run uploaded 5496.27 KiB, 714.53 KiB gzipped.

## Roadmap

- More grammars. Java, Ruby, and C# are the next ones worth the WASM size.
- An embedding provider behind the existing `Embedder` interface, still optional.
- A watch mode that reuses the parse cache as files change.
- Ranking that survives a rename better than a fresh BM25 pass.

## Development

```bash
pnpm test
pnpm test:coverage
pnpm lint
pnpm format:check
pnpm typecheck
pnpm bench
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers commits and the checks CI runs. [SECURITY.md](SECURITY.md) covers the limits and how to report a vulnerability.

MIT. Copyright 2026 CodeByBen.
