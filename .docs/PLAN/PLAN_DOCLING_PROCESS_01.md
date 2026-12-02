# Plan: Docling-Prozessor-Konsolidierung (Punkt 14)

> Quelle: `.docs/DOCS/DOCS_DOCLING_PROCESSOR.md` — Abschnitt 14 (Bekannte Risiken / Offene Punkte).
> Status: **geplant** (noch nicht implementiert). Stand: 2026-12-01.
> Vorgehen: **Nur Analyse + Plan; keine Implementierungs-Änderungen**, bis der Plan freigegeben ist.

## 1. Kontext & Ziel

Die Docling-Verarbeitungskette (`DoclingProcessor`) ist produktiv in Betrieb (siehe `PLAN_DOCLING_PROCESS.md`), hat aber in der Analyse **7 offene Punkte** aus Abschnitt 14. Ziel dieses Plans: alle Punkte **finalisieren bzw. fixen**, ohne das bestehende Queue-/Store-/WS-Verhalten des Dashboards zu brechen.

**Nicht Ziel dieses Plans:** neue Features (Batch-Embedding mit Parallelismus, neue Chunking-Strategien, Async-Pipeline als Default) — diese werden nur als Phase 4 (opt-in) skizziert.

## 2. Zu finalisierende Punkte (Abschnitt 14)

| # | Punkt | Art |
|---|---|---|
| 1 | **Sequenzielles Embed+Upsert** pro Chunk (ein Qdrant-Request pro Chunk) — zu viele Requests bei großen Dokumenten | Performance |
| 2 | **Abort/Error mid-Loop** hinterlässt partielle/verwaiste Chunks in Qdrant (kein Cleanup im Abbruch-Pfad) | Korrektheit |
| 3 | **Skip bei zu großem File** und bereits `done` → alte Chunks/Bilder bleiben in Qdrant/Disk, Status zeigt `skipped` (Inklusiv-Cleanup fehlt) | Korrektheit/Konsistenz |
| 4 | **Status-Naming-Race** Processor (`processing`/`done`/`skipped`) vs. FileService (`pending`/`processing`/`error`) + **`cancelled`/`cancel` werden nirgends markiert** → Files kleben in `processing` | Korrektheit |
| 5 | **`chunking_merge_peers: 'true'` hart kodiert** — kein Config-Parameter | Extensibility |
| 6 | **Sync-Modus** (`/v1/chunk/hybrid/file`, 600 s Sync-Wait) blockiert Queue-Slot bei sehr großen Dokumenten; kein Async-Endpunkt-Pfad | Robustheit |
| 7 | **Keine Testabdeckung** für DoclingProcessor ↔ Qdrant/MariaDB-Integration (unit-only; Integration nur manuell via compose) | Qualität |
| 8 | **`noRetry`-Pfad-Kommentar** im `chunk()`-Error-Pfad (nur Lesbarkeit — keine Funktionsänderung) | Doku |

## 3. Entscheidungsmatrix

### Punkt 1 — Sequenzielles Embed+Upsert → EIN Upsert pro Datei

**Problem:** Pro Chunk: 1 `embed()` + 1 `upsert()` — bei 200 Chunks = 200 Qdrant-Requests + 400 Progress-Zeilen (Queue-Log-Cap 200 — ältere Zeilen gehen stumm verloren).

**Optionen:**
- A) Auf 1 `upsert`-Call pro File bündeln (nach dem Loop)
- B) Flush-Batch (z. B. alle 25 Chunks) mit Fortschritt pro Chunk
- C) Nicht ändern (nur Doku)

