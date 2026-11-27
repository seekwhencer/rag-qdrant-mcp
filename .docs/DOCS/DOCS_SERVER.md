# Server-Analyse — rag-qdrant-mcp

> Quelle: `server/` (nur Analyse, keine Änderungen). Stand: 2026-11-26.

## 1. Überblick & Ziel

Node.js (ESM) RAG-Backend: indexiert Dateien aus einem Storage-Root via Docling (Chunking) → Embeddings (Ollama/OpenAI-kompatibel) → Qdrant (Vektorsuche), beantwortet Fragen per Chat-LLM (RAG) und exponiert den Service als REST-API, SSE-Stream und MCP-Endpunkt (Model Context Protocol). WebSockets liefern Live-Updates für Log-Monitor, Dashboard und Datei-Verwaltung. MariaDB (mysql2/promise) ist der zentrale Store (`files`, `file_queue`, `file_images`).

**Tech-Stack:** Node 22, Express 5, mysql2, @qdrant/js-client-rest, @modelcontextprotocol/{node,server}, chokidar (File-Watching), ws (WebSockets), axios, zod v4, Vite (dev frontend middleware), vitest (Tests, testcontainers).

## 2. Projektstruktur (server/)

```
server/
  index.js                  # Entry: App-Klasse → Server.start()
  config.json               # Persistierte Config (Secrets maskiert/leer)
  Dockerfile                # node:22-alpine, baut frontend,CMD node index.js
  package.json              # type: module, scripts: start/dev/test
  src/
    App-Bootstrap           (index.js)
    Server.js               # Express + HTTP + Shutdown-Handler
    Config.js               # Config-Manager (EventEmitter)
    Database.js             # Zentrale MariaDB-Pool-Instanz
    Logger.js / LogService.js
    Server.js / Router/     # Routen: index, Frontend, Search, Health, Settings, Mcp, Files
    WebSocket/              # LogsWebSocket, DashboardWebSocket, FilesWebSocket
    Models/                 # FileStore, FileQueueStore, ImageStore
    Services/               # Qdrant, Embeddings, Chat, Search, Vision, Llm,
                           # Docling, Mcp, McpSessions, Dashboard, FileService
    Services/File/          # FileQueue, FileWatcher, FileProcessor(+Dummy), DoclingProcessor
    db/                     # migrate.js, import.js, migrations/*.sql (8 Files)
    Utils/                  # url, path, hash, glob, listeners, logger, stream, throttle, async
  test/                     # 19 vitest-Testdateien (u. a. qdrant, docling, fileWatcher, fileStore, config …)
  data/files.json           # Legacy-JSON-Store (wird per import.js in die DB migriert)
```

## 3. Start & Lifecycle

### index.js (App-Klasse)
- Instanziiert `Config`, `Logger`, `Database` (Pool-Eigentümer, durchgereicht), `QdrantService`, `VisionService`, `EmbeddingsService`, `ChatService`, `SearchService`, `DoclingService` und `Server`.
- Registriert `config.on('change')`: bei Änderungen an `qdrant`, `vision`, `searchTopK`, `chat`, `search` werden Runtime-Services sofort aktualisiert (`search.updateConfig`, `qdrant.updateConfig`, …).
- `--init-config`-Flag: schreibt Default-`config.json` (`new Config().saveDefaults()`) und endet mit Exit 0.
- Ansonsten `new App().run()` → `server.start()`.

### Server.js
- Erzeugt Express-App, HTTP-Server, `ImageStore`, `LogService` (Logger-Sink → Live-Log-Broadcast).
- Security-Headers auf jeder Response: `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`; CSP (`default-src 'self'`) nur in `NODE_ENV=production`.
- `mcpService.init()` (nicht fatal bei Fehler, dann ohne MCP weiter).
- `Router.define()` → `app.use(router)` → 404-Handler → 500-Error-Handler.
- `httpServer.listen(config.serverPort)`.
- Shutdown (SIGTERM/SIGINT): `mcpService.shutdown()`, WS-Clients & Upgraded-Sockets terminieren, `dashboardService.stop()`, `docling.stop()`, `qdrant.stop()`, `fileService.stop()`, `mcpSessions.stop()`, `logService.stop()`, `httpServer.close()` + `closeAllConnections()`.
- `unhandledRejection` → geloggt, kein Crash.

