# Docling Processor-Analyse — rag-qdrant-mcp

> Quelle: `server/` + `data/docling/openapi/` + `compose-docling.yml` (nur Analyse, keine Änderungen). Stand: 2026-12-01.

## 1. Überblick & Ziel

Der **DoclingProcessor** ist die eigentliche Verarbeitungs-Strategie des File-Pipeline (`storage/` → Qdrant). Er ersetzt den `DummyProcessor` und führt für `create`/`modify`-Events die Kette:

1. **Chunking** — Datei an docling-serve (`POST /v1/chunk/hybrid/file`, multipart, `X-Api-Key`-Auth);
2. **Bild-Extraktion** (optional) — Bilder aus dem konvertierten Dokument filtern, speichern (Disk + MariaDB via `ImageStore`);
3. **Orphan-Schutz** — alle bisherigen Chunks der Datei aus Qdrant entfernen (`deleteBySource`);
4. **Embeddings + Indexing** — pro Chunk über `EmbeddingsService` embedden, in Qdrant upserten;
5. **Bookkeeping** — `files`-Zeile auf `status='done'` mit `chunkCount`, `imageCount`, `processingDurationMs`.

Für `delete`-Events (inkl. ENOENT-Race: Datei verschwindet während der Verarbeitung) werden Qdrant-Chunks und Bilder entfernt und ein Tombstone gesetzt.

**Tech-Stack (Docling-spezifisch):** Node 22 (ESM), axios (multipart POST + Timeout + Abort-Signal), docling-serve v1.38.2 (extern, Docker), QdrantService (`@qdrant/js-client-rest`), EmbeddingsService (Ollama/OpenAI-kompatibel), ImageStore (MariaDB + Disk), vitest (Tests).

## 2. Projektstruktur (Docling-Prozessor-relevante Dateien)

```
server/
  src/Services/File/
    FileProcessor.js       # Base-Klasse (Interface + markDeleted) + DummyProcessor
    DoclingProcessor.js    # DIE Strategie: chunk → images → deleteBySource → embed+upsert
    FileQueue.js           # In-Memory-Queue, Dispatcher, Retry, Abort, Dedup, Persistenz-Events
    FileWatcher.js         # chokidar → create/modify/delete Events
  src/Services/
    FileService.js         # Orchestrator: Processor-Instanziierung, DB-Sync, Broadcast, Reconciliation
    DoclingService.js      # Status-Polling der docling-serve-Instanz (separiert vom Processor)
    QdrantService.js       # upsert/deleteBySource/search (Collection auto-create)
    EmbeddingsService.js   # embed(text) → vector (SHA-256-Cache, Ollama/OpenAI)
  src/Models/
    FileStore.js           # files-Tabelle (Upsert mit Merge-Semantik)
    ImageStore.js          # file_images-Tabelle + Disk (imagesDir/<files.hash>/<image_name>)
    FileQueueStore.js      # file_queue-Tabelle (Persistenz der Queue)
  src/Config.js            # DOCLING_PARAMS + validateSettings + getSettings/updateSettings
  src/db/migrations/       # 001_init.sql (files), 006/007/008 (file_images, files.hash)
  test/doclingProcessor.test.js  # 20+ Tests (siehe Abschnitt 11)
  test/docling.test.js            # DoclingService-Tests (Status-Polling, nicht Processor)

data/docling/openapi/      # API-Doku von docling-serve v1.38.2 (zdrohen: convert/chunk/health/tasks/…)
compose-docling.yml        # docling-serve Container (port 5001, UI an, sync-wait 600 s)
```

## 3. Klasseneinordnung & Vererbung

```
FileProcessor (Base, abstrakt)              ← server/src/Services/File/FileProcessor.js
  ├── DummyProcessor                        ← Warten + Store-Update (Fallback/Test)
  └── DoclingProcessor                      ← echte Pipeline (default)
```

- `FileProcessor` liefert nur das Interface: `async process(job, signal, progress) → result`, `resolvePath(job)` (storage.root + relPath) und `markDeleted(job)` (Tombstone: `status='deleted'`, `deletedAt=now`, Processing-Felder → NULL).
- `DoclingProcessor extends FileProcessor` — validiert `embeddings.embed` und `qdrant.upsert` + `qdrant.deleteBySource` im Konstruktor (Throw). `images` ist optional: fehlt `save` → `save` wird abgebaut (Log + Deaktivierung, kein Throw).
- `job.force` (Requeue aus der UI) überspringt den Skip-Check; der normale Skip-Pfad greift bei `status='done'` + unveränderter mtime.
- Config wird **pro Job** gelesen (`get doclingConfig()` → `this.config.docling`) — Settings-Änderungen wirken ohne Neustart.