**Entscheidung: A** — **ein einziger Upsert pro Datei** am Ende des Loops (Type `upsertBatch(points[])` ist dann ein Call mit allen Points). Begründung:
- 1 HTTP-Request pro Datei statt N — deutlich weniger Qdrant-Traffic; typischer Amtsblatt-PDF liefert 10–100 Chunks, das ist ein kleiner Payload.
- Abort/Error mid-Loop schreibt **keinen einzigen Punkt** in Qdrant (Orphan-Schutz lief vorher) — Punkt 2 entfällt dadurch für den Normalfall (siehe Punkt 2).
- Kein erzwungener fest gebackener Flush-Intervall: je nach Punktzahl 1 Call, sonst Batches à `batchSize` — kompakt getestet via kleiner Test-batchSize.
- Memory: unkritisch für typische Dateien (<150 Points ≈ 1–3 MB); auch für sehr große Files akzeptabel (~1–3 MB / 100 Chunks als JSON-Payload).

**Schutz gegen den Extremfall:** batch-größe ist konfigurierbar (siehe unten) — bei sehr großen PDFs (`maxFileSizeMb=1024` erlaubt sehr große Dokumente) werden Points in Batches à `batchSize` aufgeteilt (Default 150). So bleibt der Normalfall "1 Upsert", ohne Pathologisches zu verhindern.

**Config `docling.batchSize` (neu):**

| Feld | Env | Typ | Default | Bereich |
|---|---|---|---|---|
| `batchSize` | `DOCLING_BATCH_SIZE` | integer | `150` | 1–1000 |

- `DOCLING_PARAMS` (`server/src/Config.js`, Ende der docling-Gruppe): `batchSize: { env: 'DOCLING_BATCH_SIZE', type: 'integer', default: 150 }`
- Validierung (`validateSettings`): `Number.isInteger(dl.batchSize) && dl.batchSize >= 1 && dl.batchSize <= 1000` → sonst 400 `invalid_settings`
- `DoclingProcessor` liest **pro Job** über `get doclingConfig()` — Settings-Änderung wirkt ohne Neustart (wie alle docling-Felder); Batch-Verhalten in `chunk()`-unabhängig, im Chunk-Loop
- **Settings-UI**: `frontend/src/components/settings/DoclingSettings.jsx` — Number-Feld `batchSize` (min 1, max 1000, step 1) am Ende der docling-Gruppe (nach `maxImagesPerFile`); i18n-Keys `settings.docling.batchSize` + `settings.docling.batchSizeHint` in `frontend/src/locales/{en,de,it}.json`
- Env-Locking/Masking wie die übrigen docling-Parameter (kein Secret → unmaskiert)

**Umsetzung:** `QdrantService.upsertBatch(points[])` hinzufügen (Vorlage: `upsert()`; ID-Berechnung pro Punkt: `sha256Hex(text + '\0' + source)` → `hashToUuid`). `DoclingProcessor` sammelt Points während des Loops (Fortschritt/Abbruch bleibt) und ruft `upsertBatch()` **am Ende** auf — 1 Call bei ≤ batchSize Points, sonst Batches à batchSize (Batch-Fallback). **Semantik bleibt:** Point-IDs deterministisch (idempotent), Collection-Auto-Create bleibt, Fortschritt pro Chunk sichtbar.

### Punkt 2 — Abort/Error mid-Loop: Orphan-Cleanup im Fehler-Pfad (vereinfacht durch Punkt 1)

**Problem:** Orphan-Schutz (`deleteBySource`) läuft **vor** dem Loop; Abort/Error mid-Loop würde sonst partielle neue Chunks in Qdrant hinterlassen (vorheriger Stand ist bereits per deleteBySource entfernt — der Ist-Zustand wäre "leer + partielle neue").

**Entscheidung:**
- **Normalfall (Single-Upsert, Punkt 1):** Abort/Error mid-Loop schreibt **keinen einzigen Punkt** in Qdrant — kein Cleanup-Pfad nötig; Tombstone-Logik bleibt unverändert. Originalfehler reicht.
- **Batch-Fallback (> batchSize Points, Batches à batchSize):** im catch **best-effort** `qdrant.deleteBySource(job.path)`, dann rethrow (ursprünglicher Fehler). Partielle Batches könnten liegen.
- Cleanup-Fehler wird geloggt, nicht rethrown — kein verschluckter Originalfehler.

