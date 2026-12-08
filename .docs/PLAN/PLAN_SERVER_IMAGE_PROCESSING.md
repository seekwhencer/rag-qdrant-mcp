# Plan Server Image Processing (LLM-Bildanalyse + strukturierte Tabellenerfassung)

Ziel: Die bereits extrahierten Bilder (`file_images` + Disk) **per Vision-LLM analysieren**.
zweierlei Ausgabe:

1. **Bildbeschreibung** (Text) → wie ein normaler Chunk in Qdrant indexiert (semantische Suche).
2. **Tabellen** → **strukturiert als JSON** in MariaDB speichern und **strukturiert abrufbar** machen (REST + MCP + SQL).

Zusätzlich wird die **bidirektionale Verknüpfung Text ↔ Bild** mit umgesetzt: Text-Chunks
erhalten Anker auf referenzierte Bilder (`referenced_image_ids`), Bild-Chunks verweisen
auf den umgebenden Text (`linked_text_ids`). Die Verknüpfung wird zur Retrieval-Zeit
aufgelöst, damit ein Treffer auf Text den visuellen Kontext mitliefert und umgekehrt.

Dafür wird eine **eigene Verarbeitungsstufe** ("Bild-Analyse-Queue") benötigt — die Bildanalyse läuft **nicht** synchron im Docling-Job.

Das Frontend bekommt eine **eigene Seite `/images`** mit Analyse-Queue-Listing und
Analyse-Liste (analog FilesPage: Stats → Queue → Liste) sowie **Live-Updates per
WebSocket** über einen eigenen Endpunkt `/images`.

Status: **Umgesetzt** — die Schritte 1–11 des Workflow-Abschnitts 16 sind abgeschlossen
und E2E-verifiziert (2026-12-07). Offener Folgeschritt (nicht Teil dieses Workflows):
Retrieval-Integration — `ImageLinker.resolveLinks`/`dedupeResults` sind noch nicht in
`SearchService.searchAndReturnChunks` verdrahtet.

---

## 1. Ist-Zustand (verifiziert)

| Baustein | Status | Relevanz |
|---|---|---|
| `FileWatcher` → `FileQueue` → `DoclingProcessor` | vorhanden | erzeugt Bilder (`images.save()`) |
| `ImageStore` (`file_images` + Disk `data/images/<fileHash>/<name>`) | vorhanden | Bilder + Metadaten (hash, page, caption, w/h) |
| `VisionService.describe(image, prompt)` | vorhanden, **wird nirgends aufgerufen** | Wiederverwendbar; braucht JSON-Modus |
| `QdrantService.upsertBatch/deleteBySource` | vorhanden | Beschreibung/Tabellen-Text als Punkte indexierbar; `deleteBySource` räumt mit auf |
| `LlmStatusService` (vision-Gruppe) | vorhanden | Vision-Endpunkt-Status im Dashboard |
| MCP-Tools `list_images` / `get_image` | vorhanden | Analyse-Ergebnisse müssen dahinter abrufbar sein |
| REST `/api/files/images[?path]`, `/api/files/images/data?hash` | vorhanden | Analyse-Endpunkte schließen sich an |
| Config-Gruppe `vision` (api/url/model/key) | vorhanden | Endpoint-Konfiguration vorhanden, Verhaltens-Keys fehlen |

**Wichtige Fakten:**
- Bild-Identität ist deterministisch: `hash = SHA-256(file_path + '/' + image_name)` (`ImageStore.hashOf`). Die Analyse kann sich an diesem Hash orientieren — kein neuer Identifier nötig.
- `ImageStore.save()` ist **delete-first**: Bei Re-Processing (Datei geändert) werden `file_images`-Zeilen gelöscht und neu eingefügt. Die Analyse-State-Tabelle muss diesen Zyklus überstehen (FK-CASCADE → Re-Analyse, siehe Abschnitt 4/5).
- Docling extrahiert **native Tabellen** bereits selbst als Markdown-Chunks (`chunking_use_markdown_tables`). Die LLM-Analyse zielt auf **Tabellen innerhalb von Bildern** (gescannte Tabellen, Screenshots) — das strukturiert docling nicht. Beide Wege ergänzen sich, kein Ersatz.
- `VisionService` spricht OpenAI-kompatible APIs **und** Ollama an — beide können strukturierten Output erzwingen (`response_format` bzw. `format: 'json'`).

---

## 2. Kernentscheidungen

1. **Eigene Verarbeitungsstufe, nicht im Docling-Job.** Vision-Calls dauern Sekunden pro Bild; sie würden den Datei-Pipeline blockieren und die Retry-Semantik vermischen (docling-Retry vs. Vision-Retry). Die Bildanalyse wird **asynchron am Ende des Docling-Jobs** angestoßen — **nach** `images.save()` **und** nach `qdrant.upsertBatch()`. **Race-Schutz:** `DoclingProcessor.processUpsert()` ruft `qdrant.deleteBySource(job.path)` vor dem Upsert auf; würde `enqueueImages()` schon nach `images.save()` aufgerufen, könnte ein schneller Vision-Call seinen Qdrant-Punkt schreiben, den `deleteBySource` unmittelbar danach wieder löscht. `enqueueImages()` wird deshalb erst nach dem `upsertBatch()`-Aufruf ausgeführt (Position im Code: am Ende des Success-Pfads).

2. **Queue = DB-Zustand, keine zweite Job-Tabelle.** Ein `image_analyses`-Tabelle mit `status`-Spalte **ist** die Queue (pending/processing/done/error). Bilder sind bereits persistiert und deterministisch identifizierbar → eine separate Job-Tabelle (wie `file_queue`) würde State duplizieren und Divergenz-Risiko erzeugen. Crash-Recovery ist trivial (`processing` → `pending` beim Start), Re-Analyse = Status zurücksetzen.

3. **Beschreibung → Qdrant-Chunk** (wie vom User vorgeschlagen): Der Beschreibungstext wird embedded und als eigener Punkt indexiert (`kind: 'image_description'`). Damit ist Bildinhalt über die bestehende RAG-Suche auffindbar, inkl. Zitat (`source`/`path`).

4. **Tabelle → strukturiert in MariaDB** (`table_json JSON`-Spalte): MariaDB ist der strukturierte Store der Wahrheit — abfragbar per SQL (JSON-Funktionen), REST und MCP. **Zusätzlich** wird eine Markdown-Repräsentation der Tabelle als Qdrant-Punkt (`kind: 'image_table'`) indexiert, damit Tabelleninhalte **semantisch** durchsuchbar sind. JSON in Qdrant-Payloads wäre nicht querybar — daher Dual-Store mit klarer Aufgabenteilung.

5. **Ein Vision-Call pro Bild**, JSON-Modus erzwungen, zod-Validierung, Fallback auf Klartext-Beschreibung (degradation statt Fehler).

6. **Opt-in**: `vision.analyzeImages` Default `false` — kein unnötiger Token-Verbrauch für Bestandsdokumente.

7. **Eigener WS-Endpunkt `/images` + eigene Frontend-Seite `/images`** (nicht Abschnitt in
   FilesPage): konsistent zum bestehenden Muster (je Domain ein WS-Endpunkt: `/logs`,
   `/dashboard`, `/files`) und an die FilesPage-Struktur angelehnt (Stats → Queue → Liste).

8. **Bidirektionale Verknüpfung Text ↔ Bild** (Leitfaden): Text-Chunks tragen `referenced_image_ids`
   (Bilder, auf die der Text verweist — z. B. via `[IMAGE_REF: …]`-Anker im Markdown),
   Bild-Analysen tragen `linked_text_ids` (Text-Chunks mit umgebendem Kontext). Beide Richtungen
   werden zur Retrieval-Zeit aufgelöst (Abschnitt 6b), damit ein Text-Treffer den visuellen Kontext
   mitliefert und ein Bild-Treffer den fachlichen Rahmen.

---

## 3. Architektur & Datenfluss