## 4. Config (`DOCLING_PARAMS`, Config.js)

Env > `config.json` > Default. `apiKey` ist ein Secret: kommt ausschließlich aus `DOCLING_API_KEY`, wird nie persistiert/maskiert nur als `••••••` in der UI ausgegeben. Env-gelockte Felder: `envLocked.docling[key]`.

| Key | Env | Typ | Default | Bedeutung |
|---|---|---|---|---|
| `url` | `DOCLING_URL` | string | `''` (leer = Polling aus / kein Processor-Default) | Basis-URL docling-serve |
| `apiKey` | `DOCLING_API_KEY` | string | `''` | Bearer/Key für `/v1/*` (nur Env, nie persistiert) |
| `statusPollIntervalSec` | `DOCLING_STATUS_POLL_INTERVAL_SEC` | int | `30` | Poll-Intervall für `DoclingService` |
| `timeoutSec` | `DOCLING_TIMEOUT_SEC` | int | `300` | Request-Timeout pro Datei (ms = ×1000) |
| `maxTokens` | `DOCLING_MAX_TOKENS` | int | `512` | `chunking_max_tokens` (0 = docling-Default, Feld wird nicht gesendet) |
| `useMarkdownTables` | `DOCLING_USE_MARKDOWN_TABLES` | bool | `true` | markdown-Tabelle statt Tripel im Chunk |
| `useMarkdownImages` | `DOCLING_USE_MARKDOWN_IMAGES` | bool | `false` | Bild-Serialisierung in Chunks (+ `has_image`) |
| `ocr` | `DOCLING_OCR` | bool | `true` | `convert_do_ocr` (bitmap → OCR) |
| `extractImages` | `DOCLING_EXTRACT_IMAGES` | bool | `true` | `include_converted_doc` + Bild-Extraktion (sonst Backward-Kompat: nur Chunks) |
| `imagesScale` | `DOCLING_IMAGES_SCALE` | number | `1.0` | `convert_images_scale` (docling-Default 2.0 wäre zu groß) |
| `minImageWidth` | `DOCLING_MIN_IMAGE_WIDTH` | int | `100` | Filter unter dieser Breite (Icons/Rauschen) |
| `minImageHeight` | `DOCLING_MIN_IMAGE_HEIGHT` | int | `100` | Filter unter dieser Höhe |
| `maxImagesPerFile` | `DOCLING_MAX_IMAGES_PER_FILE` | int | `50` | Cap pro Datei (0 = kein Cap) |
| `mergePeers` | `DOCLING_MERGE_PEERS` | bool | `true` | `chunking_merge_peers` (unterdimensionale Chunks mit gleichem Heading mergen) |
| `batchSize` | `DOCLING_BATCH_SIZE` | int | `150` | Max. Points pro Qdrant-Upsert-Call (1–1000; größere Dateien werden in Batches à `batchSize` geschrieben) |

Validierung (`validateSettings`): `url`/`apiKey` string, `statusPollIntervalSec` int ≥ 1, `timeoutSec` int ≥ 1, `maxTokens` int ≥ 0, Booleans, `imagesScale` number > 0, `minImageWidth/Height` int ≥ 0, `maxImagesPerFile` int ≥ 0, `mergePeers` bool, `batchSize` int 1–1000.

**Wiring:** `FileService.createProcessor()` — `processor='dummy'` → DummyProcessor; `docling` (Default) → fehlt `docling.url`, `embeddings` oder `qdrant` → Fallback DummyProcessor + Error-Log (sonst bricht der Server-Start). `FileService.onConfigChange()` re-created den Processor bei `storage`-/`docling`-Änderung; `FileQueue` liest `this.processor` erst zur Job-Start-Zeit → wirkt ab dem nächsten Job, laufende Jobs behalten den alten Processor.

## 5. Verarbeitungsablauf (`process`)

### delete-Pfad (`processDelete`)
1. `progress('Chunks aus Qdrant entfernen…')`
2. `qdrant.deleteBySource(job.path)`
3. `images?.deleteByFile(job.path)` (optional, vor Tombstone)
4. `markDeleted(job)` → Tombstone-Upsert (`deletedAt`, Processing-Daten → NULL)
5. `progress('Tombstone gesetzt')` → `{ status: 'deleted', … }`

