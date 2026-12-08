<p align='center'>
  <h1 align='center' style='margin-bottom:0px'>rag-qdrant-mcp</h1>
  <p align='center'>RAG + MCP + Web UI</p>
</p>

<p align="center">
  <img src=".docs/badges/stack.png" alt="stack | node.js 20+" height="20">
  <img src=".docs/badges/ui.png" alt="ui | vite + react 19" height="20">
  <img src=".docs/badges/rag.png" alt="rag | qdrant + llm" height="20">
  <img src=".docs/badges/mcp.png" alt="mcp | streamable http" height="20">
  <img src=".docs/badges/embeddings.png" alt="embeddings | ollama / openai" height="20">
  <img src=".docs/badges/chat.png" alt="chat | ollama / openai" height="20">
  <img src=".docs/badges/docker.png" alt="docker | compose" height="20">
  <img src=".docs/badges/lang.png" alt="lang | en · de · it" height="20">
  <img src=".docs/badges/bugs.png" alt="bugs | 0 (probably)" height="20">
  <img src=".docs/badges/tests.png" alt="tests | vibes" height="20">
  <img src=".docs/badges/cloud.png" alt="cloud | nein danke" height="20">
  <img src=".docs/badges/uptime.png" alt="uptime | since last restart" height="20">
  <img src=".docs/badges/coffee.png" alt="coffee | unendlich" height="20">
  <img src=".docs/badges/docs.png" alt="docs | this README" height="20">
  <img src=".docs/badges/vectors.png" alt="vectors | qdrant" height="20">
  <img src=".docs/badges/api-keys.png" alt="api keys | 0" height="20">
  <img src=".docs/badges/works.png" alt="works on my machine | yes" height="20">
  <img src=".docs/badges/sync-hope.png" alt="sync | on push, not on hope" height="20">
  <img src=".docs/badges/status.png" alt="status | it works™" height="20">
</p>