```
DoclingProcessor.processUpsert()
   │  ... chunking → images.save() → deleteBySource → upsertBatch ...
   │  ... Text-Chunks mit referenced_image_ids anreichern (siehe 6b) ...
   ▼
ImageAnalysisService.enqueueImages(path)          [NEU — Event-Trigger, NACH upsertBatch]
   │
   ▼
 image_analyses (DB)  ═══════════ die Queue ═══════════
    status: pending ──► processing ──► done ──► indexed_at = now()
                │             │            │        (erst nach erfolgreichem Qdrant-Upsert)
                │             │            └─► description + table_json (DB)
                │             │            └─► linked_text_ids (Text-Chunks mit Kontext)
                │             │            └─► embed ──► Qdrant-Punkt
                │             │                  (kind: image_description | image_table)
                │             └─ Fehler ─► Retry (retry_at) ─► pending
                └─ Sweep-Timer + Startup-Reset finden verwaiste/abgebrochene Bilder
                          │   und: done + indexed_at IS NULL ──► Reindex-Pass (ohne Vision-Call)
                          ▲
                          └─ ImageStore.resolveByHash(hash) → Disk-Read → VisionService
```

**Reihenfolge pro Bild (Worker):**
1. `ImageStore.resolveByHash(hash)` → `absPath` (Traversal-Guard sitzt bereits dort).
2. Datei lesen → Base64/Data-URI.
3. `VisionService.describeStructured(image, { prompt, context })` → JSON (OpenAI `response_format` / Ollama `format: 'json'`).
4. zod-Validierung; bei Fehlschlag 1× Retry, dann Fallback: Rohtext als `description`, `is_table=false`.
5. `linked_text_ids` bestimmen: Text-Chunks derselben Seite, die den Bild-Anker referenzieren (`referenced_image_ids` enthält den Hash) — Fallback: Text-Chunks derselben Seite (±`linkFallbackPages` Seiten, Default ±1).
6. DB-Update: `description`, `is_table`, `table_json`, `linked_text_ids`, `status='done'`, `retries=0` (der Retry-Zähler bezieht sich ab jetzt nur noch auf die Index-Phase).
7. Embedding + Qdrant-Upsert gemäß `vision.analysisIndexTargets` (`description` | `table` | `both`): Beschreibung (`kind: image_description`) und/oder Tabellen-Markdown (`kind: image_table`), `source = path`.
8. `indexed_at = now()` — erst **nach** erfolgreichem Qdrant-Upsert. Bricht der Prozess zwischen Schritt 6 und 8 ab, findet der Sweep die Zeile über `done + indexed_at IS NULL` und startet den **Reindex-Pass** (nur Schritt 7+8, ohne Vision-Call).

**Cleanup (bestehend, automatisch):**
- Datei löschen/re-processen → `ImageStore.deleteByFile()` → `file_images`-Zeilen weg → FK-CASCADE löscht Analysen → Sweep legt neue `pending`-Zeilen an → Re-Analyse.
- Qdrant: `deleteBySource(path)` entfernt Beschreibungs-/Tabellen-Punkte mit (identisches `source`-Payload wie Text-Chunks).

**Live-Updates:** `ImageAnalysisService` broadcastet Snapshot + Single-Events an den
WebSocket-Endpunkt `/images` — die Frontend-Seite `/images` aktualisiert Queue + Liste
in Echtzeit (Abschnitt 10).

---

## 4. Queue-Design (Empfehlung + Alternativen)

### 4.1 Empfehlung: State-based Queue (`image_analyses.status`)

**Dispatcher (`ImageAnalysisService`):**
- `start()`: Startup-Reset (`processing` → `pending`, nur beim ersten DB-Connect — Muster `_resetProcessingOnStartup` aus `FileService`), Config-Change-Listener, Sweep-Timer (`analysisPollIntervalSec`).
- `enqueueImages(path)`: von `DoclingProcessor` **am Ende des Success-Pfads** aufgerufen (nach `images.save()` **und** nach `qdrant.upsertBatch()`, nicht früher — Race mit `deleteBySource`) — legt `pending`-Zeilen für Bilder ohne Analyse an und stößt sofortigen Dispatch an (keine Wartezeit bis zum nächsten Sweep).
- **Atomic Claim**: Kandidaten per `SELECT` holen, dann bedingtes `UPDATE image_analyses SET status='processing' WHERE id=? AND status='pending'` — `affectedRows === 0` → von einem anderen Worker claimt, überspringen. Korrekter Claim auch beiConcurrency > 1.
- **Concurrency** aus `vision.analysisConcurrency` (pro Tick gelesen — Muster `FileQueue.dispatch()`).
- **Retry**: Fehler → `retries++`; bei `retries < analysisMaxRetries` → `status='pending'`, `retry_at = now + analysisRetryDelaySec`; sonst `status='error'` + `error`-Message.
- **Pause/Resume**: Service-Methode `pause()`/`resume()` (Dispatcher stoppt; laufende Worker laufen zu Ende — Muster `FileQueue`).
- **Shutdown**: `stop()` stoppt Timer + Listener; laufende Worker bekommen AbortSignal (axios `signal`).

**Selbstheilung:** Der Sweep-Timer findet (a) Bilder ohne Analyse-Zeile (z. B. nach Crash zwischen `images.save()` und Enqueue, oder nach Re-Processing mit CASCADE), (b) hängende `processing`-Zeilen nach Neustart, (c) fällige `retry_at`-Zeilen, (d) **Reindex-Kandidaten**: `status='done'` aber `indexed_at IS NULL` (Crash zwischen DB-Update und Qdrant-Upsert).

**Reindex-Pass (Phase 2, ohne Vision-Call):** Für Zeile (d) wird nur der Qdrant-Part erneut ausgeführt — `description`/`table_json` kommen aus der DB, es wird neu embedded und per `upsertBatch()` geschrieben, danach `indexed_at = now()`. **Idempotent per Konstruktion:** Die Point-ID ist deterministisch (`sha256Hex(text + '\0' + source)` → `hashToUuid`, bestehende Konvention in `QdrantService.upsertBatch`) — gleicher Text ⇒ gleiche Point-ID ⇒ Upsert überschreibt statt zu duplizieren. **Kein Vision-Call ⇒ keine Token-Kosten.** Schlägt der Qdrant-Upsert fehl, bleibt `indexed_at NULL` und `retry_at` bekommt Backoff; nach `analysisMaxRetries` Fehlversuchen in der Index-Phase → `status='error'` (`error='Qdrant-Index fehlgeschlagen'`) — die Analyse-Daten bleiben erhalten, `reanalyze` setzt `retries`/`indexed_at` zurück.

### 4.2 Geprüfte Alternativen (abgelehnt)

Geprüft und verworfen: synchron in `DoclingProcessor` (blockiert die Datei-Pipeline),
eigene Job-Tabelle analog `file_queue` (dupliziert persistierten State), `FileQueue`
direkt wiederverwenden (datei-zentriertes Job-Modell) und externer Worker
(überdimensioniert für Single-Instance).

---

## 5. DB (Migration `009_image_analyses.sql`)