### Router/index.js — Definiert alle Routen + Services in der Reihenfolge
Health → Search → MCP → Settings → Logs-WS → Files (FileService + FilesWebSocket) → Dashboard (DashboardService + DashboardWebSocket) → Files-Router → Zentrales Upgrade-Routing (`/logs`, `/dashboard`, `/files`) → Frontend (Vite dev middleware oder statisch). Startet: Session-Sweep, Docling-Poll, Dashboard-Refresh, FileService (Watcher + Initial-Scan).

### Zentrales Upgrade-Routing
Einzelner `upgrade`-Listener auf dem geteilten HTTP-Server: `/logs` → LogsWebSocket (noServer-Modus), `/dashboard` → DashboardWebSocket, `/files` → FilesWebSocket. **Andere** Upgrades (Vite HMR mit `?token=…`) gehen an Vites eigenen Listener — bewusst nichts weiter tun. Upgraded Sockets werden in einem Set getrackt und beim Shutdown gedestroyt.

## 4. Config-System (`Config.js`)

`Config extends EventEmitter` — einzige Quelle für alle Settings.

- **Auflösungsreihenfolge:** Env > `config.json` > Default. Parameter-Gruppen: `qdrant`, `embeddings`, `chat`, `vision`, `mcp`, `storage`, `db`, `docling`, `search` + Root: `serverPort`, `verbose`, `searchTopK`, `dataDir`.
- **Env-gelockte Felder** (Env hat immer Vorrang, UI darf nicht ändern): `envLocked` (pro Gruppe: Keys → Env-Variablenname). Root: `SERVER_PORT`, `VERBOSE`, `SEARCH_TOP_K`, `DATA_DIR`.
- **Secrets-Hygiene:** `db.password` und `docling.apiKey` werden **nie** in `config.json` persistiert (nur Env + UI-Maskierung `••••••`); `getSettings()` maskiert sie; `updateSettings()` behandelt leeren/maskierten Wert als „unverändert".
- **Validierung:** `validateSettings()` → Fehlerliste (z. B. Ports 1–65535, Ranges für concurrency 1–16, maxRetries 0–10, maxRetries qdrant/db 0–100 …). Bei Fehlern: Error mit `.status=400` und `.code='invalid_settings'`.
- **`updateSettings(patch)`:** Strip Env-gelockter Keys + `configPath` (immer read-only) → Deep-Merge → Validate → Runtime-State setzen → persistieren → `change`-Event feuern. Return: `{ applied: [runtimeKeys], restartRequired: [restartKeys] }`.
  - `runtimeKeys`: `verbose`, `searchTopK`, `dataDir`, alle Gruppen (wirken ohne Neustart).
  - `restartKeys`: `serverPort`.
- **`persist()`** schreibt `config.json` (Secrets leer). `getSettings()` maskiert Secrets und liefert `envLocked` für die UI.
- **`getSettings().configPath`** ist read-only Anzeige.

### config.json aktuell (nur Non-Secrets, Trim)
`serverPort`, `verbose`, `searchTopK`, `qdrant{ url,port,collection,retryDelaySec,maxRetries }`, `embeddings{...}`, `chat{ api,url,model,systemPrompt }`, `vision{ api,url,model }`, `mcp{ enabled,path,allowedHosts }`, `storage{ enabled,startOnServerStart,processor,root,concurrency,dummyDelaySec,retryDelaySec,maxRetries,maxFileSizeMb,ignore,whitelist }`, `db{ host,port,user,password(leer),database,poolSize,connectTimeoutMs,retryDelaySec,maxRetries }`, `docling{ url,apiKey(leer),statusPollIntervalSec,timeoutSec,maxTokens,useMarkdownTables,useMarkdownImages,ocr,extractImages,imagesScale,minImageWidth,minImageHeight,maxImagesPerFile }`, `search{ rerankEnabled,rerankBoost,citationEnabled }`.