### create/modify-Pfad (`processUpsert`)
1. `progress('Starte Verarbeitung (event)')`; `startedAt = now`
2. `stat(resolvePath(job))` — ENOENT → **processDelete** (Race: Datei verschwindet während der Verarbeitung); andere Fehler werden rethrown
3. **Skip-Check**: `store.get(job.path)` → `status='done'` + `mtime` unverändert + kein `job.force` → `skipped` (kein docling-Call). Store-Fehler → weiterverarbeiten (kein Skip)
4. **Size-Limit** (`storage.maxFileSizeMb`, default 1024 MB) → Inklusiv-Cleanup: `qdrant.deleteBySource(job.path)` (Pflicht) → `images?.deleteByFile(job.path)` (optional, still) → Store-Upsert (`status='skipped'`, `chunkCount=0`, `imageCount=null`, `size/mtime/ctime`, `lastEvent`, `startedAt`, `finishedAt`)
5. **Pre-docling Store-Upsert**: `size`, `mtime`, `ctime`, `status='processing'`, `lastEvent`, `startedAt`; `chunkCount`/`imageCount`/`processingDurationMs` → NULL, `processedAt`/`finishedAt`/`deletedAt` → NULL — **nicht fatal** (DB-Down darf die Verarbeitung nicht blockieren). UI zeigt so die echte Größe (kein "0 Bytes") auch bei docling-Fehler
6. `chunk()` → `{ chunks, document }`; progress `N Chunks gefunden`
7. **Bild-Extraktion** (falls `images` + `extractImages !== false`): `extractImages(document)` → `images.save(job.path, images)` (wirkt auf Disk + DB; wirft → Job-Retry, Qdrant noch nicht angefasst)
8. **Orphan-Schutz**: `qdrant.deleteBySource(job.path)` (vor den Upserts)
9. **Per-Chunk-Loop**: Abort-Check (`signal.aborted` → `DOMException AbortError`) → `embeddings.embed(text)` → `qdrant.upsert(vector, { text, path, source, headings, page_numbers, chunk_index, captions })`
10. **Final-Store-Upsert**: `status='done'`, `processedAt`/`finishedAt=now`, `chunkCount`, `imageCount`, `processingDurationMs` → `{ status: 'done', … }`

### Wichtige Design-Entscheidungen
- **Size wird VOR docling geschrieben** — UI zeigt echte Größe, auch wenn docling fehlschlägt (sonst `size=NULL` → "0 Bytes").
- **Bilder werden VOR Qdrant gespeichert** — `images.save()` wirft → Retry statt Teilstand (Qdrant unberührt).
- **`deleteBySource` vor Upserts** — modify-Events hinterlassen keine verwaisten Chunks; upsert ist idempotent via Point-ID-Hash.
- **`job.force`** (Requeue) erzwingt Neuverarbeitung (kein Skip, aber Orphan-Schutz bleibt).
- 0 Chunks → `done` mit `chunkCount=0`, kein embed/upsert.

## 6. `chunk()` — docling-serve API-Contract

- **Endpoint:** `POST {base}/v1/chunk/hybrid/file` (sync; `/v1/chunk/hybrid/file/async` existiert, wird aber NICHT genutzt — Processor wartet auf den Sync-Response)
- **Auth:** `X-Api-Key`-Header (nur wenn `apiKey` gesetzt) — docling-serve nutzt `APIKeyAuth` für alle `/v1/*`
- **Body:** `multipart/form-data` (FormData):
  - `files` — Blob aus `readFile(absPath)`, Dateiname = `basename(abs)`
  - `chunking_max_tokens` — nur wenn `maxTokens > 0` (sonst Default)
  - `chunking_use_markdown_tables` — `String(useMarkdownTables)`
  - `chunking_use_markdown_images` — `String(useMarkdownImages)`
  - `chunking_merge_peers` — `String(docling.mergePeers ?? true)` (Default `true`; unterdimensionale Chunks mit gleichen Headings mergen)
  - `convert_do_ocr` — `String(ocr)`
  - **Bilder** (nur wenn `extractImages !== false`): `include_converted_doc='true'`, `convert_image_export_mode='embedded'`, `convert_include_images='true'`, `convert_images_scale=String(imagesScale ?? 1.0)`