**Details:**
- Bestehende Tests (`abort`, `images.save wirft`) müssen weiterhin grün sein.
- Neue Tests: Abort mid-Loop → genau 1× deleteBySource (pre-Loop, kein catch-Call); Batch-Fallback mid-Loop → 2× deleteBySource (pre-Loop + catch).
- Batch-Fallback-Trigger ist der konfigurierte `batchSize` (Default 150) — Tests mit kleinem `batchSize` (z. B. 2) um den Fallback ohne sehr große Inputs zu erzeugen.
- Tombstone-Logik unverändert (`markDeleted` bei delete/ENOENT).

### Punkt 3 — Skip bei zu großem File (Inklusiv-Cleanup)

**Problem:** Datei wächst über `maxFileSizeMb` → Status wird `skipped`, aber **alte Chunks/Bilder bleiben in Qdrant/Disk** (Inkonsistenz: "nicht verarbeitet" vs. geindexte Daten).

**Optionen:**
- A) Nichts ändern (Doku)
- B) Im Skip-Pfad `deleteBySource` + `images.deleteByFile` + `chunkCount/imageCount → 0/null` (Cleanup)

**Entscheidung: B** — konsistent ("nicht verarbeitet" = kein geindexter Stand). `deleteBySource` bei wiederholter Skips/alter Daten: idempotent. **Reihenfolge:** erst Qdrant, dann Bilder, dann Store-Upsert (size/mtime/status='skipped'). Fehlende `images`-Instanz → Skip still; fehlende `qdrant` — nicht möglich (Konstruktor-Validierung).

**Doku-Pflicht:** Verhaltensänderung (alte Daten werden entfernt) in Tests + CHANGELOG-Bemerkung.

### Punkt 4 — Status-Naming-Race & `cancelled`/`cancel` werden nirgends markiert

**Problem:**
- Processor schreibt: `processing` (Pre-docling-Upsert) → `done`/`skipped`/`deleted`.
- FileService schreibt (queue-Events): `pending` (enqueue/retry/retry-errored), `processing` (start), `error` (error) — als **fire-and-forget `.catch()`**.
- `cancelled` (abort) und `cancel` (pending-Jobs via `abort()`) haben **keinerlei Markierung** → `files`-Zeilen bleiben auf `processing` hängen (Startup-Reset heilt nur beim Restart).

**Entscheidung:** Expliziter Status-Ownership-Vertrag (Tabelle in Abschnitt 4) + Code-Fix: FileService behandelt `cancelled`/`cancel` → `_markFileStatus(job, 'pending')` (Skip-Delete). **Und:** `_markFileStatus`/`_markFileError` im Error/Cancel-Pfad **awaiten** statt fire-and-forget (kein verlorener Status-Write).

### Punkt 5 — `chunking_merge_peers` hart kodiert

**Problem:** Immer `'true'` — nicht konfigurierbar; `merge_peers` ist ein docling-natives HybridChunker-Option (unterdimensionale Chunks mit gleichen Headings mergen).

**Config `docling.mergePeers` (neu):**

| Feld | Env | Typ | Default |
|---|---|---|---|
| `mergePeers` | `DOCLING_MERGE_PEERS` | boolean | `true` |