```sql
CREATE TABLE IF NOT EXISTS image_analyses (
    image_hash   CHAR(64)        NOT NULL,           -- identisch zu file_images.hash
    file_id      BIGINT UNSIGNED NOT NULL,           -- FK → files.id (Query ohne JOIN)
    status       VARCHAR(16)     NOT NULL DEFAULT 'pending',
                                                        -- pending | processing | done | error | skipped
    retries      INT UNSIGNED    NOT NULL DEFAULT 0,
    retry_at     DATETIME(3)     NULL,
    description  TEXT            NULL,               -- LLM-Beschreibung (immer, auch bei Tabelle)
    is_table     TINYINT(1)      NOT NULL DEFAULT 0,
    table_json   JSON            NULL,               -- { title, headers[], rows[][] } oder { tables[] } bei analysisMultipleTables
    linked_text_ids JSON         NULL,               -- [text_point_id, ...] — bidirektionale Verknüpfung
    indexed_at     DATETIME(3)   NULL,               -- erfolgreicher Qdrant-Upsert (Reindex-Marker)
    model        VARCHAR(128)    NULL,               -- eingesetztes Vision-Modell
    error        VARCHAR(512)    NULL,
    created_at   DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    updated_at   DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                         ON UPDATE CURRENT_TIMESTAMP(3),
    PRIMARY KEY (image_hash),
    CONSTRAINT fk_image_analyses_image FOREIGN KEY (image_hash)
        REFERENCES file_images (hash) ON DELETE CASCADE,
    CONSTRAINT fk_image_analyses_file FOREIGN KEY (file_id)
        REFERENCES files (id) ON DELETE CASCADE,
    KEY idx_image_analyses_status (status),
    KEY idx_image_analyses_file_id (file_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

**Design-Punkte:**
- PK = `image_hash` (1:1 zu `file_images.hash`) — deterministisch, idempotent (`INSERT IGNORE`).
- FK auf `file_images.hash` mit `ON DELETE CASCADE`: Re-Processing (`ImageStore.save()` delete-first) löscht die Analyse automatisch → Bild wird neu analysiert. **Race-Schutz:** Worker prüft nach dem Vision-Call, ob die Zeile noch existiert (`UPDATE ... WHERE status='processing'` → `affectedRows 0` → Ergebnis verwerfen + Log).
- `table_json JSON`: MariaDB 11.8 unterstützt JSON nativ; Abfragen z. B. `JSON_EXTRACT(table_json, '$.rows')`. Bei `analysisMultipleTables=true` liegt die Struktur als `{ tables: [ {...}, ... ] }` vor (dann `JSON_EXTRACT(table_json, '$.tables')`).
- `linked_text_ids JSON`: Array von Qdrant-Point-UUIDs der umgebenden Text-Chunks (bidirektionale Verknüpfung, Abschnitt 6b). Wird vom Worker nach dem Vision-Call gesetzt.
- `indexed_at DATETIME(3) NULL`: Marker für "Qdrant-Punkt existiert". Wird erst **nach** erfolgreichem `upsertBatch()` gesetzt. `NULL` bei `status='done'` = Index-Phase noch nicht abgeschlossen (Crash-Fenster) → Sweep startet Reindex-Pass (Abschnitt 4.1). `reanalyze` setzt `indexed_at` zurück.
- **Status `skipped`**: Wird gesetzt, wenn `analyzeImages=true` aber `vision.url`/`vision.model` nicht konfiguriert sind — das Bild wird nicht analysiert, der Status signalisiert "bewusst übersprungen" statt "fehlgeschlagen". Kein Retry, kein Sweep-Eingriff.

**Migrations-Runner:** `migrate.js` läuft automatisch bei `Database.connect()` — keine Änderungen nötig.

---

## 6. LLM-Analyse (`VisionService` erweitern)

### 6.1 Neue Methode `describeStructured()`

```js
// VisionService.js — ergänzt bestehende describe()
async describeStructured(image, { prompt, context = {} } = {}) {
    const cfg = this.config;
    const model = cfg.modelName;
    const messages = [{ role: 'user', content: [ /* text + image wie describe() */ ] }];

    if (cfg.api === 'openai') {
        // strukturierten Output erzwingen
        return axios.post(`${base}/chat/completions`, {
            model, messages,
            temperature: cfg.analysisTemperature,
            max_tokens: cfg.analysisMaxTokens,
            response_format: { type: 'json_object' }
        }, { headers: this._authHeaders(), timeout });
    }
    // ollama
    return axios.post(`${base}/api/chat`, {
        model, messages, stream: false,
        format: 'json',
        options: { temperature: cfg.analysisTemperature, num_predict: cfg.analysisMaxTokens }
    }, { headers: this._authHeaders(), timeout });
}
```

Bestehende `describe()` bleibt unverändert (Rückwärtskompatibilität).

### 6.2 Prompt (Default, konfigurierbar über `vision.analysisPrompt`)

```
Du analysierst ein Bild aus einem Dokument.
Kontext: Datei "{path}", Seite {page}, Caption "{caption}".

Antworte AUSSCHLIESSLICH mit JSON in diesem Schema:
{
  "description": "Präzise, vollständige Beschreibung des Bildinhalts (2-4 Sätze)",
  "is_table": true|false,
  "table": null | {
    "title": "Tabellentitel oder null",
    "headers": ["Spalte1", "Spalte2", ...],
    "rows": [["Zelle1", "Zelle2", ...], ...]
  }
}