- **Response:** `chunks[]` (ChunkedDocumentResultItem — text, headings, page_numbers, chunk_index, captions) + `documents[0].content` (konvertiertes Dokument, nur wenn `include_converted_doc`) — `documents` wird für Bild-Extraktion genutzt
- **Timeout:** `timeoutSec * 1000` ms; `signal` (AbortController) wird an axios übergeben
- **Fehler-Klassifizierung:** 4xx (außer 408/429) → `err.noRetry = true` → FileQueue bricht sofort ab (kein Retry). 5xx/Netzfehler → retrybar
- **normalizeUrl:** `normalizeUrl()` trimmt trailing slashes (`utils/url.js`)

## 7. Bild-Extraktion (`extractImages` + `ImageStore`)

`extractImages(document)` liest `document?.json_content?.pictures[]`:

1. `image.uri` muss als Data-URI parsen (`/^data:([^;,]+)(?:;[^,]*)?,(.*)$/s`) — MIME-Type aus dem URI (Fallback: `image.mimetype`, sonst `image/png`), Base64-Payload = `data`
2. Metadaten: `page = prov[0]?.page_no` (null wenn fehlt), `caption` = `captions[]` (string oder `{ text }`) → `' '.join` (null wenn leer), `width/height` = `Math.round(image.size.*)`
3. **Filter:** `data` vorhanden UND `width >= minImageWidth` UND `height >= minImageHeight`
4. **Cap:** `maxImagesPerFile > 0` → `slice(0, cap)` (0 = kein Cap)
5. **Naming:** sequenziell NACH Filterung — `image_1.<ext>`, `image_2.<ext>`, … (`extFromMime`: png/jpg/gif/webp/bmp, sonst `bin`) — deterministisch pro Run

`ImageStore.save(filePath, images)`:
1. `deleteByFile(filePath)` zuerst (Orphan-Schutz, idempotent)
2. Disk-Layout: `dataDir/images/<files.hash>/<image_name>` (`files.hash` = SHA-256 des Pfads, Generated Column) — atomare Writes (tmp → rename)
3. DB-Upsert (`file_images`) in EINER Transaktion (`INSERT ... ON DUPLICATE KEY UPDATE` auf `UNIQUE (file_id, image_name)`, `file_id` aus `files` — fehlende `files`-Zeile wird per `ensureFileId` angelegt)
4. Fehler → Rollback + Best-Effort-Cleanup + Throw → Job-Retry; **Qdrant ist zu diesem Zeitpunkt noch nicht angefasst**

`ImageStore.deleteByFile(filePath)`: DB-Zeilen (per JOIN `files`) + Disk-Ordner (`files.hash`); Disk-Fehler werden geloggt, nicht geworfen; DB-Fehler → rethrow.

`resolveByHash(hash)` (für REST/MCP): JOIN `file_images`↔`files`, Traversal-Guard (`resolved.startsWith(resolve(imagesDir) + sep)`), liest `files.hash`.

## 8. Embeddings & Qdrant

**EmbeddingsService.embed(text):** Cache (SHA-256 des Texts) → Ollama (`POST {base}/api/embed`, `body.embeddings`) oder OpenAI (`POST {base}/embeddings`, `body.data[0].embedding`); Cache-Hit → kein API-Call. Fehler werden geloggt und rethrown (→ Retry im Queue-Dispatcher).

**QdrantService.upsert(vector, meta):**
- Point-ID: `sha256Hex(`${chunkText}\0${source}`)` → `hashToUuid` (Qdrant-ID als UUID) — deterministisch, re-Indexing idempotent
- Payload: `{ text, path (Alias = source), source, headings[], page_numbers[], chunk_index, captions[] }`
- Collection auto-create (`ensureCollection`, Größe + Cosine) bei 404

**QdrantService.deleteBySource(source):** `delete` mit Filter `must: [{ key: 'source', match: { value: source } }]`; 404 ignoriert.

## 9. Fehlerbehandlung & Retry