- `DOCLING_PARAMS` (`server/src/Config.js`, Ende der docling-Gruppe): `mergePeers: { env: 'DOCLING_MERGE_PEERS', type: 'boolean', default: true }`
- Validierung (`validateSettings`): `typeof dl.mergePeers !== 'boolean'` → 400 `invalid_settings`
- **Settings-UI**: `frontend/src/components/settings/DoclingSettings.jsx` — Checkbox nach `ocr` (oder nach `maxTokens`), Label/Hint über i18n (`settings.docling.mergePeers` + `settings.docling.mergePeersHint`) in `frontend/src/locales/{en,de,it}.json`
- `DoclingProcessor.chunk()` liest pro Job: `form.append('chunking_merge_peers', String(mergePeers))` (statt hardcoded `'true'`) — `config.docling.mergePeers === undefined` → `true` (Backward-Compat mit AltConfigs)
- Default `true` = **verhaltens-identisch** zum Ist-Zustand
- Env-Locking/Masking wie die übrigen docling-Parameter (kein Secret → unmaskiert)

**Umsetzung:** `server/src/Config.js` (`DOCLING_PARAMS` + `validateSettings` + `getSettings` kommt automatisch per spread) → `server/src/Services/File/DoclingProcessor.js` (`chunk()`) → UI (`DoclingSettings.jsx` + i18n) → `config.json`-Default via `saveDefaults()`. **Semantik bleibt:** Feld gesendet = merge_peers aktiviert (docling-Default laut `chunk.md` ist `true`; explizit gesendet = deterministisch).

### Punkt 6 — Sync-Modus bei sehr großen Dokumenten

**Problem:** `POST /v1/chunk/hybrid/file` blockiert einen Queue-Slot bis zu 600 s; bei `concurrency=1` (Default) wartet die Queue komplett.

**Optionen:**
- A) Nichts ändern — Sync bleibt Default (dokumentiert)
- B) Opt-in Async-Modus: `docling.async=true` → POST `/v1/chunk/hybrid/file/async` → `task_id` → `GET /v1/status/poll/{task_id}` (`wait`-param) → `GET /v1/result/{task_id}` → Mapping auf gleiches `{ chunks, document }`
- C) Async immer (als Breaking-Change)

**Entscheidung: B** — opt-in (Default `async=false`), keine Verhaltens-Änderung für bestehende Installationen. Abdeckung: eigene Phase 4 + eigene Tests (`ChunkAsyncClient` hinter `DoclingProcessor.chunk()` — Interne Architektur bleibt `chunk()`).

**Async-Implementationsskizze (Phase 4):**
1. POST `/v1/chunk/hybrid/file/async` (gleicher Form-Body) → `task_id`
2. Poll-Loop `GET /v1/status/poll/{task_id}?wait={timeoutSec}` — 5 s Backoff, max. ein Timeout (`timeoutSec`), max. 3 consecutive failures
3. Bei `success` → `GET /v1/result/{task_id}` → `ChunkDocumentResponse` (gleicher Shape wie Sync) — `{ chunks, documents[0].content }` damit extractImages funktioniert
4. Bei `failure`/`timeout` → Retry-Kandidat (wie Sync)
5. **Achtung:** `wait`-Wait-Parameter für long-poll; bei `timeout`/`abort` best-effort cleanup wie Punkt 2

### Punkt 7 — Integrationstests fehlen

**Problem:** `doclingProcessor.test.js` (unit, Fakes) deckt die Logik, nicht das System; Docling ↔ Qdrant ↔ MariaDB ↔ ImageStore ist nur manuell getestet.

**Entscheidung:** Integrationstest-Datei `server/test/doclingProcessingIntegration.test.js` mit testcontainers (MariaDB + Qdrant) + **Fake-docling-serve** (lokaler Test-HTTP-Server, kein Modell-Download):
- echte MariaDB (testcontainers) via `Database` + `FileStore` + `ImageStore`
- Fake-docling: `POST /v1/chunk/hybrid/file` antwortet mit 2 Chunks + 1 Bild (data-URI) — kein realer docling-serve, keine Modelle
- Qdrant: `testcontainers` + `QdrantService` (ECHTE Instanz in Docker) — `upsert`/`deleteBySource`/`listCollections`
- Szenario: create → `done` + Chunks in Qdrant + Bilder in `file_images` + Disk-Objekt; modify (force) → kein Orphan-Duplikat; delete → tombstone + Qdrant leer + Bilder weg
- **Skip:** wenn kein Docker-Daemon (`describe.skipIf(!DOCKER_OK)` wie `fileStoreIntegration.test.js`)