## 5. HTTP REST-API

| Datei | Route(s) | Funktion |
|---|---|---|
| HealthRouter.js | `GET /health` | `{ status: 'ok' }` |
| SearchRouter.js | `POST /search` | RAG-Antwort (`{ answer }`); 400 ohne `question`, 404 wenn keine Antwort, 500 bei Fehler |
| SearchRouter.js | `POST /search/stream` | SSE (`text/event-stream`): Ereignisse `status`, `thinking`, `answer`, `empty`, `citations`, `done`, `error`; Abort bei Client-Close |
| SettingsRouter.js | `GET /api/settings` | Aktuelle Settings (maskiert) |
| SettingsRouter.js | `PUT /api/settings` | `updateSettings()` → `{ applied, restartRequired }`; Fehler: 400 `invalid_settings` / 500 |
| McpRouter.js | `ALL /mcp` (oder `config.mcp.path`) | MCP-Endpunkt via `createMcpHandler` + `toNodeHandler`; Host-Whitelist (`MCP_ALLOWED_HOSTS`) → 403 bei Nichtmatch; Client-Tracking (IP+UserAgent+clientInfo aus `_meta`/legacy `params.clientInfo`) |
| FilesRouter.js | `GET /api/files` | Snapshot (slim) |
| FilesRouter.js | `GET /api/files/list` | Paginierte/sortierte Liste (`page`, `pageSize` 10/20/50/100/0, `sort`, `dir`, Filter `q`, `sizeMin/Max`, `durationMin/Max`, `status` (Listen-Reihenfolge), `lastEvent` (`'null'` = IS NULL)) |
| FilesRouter.js | `GET /api/files/detail?path=` | Detail (Snapshot-Shape + `createdAt`); 404 `file_not_found` |
| FilesRouter.js | `GET /api/files/images?path=` | Bild-Liste einer Datei |
| FilesRouter.js | `GET /api/files/images/data?hash=` | Binär-Stream eines Bildes (Content-Type, Content-Length, Content-Disposition inline) |
| FilesRouter.js | `POST /api/files/queue/pause` `resume` `abort` `retry-errored` | Queue-Steuerung (Response = Snapshot; retry-errored → `{ count, snapshot }`) |
| FilesRouter.js | `POST /api/files/requeue` `{ path }` | Datei neu in Queue (Force); 400 fehlend, 409 `job_processing` |
| FilesRouter.js | `DELETE /api/files/queue/:jobId` | Pending-Job entfernen; 404 `job_not_found` |

**FrontendRouter.js:** `NODE_ENV=development` → Vite dev middleware (`middlewareMode`, `ws: { server: httpServer }`), SPA-Fallback für Deep-Links (`/*splat` → `index.html`, Asset-Pfade gehen an Vite). Sonst statisches `frontend/dist` + `/*splat` → `index.html`. Projektroot wird nach `frontend/index.html` aufwärts gesucht.

## 6. WebSockets (noServer, zentral geroutet)

| WS | Endpunkt | Protokoll (Server → Client, JSON) |
|---|---|---|
| LogsWebSocket.js | `/logs` | `{ type:'history', data:[line,…] }` einmalig, `{ type:'line', data: line }` pro neuer Zeile (`line = { ts, level, message, raw }`) |
| DashboardWebSocket.js | `/dashboard` | `{ type:'snapshot', data: status }` einmalig, `{ type:'update', data: status }` bei Änderung |
| FilesWebSocket.js | `/files` | `{ type:'snapshot', data: slim }` einmalig (frisch aus DB), `{ type:'update', data: slim }` (debounced), `{ type:'file', data: entry }` pro neu/geänderter Datei, `{ type:'file:removed', path }`, `{ type:'progress', jobId, line, ts }` |