| Situation | Verhalten |
|---|---|
| `docling.url` fehlt / embeddings/qdrant fehlen | FileService → DummyProcessor-Fallback + Error-Log |
| `stat` ENOENT (Race) | wie `delete` (processDelete) |
| Store-get im Skip-Check wirft | weiterverarbeiten (kein Skip) |
| Datei > maxFileSizeMb | `skipped` (kein Fehler), Inklusiv-Cleanup (Qdrant-Chunks + Bilder werden entfernt), Store-Upsert `status='skipped'` mit `chunkCount=0`, `imageCount=null` |
| Pre-docling Store-Upsert schlägt fehl | nicht fatal (Log + weiter) |
| docling 4xx (außer 408/429) | `err.noRetry = true` → FileQueue (`handleJobError` in FileQueue.js) beendet den Job sofort als `error` — kein Retry |
| docling 5xx / Netzfehler / Timeout | retrybar: FileQueue → `retries < maxRetries` → `retryAt = now + retryDelaySec` zurück in `pending`; sonst Endfehler |
| Bild-Extraktion save wirft | Job-Retry (Qdrant noch nicht angefasst); `deleteByFile` in `save()` ist idempotent |
| `signal.aborted` mid-Loop | `AbortError` → FileQueue → `cancelled` |
| Qdrant/embed schlägt fehl | rethrow → Retry (kein noRetry) |
| Job endgültig fehlgeschlagen | FileService setzt `files.status='error'` (size bleibt erhalten) |
| delete-Event | Tombstone (`status='deleted'`, Processing-Daten → NULL, `deletedAt` erhalten) |

**FileQueue-Details:** `err.noRetry` wird in `FileQueue.handleJobError()` geprüft: kein Retry, Job endet sofort als `error` (kein `retryAt`/`retry`). Dedup `latest-wins` (nur ein Job pro Pfad; neuer pending-Job ersetzt alten pending-Job; Event während `processing` wird verworfen); Cap 10.000 Jobs (älteste pending werden verworfen); Progress-Log-Cap 200 Zeilen; `listPrioritized` (processing → pending → error → cancelled → done, Cap); Persistenz via `FileQueueStore` (`file_queue`-Tabelle), Start-Reset `processing` → `pending`/`paused` beim ersten erfolgreichen DB-Connect.

## 10. Race-Conditions & Konkurrenz

- **Re-Entry beim modify während processing:** wird verworfen (aktiver Job verbraucht den aktuellen Datei-Zustand) — kein versehentlicher Restart
- **`mtime`-Vergleich für Skip:** Datei-Status aus der DB (`files.mtime`, DATETIME(3)) vs. `stats.mtime.toISOString()` — bei `DATETIME(3)`-Spalte stimmen die Millisekunden überein; echter mtime-Neustart → `modify` → kein Skip
- **Startup-Reset:** Processing-Zeilen nach Server-Restart → `pending`/`paused` (einmalig, nicht bei späteren Reconnects)
- **Reconciliation:** Files in der DB ohne Disk-Existenz → tombstoned + Qdrant/Bilder aufgeräumt (`_reconcileDeletedFiles`)
- **Progress-Zeilen:** live via WS (`progress`-Event → `FileService.broadcastProgress` → `progress` WS-Payload), kein Debounce

## 11. DoclingService (Status-Polling, nicht Processor)

`DoclingService extends EventEmitter` — separiert vom Processor, aber wichtig für dasselbe docling-serve:
- Pollt alle `statusPollIntervalSec` (Default 30 s) die Endpunkte: `/health`, `/ready`, `/v1/capabilities`, `/version`, `/v1/memory/stats`, `/v1/memory/counts` (` STATUS_ENDPOINTS`-Konstante, Dashboard-Reihenfolge)
- Timeout 5 s pro Endpunkt; `Promise.allSettled` — Einzelfehler schlagen nicht den Poll; Aggregat: `reachable` (health ok), `ready`, `checkedAt`, `endpoints { key: { ok, httpStatus, data|error } }`
- Re-Start auf Config-Change (`docling`-Key) — `restart()`
- `status`-Event → DashboardService refresh (WS `/dashboard`)
- **Auth:** `Authorization: Bearer ${apiKey}` (andere Authentifizierung als der Processor: dort `X-Api-Key`)
- Ohne URL → `emptyStatus()` (`configured: false`), kein Timer

## 12. Tests (`server/test/doclingProcessor.test.js`, 20+ Tests)