**Randnotiz:** Real-docling-serve als Integrationstest bleibt bewusst **out of scope** (Modell-Downloads, GPU, 500+ MB pro Run) — Fake-docling deckt die API-Form ab, docling-serve selbst wird manuell in compose verifiziert.

### Punkt 8 — `noRetry`-Kommentar

**Nur Doku:** Kommentar im `chunk()`-Error-Pfad ergänzt um die FileQueue-Konsumption (`err.noRetry` → kein Retry) — keine Funktionsänderung.

## 4. Status-Ownership-Vertrag (Punkt 4, detailliert)

| Event | Wer schreibt den `files`-Status | Wer schreibt sonst |
|---|---|---|
| `enqueue` (create/modify/delete) | FileService → `pending` | (Metadata: nichts) |
| `retry` → `pending` | FileService → `pending` | (`retries+1`, `retryAt`) |
| `retry-errored` | FileService → `pending` | (retries=0) |
| `start` | FileService → `processing` (+ `startedAt`) | (durch processor: `processing`-Upsert vor docling mit Metadata) |
| Processing erfolgreich | **Processor** → `done` (+ `chunkCount`, `imageCount`, `processingDurationMs`, `processedAt`) | FileService: nichts |
| Skip (zu groß) | **Processor** → `skipped` (+ `size/mtime/ctime`) | FileService: nichts |
| Skip (mtime unverändert) | **Processor** → `skipped` | FileService: nichts |
| Cancel (abort) | FileService → `pending` (NEU, Punkt 2/4-Fix) | Processor: nichts |
| Error (endlich) | FileService → `error` (+ `finishedAt`) | Processor: nichts (size bleibt) |
| Delete | **Processor** → `deleted` (Tombstone) | FileService: nichts (delete übersprungen) |

**Vertrags-Regeln:**
1. **Terminal-Status ist immer der letzte Write** — der Processor-Terminalzustand (`done`/`skipped`/`deleted`) darf nicht von einem nachfolgenden FileService-Status überschrieben werden.
2. **FileService schreibt `pending`/`processing`/`error`/`cancel` sofort** (nicht fire-and-forget — await im Handler).
3. **delete-Events werden von FileService übersprungen** (Processor markiert `deleted`).
4. Pre-docling-Upsert bleibt (Size-Fix "0 Bytes") — Processor schreibt `processing` (nicht `pending`) — konsistent mit `start`-Markierung.
5. `cancelled`/`cancel` → `pending` (NEU).

## 5. Phasen & Arbeitspakete

### Phase 1 — Konsolidierung klein (1–2 Tage, niedrig-Risiko)