A Node.js service that provides **RAG** (Retrieval-Augmented Generation) over a
[Qdrant](https://qdrant.tech) vector database, exposed both as an HTTP API and as an
[MCP](https://modelcontextprotocol.io) (Model Context Protocol) server.

- Vector search + LLM answers over the documents stored in Qdrant, with optional heuristic reranking and source citations.
- An MCP server over [Streamable HTTP](https://modelcontextprotocol.io/docs/concepts/transports#streamable-http-transport) at `/mcp`, exposing `ask`, `search`, `get_collections`, `list_images` and `get_image` tools plus a `hallo_welt` prompt for use by AI assistants such as Claude Code, Cursor, or any MCP-compatible client.
- A file pipeline that chunks documents via docling-serve, embeds them into Qdrant, and extracts images for on-demand retrieval.
- A persistent, restart-safe processing queue backed by MariaDB with live progress logs.
- A Vite + React web UI with a full settings panel (Server, Files, Database, Qdrant, Docling, Embeddings, Chat, Vision, MCP, Search, UI) served by the same Express server.

![Dashboard (dark)](.docs/screenshots/dashboard-dark.png)

The service does not host Qdrant, docling-serve, the embedding model, or the chat
LLM — it only orchestrates reading/writing to those external services. Provide
their URLs via environment variables (see Configuration).

## Prerequisites

- **Docker** (recommended) or Node.js 20+ for local development.
- A running **[Qdrant](https://qdrant.tech)** instance reachable at `QDRANT_URL`:`QDRANT_PORT`.
- An LLM host supporting the embedding and chat APIs you configure (`EMBEDDINGS_API`, `CHAT_API`), e.g. [Ollama](https://ollama.com) or a llama.cpp-compatible OpenAI endpoint.
- **MariaDB** (required) — provided as a Compose service via `compose-db.yml` (see [Database](#database-mariadb)).
- A running **docling-serve** instance (required for real file processing) reachable at `DOCLING_URL` — provided as a Compose service via `compose-docling.yml` (see [Docling Processing](#docling-processing)). Without it, the service falls back to the dummy processor.

## Installation and Start with Docker

Copy `.env.example` to `.env` and fill in the required variables (including the
`DB_*` database variables — see [Database](#database-mariadb)):

```bash
cp .env.example .env
```

Start the service with Docker Compose (the MariaDB service is **required** and is
merged in via the `compose-db.yml` overlay):

```bash
docker compose -f compose.yml -f compose-db.yml up --build
```

For local development with hot reload:

```bash
docker compose -f compose-dev.yml -f compose-db.yml up --build
```

To also run a [docling-serve](https://github.com/docling-project/docling-serve)
instance for real file processing (chunking → embeddings → Qdrant), add the
`compose-docling.yml` overlay:

```bash
docker compose -f compose.yml -f compose-db.yml -f compose-docling.yml up --build
```

For GPU-accelerated docling-serve (NVIDIA), use the CUDA overlays instead:

```bash
# single GPU (all VRAM to one docling-serve instance)
docker compose -f compose.yml -f compose-db.yml -f compose-docling-cuda.yml up --build

# multi-GPU: API + Redis + one worker per GPU (RQ job queue)
docker compose -f compose.yml -f compose-db.yml -f compose-docling-cuda-worker.yml up --build
```

Both CUDA overlays require the [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
on the host. The worker overlay pins one worker per GPU (`device_ids: ["0"]`,
`["1"]`) and scales chunking across all GPUs.

> **Note:** `docker compose up` without `-f compose-db.yml` is **not** a valid
> operating mode — the app expects MariaDB and the file service will stay in its
> reconnect loop until the database is reachable.

The service is exposed on the port defined by `SERVER_PORT` (default `3000`).

## Configuration

The environment variables take precedence over `config.json`. In Docker they are
passed via `compose.yml` using a `.env` file:

| Variable           | Description                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `SERVER_PORT`      | Port the service listens on (default: `3000`)                                                                         |
| `VERBOSE`          | Enable verbose logging (`true`/`false`, default: `false`)                                                             |
| `SEARCH_TOP_K`     | Number of chunks retrieved from Qdrant for a RAG answer (default: `10`)                                               |
| `DATA_DIR`         | Data folder for `config.json` and the legacy `files.json` backup (default: one level above `server/`, `/app/data` in Docker) |
| `QDRANT_URL`       | Base URL of the Qdrant instance                                                                                       |
| `QDRANT_PORT`      | Port of the Qdrant instance (default: `80`)                                                                           |
| `QDRANT_COLLECTION`| Name of the Qdrant collection (default: `research`)                                                                   |
| `QDRANT_RETRY_DELAY_SEC` | Wait time between Qdrant reconnect attempts, in seconds (default: `10`)                                  |
| `QDRANT_MAX_RETRIES` | Max. consecutive Qdrant reconnect failures (`0` = unlimited, default: `0`)                                          |
| `DOCLING_URL`      | Base URL of the docling-serve instance (e.g. `http://localhost:5001`)                                                 |
| `DOCLING_API_KEY`  | API key for the docling-serve instance (never persisted to `config.json`)                                             |
| `DOCLING_STATUS_POLL_INTERVAL_SEC` | How often the docling-serve instance status is polled, in seconds (default: `30`)                          |
| `DOCLING_TIMEOUT_SEC`  | Timeout for the docling chunking request per file, in seconds (default: `300`)                              |
| `DOCLING_MAX_TOKENS`   | Max. tokens per chunk (default: `512`, `0` = docling auto)                                                  |
| `DOCLING_USE_MARKDOWN_TABLES` | Embed tables as Markdown in chunks (`true`/`false`, default: `true`)                                   |
| `DOCLING_USE_MARKDOWN_IMAGES` | Embed image references in chunks (`true`/`false`, default: `false`)                                    |
| `DOCLING_OCR`          | Run OCR for bitmap content (`true`/`false`, default: `true`)                                               |
| `DOCLING_EXTRACT_IMAGES` | Extract images from documents (`true`/`false`, default: `true`; see [Image Extraction](#image-extraction)) |
| `DOCLING_IMAGES_SCALE`   | Scale factor for extracted images (default: `1.0`)                                                  |
| `DOCLING_MIN_IMAGE_WIDTH` | Min. image width in px — smaller images are discarded (default: `100`)                                   |
| `DOCLING_MIN_IMAGE_HEIGHT` | Min. image height in px — smaller images are discarded (default: `100`)                                  |
| `DOCLING_MAX_IMAGES_PER_FILE` | Max. images kept per file (`0` = no cap, default: `50`)                                             |
| `EMBEDDINGS_API`   | Embedding backend: `ollama` (default) posts to `{URL}/api/embed`, `openai` posts to `{URL}/embeddings`               |
| `EMBEDDINGS_URL`   | Base URL of the embedding LLM host (e.g. `http://localhost:11434` for Ollama or `http://localhost:8080/v1` for llama.cpp) |
| `EMBEDDINGS_HOST`  | Optional `Host` header sent with embedding requests (useful behind a reverse proxy)                                   |
| `EMBEDDINGS_MODEL` | Embedding model name (default: `nomic-embed-text`)                                                                    |
| `CHAT_API`         | Chat backend: `ollama` (default) posts to `{URL}/api/chat`, `openai` posts to `{URL}/chat/completions`               |
| `CHAT_URL`         | Base URL of the chat LLM host                                                                                         |
| `CHAT_MODEL`       | Chat model name                                                                                                       |
| `CHAT_KEY`         | Bearer token sent as `Authorization: Bearer <key>` with chat requests (e.g. Unsloth). Persisted to `config.json`, masked in the UI |
| `LLM_SYSTEM_PROMPT`| System prompt used by the chat LLM when generating RAG answers                                                        |
| `VISION_API`       | Vision backend: `ollama` (default) posts to `{URL}/api/chat`, `openai` posts to `{URL}/chat/completions`             |
| `VISION_URL`       | Base URL of the vision LLM host (same endpoint as chat)                                                               |
| `VISION_MODEL`     | Vision model name                                                                                                     |
| `VISION_KEY`       | Bearer token sent as `Authorization: Bearer <key>` with vision requests (e.g. Unsloth). Persisted to `config.json`, masked in the UI |
| `CHAT_STATUS_POLL_INTERVAL_SEC` | How often the chat endpoint is polled for status, in seconds (default: `30`; shown live on the dashboard) |
| `VISION_STATUS_POLL_INTERVAL_SEC` | How often the vision endpoint is polled for status, in seconds (default: `30`; shown live on the dashboard) |
| `VISION_ANALYZE_IMAGES`      | Enable LLM image analysis of extracted images (`true`/`false`, default: `false`; see [Image Analysis](#image-analysis-llm)) |
| `VISION_ANALYSIS_CONCURRENCY` | Parallel image analyses (integer 1–16, default: `1`)                                                    |
| `VISION_ANALYSIS_POLL_INTERVAL_SEC` | Image queue sweep interval, in seconds (default: `10`)                                            |
| `VISION_ANALYSIS_MAX_RETRIES` | Retries per image before the row is marked `error` (default: `3`)                                       |
| `VISION_ANALYSIS_RETRY_DELAY_SEC` | Backoff between retries, in seconds (default: `10`)                                                 |
| `VISION_ANALYSIS_TIMEOUT_SEC` | Timeout per vision request, in seconds (default: `120`)                                                 |
| `VISION_ANALYSIS_MAX_TOKENS`  | Max. tokens per vision response (default: `1024`)                                                       |
| `VISION_ANALYSIS_TEMPERATURE` | Sampling temperature for the analysis (0–2, default: `0`)                                                |
| `VISION_ANALYSIS_INCLUDE_CONTEXT` | Include file/page/caption context in the analysis prompt (`true`/`false`, default: `true`)          |
| `VISION_ANALYSIS_MULTIPLE_TABLES` | Ask for multiple tables per image (`true`/`false`, default: `false`)                                |
| `VISION_ANALYSIS_INDEX_TARGETS` | What gets indexed in Qdrant: `description`, `table` or `both` (default: `both`)                       |
| `VISION_ANALYSIS_MAX_IMAGE_BYTES` | Skip images larger than this size, in MB (default: `20`)                                              |
| `VISION_ANALYSIS_PROMPT`      | Custom analysis prompt (default: built-in prompt with `{path}`/`{page}`/`{caption}` placeholders)      |
| `VISION_RESOLVE_IMAGE_LINKS`  | Resolve image↔text links at retrieval time (`true`/`false`, default: `true`)                           |
| `VISION_MAX_IMAGES_PER_RESULT` | Images embedded per search result (default: `3`)                                                       |
| `VISION_LINK_FALLBACK_PAGES`  | Page neighborhood used for the link fallback (default: `1`)                                             |
| `SEARCH_RERANK_ENABLED` | Heuristic reranking of retrieved chunks (`true`/`false`, default: `true`; see [Search](#search-rerank--citations)) |
| `SEARCH_RERANK_BOOST`   | Score boost per keyword hit in headings/captions (default: `0.05`)                                          |
| `SEARCH_CITATION_ENABLED` | Append a source list to RAG answers (`true`/`false`, default: `true`)                                     |
| `MCP_ENABLED`      | Enable the MCP server (`true` by default)                                                                             |
| `MCP_PATH`         | MCP endpoint path (default: `/mcp`)                                                                                   |
| `MCP_ALLOWED_HOSTS`| Comma-separated list of allowed hostnames for DNS rebinding protection (e.g. `localhost,127.0.0.1,[::1]`)             |
| `CONFIG_PATH`      | Path to `config.json` (default: `server/config.json`)                                                                 |
| `DB_HOST`          | MariaDB host (default: `127.0.0.1`; `mariadb` inside Compose)                                                         |
| `DB_PORT`          | MariaDB port (default: `3306`)                                                                                        |
| `DB_USER`          | MariaDB user (default: `rag`, not root)                                                                               |
| `DB_PASSWORD`      | MariaDB password (required; never persisted to `config.json`)                                                         |
| `DB_NAME`          | MariaDB database name (default: `ragqdrant`)                                                                          |
| `DB_POOL_SIZE`     | Connection pool size (default: `5`)                                                                                   |
| `DB_CONNECT_TIMEOUT_MS` | Connection timeout in milliseconds (default: `5000`)                                                        |
| `DB_RETRY_DELAY_SEC` | Wait time between DB reconnect attempts, in seconds (default: `10`)                                                 |
| `DB_MAX_RETRIES`   | Max. consecutive DB reconnect failures (`0` = unlimited, default: `0`)                                               |
| `DB_ROOT_PASSWORD` | MariaDB root password (required for the `mariadb` Compose service)                                                    |

The older `LLM_URL`, `LLM_API` and `MODEL_NAME` variables are still supported as
fallbacks for `EMBEDDINGS_URL`, `EMBEDDINGS_API` and `EMBEDDINGS_MODEL`.

### Chat/Vision bearer keys

`CHAT_KEY` / `VISION_KEY` (or the `chat.key` / `vision.key` fields in the Settings UI)
are sent as `Authorization: Bearer <key>` with every chat/vision request — required for
authenticated endpoints such as Unsloth (`sk-unsloth-...`). They are persisted to
`config.json` (which is gitignored), reported masked (`••••••`) in the API and the UI,
and locked by the environment variable when set. Leaving the key field empty on save
means "unchanged".

Both chat and vision are shown live on the Dashboard (Models card, Settings UI:
**Settings → Chat** / **Settings → Vision**): the service polls the backend's models
endpoint (`{base}/models` for `openai`, `{base}/api/tags` for `ollama` — same Bearer
key as the requests) every `CHAT_STATUS_POLL_INTERVAL_SEC` / `VISION_STATUS_POLL_INTERVAL_SEC`
seconds and reports reachability, whether the configured model is listed and the last
check time. Config changes restart the polling immediately (no restart required).

Default values are applied in memory when `config.json` is absent. The file is
not written automatically; call `Config.saveDefaults()` (or run
`node index.js --init-config`) to write a sample `config.json` to the `CONFIG_PATH` location.

## File Management

The service watches a storage folder (a Docker shared volume) for file changes and
processes them through a background queue. Every `create`, `modify` and `delete`
event enqueues a job. The default processor (`STORAGE_PROCESSOR=docling`) runs the
real pipeline: docling chunking → embeddings → Qdrant indexing (see
[Docling Processing](#docling-processing)). The `dummy` processor only simulates
processing (test mode). The folder structure is mirrored in **MariaDB** (table
`files`, database `ragqdrant`) with per-file metadata — deleted files are kept as
tombstones (`status='deleted'` + `deleted_at`), never removed. MariaDB is the
**only** store backend (no JSON fallback, no driver switch); see
[Database](#database-mariadb).

- Drop files into the `storage/` folder (mounted at `/app/storage` in the
  container) to enqueue them. Files already present are picked up on startup via
  an initial scan.
- The queue is **persistent**: jobs live in MariaDB (table `file_queue`) and
  survive restarts — pending jobs are picked up again where they left off.
- The queue is live in the web UI under `/files` (WebSocket updates, like the
  Dashboard and Logs pages): stats, the queue table with per-job progress logs,
  and the mirrored file list.
- You can pause/resume the queue, abort pending jobs, remove individual pending
  jobs, retry all errored jobs, and requeue a single file (force re-processing)
  from the UI.
- Failed jobs are retried automatically up to `STORAGE_MAX_RETRIES` times,
  waiting `STORAGE_RETRY_DELAY_SEC` seconds between attempts.
- The file list is served **server-side paginated and sorted** from MariaDB
  (`GET /api/files/list`, see [Endpoints](#endpoints)) — the WebSocket snapshot
  is slim (stats + queue, no full file array) and the UI applies filters
  (keyword, size, duration, status, last event) plus sorting and page size
  (configurable under **Settings → UI**).

| Variable                  | Description                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------- |
| `STORAGE_ENABLED`         | Enable the file watcher + queue (`true`/`false`, default: `true`)                               |
| `STORAGE_PROCESSOR`       | File processor: `docling` (default, real pipeline) or `dummy` (simulate only)                  |
| `STORAGE_ROOT`            | Root folder watched by the file watcher (default: `./storage`, `/app/storage` in Docker)       |
| `STORAGE_CONCURRENCY`     | Number of jobs processed in parallel (default: `1` = sequential)                                |
| `STORAGE_DUMMY_DELAY_SEC` | Dummy processing delay per file and event, in seconds (default: `2`)                            |
| `STORAGE_RETRY_DELAY_SEC` | Wait time before a failed job is retried, in seconds (default: `5`)                             |
| `STORAGE_MAX_RETRIES`     | Max retries per job (default: `3`, `0` disables retries)                                        |
| `STORAGE_MAX_FILE_SIZE_MB`| Max. file size in MB — larger files are skipped (default: `1024`)                               |
| `STORAGE_IGNORE`          | Glob patterns to ignore (default: `**/.git/**`, `**/node_modules/**`)                           |
| `STORAGE_WHITELIST`       | Glob patterns to include; empty = all files (e.g. `**/*.md`)                                    |

## Docling Processing

The default file processor (`STORAGE_PROCESSOR=docling`) runs the real processing
pipeline for every `create`/`modify` event:

1. **Chunking** — the file is sent to docling-serve
   (`POST /v1/chunk/hybrid/file`, multipart, `X-Api-Key` auth) and split into
   contextualized chunks.
2. **Orphan cleanup** — all previously indexed chunks of the file are removed from
   Qdrant first, so modified files never leave stale chunks behind.
3. **Embeddings + indexing** — each chunk is embedded with the configured embedding
   model and upserted into the Qdrant collection (`QDRANT_COLLECTION`). Point IDs
   are deterministic per file + chunk text, so re-indexing is idempotent.
4. **Image extraction** (optional, `DOCLING_EXTRACT_IMAGES`) — images are pulled
   from the converted document, filtered by size, and stored on disk + in MariaDB
   (see [Image Extraction](#image-extraction)).
5. **Bookkeeping** — the file entry in MariaDB is updated with `status='done'` and
   the resulting `chunkCount` and `imageCount`.

`delete` events remove the file's chunks from Qdrant and keep a tombstone in
MariaDB. Files larger than `STORAGE_MAX_FILE_SIZE_MB` (default `1024`) are skipped,
and docling 4xx errors (except 408/429) fail the job without retry.

If `DOCLING_URL` is empty (or embeddings/Qdrant are missing), the service falls
back to the `dummy` processor and logs a prominent error — the queue keeps running
and no jobs fail.

### Running docling-serve

The `compose-docling.yml` overlay starts a `docling-serve` container on port `5001`
with a healthcheck and a persistent cache volume:

```bash
docker compose -f compose.yml -f compose-db.yml -f compose-docling.yml up --build
```

For GPU acceleration, use `compose-docling-cuda.yml` (single GPU) or
`compose-docling-cuda-worker.yml` (API + Redis + one worker per GPU) instead —
see [Installation](#installation-and-start-with-docker).

Then set `DOCLING_URL=http://localhost:5001` in `.env` or the Settings UI
(**Settings → Docling**). The dashboard shows the live docling-serve status
(health, readiness, capabilities, version, memory).

## Image Extraction

When `DOCLING_EXTRACT_IMAGES` is enabled (default), the docling chunking request
also returns the converted document with embedded images. The processor then:

1. Extracts the images (PNG/JPEG) and discards anything smaller than
   `DOCLING_MIN_IMAGE_WIDTH` × `DOCLING_MIN_IMAGE_HEIGHT` px (icons, noise).
2. Caps the number of images per file at `DOCLING_MAX_IMAGES_PER_FILE`.
3. Stores the binaries on disk under `data/images/<fileHash>/<image_name>`
   (`fileHash` = SHA-256 of the file path) and the metadata (hash, page, caption,
   size, dimensions) in MariaDB (table `file_images`).

Images are addressed **by hash only** (SHA-256 of `file_path` + image name) —
never by path. They are available through:

- **MCP** — `list_images(source)` lists a file's images, `get_image(hash)`
  returns one as an image resource (visible to vision models).
- **REST** — `GET /api/files/images?path=…` and
  `GET /api/files/images/data?hash=…` (binary download).
- **Web UI** — the Files page shows the image count per file.

Deleting a file removes its images from disk and database.

### Image Analysis (LLM)

When `vision.analyzeImages` is enabled (default: `false`; Settings UI:
**Settings → Vision**), every extracted image is analyzed asynchronously by the
vision LLM in a dedicated queue stage — the analysis never blocks docling
processing:

1. After a file is processed, its images are enqueued in the analysis queue
   (table `image_analyses`; state-based: `pending` → `processing` →
   `done`/`error`/`skipped`).
2. The vision model receives the image plus file/page/caption context and must
   answer with strict JSON: a `description` and, optionally, a structured
   `table` (`title`/`headers`/`rows`). Invalid JSON is retried once, then falls
   back to the raw response text.
3. Results are dual-stored: the description (and the rendered table markdown,
   per `analysisIndexTargets`) becomes a Qdrant chunk (`kind: image_description`
   / `image_table`, addressed by `image_hash`); the structured table is
   persisted in MariaDB (`table_json`) and rendered in the UI.
4. Text chunks that reference an image carry `referenced_image_ids` in their
   Qdrant payload; image chunks carry the resolved `linked_text_ids` (direct
   references first, falling back to the page neighborhood).

Queue behavior: dispatch with `analysisConcurrency` workers, retry with backoff
(`analysisMaxRetries` × `analysisRetryDelaySec`), and a periodic sweep that also
re-indexes `done` rows whose Qdrant points are missing. Images are marked
`skipped` (no retry, no sweep interference) when no vision endpoint is
configured. Pause/resume/retry-errored are available via the REST API and the
Images page.

The **Images page** (`/images`, nav: "Bilder") shows live queue stats, the
analysis queue and a filterable/sortable list of all analyses — expand a row for
the description and the rendered table. Re-analysis is triggered per image or
per file. Live updates arrive over the `/images` WebSocket endpoint.

Deleting a file removes its analyses (FK cascade) and their Qdrant points.

## Search (Rerank + Citations)

On top of the vector search, the RAG pipeline applies two optional, config-driven
steps (Settings UI: **Settings → Search**, runtime — no restart required):

- **Heuristic reranking** (`SEARCH_RERANK_ENABLED`, default `true`) — chunks whose
  headings or image captions contain query keywords get a score boost of
  `SEARCH_RERANK_BOOST` (default `0.05`) per hit and are re-sorted before the LLM
  sees them. No extra model call.
- **Citations** (`SEARCH_CITATION_ENABLED`, default `true`) — the answer is
  appended with a `Quellen:` list built from the chunk metadata
  (`path · S. <page> · <heading>`). In the streaming endpoint this arrives as a
  separate `citations` SSE event.

The `search` MCP tool and `POST /search` also accept optional chunk-metadata
filters: `source` (file path), `heading`, and `page`.

## Database (MariaDB)

MariaDB is the **required** store backend for the file metadata (table `files`),
the persistent processing queue (table `file_queue`), the extracted image
metadata (table `file_images`) and the LLM image analysis queue (table
`image_analyses`, see [Image Analysis](#image-analysis-llm)).
There is **no JSON fallback** and **no driver switch** — if the database is not
reachable, the file service stays in its reconnect loop (backoff `DB_RETRY_DELAY_SEC`,
max `DB_MAX_RETRIES`; `0` = unlimited) and the snapshot reports
`store.connected = false`. The rest of the service (Dashboard, Logs, MCP) keeps
running.

### Starting the database

The MariaDB service is defined in `compose-db.yml` and is merged into the app
service by name. Always start with the overlay:

```bash
# production
docker compose -f compose.yml -f compose-db.yml up

# development (hot reload)
docker compose -f compose-dev.yml -f compose-db.yml up
```

The database is **not** exposed to the host (internal Compose network only).
Credentials come from the `.env` file (`DB_USER`, `DB_PASSWORD`, `DB_ROOT_PASSWORD`).

### Schema & migrations

The schema is created and kept up to date by a built-in migration runner
(`server/src/db/migrate.js`) that runs on every app start (idempotent). Migrations
live in `server/src/db/migrations/` (e.g. `001_init.sql`) and are tracked in the
`schema_migrations` table. No external migration tool is required.

### Importing an existing `files.json`

If you have a legacy `files.json` (from the old JSON store), you can import it
into MariaDB with the one-shot CLI (idempotent, latest-wins, batched upserts):

```bash
# from the server/ directory (or inside the container)
node src/db/import.js --from /path/to/files.json
```

The source file is kept as a backup (nothing is deleted). After the import, restart
the service — MariaDB is now the only store.

### Settings UI

The database connection is configurable in the web UI under **Settings → Database**
(`db` group): host, port, user, password, database, pool size, connect timeout,
reconnect interval and max retries. The password field is masked (`••••••`) in the
API response and is never persisted to `config.json` — the real value always comes
from the `DB_PASSWORD` environment variable. Leaving the password field empty on
save means "unchanged".

## MCP (Model Context Protocol)

- The service exposes an MCP server at `/mcp` (configurable via `MCP_PATH`).
- Connect any MCP-compatible client (Claude Code, Cursor, etc.) to
  ```bash
  http://<host>:<port>/mcp
  ```
- The server identifies as `rag-qdrant-mcp v1.0.0` and advertises `tools` and `prompts` capabilities.

### Server instructions

The server sends an `instructions` block to every MCP client in the `initialize`
response (and, context-dependently, in the `server/discover` response) describing
how the server should be used. It is configurable under **Settings → MCP → Instructions**
and is stored in `config.json` as `mcp.instructions` (sent to every client — it is
not a secret, so it is shown in the UI in cleartext). The value is sent as-is
(trimmed); an empty value omits the field entirely, so clients receive no
`instructions` at all.

The default is a helpful, tool-name-free Markdown text (see `DEFAULT_INSTRUCTIONS`
in `server/src/Config.js`). It can be overridden with the `MCP_INSTRUCTIONS`
environment variable — env wins over the file and the UI field becomes read-only.
Note: multi-line instructions via env only work with a real newline env var
(e.g. `docker run -e ...` or CI); they are not reliable in `.env` files. Prefer the
UI editor.

### Tools

| Tool              | Description                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| `ask`             | Answers a question using RAG (vector search in Qdrant + chat LLM). Takes a `question` string argument.   |
| `search`          | Searches the indexed documents with vector search in Qdrant. Returns raw chunks with scores and metadata. Takes a `question` string argument plus optional filters `source` (file path), `heading`, `page`. |
| `get_collections` | Lists all Qdrant collections with name, point count and vector distance. No arguments.                  |
| `list_images`     | Lists the images extracted from a file (hash, page, caption, size). Takes a `source` (file path) argument. |
| `get_image`       | Returns one extracted image as an image resource (visible to vision models). Takes a `hash` argument (from `list_images`). |
| `get_image_analysis` | Returns the LLM image analysis for an image: description, structured table (if any) and linked text chunks. Takes a `hash` argument (from `list_images`). |

### Prompts

The server also advertises `prompts` — user-controlled, pre-built instruction templates
(not model-invoked). They are configurable under **Settings → MCP → Prompts** and are
stored in `config.json` as `mcp.prompts`: each prompt can be enabled/disabled per-client
and given a custom description (defaults to the catalog text).

| Prompt       | Description                                                              |
| ------------ | ------------------------------------------------------------------------ |
| `hallo_welt` | Test prompt that returns a fixed `Hallo Welt!` message. No arguments.     |

Prompts are user-controlled: they are not called by the model but selected by the user.

### Example usage


```bash
# Initialize MCP session (stateless HTTP)
curl -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test-client","version":"1.0"}}}'

# List available tools
curl -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

# Call the ask tool (RAG with LLM)
curl -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ask","arguments":{"question":"How do I configure the service?"}}}'

# Call the search tool (raw Qdrant chunks)
curl -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search","arguments":{"question":"How do I configure the service?"}}}'

# List available prompts
curl -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":5,"method":"prompts/list","params":{}}'

# Get the hallo_welt prompt
curl -X POST http://localhost:3000/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":6,"method":"prompts/get","params":{"name":"hallo_welt","arguments":{}}}'
```

Each request is stateless — no session management required.

### Architecture

Built with the MCP TypeScript SDK v2 using a stateless per-request factory pattern:
- `createMcpHandler()` creates a handler from a factory function
- `toNodeHandler()` adapts the handler for Express
- Each request gets a fresh `McpServer` instance via `McpService.createServer()`
- No shared transport state — scales horizontally without session management

## Development

### Local start

```bash
cd server
npm install

# run
SERVER_PORT=3000 \
QDRANT_URL=http://localhost:6333 \
QDRANT_PORT=6333 \
QDRANT_COLLECTION=research \
SEARCH_TOP_K=10 \
EMBEDDINGS_API=ollama \
EMBEDDINGS_URL=http://localhost:11434 \
EMBEDDINGS_MODEL=nomic-embed-text \
CHAT_API=ollama \
CHAT_URL=http://localhost:11434 \
CHAT_MODEL=loaded \
node index.js
```

### Frontend

- The service ships a Vite + React (19) web UI in `frontend/` with a full settings
  panel (Server, Files, Database, Qdrant, Docling, Embeddings, Chat, Vision, MCP,
  Search, UI) and an About page.
- The Files page shows the live queue with per-job progress logs, and a
  filterable, sortable, paginated file list (server-side) with per-file image
  counts.
- The Express server serves the UI transparently: in development it runs the Vite
  dev server as middleware (hot reload), in production it serves the built files
  from `frontend/dist` with a SPA fallback (`server/src/Router/FrontendRouter.js`).

#### Screenshots

| Page                      | Light                                                                                       | Dark                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Dashboard                 | ![Dashboard (light)](.docs/screenshots/dashboard-light.png)                                 | ![Dashboard (dark)](.docs/screenshots/dashboard-dark.png)                                 |
| Files                     | ![Files (light)](.docs/screenshots/files-light.png)                                         | ![Files (dark)](.docs/screenshots/files-dark.png)                                         |
| Images — Search           | ![Images search (light)](.docs/screenshots/images-search-light.png)                         | ![Images search (dark)](.docs/screenshots/images-search-dark.png)                         |
| Images — Tables only      | ![Images tables only (light)](.docs/screenshots/images-search-tables-light.png)             | ![Images tables only (dark)](.docs/screenshots/images-search-tables-dark.png)             |
| Images — Hover            | ![Images hover (light)](.docs/screenshots/images-hover-light.png)                           | ![Images hover (dark)](.docs/screenshots/images-hover-dark.png)                           |
| Images — Lightbox         | ![Images lightbox (light)](.docs/screenshots/images-lightbox-light.png)                     | ![Images lightbox (dark)](.docs/screenshots/images-lightbox-dark.png)                     |
| Images — Lightbox — Table | ![Images lightbox table (light)](.docs/screenshots/images-lightbox-table-light.png)         | ![Images lightbox table (dark)](.docs/screenshots/images-lightbox-table-dark.png)         |
| Logs                      | ![Logs (light)](.docs/screenshots/logs-light.png)                                           | ![Logs (dark)](.docs/screenshots/logs-dark.png)                                           |
| Settings — Server         | ![Settings Server (light)](.docs/screenshots/settings-server-light.png)                     | ![Settings Server (dark)](.docs/screenshots/settings-server-dark.png)                     |
| Settings — Files          | ![Settings Files (light)](.docs/screenshots/settings-storage-light.png)                     | ![Settings Files (dark)](.docs/screenshots/settings-storage-dark.png)                     |
| Settings — Database       | ![Settings Database (light)](.docs/screenshots/settings-database-light.png)                 | ![Settings Database (dark)](.docs/screenshots/settings-database-dark.png)                 |
| Settings — Qdrant         | ![Settings Qdrant (light)](.docs/screenshots/settings-qdrant-light.png)                     | ![Settings Qdrant (dark)](.docs/screenshots/settings-qdrant-dark.png)                     |
| Settings — Docling        | ![Settings Docling (light)](.docs/screenshots/settings-docling-light.png)                   | ![Settings Docling (dark)](.docs/screenshots/settings-docling-dark.png)                   |
| Settings — Embeddings     | ![Settings Embeddings (light)](.docs/screenshots/settings-embeddings-light.png)             | ![Settings Embeddings (dark)](.docs/screenshots/settings-embeddings-dark.png)             |
| Settings — Chat           | ![Settings Chat (light)](.docs/screenshots/settings-chat-light.png)                         | ![Settings Chat (dark)](.docs/screenshots/settings-chat-dark.png)                         |
| Settings — Vision         | ![Settings Chat (light)](.docs/screenshots/settings-vision-light.png)                       | ![Settings Vision (dark)](.docs/screenshots/settings-vision-dark.png)                     |
| Settings — MCP            | ![Settings MCP (light)](.docs/screenshots/settings-mcp-light.png)                           | ![Settings MCP (dark)](.docs/screenshots/settings-mcp-dark.png)                           |
| — Instructions            | ![Settings MCP Instructions (light)](.docs/screenshots/settings-mcp-instructions-light.png) | ![Settings MCP Instructions (dark)](.docs/screenshots/settings-mcp-instructions-dark.png) |
| — Tools                   | ![Settings MCP Tools (light)](.docs/screenshots/settings-mcp-tools-light.png)               | ![Settings MCP Tools (dark)](.docs/screenshots/settings-mcp-tools-dark.png)               |
| — Prompts                 | ![Settings MCP Prompts (light)](.docs/screenshots/settings-mcp-prompts-light.png)           | ![Settings MCP Prompts (dark)](.docs/screenshots/settings-mcp-prompts-dark.png)           |
| Settings — Search         | ![Settings Search (light)](.docs/screenshots/settings-search-light.png)                     | ![Settings Search (dark)](.docs/screenshots/settings-search-dark.png)                     |
| Settings — UI             | ![Settings UI (light)](.docs/screenshots/settings-ui-light.png)                             | ![Settings UI (dark)](.docs/screenshots/settings-ui-dark.png)                             |
| About                     | ![About (light)](.docs/screenshots/about-light.png)                                         | ![About (dark)](.docs/screenshots/about-dark.png)                                         |

#### Develop

```bash
cd frontend
npm install
npm run dev
```

In development the Vite dev server is embedded in the Express app, so no separate
proxy is needed. The UI talks to the backend same-origin by default.

#### Build

```bash
cd frontend
npm run build
```

The production build is created automatically by the Dockerfile before the server
starts (see `compose.yml`).

## Endpoints

### `GET /`

The Web UI.

### `POST /search`

Accepts a JSON body with a `question` field and returns `{ "answer": "..." }` based
on the indexed documents. Returns `404` if no answer could be generated.

### `POST /search/stream`

Streams the RAG answer as Server-Sent Events. Accepts a JSON body with a `question`
field. Yields events of type `status` (embedding/search/thinking phases), `thinking`
(reasoning tokens), `answer` (content tokens), `citations` (source list, when
enabled), `empty` (no results), `done` (completion), and `error`. Useful for
displaying progressive answers in the frontend.

### `GET /health`

Returns the service status: `{ "status": "ok" }`.

### `GET /api/settings`

Returns the current settings object (Server, Qdrant, Embeddings, Chat, Vision,
MCP, Storage, Database, Docling, Search) plus the `envLocked` map describing
which fields are pinned by environment variables.

### `PUT /api/settings`

Applies a partial settings patch. Returns `{ applied, restartRequired }`. Env-locked
fields are ignored (the environment variable always wins).

### Files API

| Endpoint | Description |
| -------- | ----------- |
| `GET /api/files` | Slim snapshot: stats, queue, store status (no full file list). |
| `GET /api/files/list` | Server-side paginated + sorted file list. Query params: `page` (≥1), `pageSize` (`10`/`20`/`50`/`100`/`0`=all), `sort` (`path`/`size`/`duration`/`mtime`/`finishedAt`/`status`/`lastEvent`), `dir` (`asc`/`desc`), plus optional filters `q` (keyword), `sizeMin`/`sizeMax` (bytes), `durationMin`/`durationMax` (ms), `status` (comma-separated), `lastEvent`. |
| `GET /api/files/detail?path=…` | Full detail for one file. |
| `GET /api/files/images?path=…` | Images extracted from a file (see [Image Extraction](#image-extraction)). |
| `GET /api/files/images/data?hash=…` | Binary download of one image. |
| `POST /api/files/queue/pause` | Pause the queue (active jobs finish). |
| `POST /api/files/queue/resume` | Resume the queue. |
| `POST /api/files/queue/abort` | Abort all pending jobs. |
| `POST /api/files/queue/retry-errored` | Reset all errored jobs to pending. |
| `POST /api/files/requeue` | Requeue one file for (re-)processing. Body: `{ "path": "…" }`. |
| `DELETE /api/files/queue/:jobId` | Remove one pending job. |

The `/files` WebSocket endpoint pushes `snapshot` (on connect), `update` (slim
snapshot on change), `file` (single-file upsert), `file:removed`, and `progress`
(per-job progress line) events.

### Images API

| Endpoint | Description |
| -------- | ----------- |
| `GET /api/images/list` | Server-side paginated + sorted image analysis list. Query params: `page` (≥1), `pageSize` (`10`/`20`/`50`/`100`/`0`=all), `sort` (`updatedAt`/`status`/`path`/`page`/`imageName`), `dir` (`asc`/`desc`), plus optional filters `q` (keyword), `status` (comma-separated), `isTable` (`true`/`false`). |
| `GET /api/images/detail?hash=…` | Full analysis row for one image (description, table JSON, linked text IDs, status, error). |
| `POST /api/images/reanalyze` | Reset analyses to pending. Body: `{ "hash": "…" }` (single image) or `{ "path": "…" }` (all images of a file). |
| `POST /api/images/queue/pause` | Pause the image analysis queue (running analyses finish). |
| `POST /api/images/queue/resume` | Resume the image analysis queue. |
| `POST /api/images/queue/retry-errored` | Reset all errored analyses to pending. |

The `/images` WebSocket endpoint pushes `snapshot` (on connect), `update` (slim
snapshot on change), `analysis` (single-row upsert on status change) and
`analysis:removed` (row deleted, e.g. by file deletion) events.