| Test-Gruppe | Assertions |
|---|---|
| Konstruktor-Validierung | throws bei fehlendem embeddings/qdrant |
| create happy path | 1 POST + 2 embed + 2 upserts mit korrektem Payload; Store `done` + `chunkCount=2` |
| modify Orphan-Schutz | `deleteBySource` VOR upsert (Call-Order) |
| force vs. skip | `force` → docling/upsert erneut; ohne force + `done` + mtime → `skipped` (kein Call) |
| delete + Processing-Reset | Tombstone, alle Processing-Daten → NULL |
| ENOENT-Race | wie delete, Tombstone |
| Size-Limit | > 1 MB → `skipped`, kein Call |
| docling 500 | process rejectet, kein noRetry |
| docling 422 | process rejectet + `noRetry: true` |
| Abort | `AbortError`, `signal` an axios übergeben |
| 0 Chunks | `done`, `chunkCount=0`, kein embed/upsert |
| chunk() Bild-Felder | `extractImages !== false` → 4 Bild-Felder gesendet; `imagesScale` konfigurierbar; `false` → keine Bild-Felder |
| Bild-Extraktion | Save wird 1× aufgerufen mit korrektem Image-Array (Namen/Seiten/Kaput); 0 Bilder → kein Save, `imageCount=0`; `document=null` → Chunks reichen, `imageCount=0`; `images.save` wirft → reject, Qdrant unberührt, Store `processing` mit size |
| deleteBySource + images | `deleteByFile` vor `store.upsert` (Order) |
| extractImages Filter | min-Größe-Filter + Cap + sequenzielle Namen; Cap=0 → kein Cap |

Ergänzend: `docling.test.js` (DoclingService-Polling, 10+ Tests) — `STATUS_ENDPOINTS`-Aggregation, Fehler-Isolation, Restart auf Config-Change, URL-leer-Fallback.

## 13. Externe Abhängigkeiten & Runtime (compose-docling.yml)

- **Image:** `quay.io/docling-project/docling-serve:latest` (container_name `rag-qdrant-mcp-docling`), Port `5001`
- **Env:** `DOCLING_SERVE_ENABLE_UI=true`, `DOCLING_SERVE_MAX_SYNC_WAIT=600` (Sync-Wait: Default 120 s zu knapp — CPU-Konvertierung dauert bis ~163 s → sonst 504 Gateway Timeout)
- **Volume:** `./data/docling/cache:/root/.cache`
- **Healthcheck:** `curl -f http://localhost:5001/health`, interval 30 s, timeout 10 s, retries 3, start_period 120 s
- **Merge:** `docker compose -f compose.yml -f compose-db.yml -f compose-docling.yml up --build` (GPU: `compose-docling-cuda.yml` / `compose-docling-cuda-worker.yml`)
- Docker-Hinweis: `DOCLING_URL` muss von der App aus erreichbar sein (z. B. `http://localhost:5001`)

## 14. Bekannte Risiken / Offene Punkte

- **Sequenzielles Embed+Upsert** pro Chunk (2 WS-progress-Zeilen/Chunk, kein Batch-Upsert) — bei großen Dokumenten langsam; Docling-Response enthält `documents[].content` zusätzlich (Bild-Extraktion) — Chunks werden nicht gebatched.
- **Abort mid-Loop** hinterlässt bereits upsertete Chunks im Qdrant (kein Cleanup im Abbruch-Pfad; Folge-`modify` rächt das via `deleteBySource`).
- **Bild-Skip-Logik:** `skipped` bei zu großem File → Inklusiv-Cleanup: Qdrant-Chunks (`deleteBySource`) + Bilder (`images.deleteByFile`, optional) werden VOR dem Store-Upsert entfernt; Store-Upsert mit `status='skipped'`, `size/mtime/ctime`, `chunkCount=0`, `imageCount=null` — konsistent ("nicht verarbeitet" = kein geindexter Stand).
- **Status-naming:** Processor schreibt nur `processing` → `done`/`skipped`/`deleted`; FileService markiert `pending`/`processing`/`error` — Race zwischen den beiden (Store-upsert im Pre-docling-Pfad kann "processing" übermalen, FileService setzt `processing` auf den Job-Start) — aktuell toleriert (merge-Semantik, letzter-gewinnt).
- **`chunking_merge_peers` ist konfigurierbar** (`docling.mergePeers`, Default `true`) — vorher hart kodiert.
- **Sync-Modus** (`/v1/chunk/hybrid/file`) mit 600 s Sync-Wait — kein Abruf des Async-Endpoints (`/async`) mit Polling; bei sehr großen Dokumenten bleibt die Queue-Kapazität blockiert (concurrency=1 default).
- **Keine Testabdeckung** für `DoclingProcessor` + Qdrant-Integration (unit-only); Real-Integration nur via compose + manueller Smoke-Test.
- Status-Kommentare im `chunk()`-Error-Pfad: `noRetry` wird gesetzt UND das Error-Objekt rethrown — FileQueue liest `err.noRetry` zur Retry-Entscheidung.