**Dashboard-Snapshot** (`DashboardService`): `ts`, `server` (name, port, node, platform, uptimeSec, memory rss/heap, logLines/logErrors), `mcp` (enabled, path, allowedHosts, sessions, count), `qdrant` (url, port, collection, reachable, version, points, checkedAt, attempts, nextAttemptAt, retryDelaySec, maxRetries, gaveUp, error), `database` (host, port, database, reachable, error, lastAttemptAt), `files` (root, enabled, queue stats), `docling` (configured, url, reachable, ready, checkedAt, pollIntervalSec, endpoints), `embeddings`/`chat` (api, model, url/host), `vision` (**bewusst aus chat/vision kopiert** — siehe Doku des Dashboard-Service), `search` nicht enthalten (nur gemerged).

**Files-Snapshot** (`FileService`, slim): `ts`, `root`, `dataDir`, `enabled`, `concurrency`, `dummyDelaySec`, `paused`, `store.connected`, `stats` (pending/processing/done/error/cancelled/files/chunks/images), `queue` (pending+processing, neueste zuerst, via DB `file_queue`) — **kein** files[] (Liste via REST).

## 7. Services

### QdrantService
- Verbindungs-Lifecycle: Connect-Versuch sofort + nach jedem Config-Change, Retry-Loop (`retryDelaySec`, `maxRetries` 0 = unbegrenzt); Live-Status (`connected`, `version`, `attempts`, `consecutiveFailures`, `gaveUp`, …) → `status`-Event an Dashboard.
- `upsert(vector, meta)`: sha256Hex → `hashToUuid` (UUID für Qdrant-ID); erstellt Collection automatisch (`ensureCollection`, Größe + Cosine) falls fehlend.
- `search(vector, limit, filter)`: `query` mit payload; 404 → `[]`.
- `listCollections()`, `deleteBySource(source)` (filter `source`).
- Metadaten: `{ text, path (=source Alias), source, headings[], page_numbers[], chunk_index, captions[] }`.

### LlmService (Basis)
Normalisiert `api` (openai|ollama), `baseUrl` (via `normalizeUrl`, trailing slashes entfernt), `modelName`, `hostHeader`.

### EmbeddingsService (extend LlmService)
- `embed(text)`: **In-Memory-Cache** (sha256 des Texts). OpenAI: POST `/embeddings` (`{ model, input }`); Ollama: POST `/api/embed` (`{ model, input }`). Error → rethrow.

### ChatService (extend LlmService)
- `chat(messages, options)`: OpenAI `/chat/completions`, Ollama `/api/chat` (stream:false).
- `streamChunks()`: fetch mit `signal`; SSE (openai) via `readSSE`, NDJSON (ollama) via `readNDJSON` (Utils/stream.js).
- `streamChat()`: yield `{ phase:'thinking'|'answer', token }` (OpenAI: `reasoning_content`/`thinking`; Ollama: `thinking`/`message.content`).

### VisionService
- `describe(image, prompt, options)`: OpenAI `/chat/completions` mit `image_url` (Data-URL), Ollama `/api/chat` mit `images[]` (Base64, `toBase64` extrahiert Data-URL-Payload).
- `updateConfig()` zur Laufzeit.

### SearchService
- `searchAndAnswer(question)`: embed → qdrant.search (topK) → `rerank()` → Kontext bauen (`\n\n---\n\n`) → `chat.chat` (systemPrompt + Context) → optionale Quellen (`buildCitation`: `path · S. 12 · Kapitel 3`). Catch → log, returns undefined.
- `streamAndAnswer(question, { signal })`: Yield `status` (embedding/search/thinking) → `thinking`/`answer` → `citations` → `done`/`empty`.
- `searchAndReturnChunks(question, { source, heading, page })`: Filter via `buildFilter` (must-Klauseln auf `source`, `headings`, `page_numbers`), Rerank, Chunk-Shape `{ text, score, citation?, metadata }`.
- `rerank()`: keyword-Boost (exact heading +2, substring +1, Caption +1) × `rerankBoost` (Default 0.05); Stopwords/min 3 Zeichen via `extractKeywords`.
- `updateConfig({ topK, systemPrompt, rerank*, citationEnabled })`.