Regeln:
- "description" ist immer ausgefüllt — auch wenn es eine Tabelle ist.
- Nur eine Tabelle pro Bild; wenn mehrere, die dominanteste.
- Zellenwerte als Strings, exakt wie im Bild (keine Umrechnung, keine Korrektur).
- Kein Markdown, keine Kommentare außerhalb des JSON.
```

**Variant bei `vision.analysisMultipleTables=true`:** das Feld `table` wird zum Array `tables: [ {...}, ... ]` (alle erkannten Tabellen, nicht nur die dominante); `is_table` bleibt `true` wenn mindestens eine Tabelle erkannt wurde. Prompt-Regel "Nur eine Tabelle pro Bild" entfällt dann.

Kontext (Datei/Seite/Caption) verbessert die Qualität und wird aus `file_images`/`files` gespeist — abschaltbar über `vision.analysisIncludeContext` (dann nur Schema + Regeln, kein Datei-/Seiten-/Caption-Kontext im Prompt).

### 6.3 Validierung (zod — bereits Dependency)

```js
const TableSchema = z.object({
    title: z.string().nullable().optional(),
    headers: z.array(z.string()),
    rows: z.array(z.array(z.string()))
});
const AnalysisSchema = z.object({
    description: z.string().min(1),
    is_table: z.boolean(),
    table: TableSchema.nullable().optional()
});
// analysisMultipleTables=true → stattdessen: tables: z.array(TableSchema) (Pflicht, kann [] sein)
```

- Gültig → speichern. Ungültig → **1× Retry** mit zusätzlichem Hinweis ("Antworte erneut nur mit gültigem JSON"), dann Fallback: `description = Rohtext (gekürzt)`, `is_table = false`.
- Toleranz: Modell liefert `table` als Array-of-Arrays ohne `headers` → heuristisch normalisieren (erste Zeile = Headers) oder als Fehler behandeln (Entscheidung: strikt + Retry, sonst Fallback).

### 6.4 Markdown-Repräsentation für Qdrant

```js
function tableToMarkdown(table) {
    // | H1 | H2 |\n|---|---|\n| a | b |
}
```

Wird als `text` des Qdrant-Punkts embedded (semantische Suche über Tabelleninhalte).

---

## 6b. Bidirektionale Verknüpfung Text ↔ Bild

Ziel: Ein Text-Treffer liefert den visuellen Kontext mit; ein Bild-Treffer liefert den
fachlichen Rahmen. Die Verknüpfung wird **während der Ingestion** aufgebaut und zur
**Retrieval-Zeit** aufgelöst.

### 6b.1 Text → Bild (`referenced_image_ids`)

**Wo:** `DoclingProcessor.processUpsert()` — nach `images.save()`, vor `upsertBatch()`.

**Wie:** Docling-Chunks enthalten Markdown-Text, der auf Bilder verweist (z. B.
`![image_1](...)` oder `[IMAGE_REF: ...]`). Der Processor parst die Chunks auf
Bild-Referenzen und schreibt die zugehörigen `image_hash`-Werte in ein neues Feld
`referenced_image_ids` des Qdrant-Payloads.

**Regel:**
- Chunk-Text enthält `![...](...)` oder `[IMAGE_REF: ...]` → Referenz extrahieren.
- Referenz ist ein bekannter Bild-Name (`image_1.png`, etc.) → `image_hash` berechnen
  (`ImageStore.hashOf(path, name)`) und in `referenced_image_ids` aufnehmen.
- Keine Referenz → leeres Array (kein Fehler).

**Qdrant-Payload-Erweiterung (Text-Chunks):**

```js
{
    text,                    // unverändert (enthält Markdown mit Bild-Referenzen)
    path, source,
    headings, page_numbers, chunk_index, captions,
    referenced_image_ids: [], // NEU — Array von image_hash (leer wenn keine Referenz)
    kind: 'text'             // NEU — expliziter Chunk-Typ (Text-Chunks bisher ohne kind)
}
```

`QdrantService.upsertBatch()` reicht `referenced_image_ids` durch (additiv, rückwärtskompatibel).

### 6b.2 Bild → Text (`linked_text_ids`)

**Wo:** `ImageAnalysisService` Worker — Schritt 5 der Worker-Reihenfolge (Abschnitt 3).

**Wie:** Nach dem Vision-Call wird bestimmt, welche Text-Chunks den Bild-Anker referenzieren:

1. **Primär:** Alle Text-Chunks derselben Datei, deren `referenced_image_ids` den aktuellen
   `image_hash` enthalten (direkte Referenz).
2. **Fallback:** Wenn keine direkte Referenz existiert → Text-Chunks derselben Seite
   (±`linkFallbackPages` Seiten, Default ±1), sortiert nach `chunk_index`.

Die resultierenden Point-UUIDs werden in `image_analyses.linked_text_ids` gespeichert.

### 6b.3 Retrieval-Zeit-Auflösung

**Wo:** `SearchService.searchAndReturnChunks()` — nach der Qdrant-Suche.

**Schaltbar:** `vision.resolveImageLinks` (Default `true`) — `false` = Suche liefert nur die
direkten Treffer, keine Anreicherung (kein zusätzlicher Qdrant-/DB-Abruf).

**Ablauf:**

1. **Treffer ist Text-Chunk mit `referenced_image_ids`:**
   - Für jeden `image_hash`: Qdrant-Point mit `payload.image_hash === hash` laden
     (oder aus `image_analyses` per SQL).
   - Bild-Metadaten (Beschreibung, ggf. Tabelle) an das Ergebnis anhängen.

2. **Treffer ist Bild-Chunk (`kind: image_description` / `image_table`):**
   - `linked_text_ids` aus dem Payload lesen.
   - Für jede UUID: Qdrant-Point laden → Text-Chunks an das Ergebnis anhängen.

3. **Deduplizierung:** Chunks nach `(path, page_numbers)` gruppieren; wenn ein Bild sowohl
   direkt gefunden als auch über einen Text-Chunk referenziert wurde, nur einmal behalten.

4. **Token-Budgeting:** Maximal `vision.maxImagesPerResult` (Default 3) Bilder pro Suchergebnis als echte Bild-Payloads
   (sortiert nach Relevanz-Score); weitere nur als Text-Beschreibung. `0` = keine Bild-Payloads.

**Rückwärtskompatibilität:** Bestehende Text-Chunks ohne `referenced_image_ids` und ohne
`kind` funktionieren unverändert — die Auflösung ist optional und greift nur, wenn die
Felder vorhanden sind.

### 6b.4 MCP-Auflösung

`get_image_analysis(hash)` liefert zusätzlich `linked_text_chunks`: Array von
`{ path, page, text }` der verknüpften Text-Chunks (falls `linked_text_ids` gefüllt ist).

`search_documents` (bestehendes Tool) reicht `referenced_image_ids` und
`linked_text_ids` im Metadata-Block der Ergebnisse durch, damit der LLM-Konsument
die Verknüpfung selbst auflösen kann (optional — die Server-seitige Auflösung in
6b.3 ist die primäre).

### 6b.5 Bidirektionale Verknüpfung: Edge-Cases

| Szenario | Verhalten |
|---|---|
| Text-Chunk referenziert Bild, das noch nicht analysiert ist | `referenced_image_ids` enthält den Hash; Retrieval-Zeit: Qdrant-Point nicht gefunden → nur Text zurückgeben (kein Fehler) |
| Bild-Analyse fertig, aber Text-Chunk wurde zwischenzeitlich gelöscht | `linked_text_ids` enthält verwaiste UUIDs; Retrieval-Zeit: Qdrant-Point nicht gefunden → überspringen |
| Mehrere Bilder im selben Chunk referenziert | Alle Hashes in `referenced_image_ids`; Retrieval-Zeit: alle laden, Deduplizierung greift |
| Bild ohne direkte Text-Referenz | Fallback: Seitennachbarschaft (±`linkFallbackPages` Seiten); wenn auch das leer ist → `linked_text_ids = []` |
| Re-Processing: Text-Chunks geändert, Bilder gleich | `referenced_image_ids` der neuen Text-Chunks wird neu berechnet; alte `linked_text_ids` in `image_analyses` werden beim nächsten Vision-Call neu gesetzt |

---

## 7. Datenspeicherung (Antwort auf "wie werden die Daten gespeichert?")

| Ausgabe | Ort | Abruf | Begründung |
|---|---|---|---|
| **Bildbeschreibung** | `image_analyses.description` (DB) **+ Qdrant-Punkt** `kind: image_description` | REST/MCP (Detail), Qdrant-Suche (semantisch) | DB = Wahrheit; Qdrant = Suche. Genau der vom User vorgeschlagene Weg: "als Text gechunked" |
| **Tabelle (strukturiert)** | `image_analyses.table_json` (MariaDB JSON) | **SQL** (`JSON_EXTRACT`/`JSON_TABLE`), **REST**, **MCP** | Strukturiert und querybar — JSON in Qdrant wäre nicht abfragbar |
| **Tabelle (semantisch)** | Qdrant-Punkt `kind: image_table` (Markdown-Rendering) | Qdrant-Suche | Damit "Welche Tabelle zeigt X?" über die bestehende Suche funktioniert |
| **Analyse-Status/Queue** | `image_analyses.status` | REST (Liste), Dashboard (später) | Die Queue ist der DB-Zustand (Abschnitt 4) |

**Qdrant-Payload (Bestandshape + neue Felder):**

```js
{
    text,                    // Beschreibung bzw. Tabellen-Markdown
    path, source,            // = Dateipfad → deleteBySource räumt mit auf
    headings: [],
    page_numbers: [page],
    chunk_index: null,
    captions: [caption],
    kind: 'text' | 'image_description' | 'image_table',  // NEU (optional, bestehende Punkte ohne kind bleiben gültig)
    image_hash,              // NEU → Verknüpfung zurück zum Bild (MCP/REST)
    referenced_image_ids,    // NEU (nur Text-Chunks) → Array von image_hash
    linked_text_ids          // NEU (nur image_analyses, nicht im Qdrant-Payload)
}
```

`QdrantService.upsertBatch()` muss diese Felder durchreichen (additiv, rückwärtskompatibel — bestehende Aufrufer senden sie nicht).

**Strukturierter Abruf der Tabellen (Beispiele):**

```sql
-- Alle Tabellen einer Datei
SELECT fi.image_name, ia.table_json
FROM image_analyses ia
JOIN file_images fi ON fi.hash = ia.image_hash
JOIN files f ON f.id = ia.file_id
WHERE f.path = 'report.pdf' AND ia.is_table = 1;