| # | Aktion | Datei(en) | Tests |
|---|---|---|---|
| 1.1 | `mergePeers`-Config: `DOCLING_MERGE_PEERS` (Default `true`), Validierung (boolean), `chunk()` → `String(mergePeers)`, UI-Checkbox + i18n-Keys (`settings.docling.mergePeers` + hint) | `server/src/Config.js` (`DOCLING_PARAMS` + `validateSettings`), `server/src/Services/File/DoclingProcessor.js`, `frontend/src/components/settings/DoclingSettings.jsx`, `frontend/src/locales/{en,de,it}.json` | `config.test.js` (Default + Override + Boundary false), `doclingProcessor.test.js` (Feld gesendet bei true/false; Default true bei fehlendem Feld) |
| 1.2 | `batchSize`-Config: `DOCLING_BATCH_SIZE` (Default `150`), Validierung (1–1000), UI-Feld (Number, min 1, max 1000), i18n-Keys | `server/src/Config.js` (`DOCLING_PARAMS` + `validateSettings`), `frontend/src/components/settings/DoclingSettings.jsx`, `frontend/src/locales/{en,de,it}.json` | `config.test.js` (Default, Override, boundary 0 → Fehler, boundary 1001 → Fehler), `doclingProcessor.test.js` (Batch-Trigger bei kleiner Test-batchSize) |
| 1.3 | `chunk()`-Kommentar-Fix (`noRetry`-Konsumption) | `server/src/Services/File/DoclingProcessor.js` | — |
| 1.4 | `noRetry`-Doku in `.docs/DOCS/DOCS_DOCLING_PROCESSOR.md` Abschnitt 9 anpassen | `.docs/DOCS/DOCS_DOCLING_PROCESSOR.md` | — |
| 1.5 | Doku-Hinweis: neue Configs `docling.mergePeers` + `docling.batchSize` in `.docs/DOCS/DOCS_DOCLING_PROCESSOR.md` (Config-Tabelle + Abschnitt 6) | `.docs/DOCS/DOCS_DOCLING_PROCESSOR.md` | — |

### Phase 2 — Prozessor-Härtung (2–3 Tage, Kern)

| # | Aktion | Datei(en) | Tests |
|---|---|---|---|
| 2.1 | `QdrantService.upsertBatch(points[])` (Vorlage `upsert()`, ID-Berechnung pro Punkt, Collection auto-create) — 1 Call pro Datei bzw. Batch bei >150 Points | `server/src/Services/QdrantService.js` | `qdrant.test.js` (Batch-Call, 1 Call bei 1 Punkt, IDs, Collection-Auto-Create) |
| 2.2 | `DoclingProcessor` — Points sammeln, **ein** `upsertBatch()` am Ende; Batch-Fallback (> batchSize → Batches à batchSize); Progress bleibt | `server/src/Services/File/DoclingProcessor.js` | `doclingProcessor.test.js` (2.2-Tests: 1 Batch-Call bei ≤ batchSize Points, N Batches bei > batchSize — via kleiner Test-batchSize; Abort → 1× deleteBySource) |
| 2.3 | Abort/Error mid-Loop → best-effort `deleteBySource` im catch **nur im Batch-Fallback**; rethrow (ursprünglicher Fehler); sonst kein Cleanup nötig | `server/src/Services/File/DoclingProcessor.js` | `doclingProcessor.test.js` (abort → 1× deleteBySource; Batch-Fallback mid-Loop → 2× deleteBySource) |
| 2.4 | Skip bei zu großem File: Inklusiv-Cleanup (Qdrant + Bilder + Upsert) | `server/src/Services/File/DoclingProcessor.js` | `doclingProcessor.test.js` (skip → upsert mit chunkCount=0 + images.deleteByFile + deleteBySource) |
| 2.5 | FileService: `cancelled`/`cancel` → `pending`; `_markFileError`/`_markFileStatus` **await** | `server/src/Services/FileService.js` | `fileService.test.js` (cancel → status `pending`; Fehler-Pfad await) |

### Phase 3 — Integrationstests (1–2 Tage, Qualität)

| # | Aktion | Datei(en) | Tests |
|---|---|---|---|
| 3.1 | `doclingProcessingIntegration.test.js` (testcontainers MariaDB + Qdrant + Fake-docling-Server) | `server/test/doclingProcessingIntegration.test.js` | neues Testfile: create → `done` + Qdrant-Chunks + ImageStore (Disk + DB) + modify(force) → 0 Orphans + delete → Tombstone + Qdrant leer + Bilder weg |
| 3.2 | `qdrant.test.js`: `upsertBatch`-Abdeckung bei 3.1 neu | `server/test/qdrant.test.js` | gleich |

### Phase 4 (optional, opt-in) — Async-Pipeline