### DoclingService
- Pollt alle `STATUS_ENDPOINTS` (`/health`, `/ready`, `/v1/capabilities`, `/version`, `/v1/memory/stats`, `/v1/memory/counts`) alle `statusPollIntervalSec` (Default 30); `Authorization: Bearer <apiKey>` falls vorhanden. 5 s Timeout pro Endpunkt; `Promise.allSettled` (einzelne Fehler schlagen den Poll nicht).
- Gesamtstatus: `reachable` (health ok), `ready` (ready ok), `checkedAt`, `pollIntervalSec`, `endpoints{…}`, `configured`.
- `start()`: Config-Change-Listener (docling → restart) + Timer. `status`-Event → Dashboard.

### McpService
- RegisterTool via `@modelcontextprotocol/server` (`McpServer`):
  - `ask` (`{ question }`) → `searchAndAnswer` (kein Answer → „Keine Antwort gefunden…").
  - `search` (`{ question, source?, heading?, page? }`) → Chunks-JSON.
  - `get_collections` → `{`name, points, distance`}`-Liste.
  - (optional, mit ImageStore) `list_images` (`{ source }`) → Bild-Liste (Hash, Seite, Größe, Caption); `get_image` (`{ hash }`) → Bild-Resource (base64, mimeType).
- Erzeugt pro Request einen frischen Server (`createServer()`).

### McpSessionsService
- Tracker für verbundene MCP-Clients: Identität = IP + User-Agent (stateless SDK → keine Session-IDs). `initialize`-Request ergänzt `clientInfo` (name/version) aus `_meta`-Envelope (modern) oder `params.clientInfo` (legacy).
- Idle-Timeout (Default 5 min) + Sweep (30 s). Throttle (300 ms trailing). Broadcast an Dashboard.

### DashboardService
- Aggregiert: Server (Port, Uptime, Memory, Log-Stats), MCP (config + sessions), Qdrant (`checkQdrant`: getStatus + `count` exact), Database (`getStatus`), Files (root + queue stats, Push), Docling (getStatus), Embeddings/Chat/Vision (Konfig).
- `start()`: MCP-/Qdrant-/Docling-/Files-Listener + 30 s Intervall-Refresh. `stop()`.

### FileService (Orchestrator)
Verdrahtet Config + Database + FileStore + QueueStore + Watcher + Processor + Qdrant/Embeddings/Images.
- **start():** Config-Change-Listener, Queue-Change-Listener, Progress-Broadcaster, **DB-Connect mit Reconnect-Loop** (Backoff `db.retryDelaySec`, `maxRetries`), Queue-Load aus DB (`file_queue`), Queue pausiert starten (wenn `startOnServerStart=false`), Watcher starten.
- **stop():** Watcher + Queue stoppen, Timer/Listener räumen, `database.close()`.
- **Snapshot** (slim): siehe §6. `_collectFileChanges()` → Diff (added/changed/removed) über festen Key-Satz; Broadcast debounced ~100 ms (Reihenfolge: `file`* → `file:removed`* → `update`).
- **DB-Reconnect** (`_attemptStoreConnect`): SELECT 1 + Migrations; Erfolg → Queue-Sync + Startup-Reset (`processing` → `pending`/`paused`) + `_reconcileDeletedFiles()` (Files, die nicht mehr auf Disk existieren → `deleted` + Qdrant/Bilder cleanup) + `refresh()`.
- **`_syncQueueToDb()`** seriell (`_syncLock`, verhindert Deadlocks): Jobs upserten + done-Jobs löschen; `file_id` via `store.ensureIds()`.
- Status-Mapping: `cancelled` → `aborted`; `pending` + pausiert → `paused`.
- Config-Change-Handler: `storage`/`docling` → Processor neu erzeugen; `dataDir` → Store-Pfad wechseln (legacy `files.json`); `enabled=false` → Watcher+Queue stoppen; Root-Änderung → Watcher neu starten; Sonst Refresh.
- **Tombstones** (kein delete): Processor setzt `status:'deleted'` + `deletedAt`; `_markFileStatus`/`_markFileError` auf Progress/Error.

### FileQueue (In-Memory)
- In-Memory-Jobs + Dispatcher (einziger Picker), concurrency aus Config (pro Tick gelesen). Dedup: latest-wins pro Pfad; delete ersetzt immer; processing-Job → Event verworfen.
- `enqueue` → `dispatch` sofort; `startJob` → Processor mit `AbortController` + Progress-Callback; `finishJob` → done/error; Retry: `retries < maxRetries` → `retryAt = now + retryDelaySec` zurück in pending; sonst endgültig error. `noRetry`-Flag → direkt error.
- `pause()` (aktive Jobs laufen zu Ende), `resume()`, `abort()` (pending → cancelled, aktive via AbortSignal), `remove(id)` (nur pending), `retryErrored()` (alle error → pending, retries=0), `loadJobs()` (aus DB: pending/paused), `listPrioritized(limit)` (processing → pending → error → cancelled → done), `positionOf()` (1-basiert, done zählt nicht), `stats()`, `enforceCap` (max 10.000 Jobs → älteste pending verwerfen + loggen).
- `progressLog` pro Job (Cap 200) + `emit('progress')` → FileService → sofortiger WS-Broadcast.

### FileWatcher (chokidar)
- Root: `resolve(config.storage.root)`, `ignoreInitial: true`, `followSymlinks: false`, `awaitWriteFinish { stabilityThreshold: 300, pollInterval: 100 }`, `ignored: config.storage.ignore`.
- Event-Mapping: add → create, change → modify, unlink → delete. addDir/unlinkDir ignoriert.
- Initial-Scan übersprungen (Queue aus DB). Pfad-Normalisierung relativ zum Root → POSIX-Slashes; Path-Guard (Paths außerhalb/`..`/absolut → verwerfen + loggen); Whitelist-Filter (aus Config, pro Event) → Handler(`relPath, event`).
- Root fehlt → `mkdirSync recursive`, sonst klare Fehlermeldung; `stop()` → `watcher.close()`.

### FileProcessor (Strategie) + DummyProcessor
- Interface: `async process(job, signal, progress) → { status: 'done'|'skipped'|'deleted', path, event, size, entry }`.
- `resolvePath(job)` → root + relPath; `markDeleted()` (Tombstone inkl. Reseteo all Processing-Felder).
- DummyProcessor: Warte `dummyDelaySec` aufgeteilt in 4 Steps (progress) → statSync → Pushed → delete/ENOENT → `markDeleted`; zu groß (> maxFileSizeMb) → `skipped`; sonst `done` (size/mtime/ctime via statSync).

### DoclingProcessor (echte Verarbeitung)
- create/modify → statSync → Skip (`done` + mtime unverändert → skipped, `force` umgeht) → maxSize-Limit → Store-Update (size, processing) → `chunk()` (docling multipart POST `/v1/chunk/hybrid/file`) → Bilder extrahieren/speichern (`images.save()` vor Qdrant!) → `deleteBySource()` (Orphan-Schutz) → pro Chunk `embed()` + `qdrant.upsert()` → Store-Update (done, chunkCount, imageCount, processingDurationMs).
- delete → `deleteBySource` + `images.deleteByFile()` + `markDeleted`.
- ENOENT-Race → wie delete. 4xx (außer 408/429) → `noRetry=true` (direkt error, kein Retry). Abort → AbortError.
- `chunk()`: FormData mit `chunking_max_tokens` (> 0), `use_markdown_tables`, `use_markdown_images`, `merge_peers=true`, `convert_do_ocr`, `include_converted_doc=true` + `convert_image_export_mode=embedded` + `convert_include_images=true` + `convert_images_scale` (wenn extractImages !== false); `X-Api-Key`-Header; `timeout: timeoutSec*1000`.
- `extractImages(document)`: `json_content.pictures[]` → Data-URL parsen (mime, data), Filter (min width/height, Cap `maxImagesPerFile`), Namen `image_N.<ext>` via `extFromMime`.

## 8. Models & Datenbank

### Database.js (centraler Pool-Eigentümer)
- `mysql.createPool` (`waitForConnections`, `queueLimit: 0`, `timezone: 'Z'`, `charset: 'utf8mb4'`, `connectTimeout: connectTimeoutMs`).
- `connect()`: `SELECT 1` + `migrate()` (idempotent) → `reachable=true`; bei Fehler: `reachable=false` + throw (→ Reconnect-Loop in FileService).
- `getStatus()`: `{ reachable, error, lastAttemptAt }`. `close()`: `pool.end()`.

### db/migrate.js
- `schema_migrations` (version PK, applied_at).
- Liest `migrations/*.sql` lexikalisch; pro Datei: SELECT → fehlt: Transaktion (Split-Statements, Kommentare entfernt) + INSERT version. Idempotent.
- Migrations:
  - `001_init.sql` — `files` (id, path UNIQUE, size, mtime/ctime, status, last_event, processed_at, deleted_at, meta JSON, created_at/updated_at).
  - `002_processing_times.sql` — `started_at`, `finished_at`.
  - `003_drop_meta.sql` — `chunk_count`, `processing_duration_ms` aus meta-JSON → eigene Spalten; `meta` Drop.
  - `004_file_queue.sql` — `file_queue` (id PK, path, event, status, position, retries, error, enqueued_at/started_at/finished_at, created_at/updated_at).
  - `005_file_queue_file_id.sql` — `file_id` (FK → files.id, SET NULL), `path` entfernt; `files.status` für Queue-Pfade.
  - `006_file_images.sql` — `file_images` (id, hash UNIQUE, file_path, image_name, mime_type, size_bytes, width/height, page, caption, created_at; UNIQUE (file_path, image_name)); `files.image_count`.
  - `007_file_images_file_id.sql` — `file_id` (FK → files.id, NOT NULL, CASCADE), `file_path` entfernt; UNIQUE (file_id, image_name).
  - `008_files_hash.sql` — `files.hash` Generated Column (SHA2(path,256) STORED), UNIQUE.

### FileStore (Model, `files`)
- `upsert(relPath, meta)`: SELECT FOR UPDATE → Merge (latest-wins) → ODKU `UPSERT_SQL` (MariaDB `VALUES(col)`-Syntax) in Transaktion.
- `list()`, `countFiltered(whitelist)`, `sumChunks(whitelist)`, `countImages(whitelist)` (über file_images JOIN), `listFiltered(whitelist)`, `listPage({ page, pageSize, sort, dir, whitelist, filter })` (NULLs always last, Tie-Breaker `path`; status+Filter → `FIELD()` in Auswahlreihenfolge), `get(relPath)`, `getDetail(relPath)` (+createdAt), `setProcessingToPending()` (startup reset), `ensureIds(relPaths)` (INSERT IGNORE pending + SELECT id).
- Sort-Columns whitelist: path, size, chunkCount, duration, mtime, finishedAt, status, lastEvent.
- Whitelist-Filter: Glob → REGEXP in SQL (COLLATE utf8mb4_bin, case-sensitive); ungültige Patterns übersprungen; alles untypisch → `WHERE 1=0`.
- `toDbDatetime`/`toIso`: Date/ISO ↔ DATETIME (`YYYY-MM-DD HH:MM:SS.sss` UTC).

### FileQueueStore (Model, `file_queue`)
- `upsert(job)`, `remove(id)`, `list()` (joined `files` for path, ORDER BY position), `setPendingToPaused()`, `setPausedToPending()`, `setProcessingToPaused()`, `setAllToAborted()` (pending/paused → aborted + finished_at), `setErrorToPending()`, `sync(jobs)` (Transaktion: upsert alle aktiven + DELETE done).

### ImageStore (Model, `file_images` + Disk)
- Disk-Layout: `dataDir/images/<files.hash>/<image_name>` (files.hash = SHA-256 des Pfads, generiert Column).
- Hash = SHA-256(`file_path/image_name`) (64-hex) — HASH-basierter Zugriff (MCP + REST), nie per Pfad.
- `save(filePath, images)`: delete-first (Orphan-Schutz) → atomare Writes (tmp → rename) → Transaktion mit `ensureFileId` + ODKU. Fehler → Rollback + Cleanup + throw (→ Job-Retry).
- `list(filePath)`, `getByHash(hash)`, `resolveByHash(hash)` (Traversal-Guard: Pfad muss in `imagesDir` liegen), `deleteByFile(filePath)` (DB delete via JOIN + Disk-rm best-effort).

### db/import.js (CLI)
- `node src/db/import.js --from <files.json>`: Config (db-Gruppe), Batch-Import (500/Transaktion), ODKU, idempotent (JSON gewinnt), skip ungültige Einträge, Exit 0/1.

## 9. Utils

| Datei | Funktion |
|---|---|
| url.js | `normalizeUrl` (trailing `/` strippen) |
| path.js | `toRelPath` (relativ, Path-Guard, POSIX-Slashes) |
| hash.js | `sha256Hex`, `hashToUuid` (32-hex → UUID) |
| glob.js | `globToRegex` (`**`, `*`, `?`, Zeichenklasse), `matchesAny` (leer → true) |
| listeners.js | `broadcastToListeners` (pro Listener isoliert) |
| logger.js | `noopLogger` |
| stream.js | `readSSE` (openai), `readNDJSON` (ollama) |
| throttle.js | `throttleTrailing` (mit cancel) |
| async.js | `waitFor(ms, signal)` |

## 10. Tests (`server/test/`, vitest)

19 Dateien: config, database (testcontainers), docling, doclingProcessor, fileProcessor, fileQueue, fileQueueStore, fileService, fileStore, fileStoreIntegration, fileWatcher, filesRouter, glob, imageStore, import, mcpService, migrate, qdrant, searchService. u. a. qdrant.test.js, doclingProcessor.test.js (516 Zeilen), config.test.js (1106), fileStore.test.js (681), fileService.test.js (1288), migrate.test.js (175).

**Hinweis:** `npm test` → `vitest run`.

## 11. Skripte, Dockerfile, Umgebungen

- `npm start` (node index.js), `npm run dev` (`node --watch --watch-path=./index.js --watch-path=./src index.js`), `npm test` (vitest run).
- Dockerfile: node:22-alpine, npm install, Frontend bauen, EXPOSE 3000 (Config Default; .env.example nutzt `SERVER_PORT=4000`).
- Env-Vars: siehe `.env.example` — `SERVER_PORT`, `VERBOSE`, `SEARCH_TOP_K`, `DATA_DIR`, `VIRTUAL_HOST`, `QDRANT_*`, `DOCLING_*`, `EMBEDDINGS_*`, `CHAT_*`, `LLM_SYSTEM_PROMPT`, `VISION_*`, `MCP_ENABLED`, `MCP_PATH`, `MCP_ALLOWED_HOSTS`, `STORAGE_*`, `DB_*` (DB_PASSWORD = Secret!), `DOCLING_API_KEY` (Secret!).

## 12. Wichtige Architektur-Entscheidungen & Fallstricke

- **Ein zentraler Pool** (`Database`), Models halten keine eigenen Pools.
- **Secrets:** Env-only + Maskierung in der UI; config.json verliert/regeneriert sie nie.
- **Queue-Persistenz:** In-Memory + DB-Sync (`file_queue`) mit Serialisierung (`_syncLock`); Startup-Reset (processing → pending/paused); Reconciliation fehlender Files → deleted.
- **DB down:** kein Crash — Watcher/Queue laufen trotzdem, Reconnect-Loop im Hintergrund, Snapshot mit `store.connected=false`.
- **Delete = Tombstone** (nie löschen); `files`-Zeilen bleiben erhalten.
- **Always-restart-Tunnel:** `serverPort` erfordert Neustart; alles andere wirkt live via `change`-Event.
- **SSE vs NDJSON:** OpenAI-SSE vs Ollama-NDJSON (Chat-Stream).
- **Vision:** aktuell aus Chat kopiert (Konfiguration trennen, wenn bewusst getrennt werden soll).
- **WebSockets** laufen zentral auf dem geteilten HTTP-Server (kein eigener upgrade-Listener — Vite HMR bleibt unberührt).
- **Import-Tool** `db/import.js` migriert legacy `files.json` → MariaDB (idempotent).
- `config.json` wird automatisch vom UI-PUT-Endpunkt geschrieben; `dataDir` wechselt den Legacy-JSON-Store-Pfad (legacy JSON-File Drift).