-- Einzelne Zelle / Filter
SELECT JSON_UNQUOTE(JSON_EXTRACT(ia.table_json, '$.rows[0][1]'))
FROM image_analyses ia WHERE ia.image_hash = '<hash>';
```

**Bewusst NICHT jetzt:** normalisierte Tabellen-Zellen-Tabelle (`image_table_cells`) für relationale Analytics — `JSON`-Spalte + MariaDB-JSON-Funktionen decken den Bedarf; Normalisierung als späterer Schritt, falls echte SQL-Analytics gebraucht werden.

---

## 8. Config (`vision`-Gruppe erweitern)

| Key | Env | Typ | Default | Bedeutung |
|---|---|---|---|---|
| `analyzeImages` | `VISION_ANALYZE_IMAGES` | boolean | `false` | Bild-Analyse an/aus (Opt-in) |
| `analysisConcurrency` | `VISION_ANALYSIS_CONCURRENCY` | integer | `1` | parallele Vision-Calls |
| `analysisPollIntervalSec` | `VISION_ANALYSIS_POLL_INTERVAL_SEC` | integer | `10` | Sweep-Intervall |
| `analysisMaxRetries` | `VISION_ANALYSIS_MAX_RETRIES` | integer | `3` | Retries pro Bild |
| `analysisRetryDelaySec` | `VISION_ANALYSIS_RETRY_DELAY_SEC` | integer | `10` | Retry-Verzögerung |
| `analysisTimeoutSec` | `VISION_ANALYSIS_TIMEOUT_SEC` | integer | `120` | Timeout pro Vision-Call |
| `analysisPrompt` | `VISION_ANALYSIS_PROMPT` | string | (Abschnitt 6.2) | Prompt (override möglich) |
| `analysisTemperature` | `VISION_ANALYSIS_TEMPERATURE` | number | `0` | Sampling-Temp pro Vision-Call (`0` = deterministisch, für strukturierte Extraktion) |
| `analysisMaxTokens` | `VISION_ANALYSIS_MAX_TOKENS` | integer | `1024` | Cap gegen Runaway-Generierungen bei Riesige-Tabellen |
| `analysisIncludeContext` | `VISION_ANALYSIS_INCLUDE_CONTEXT` | boolean | `true` | Datei/Seite/Caption in den Prompt einbeziehen (Qualität vs. minimale Prompts) |
| `analysisIndexTargets` | `VISION_ANALYSIS_INDEX_TARGETS` | enum | `both` | Was wird in Qdrant indexiert: `description` \| `table` \| `both` |
| `analysisMaxImageBytes` | `VISION_ANALYSIS_MAX_IMAGE_BYTES` | integer | `20` | Payload-Limit pro Bild (MB) — Guard gegen API-Limits bei Riesige-Bildern; kein Re-Encode |
| `analysisMultipleTables` | `VISION_ANALYSIS_MULTIPLE_TABLES` | boolean | `false` | Mehrere Tabellen pro Bild extrahieren (`tables[]`-Array im JSON) statt nur der dominanten |
| `resolveImageLinks` | `VISION_RESOLVE_IMAGE_LINKS` | boolean | `true` | Bidirektionale Verknüpfung zur Retrieval-Zeit auflösen (Text-Treffer → Bildkontext, Bild-Treffer → Textkontext) |
| `maxImagesPerResult` | `VISION_MAX_IMAGES_PER_RESULT` | integer | `3` | Token-Budget: max. Bilder pro Suchergebnis als echte Bild-Payloads (Abschnitt 6b.3) |
| `linkFallbackPages` | `VISION_LINK_FALLBACK_PAGES` | integer | `1` | ±N Seiten Radius für den Fallback von `linked_text_ids` (Abschnitt 6b.2) |

- `validateSettings()`: Booleans/Integer-Grenzen wie bei den bestehenden Gruppen; `analysisPrompt` nicht leer; `analysisTemperature` in `[0, 2]`; `analysisMaxTokens` ≥ 1; `analysisIndexTargets` ∈ {`description`, `table`, `both`}; `analysisMaxImageBytes` ≥ 1; `maxImagesPerResult` ≥ 0; `linkFallbackPages` ≥ 0.
- `vision` ist bereits in `runtimeKeys` → wirkt ohne Neustart.
- **Settings-UI:** `VisionSettings.jsx` → neue Felder + i18n de/en/it (`settings.vision.*`).

---

## 9. Zugriff (REST + MCP)

### REST

Neuer `ImagesRouter` (`/api/images/*`) für Liste/Detail/Re-Analyse/Queue-Steuerung —
Details und Endpunkt-Tabelle in **Abschnitt 10.2**. Die bestehenden
`/api/files/images*`-Endpunkte (Bild-Liste + Binär-Download) bleiben unverändert;
die neue Seite nutzt `/api/files/images/data?hash=…` für Thumbnails.

### MCP (`McpService` + Katalog)

- **Neu: `get_image_analysis(hash)`** → Text-JSON mit `description` + strukturierter `table` (für LLM-Konsumenten direkt verwertbar).
- **Erweiterung `list_images`**: pro Bild `analysis`-Status anhängen (`pending`/`done`/`error`), damit der LLM weiß, ob Analyse vorhanden ist.
- Katalog-Eintrag in `mcpToolDefinitions.js` (`requiresImages: true`) + Settings-UI (Enabled/Description) — bestehendes Muster.

### Frontend

Siehe **Abschnitt 10** — eigene Seite `/images` mit Queue-Listing und Analyse-Liste
(analog FilesPage) + Live-Updates per WebSocket.

---

## 10. WebSocket + Frontend (Bild-Analyse-Seite)

### 10.1 WebSocket-Endpunkt `/images` (neu: `server/src/WebSocket/ImagesWebSocket.js`)

Eigenes WS-Endpunkt nach dem Muster von `FilesWebSocket` (noServer-Modus, Upgrade-Routing
in `Router.setupUpgradeRouting()` → Zweig `pathname === '/images'`).

**Protokoll (JSON), analog `/files`:**

| Nachricht | Inhalt |
|---|---|
| `{ type: 'snapshot', data }` | Einmalig auf Connect — frischer Snapshot aus der DB |
| `{ type: 'update', data }` | Bei jeder Änderung (debounced ~100 ms) — slim Snapshot |
| `{ type: 'analysis', data }` | Single-Analyse-Upsert (Status-/Resultat-Wechsel) |
| `{ type: 'analysis:removed', hash }` | Analyse-Zeile verschwunden (Stale-Claim: Row zwischen Call und Update CASCADE-gelöscht) |
| `{ type: 'progress', hash, line, ts }` | Progress-Zeile pro Bild (Realtime, optional — wie Datei-Queue) |

**Snapshot-Shape (slim — KEINE Analyse-Liste, die kommt per REST):**

```js
{
    ts, enabled, paused, concurrency,
    store: { connected },
    stats: { pending, processing, done, error, images, tables },
    queue: [ // nur aktive Analysen (pending/processing/error), processing zuerst
        { hash, path, imageName, page, status, retries, error, enqueuedAt, startedAt, finishedAt }
    ]
}
```

- `stats.images` = Anzahl `file_images` (bestehender Count), `stats.tables` = Analysen mit `is_table=1`.
- `queue` = aktive Zeilen aus `image_analyses` (wie `file_queue`: done-Jobs bleiben NICHT in der Queue — sie sind Ergebnisse und stehen in der Liste).
- `ImageAnalysisService` übernimmt das `FileService`-Broadcast-Muster: `addListener(fn)`,
  debounced Broadcast (~100 ms), `getFreshSnapshot()` für neue WS-Clients, `refresh()` nach
  jedem Statuswechsel.

**Events:** Jede Status-Transition (enqueue/claim/done/error/retry) emittiert ein
`change`-Event → Broadcast. Stale-Claims (Zeile beim Update nicht mehr vorhanden) →
`analysis:removed`. Datei-Löschung schlägt automatisch im nächsten Snapshot durch
(FK-CASCADE → Zeile weg) + List-Refetch im Frontend.

### 10.2 REST-Endpunkte (neu: `server/src/Router/ImagesRouter.js`)

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/images/list?page&pageSize&sort&dir&q&status&isTable` | Paginierte + sortierte Analyse-Liste (JOIN `file_images` + `files` → path, imageName, page) |
| GET | `/api/images/detail?hash=` | Vollständige Analyse (description, table_json, model, error, Zeitstempel) |
| POST | `/api/images/reanalyze` | Body `{ hash }` (einzeln) oder `{ path }` (alle Bilder einer Datei) → Zeile(n) auf `pending`, `retries=0`, `indexed_at=NULL` |
| POST | `/api/images/queue/pause` | Dispatcher pausieren |
| POST | `/api/images/queue/resume` | Dispatcher fortsetzen |
| POST | `/api/images/queue/retry-errored` | Alle `error`-Zeilen → `pending` |

- Sort-Keys: `updatedAt` (Default, desc), `status`, `path`, `page`, `imageName`.
- Filter: `q` (LIKE auf path/image_name), `status` (kommagetrennte Liste), `isTable` (bool).
- Pagination/Sort/Filter exakt nach dem Muster von `/api/files/list` (`FileStore.listPage`).
- Route-Reihenfolge: `/api/images/*` vor generischen Routen (keine Kollision mit `/api/files/*`).

### 10.3 Frontend-Seite `/images` (neu)

Struktur spiegelnt `FilesPage` 1:1 (gleiche CSS-Klassen `files__*`, wo möglich):

```
ImagesPage
├── Header: Titel + Live/Offline-Indikator + "aktualisiert vor …"
├── Stats-Reihe: pending | processing | done | error | Bilder | Tabellen
├── Section "Analyse-Queue"  → ImageAnalysisQueueTable (aus WS-Snapshot)
│     Spalten: Datei · Bild · Seite · Status · Retries · Fehler · Zeit · Aktion (Re-Analyse bei error)
│     Optional aufklappbar: Progress-Log pro Bild (wie QueueTable)
└── Section "Analysen"       → ImagesTable (REST-Liste, server-seitig paginiert)
      Spalten: Thumbnail · Datei · Bild · Seite · Status · Tabelle (Badge) · Beschreibung (gekürzt) · Zeit
      Zeile aufklappbar → Detail: vollständige Beschreibung + gerenderte Tabelle + Modell/Fehler
      Filter: q, status, isTable · Sortierung wie FilesTable · Pagination (10/20/50/100/0)
```

**Neue Frontend-Dateien (alle nach bestehendem Muster):**

| Datei | Muster | Inhalt |
|---|---|---|
| `frontend/src/pages/ImagesPage.jsx` | `FilesPage.jsx` | Layout: Header + Stats + Queue + Liste |
| `frontend/src/hooks/useImagesStream.js` | `useFilesStream.js` | WS `/images` (Reconnect 2 s), Snapshot/Update/analysis/progress |
| `frontend/src/services/imageUpdates.js` | `fileUpdates.js` | Pub/Sub für Single-`analysis`-Events |
| `frontend/src/api/images.js` | `files.js` | listImages, getAnalysis, reanalyze, pause/resume/retryErrored |
| `frontend/src/components/images/ImageAnalysisQueueTable.jsx` | `QueueTable.jsx` | Queue aus Snapshot (Client-Pagination 25/Seite) |
| `frontend/src/components/images/ImagesTable.jsx` | `FilesTable.jsx` | REST-Liste + WS-Single-Events (upsert wenn auf Seite, sonst debounced Refetch 200 ms), memoisierte Zeilen |
| `frontend/src/components/images/ImageTableViewer.jsx` | neu | Rendert `table_json` (`{title, headers, rows}`) als HTML-Tabelle |

**Details:**
- **Thumbnail:** `<img src="/api/files/images/data?hash=…" loading="lazy">` — bestehender
  Endpunkt, keine neue Binär-Route.
- **Re-Analyse-Aktion:** Button pro Zeile (error/pending/done) → `POST /api/images/reanalyze`;
  Update kommt über den WS-Stream (Button bleibt bedienbar — wie `handleRequeue`).
- **Nav + Route:** `TopNav.jsx` → Link "Bilder" (`nav.images`); `App.jsx` → `<Route path="/images">`.
- **i18n (de/en/it):** `images.*` (title, subtitle, stats.*, queue.*, list.*, detail.*,
  status.*, empty.*, actions) + `nav.images`.
- **CSS:** bestehende `files__*`-Klassen wiederverwenden (`.files__table`, `.files__status--*`,
  `.files__pagination`, …); neue Klassen nur für Thumbnail-Zelle + Tabelle-Viewer.
- **Kein neuer State-Manager** (lokal `useState` + bestehendes Pub/Sub-Muster).

### 10.4 Live-Update-Ablauf

```
Worker (ImageAnalysisService)
   │ Status-Transition (claim/done/error)
   ▼
change-Event ──► refresh() ──► debounced Broadcast (~100 ms)
   │                          ├── 'update' (Snapshot: stats + queue)  → ImagesPage Stats + QueueTable
   │                          └── 'analysis' (Single-Row)             → imageUpdates-Pub/Sub → ImagesTable
   └── Stale-Claim erkannt ──► 'analysis:removed'                     → ImagesTable: Zeile raus + Refetch
```

---

## 11. Fehlerbehandlung & Edge-Cases

| Szenario | Verhalten |
|---|---|
| Vision-Endpunkt nicht konfiguriert/erreichbar | Service idle (wie `DoclingService` ohne URL); Jobs bleiben `pending`, kein Crash |
| Vision-Call schlägt fehl (5xx/Timeout) | Retry bis `analysisMaxRetries`, dann `status='error'` + `error`-Message; Re-Analyse per REST/MCP möglich |
| Modell liefert ungültiges JSON | 1× Retry mit Nachweis-Prompt → Fallback: Rohtext als `description`, `is_table=false` (kein Datenverlust) |
| Bild während Analyse gelöscht/re-processet | `UPDATE ... WHERE status='processing'` trifft 0 Zeilen → Ergebnis verwerfen + Log (kein Throw) |
| Datei gelöscht | FK-CASCADE entfernt Analyse; `deleteBySource` räumt Qdrant-Punkte auf |
| Datei geändert (modify) | `ImageStore.save()` delete-first → Analyse-Zeile CASCADE-gelöscht → Sweep legt `pending` neu an → Re-Analyse |
| Server-Neustart während `processing` | Startup-Reset `processing` → `pending` (nur erster DB-Connect, wie `FileService._resetProcessingOnStartup`) |
| Crash zwischen DB-Update (`done`) und Qdrant-Upsert | `indexed_at IS NULL` → Sweep startet Reindex-Pass (embed + upsert aus DB, kein Vision-Call, idempotent) |
| Qdrant down während Index-Phase | `indexed_at` bleibt `NULL`, `retry_at`-Backoff; Sweep wiederholt, bis Qdrant erreichbar ist; nach `analysisMaxRetries` → `status='error'` (Analyse-Daten bleiben erhalten) |
| Mehrere Bilder > Concurrency | Dispatcher claimt atomic; Rest bleibt `pending` |
| Riesige Bilder | `imagesScale` (docling) skaliert bereits; `analysisMaxImageBytes` (Default 20 MB) guarded vor API-Payload-Limits (Bild dann `error` statt hängendem Call); Vision-API-Limits beachten — kein `sharp`-Re-Encode (wie bei `get_image` entschieden) |
| `analyzeImages=false` | Keine Zeilen, keine Calls, kein Qdrant-Overhead (Verhalten wie heute) |
| Bestandsbilder (bereits extrahiert) | Sweep legt beim ersten Aktivieren `pending`-Zeilen an → automatische Nachanalyse |
| `analyzeImages=true` aber `vision.url`/`vision.model` leer | Zeilen erhalten `status='skipped'` — kein Retry, kein Sweep-Eingriff; Signal "bewusst übersprungen" statt "fehlgeschlagen" |
| Text-Chunk referenziert Bild, das noch nicht analysiert ist | `referenced_image_ids` enthält den Hash; Retrieval-Zeit: Qdrant-Point nicht gefunden → nur Text zurückgeben (kein Fehler) |
| Bild-Analyse fertig, aber Text-Chunk wurde zwischenzeitlich gelöscht | `linked_text_ids` enthält verwaiste UUIDs; Retrieval-Zeit: Qdrant-Point nicht gefunden → überspringen |

---

## 12. Tests

### `server/test/imageAnalysisStore.test.js` (neu, vitest + testcontainers wie `imageStore.test.js`)
- Anlegen/List/Setzen von Status (pending→processing→done/error)
- Atomic Claim: zwei gleichzeitige Claims → genau einer gewinnt
- Retry-Logik (`retries`, `retry_at`)
- FK-CASCADE: `file_images`-Zeile löschen → Analyse weg
- Startup-Reset: `processing` → `pending`
- Reindex-Kandidaten: `done` + `indexed_at IS NULL` werden gefunden; `indexed_at` wird nach erfolgreichem Upsert gesetzt

### `server/test/visionService.test.js` (erweitern)
- `describeStructured` sendet `response_format` (openai) bzw. `format: 'json'` (ollama)
- Timeout + Auth-Header

### `server/test/imageAnalysisService.test.js` (neu)
- Dispatch mit Concurrency; Claim-Semantik
- Retry nach Fehler; `error` nach Max-Retries
- Fallback bei ungültigem JSON
- `enqueueImages` legt Zeilen an + sofortiger Dispatch
- Race: Zeile zwischen Call und Update gelöscht → kein Throw
- `linked_text_ids` werden gesetzt (direkte Referenz + Fallback auf Seitennachbarschaft)
- Reindex-Pass: `done` + `indexed_at IS NULL` → Qdrant-Upsert **ohne** Vision-Call; `indexed_at` gesetzt
- Idempotenz: gleicher Beschreibungstext ⇒ gleiche Point-ID (kein Duplikat bei mehrfachem Reindex)
- Qdrant-Upsert-Fehler → `indexed_at` bleibt `NULL`, Retry über `retry_at`

### `server/test/doclingProcessor.test.js` (erweitern)
- `analyzeImages=true` → `imageAnalysisService.enqueueImages` wird **nach** `upsertBatch()` aufgerufen (nicht nach `images.save()`)
- `analyzeImages=false` → kein Aufruf
- Text-Chunks mit Bild-Referenzen erhalten `referenced_image_ids` im Payload

### `server/test/qdrant.test.js` / `searchService.test.js` (erweitern)
- `upsertBatch` reicht `kind`/`image_hash`/`referenced_image_ids` durch (bestehende Tests bleiben grün)
- `searchAndReturnChunks` löst `referenced_image_ids` auf (Text → Bild)
- `searchAndReturnChunks` löst `linked_text_ids` auf (Bild → Text)
- Deduplizierung: Bild nur einmal im Ergebnis, auch wenn über Text referenziert

### `server/test/mcpService.test.js` (erweitern)
- `get_image_analysis`: Treffer / unbekannter Hash / nicht analysiert
- `get_image_analysis`: `linked_text_chunks` gefüllt wenn `linked_text_ids` vorhanden
- `list_images`: `analysis`-Status pro Bild im Text

### `server/test/imagesRouter.test.js` (neu)
- `GET /api/images/list`: 200 + Pagination/Sort/Filter (q, status, isTable); 400 bei ungültigem pageSize
- `GET /api/images/detail`: 200 + vollständige Zeile; 404 bei unbekanntem Hash; 400 ohne hash
- `POST /api/images/reanalyze`: `{hash}` einzeln + `{path}` alle Bilder; 400 ohne Parameter
- `POST /api/images/queue/pause|resume|retry-errored`: Snapshot-Antwort + Statuswechsel

### `server/test/imagesWebSocket.test.js` (neu, wie `filesRouter`/WS-Muster)
- Connect → `snapshot`-Message (Shape: stats + queue)
- Statuswechsel → `update` + `analysis`-Message (debounced)
- Stale-Claim → `analysis:removed`

### E2E (manuell)
1. `analyzeImages=true`, PDF mit Bild-Tabelle in `storage/` → Job `done`, `imageCount > 0`.
2. DB: `image_analyses`-Zeile `done`, `table_json` gefüllt.
3. Qdrant: Punkte mit `kind: image_description`/`image_table` vorhanden.
4. Suche findet Tabelleninhalt; Zitat zeigt Datei + Seite.
5. MCP: `get_image_analysis(hash)` liefert strukturiertes JSON.
6. Datei ändern → Re-Analyse; Datei löschen → Analysen + Qdrant-Punkte weg.
7. Vision-Endpunkt stoppen → Jobs `pending`/`error`, kein Crash; Endpunkt kommt zurück → Verarbeitung läuft an.
8. Frontend `/images`: Queue + Liste erscheinen live (WS), Stats zählen mit, Re-Analyse-Button wirkt, Tabelle wird gerendert, Thumbnail lädt.

---

## 13. Dateien

### Neu
```
server/src/Models/ImageAnalysisStore.js          # DB-Model (Claim, Status, Retry, linked_text_ids)
server/src/Services/Image/ImageAnalysisService.js # Dispatcher/Worker (Queue-Semantik + Broadcast + linked_text_ids)
server/src/Services/Image/ImageLinker.js          # Bidirektionale Verknüpfung: Referenzen extrahieren, aufloesen
server/src/Router/ImagesRouter.js                # /api/images/* (list, detail, reanalyze, queue-Steuerung)
server/src/WebSocket/ImagesWebSocket.js          # WS-Endpunkt /images (snapshot/update/analysis/removed/progress)
server/src/db/migrations/009_image_analyses.sql
server/test/imageAnalysisStore.test.js
server/test/imageAnalysisService.test.js
server/test/imageLinker.test.js
server/test/imagesRouter.test.js
server/test/imagesWebSocket.test.js
frontend/src/pages/ImagesPage.jsx
frontend/src/hooks/useImagesStream.js
frontend/src/services/imageUpdates.js
frontend/src/api/images.js
frontend/src/components/images/ImageAnalysisQueueTable.jsx
frontend/src/components/images/ImagesTable.jsx
frontend/src/components/images/ImageTableViewer.jsx
```

### Geändert
```
server/src/Services/VisionService.js             # + describeStructured() (JSON-Modus)
server/src/Services/File/DoclingProcessor.js     # + enqueueImages() NACH upsertBatch(); + referenced_image_ids Extraktion
server/src/Services/QdrantService.js             # upsert/upsertBatch: optionale kind/image_hash/referenced_image_ids
server/src/Services/SearchService.js             # searchAndReturnChunks: bidirektionale Aufloesung (referenced_image_ids, linked_text_ids)
server/src/Services/McpService.js                # + get_image_analysis; list_images + Status; linked_text_chunks
server/src/Services/MCP/mcpToolDefinitions.js    # + Katalog-Eintrag
server/src/Router/index.js                       # ImagesRouter + ImagesWebSocket + upgrade-Routing /images
server/src/Services/FileService.js               # imageAnalysis-Service durchreichen (Wiring)
server/src/Server.js                             # ImageAnalysisService erzeugen + starten/stoppen
server/src/Config.js                             # vision-Gruppe: 15 neue Keys (7 aus Abschnitt 8 + 8 ergänzt) + Validierung
server/test/*                                    # Erweiterungen (Abschnitt 12)
frontend/src/App.jsx                             # Route /images
frontend/src/components/TopNav.jsx               # Nav-Link "Bilder"
frontend/src/components/settings/VisionSettings.jsx + locales  # Settings-UI + i18n (images.*, nav.images)
```

### Unverändert
```
server/src/Services/File/FileQueue.js            # Datei-Queue bleibt unangetastet
server/src/Models/ImageStore.js                  # save()/deleteByFile unverändert (FK greift)
server/src/Router/FilesRouter.js                 # /api/files/images* bleibt wie es ist (Thumbnails nutzen ihn)
```

---

## 14. Umsetzungsschritte & Aufwand

1. **Migration + `ImageAnalysisStore`** (+ Tests) — `npm test` grün — *0,5 Tag*
2. **`VisionService.describeStructured()`** + Prompt + zod (+ Tests) — *0,25 Tag*
3. **`ImageAnalysisService`** (Dispatcher, Claim, Retry, Sweep, Startup-Reset, Broadcast, `linked_text_ids`) (+ Tests) — *0,75 Tag*
4. **DoclingProcessor-Integration** (`enqueueImages` nach `upsertBatch`, `referenced_image_ids`-Extraktion) (+ Tests) — *0,5 Tag*
5. **`ImageLinker`** (Referenz-Extraktion, bidirektionale Auflösung, Deduplizierung) (+ Tests) — *0,5 Tag*
6. **Qdrant-Indexierung** (Beschreibung + Tabellen-Markdown, `kind`/`image_hash`/`referenced_image_ids`) (+ Tests) — *0,25 Tag*
7. **Config + Validierung + Settings-UI + i18n** — `npm run build` (frontend) grün — *0,25 Tag*
8. **REST (`ImagesRouter`) + MCP-Tools** (+ Tests) — *0,5 Tag*
9. **WebSocket `/images`** (`ImagesWebSocket` + Upgrade-Routing + Snapshot/Broadcast) — *0,25 Tag*
10. **Frontend-Seite `/images`** (`ImagesPage`, `ImageAnalysisQueueTable`, `ImagesTable`, `ImageTableViewer`, `useImagesStream`, `imageUpdates`, `api/images.js`, Nav/Route, i18n) — `npm run build` grün — *0,75 Tag*
11. **E2E + Doku** — *0,25 Tag*

**Gesamt: ~4,5 Tage.**

---

## 15. Entscheidungen (alle geklärt)

| Thema | Entscheidung | Begründung |
|---|---|---|
| Mehrere Tabellen pro Bild | **Setting** `vision.analysisMultipleTables` (Default `false`) | `false` = nur dominante Tabelle (einfacheres Schema); `true` = `tables[]`-Array |
| Zellen-Werte normalisieren (Zahlen/Kurse)? | **Nein** — exakt wie im Bild | Quellencharakter; Normalisierung wäre Datenverlust |
| `table_json` vs. normalisierte Zellen-Tabelle | **JSON** | MariaDB-JSON-Funktionen reichen; Normalisierung nur bei echtem SQL-Analytics-Bedarf |
| Beschreibung immer embedden (auch bei Tabellen)? | **Ja** — Override über `vision.analysisIndexTargets` | Beschreibung + Tabellen-Markdown als zwei Punkte; getrennte Semantik |
| Re-Analyse bei Prompt-Änderung | **Manuell** per REST/MCP (`reanalyze`) | Automatische Migration bei Prompt-Wechsel wäre Spekulation |
| Kostenkontrolle | **Opt-in** (`analyzeImages`) + `maxImagesPerFile`-Cap | `analyzeImages=false` ist der Hauptschalter; docling-Cap greift bereits |
| Bidirektionale Verknüpfung: Referenz-Format | **Markdown-Images** primär, `[IMAGE_REF: ...]` sekundär | Beide werden geparst |
| Bidirektionale Verknüpfung: Fallback ohne direkte Referenz | **Seitennachbarschaft** ±`linkFallbackPages` (Default ±1) | Besser als gar keine Verknüpfung; konfigurierbar |
| Bidirektionale Verknüpfung: Token-Budgeting | **`vision.maxImagesPerResult`** (Default 3) | Konfigurierbar; weitere nur als Text-Beschreibung |
| `skipped`-Status: Wann setzen? | **Wenn `analyzeImages=true` aber `vision.url`/`vision.model` leer** | Kein Retry, kein Sweep-Eingriff; Signal "bewusst übersprungen" |
| Reindex-Pass: Retry-Limit | **Ja** — `retries`/`retry_at` geteilt mit Analyse-Phase | Nach `analysisMaxRetries` → `error`, Analyse-Daten bleiben erhalten; "unbegrenzt wiederholen" verworfen (Embed-Kosten + Log-Spam) |

---

## 16. Sequenzieller Sub-Agenten-Workflow

Umsetzung erfolgt **strikt sequenziell**: ein Sub-Agent pro Schritt (Reihenfolge wie
Abschnitt 14), jedes mit definiertem Kontext-Paket, Verifikations-Gate und Handoff.
Kein Schritt beginnt, solange das Gate des vorherigen Schritts nicht grün ist.

### 16.1 Allgemeine Regeln

1. **Ein Sub-Agent pro Schritt.** Ein Sub-Agent fasst nur die in 16.3 gelisteten
   Artefakte an; Parallelisierung über Schritt-Grenzen ist untersagt.
2. **Kontext-Paket** (jeder Sub-Agent liest vor dem Start):
   - dieser Plan — der eigene Abschnitt + Abschnitt 15 ("Entscheidungen"),
   - die in 16.3 gelisteten Ist-Dateien (bestehende Muster übernehmen, nicht erfinden),
   - `AGENTS.md` (Constraints: ES6-Module im Server, keine Kommentare, bestehende
     Test-/Styling-Muster),
   - `.HANDOFF_STATE.md` (Rehydration: Holding Point + nächste Aktion).
3. **Verifikations-Gate:** Vor Abgabe fährt der Sub-Agent seine Tests
   (`npm test` im Server, `npm run build` im Frontend, gemäß `AGENTS.md` ggf. via
   `docker exec rag-qdrant-mcp`). **Rotes Gate → im selben Sub-Agent fixen; kein
   Handoff mit rotem Gate.**
4. **Handoff:** Nach jedem Schritt `.HANDOFF_STATE.md` aktualisieren (Format laut
   `AGENTS.md`): erledigter Schritt abhaken, Holding Point (§3) auf den nächsten
   Schritt setzen, Next Action (§4) schreiben. Der nächste Sub-Agent startet über
   das Rehydration-Protokoll.
5. **Kein Scope-Creep:** Nur der eigene Schritt wird implementiert. Gefundene
   Folgeschritte/Stolpersteine gehören in `.HANDOFF_STATE.md` §5, nicht in den Code.
6. **Schnittstellen-Frontladung:** Braucht ein Schritt die API eines späteren
   Schritts, wird sie minimal schon im eigenen Schritt angelegt (Config-Keys,
   Qdrant-Feld-Durchreichung) und im späteren Schritt vervollständigt.

### 16.2 Abhängigkeiten

```
1 (Migration + Store) ─┐
2 (VisionService) ─────┴─► 3 (ImageAnalysisService) ─┬─► 4 (Docling-Integration)
                                                      ├─► 5 (ImageLinker) *
7 (Config) ───────────────────────────────────────────┼─► 6 (Qdrant-Indexierung)
                                                      ├─► 8 (REST + MCP)
                                                      ├─► 9 (WebSocket) ─► 10 (Frontend)
                                                      └─► 11 (E2E + Doku)
* Schritt 5 vor 4 empfohlen (DoclingProcessor nutzt ImageLinker-Extraktion)
```

**Reihenfolge-Hinweise:**
- **5 vor 4 empfohlen:** `DoclingProcessor` ruft die Referenz-Extraktion über
  `ImageLinker` auf. Plan-Reihenfolge (4 vor 5) ist ebenfalls gültig, wenn Schritt 4
  die Extraktion inline implementiert und Schritt 5 sie auslagert.
- **Config (7) wird frontgeladen:** Die von Schritt 3 benötigten `vision.analysis*`-Keys
  legt Sub-Agent 3 direkt in `Config.js` an (Defaults); Sub-Agent 7 validiert sie,
  ergänzt die restlichen Keys und baut die Settings-UI.
- **Qdrant-Felder (6) werden frontgeladen:** Sub-Agent 3 ruft `upsertBatch` bereits mit
  `kind`/`image_hash`; Sub-Agent 6 macht das Durchreichen in `QdrantService` final.

### 16.3 Schritt-Definitionen

| # | Auftrag | Plan | Ist-Dateien (lesen) | Artefakte (schreiben) | Gate |
|---|---|---|---|---|---|
| 1 | Migration + `ImageAnalysisStore` | §4–5, §12 | `ImageStore.js`, `migrations/008_*`, `imageStore.test.js` | `009_image_analyses.sql`, `ImageAnalysisStore.js`, Test | `npm test` |
| 2 | `describeStructured()` + Prompt + zod | §6, §12 | `VisionService.js`, `visionService.test.js` | `VisionService.js`, Test | `npm test` |
| 3 | `ImageAnalysisService` (Dispatcher/Worker/Broadcast) | §3–4, §6b, §8 | `FileQueue.js`, `FileService.js`, `Config.js` | `ImageAnalysisService.js`, Test, Config-Keys | `npm test` |
| 4 | DoclingProcessor-Integration | §2.1, §3, §6b.1, §12 | `DoclingProcessor.js`, `doclingProcessor.test.js` | `DoclingProcessor.js`, Test | `npm test` |
| 5 | `ImageLinker` (Extraktion + Auflösung + Dedup) | §6b, §12 | `ImageAnalysisService.js` (Worker-Schritt 5) | `ImageLinker.js`, Test | `npm test` |
| 6 | Qdrant-Indexierung | §6.4, §7, §12 | `QdrantService.js`, `qdrant.test.js` | `QdrantService.js`, Test | `npm test` |
| 7 | Config-Validierung + Settings-UI + i18n | §8, §10.3 | `Config.js`, `VisionSettings.jsx`, Locales | `Config.js`, UI, Locales | `npm run build` |
| 8 | REST (`ImagesRouter`) + MCP-Tools | §9, §10.2, §12 | `FilesRouter.js`, `McpService.js`, `mcpToolDefinitions.js` | `ImagesRouter.js`, MCP-Erweiterung, Tests | `npm test` |
| 9 | WebSocket `/images` | §10.1, §12 | `FilesWebSocket.js`, `Router/index.js` | `ImagesWebSocket.js`, Upgrade-Routing, Test | `npm test` |
| 10 | Frontend-Seite `/images` | §10.3–10.4 | `FilesPage.jsx`, `useFilesStream.js`, `files.js`, `TopNav.jsx`, `App.jsx` | 7 neue Frontend-Dateien, Nav/Route, i18n | `npm run build` |
| 11 | E2E + Doku | §12 (E2E) | laufender Server + DB | Doku-Updates, finaler `.HANDOFF_STATE.md` | manuelle E2E-Checkliste |

### 16.4 Start & Fortschritt

- **Start:** Bei expliziter Freigabe Sub-Agent für Schritt 1 starten.
- **Fortschritt:** Jedes grüne Gate wird in `.HANDOFF_STATE.md` §2 abgehakt; der
  Holding Point (§3) zeigt immer auf den als Nächstes fälligen Schritt.
- **Abbruch:** Schlägt ein Gate mehrfach fehl, Status auf `BLOCKED` setzen und den
  Grund in §5 dokumentieren — nicht den nächsten Schritt starten.