| # | Aktion | Datei(en) | Tests |
|---|---|---|---|
| 4.1 | `docling.async` Config + Validierung (Default `false`) | `server/src/Config.js` | `config.test.js` |
| 4.2 | Async-Chunking-Client (`chunkAsync` hinter gleichem `chunk()`-Interface) | `server/src/Services/File/DoclingProcessor.js` (oder `server/src/Services/DoclingAsyncClient.js`) | `doclingProcessor.test.js` / neu: task_id → poll → result; failure/timeout → Retry; abort |
| 4.3 | Settings-UI-Checkbox | `frontend/src/components/settings/DoclingSettings.jsx` + i18n | — |

**Non-Ziele:** Async als Default-Umschaltung (Phase 4 ist Opt-in), neue Chunking-Strategien, Batch-Embedding mit Parallelismus, Bild-Reprocessing.

## 6. Akzeptanzkriterien & Verifikation

- Alle Phase-2-Änderungen: `npm test` (server) grün — inkl. neuer/aktualisierter Tests
- Phase 3: `npm test` grün inkl. Integration (Skipped ohne Docker — kein Failure)
- Phase 1/2: `docker exec rag-qdrant-mcp /bin/sh -c "npm test"` (nach AGENTS.md-Konvention) für den Docker-Umgebung-Build
- Status-Ownership-Vertrag: `fileService.test.js` + `doclingProcessor.test.js` verifizieren Schichtung (pending/processing/error/cancel → nach Terminal)
- Edge-Cases: 0-Chunks create (done + 0 Bilder), zu großes File (cleanup), abort mid-loop (tombstone-clean), mtime-skip (keine Neuverarbeitung), force (deleteBySource + neu), delete (tombstone + cleanup)

## 7. Risiken & Mitigationen

| Risiko | Mitigation |
|---|---|
| Single-Upsert = all-or-nothing pro Datei (bei Fehler gehen alle Chunks verloren, Orphan-Schutz lief vorher) | Abort-Check bleibt im Loop; bei Fehler: rethrow; im Batch-Fallback: best-effort cleanup |
| Ungültige `batchSize`-Werte (0, negativ, >1000) | `validateSettings` → 400 `invalid_settings`; Default 150 |
| Inklusiv-Cleanup bei Skip löscht vorher vorhandene Daten (modify → skipped) | Akzeptiert (Status-Konsistenz); Test 2.4 verifiziert |
| Async-Pipeline (Phase 4) — Poll-Backoff-Fehler | Default `async=false`; dokumentierte Fehlerbehandlung |
| Phase-3 Integration — testcontainers-Flakiness | wie `fileStoreIntegration.test.js`: `describe.skipIf(!DOCKER_OK)`; `wait`-State (`Wait.forLogs`) wie dort |
| Cancel → `pending` → User sieht beim nächsten Tick `pending` (UI-Eindruck) | Akzeptiert (queued-Job mit 0 Retries); Status ist korrekt |
| Bestehende Unit-Tests brechen durch Upsert-Änderung (z. B. `upsert` statt 1× `upsertBatch`) | Alle relevanten Tests aktualisieren; Commit-Scope klar |

## 8. Verifikations-Checklist

- [ ] Phase 1: `mergePeers` + `batchSize`-Config (env/config/UI) + Kommentar-Fix + Doku-Update (Config-Tabelle + Abschnitt 6 der Doku)
- [ ] Phase 2: `upsertBatch` (1/Datei + konfigurierbarer Batch-Fallback) + Cleanup (nur Batch-Fallback) + Skip-Cleanup + Cancel-Handling
- [ ] Phase 3: `doclingProcessingIntegration.test.js` (MariaDB + Qdrant + Fake-docling)
- [ ] Phase 4 (optional): opt-in Async-Pipeline
- [ ] `npm test` grün (Docker: `docker exec rag-qdrant-mcp /bin/sh -c "npm test"`)
- [ ] `.HANDOFF_STATE.md` aktualisiert (falls während der Umsetzung)
