# Plan File Listing: Server-Side Pagination + Sorting

Ziel: Die File-Liste auf der `/files`-Seite wird **server-seitig paginiert und sortiert** und kommt **per API-Request** (nicht per WebSocket). WebSocket liefert nur noch **gezielte Single-File-Updates**, die das Frontend **nur anwendet, wenn die Datei auf der aktuell geladenen Seite ist**. Die Seitenlänge (10/20/50/100/alle) und die **Standard-Sortierung** sind per Settings änderbar.

Status: **Konzept, noch nicht umgesetzt.**

**Kernentscheidung (final):**
- **Neuer REST-Endpunkt** `GET /api/files/list` (paginiert + sortiert, SQL-seitig).
- **WebSocket** liefert **keine** File-Liste mehr — nur noch `stats`/`queue` (Snapshot/Update) + **Single-File-Events** (`file`, `file:removed`) + `progress`.
- **Frontend** holt die Liste per Request, sortiert über klickbare Spaltenköpfe, paginiert über Prev/Next + Seitenlängen-Auswahl.
- **Standard-Sortierung + Standard-Seitenlänge** = Frontend-UI-Settings (`appSettings.js`, localStorage) — konsistent mit den bestehenden UI-Settings (Hue, Radius).

---

## 1. Anforderungen (aus dem Request)

| # | Anforderung | Umsetzung |
|---|---|---|
| A1 | File-Liste im Frontend sortierbar nach: **Size, Duration, Modified, Status, Last event** | Server-seitige Sortierung (SQL `ORDER BY`) über klickbare Spaltenköpfe |
| A2 | Liste kommt **NICHT** per WebSocket initial, sondern **per API-Request** | Neuer Endpunkt `GET /api/files/list`; WS liefert keine Liste |
| A3 | Pagination **per Request**; es kommen **nur so viele Einträge wie eine Seite darstellt** | SQL `LIMIT/OFFSET` + `COUNT(*)`; Response enthält nur die Seite |
| A4 | WS-Updates kommen rein, aber: **Datei nicht im Listing → nichts passiert**; **Datei im Listing → Eintrag wird aktualisiert** | WS `file`-Event; Frontend prüft `path ∈ currentPage` und ersetzt nur dann die Zeile |
| A5 | Einträge pro Seite änderbar: **10, 20, 50, 100, alle** | `pageSize`-Parameter (10/20/50/100/0=alle) + UI-Auswahl |
| A6 | **Standard-Sortierung** per Settings änderbar | `appSettings.filesSortKey` / `filesSortDir` (+ `filesPageSize`) in der UI-Settings-Tabs |

---

## 2. Ist-Zustand

### 2.1 Datenfluss (heute)

```
storage/ (Volume)
   │ chokidar
   ▼
FileWatcher ──► FileQueue ──► FileProcessor ──► FileStore (MariaDB `files`)
                                              │
                                              ▼
                        FileService.buildSnapshot()
                        (lädt ALLE files via store.list(),
                         filtert Whitelist in JS via matchesAny)
                                              │
                          ┌───────────────────┴───────────────────┐
                          ▼                                       ▼
              FilesWebSocket (/files)                    GET /api/files
              { type:'snapshot'|'update',                (voller Snapshot
                data: { …, queue, files[] } }            inkl. files[])
                          │
                          ▼
              Frontend useFilesStream → FilesPage → FilesTable
              (client-seitige Pagination: PAGE_SIZE=25, Array.slice)
```

### 2.2 Probleme im Ist-Zustand

| Problem | Folge |
|---|---|
| **Volle File-Liste per WS** (Snapshot + jedes Update) | Bandbreite + Parse-Kosten wachsen linear mit der Dateianzahl, egal wie viele Zeilen angezeigt werden |
| **Client-seitige Pagination** (`FilesTable` slice) | Der komplette Array wird übertragen, nur ein Ausschnitt gerendert |
| **Keine Sortierung** | Nutzer kann nicht nach Size/Duration/Status/etc. sortieren |
| **Whitelist-Filter in JS** (`matchesAny`) | Kann nicht in SQL delegiert werden → Pagination nur client-seitig möglich |

### 2.3 Relevante Bausteine (bestehen, werden wiederverwendet)

| Baustein | Pfad | Rolle |
|---|---|---|
| `FileStore` | `server/src/Models/FileStore.js` | Model für `files`; `rowToEntry()` (Entry-Shape), `list()`, `get()` |
| `FileService` | `server/src/Services/FileService.js` | `buildSnapshot()`, `refresh()`, `scheduleBroadcast()`, `broadcast()`, `addListener()` |
| `FilesRouter` | `server/src/Router/FilesRouter.js` | `GET /api/files` (Snapshot) + Queue-Steuerung |
| `FilesWebSocket` | `server/src/WebSocket/FilesWebSocket.js` | WS `/files`; Snapshot on Connect + Updates |
| `globToRegex` / `matchesAny` | `server/src/Utils/glob.js` | Glob→RegExp (wird für den SQL-Filter wiederverwendet) |
| `useFilesStream` | `frontend/src/hooks/useFilesStream.js` | WS-Client (Snapshot/Update/Progress) |
| `FilesTable` | `frontend/src/components/files/FilesTable.jsx` | Tabelle + client-Pagination + Expand/Detail |
| `appSettings` | `frontend/src/services/appSettings.js` | Frontend-UI-Settings (localStorage) |
| `UiSettings` | `frontend/src/components/settings/UiSettings.jsx` | UI-Settings-Tab (Hue, Radius) |
| `format.js` | `frontend/src/utils/format.js` | `formatBytes`, `formatDuration`, `formatTime`, `formatDateTime` |

### 2.4 `files`-Schema (relevant für Sortierung)

Spalten (nach Migrations 001–008): `id, path, size, mtime, ctime, status, last_event, processed_at, started_at, finished_at, deleted_at, chunk_count, processing_duration_ms, image_count, hash (generated), created_at, updated_at`.

Bestehende Indexe: `uq_files_path (path)`, `idx_files_status (status)`, `idx_files_updated_at (updated_at)`, `uq_files_hash (hash)`.

**Kein Schema-Change nötig** — alle Sort-Spalten existieren bereits.

---

## 3. Architektur-Entscheidung

### 3.1 Zuständigkeiten neu aufgeteilt

```
                        ┌─────────────────────────────────────────────┐
                        │                 FileService                 │
                        │  buildSnapshot()  → stats + queue (KEINE    │
                        │                       files-Liste)          │
                        │  _collectFileChanges() → Diff (added/       │
                        │                       changed/removed)      │
                        │  listPage(params)  → delegiert an Store     │
                        └───────────────┬─────────────────┬───────────┘
                                        │                 │
                 ┌──────────────────────┴───┐     ┌───────┴────────────────┐
                 ▼                          ▼     ▼                        ▼
        GET /api/files/list          WS /files   GET /api/files        Queue-Endpoints
        (paginiert + sortiert,       (slim Snapshot/Update             (Snapshot,
         nur eine Seite)              + file/file:removed +             ohne files[])
                                     progress)
                 │                          │
                 ▼                          ▼
        Frontend FilesTable          Frontend useFilesStream
        (fetch + sort + page)        (stats/queue + file-Events)
```

### 3.2 Entscheidungsmatrix

| Entscheidung | Option A (gewählt) | Option B (abgelehnt) | Begründung |
|---|---|---|---|
| **Pagination** | Server-seitig (SQL `LIMIT/OFFSET`) | Client-seitig (volle Liste + slice) | A3: nur eine Seite übertragen; Bandbreite + Parse konstant |
| **Sortierung** | Server-seitig (SQL `ORDER BY`) | Client-seitig (Array.sort) | Nur mit voller Liste möglich → widerspricht A2/A3 |
| **WS-Liste** | Keine Liste; Single-File-Events | Volle Liste pro Update | A2/A4: Liste per Request; WS nur gezielte Updates |
| **WS-Update-Granularität** | Diff (added/changed/removed) pro Broadcast | Event-basiert (Processor-Hook) | Diff reutilisiert bestehende `refresh()`-Pipeline; kein Processor-Invasiv; gleicher Aufwand wie heute (volle Liste wird ohnehin geladen) |
| **Whitelist-Filter** | SQL (`path REGEXP ?`) | JS (`matchesAny`) nach dem Laden | Für korrekte Pagination muss der Filter in SQL sein; `globToRegex` wird wiederverwendet |
| **Standard-Sortierung** | Frontend-`appSettings` (localStorage) | Server-`config.json` (`/api/settings`) | Sortierung/Seitenlänge = reine View-Präferenz; konsistent mit Hue/Radius (alle in `appSettings`) |
| **`GET /api/files` (Snapshot)** | `files[]` entfernen (slim) | `files[]` behalten | Saubere Trennung State vs. Daten; MCP nutzt die Liste nicht; Frontend nutzt den neuen Endpunkt |

### 3.3 Konsequenzen (Ripple)

| Datei | Änderung |
|---|---|
| `FileStore.js` | + `listPage(params)`, + `countFiltered(whitelist)`, + `listFiltered(whitelist)`; + `buildFileFilterSql()` (Helper, exportiert) |
| `FileService.js` | `buildSnapshot()` → ohne `files[]` (stattdessen `stats.files` via COUNT); + `_collectFileChanges()` (Diff); `scheduleBroadcast()` → sendet `file`/`file:removed` + slim `update`; + `listPage(params)` (Delegation) |
| `FilesRouter.js` | + `GET /api/files/list`; `GET /api/files` + Queue-Endpoints liefern slim Snapshot (ohne `files[]`) |
| `FilesWebSocket.js` | Snapshot on Connect = slim (ohne `files[]`); Broadcast = `file`/`file:removed` + slim `update` |
| `useFilesStream.js` | + Handling `file` / `file:removed` → Pub/Sub-Emission; `data` = slim Snapshot |
| `FilesTable.jsx` | **Rewrite**: fetch `GET /api/files/list`, klickbare Sort-Spalten, Seitenlängen-Auswahl, Prev/Next, WS-`file`-Events anwenden |
| `FilesPage.jsx` | `FilesTable` bekommt keine `files`-Prop mehr (self-contained) |
| `appSettings.js` | + Keys `filesSortKey`, `filesSortDir`, `filesPageSize` (+ Defaults) |
| `UiSettings.jsx` | + Controls für Standard-Sortierung + Standard-Seitenlänge |
| `api/files.js` | + `listFiles(params)` |
| `services/fileUpdates.js` | **neu**: Pub/Sub für `file`/`file:removed`-Events |
| `locales/{en,de,it}.json` | + i18n-Keys (Sort, PageSize, Settings) |
| `style/components/files.css` | + Sortable-Header, Seitenlängen-Select, Sort-Indikator |
| Tests | + `fileStore.listPage` / `buildFileFilterSql`, + `FilesRouter /api/files/list`, + `FileService` Diff-Broadcast |

---

## 4. API-Design

### 4.1 Endpunkt

```
GET /api/files/list?page=1&pageSize=20&sort=mtime&dir=desc
```

### 4.2 Query-Parameter

| Parameter | Typ | Default | Erlaubt | Beschreibung |
|---|---|---|---|---|
| `page` | integer | `1` | `>= 1` | 1-basierte Seitennummer |
| `pageSize` | integer | `20` | `10 \| 20 \| 50 \| 100 \| 0` | Einträge pro Seite; **`0` = alle** (kein `LIMIT`) |
| `sort` | string | `mtime` | `size \| duration \| mtime \| status \| lastEvent` | Sort-Schlüssel (logischer Name) |
| `dir` | string | `desc` | `asc \| desc` | Sort-Richtung |

**Validierung** (alle client-seitig übergebene Werte werden server-seitig geprüft):
- `page` nicht integer `>= 1` → `400 { code: 'invalid_page' }`
- `pageSize` nicht in `{10,20,50,100,0}` → `400 { code: 'invalid_page_size' }`
- `sort` nicht in der Whitelist → `400 { code: 'invalid_sort' }`
- `dir` nicht in `{asc,desc}` → `400 { code: 'invalid_dir' }`

> **Warum `pageSize` server-seitig auf die 5 Werte begrenzt?** A5 definiert genau diese Optionen. Server-seitige Enforcement verhindert ungewollt große Seiten (z. B. `pageSize=999999`) und hält den Vertrag stabil.

### 4.3 Response (200)

```json
{
  "items": [
    {
      "path": "docs/report.pdf",
      "hash": "9f86d0…",
      "size": 1048576,
      "mtime": "2026-11-20T10:15:30.000Z",
      "ctime": "2026-11-18T09:00:00.000Z",
      "status": "done",
      "lastEvent": "modify",
      "processedAt": "2026-11-20T10:16:02.000Z",
      "startedAt": "2026-11-20T10:15:31.000Z",
      "finishedAt": "2026-11-20T10:16:02.000Z",
      "deletedAt": null,
      "chunkCount": 42,
      "processingDurationMs": 31000,
      "imageCount": 3,
      "updatedAt": "2026-11-20T10:16:02.000Z"
    }
  ],
  "total": 128,
  "page": 1,
  "pageSize": 20,
  "sort": "mtime",
  "dir": "desc"
}
```

- `items` = **nur die aktuelle Seite** (max. `pageSize` Einträge; bei `pageSize=0` alle).
- `total` = Anzahl der (gefilterten) Einträge insgesamt → für die Seitenanzahl im Frontend.
- `items[].*` = exakt die bestehende `rowToEntry()`-Shape (keine neue Shape).
- `page`/`pageSize`/`sort`/`dir` = echo der (validierten) Request-Parameter → Frontend kann den Zustand daraus ableiten.

### 4.4 Fehler-Responses

| Status | `code` | Auslöser |
|---|---|---|
| `400` | `invalid_page` | `page` fehlt/nicht integer `< 1` |
| `400` | `invalid_page_size` | `pageSize` nicht in `{10,20,50,100,0}` |
| `400` | `invalid_sort` | `sort` nicht in `{size,duration,mtime,status,lastEvent}` |
| `400` | `invalid_dir` | `dir` nicht in `{asc,desc}` |
| `500` | `list_failed` | DB-Fehler (bestehender Error-Handler) |

---

## 5. WebSocket-Protokoll (neu)

Endpunkt bleibt `ws(s)://<host>/files`.

### 5.1 Nachrichten

| `type` | `data` / Felder | Wann | Inhalt |
|---|---|---|---|
| `snapshot` | `data` = **slim Snapshot** | einmalig on Connect | `ts, root, dataDir, enabled, concurrency, dummyDelaySec, paused, store, stats, queue` — **KEIN `files[]`** |
| `update` | `data` = **slim Snapshot** | bei jeder Änderung (debounced ~100 ms) | wie `snapshot` |
| `file` | `data` = **ein Entry** (volle `rowToEntry`-Shape) | bei jeder Broadcast-Runde, pro **neu/geänderter** Datei | Single-File-Upsert |
| `file:removed` | `path` (string) | bei jeder Broadcast-Runde, pro **entfernter** Datei (z. B. Whitelist-Change) | Single-File-Removal |
| `progress` | `jobId, line, ts` | pro Progress-Zeile (unverändert) | Realtime-Log |

### 5.2 Slim-Snapshot-Shape

```json
{
  "ts": "2026-11-22T14:00:00.000Z",
  "root": "./storage",
  "dataDir": null,
  "enabled": true,
  "concurrency": 1,
  "dummyDelaySec": 2,
  "paused": false,
  "store": { "connected": true },
  "stats": { "pending": 0, "processing": 1, "done": 120, "error": 2, "cancelled": 0, "files": 128 },
  "queue": [ /* … unverändert … */ ]
}
```

- `stats.files` = **Anzahl** der (gefilterten) Dateien (via SQL `COUNT(*)`) — bleibt als KPI, ist aber **keine Liste**.
- `queue` = unverändert (wird von `QueueTable` gebraucht).

### 5.3 Broadcast-Reihenfolge (pro Änderung)

```
1. file        (× n, für jede added/changed Datei)
2. file:removed(× m, für jede entfernte Datei)
3. update      (slim Snapshot: stats + queue)
```

> Reihenfolge ist für das Frontend nicht kritisch (es verarbeitet `file`/`file:removed` und `update` unabhängig), aber deterministisch halten.

### 5.4 Diff-Logik (Server)

`FileService._collectFileChanges()`:
1. `current = await store.listFiltered(whitelist)` (volle, gefilterte Liste, **unsortiert** — Reihenfolge egal für den Diff).
2. `prev = this._lastFilesMap` (Map `path → entry` der letzten Broadcast-Runde; initial leer).
3. Berechnen:
   - `added`   = `current`-Einträge, deren `path` nicht in `prev`.
   - `changed` = `current`-Einträge, deren `path` in `prev` ist **und** sich mindestens ein Feld geändert hat (shallow-Compare der Entry-Felder).
   - `removed` = `prev`-Pfade, die nicht mehr in `current`.
4. `this._lastFilesMap = new Map(current.map(e => [e.path, e]))`.
5. Return `{ added, changed, removed }`.

**Shallow-Compare:** Feld-feld `!==` über den festen Key-Satz von `rowToEntry` (`path, hash, size, mtime, ctime, status, lastEvent, processedAt, startedAt, finishedAt, deletedAt, chunkCount, processingDurationMs, imageCount, updatedAt`). Da `updatedAt` bei jedem Upsert neu gesetzt wird, reicht in der Praxis `prev.updatedAt !== cur.updatedAt` als Change-Detektor — der vollständige Compare bleibt aber robust (z. B. bei identischem `updatedAt` nach Reconnect).

> **Warum Diff statt Processor-Hook?** Die `refresh()`-Pipeline lädt die volle Liste ohnehin schon (heute für den Snapshot). Der Diff ist O(n) und reutilisiert diesen Load. Ein Processor-Hook wäre invasiver (müsste in `FileProcessor`/`DoclingProcessor`/`DummyProcessor` gehängt werden) und würde die Broadcast-Debounce-Logik umgehen.

---

## 6. Server-Implementierung

### 6.1 `FileStore.js` — neue Methoden

```js
// Sort-Schlüssel → SQL-Spalte (Whitelist, keine Injection).
const SORT_COLUMNS = {
    size:      'size',
    duration:  'processing_duration_ms',
    mtime:     'mtime',
    status:    'status',
    lastEvent: 'last_event',
};

/**
 * Whitelist (Glob-Patterns) → SQL-WHERE-Klausel via REGEXP.
 * Semantik identisch zu matchesAny():
 *   - leer/undefined → kein Filter (alle Dateien)
 *   - ungültiges Pattern → wird übersprungen
 *   - ALLE Patterns ungültig → WHERE 1=0 (keine Datei)
 * Case-Sensitive via COLLATE utf8mb4_bin (JS-Regex ist case-sensitive;
 * die Spalte ist utf8mb4_unicode_ci → ohne COLLATE wäre REGEXP case-INsensitive).
 * @param {string[] | undefined | null} whitelist
 * @returns {{ where: string, params: string[] }}
 */
function buildFileFilterSql(whitelist) {
    if (!Array.isArray(whitelist) || whitelist.length === 0) {
        return { where: '', params: [] };
    }
    const clauses = [];
    const params = [];
    for (const p of whitelist) {
        if (typeof p !== 'string') continue;
        const trimmed = p.trim();
        if (trimmed === '') continue;
        try {
            clauses.push('path COLLATE utf8mb4_bin REGEXP ?');
            params.push(globToRegex(trimmed).source);
        } catch { /* ungültiges Pattern → überspringen (wie matchesAny) */ }
    }
    if (clauses.length === 0) {
        return { where: 'WHERE 1=0', params: [] };
    }
    return { where: `WHERE (${clauses.join(' OR ')})`, params };
}

/** Anzahl der (gefilterten) Dateien. */
async countFiltered(whitelist) {
    const { where, params } = buildFileFilterSql(whitelist);
    const [rows] = await this.db.pool.query(`SELECT COUNT(*) AS n FROM files ${where}`, params);
    return rows[0].n;
}

/** Volle, gefilterte Liste (unsortiert) — für den WS-Diff. */
async listFiltered(whitelist) {
    const { where, params } = buildFileFilterSql(whitelist);
    const [rows] = await this.db.pool.query(`SELECT * FROM files ${where} ORDER BY path`, params);
    return rows.map(rowToEntry);
}

/**
 * Paginierte + sortierte Liste (nur eine Seite).
 * @param {object} p
 * @param {number} p.page      1-basiert
 * @param {number} p.pageSize  10|20|50|100|0 (0 = alle)
 * @param {string} p.sort      size|duration|mtime|status|lastEvent
 * @param {string} p.dir       asc|desc
 * @param {string[]} p.whitelist
 * @returns {Promise<{items, total, page, pageSize, sort, dir}>}
 */
async listPage({ page, pageSize, sort, dir, whitelist }) {
    const col = SORT_COLUMNS[sort];
    if (!col) throw Object.assign(new Error(`invalid sort: ${sort}`), { code: 'invalid_sort' });
    const { where, params } = buildFileFilterSql(whitelist);

    const [countRows] = await this.db.pool.query(`SELECT COUNT(*) AS n FROM files ${where}`, params);
    const total = countRows[0].n;

    // NULLs immer zuletzt (unabhängig von dir) + deterministischer Tie-Breaker (path).
    const orderSql = `${col} IS NULL ASC, ${col} ${dir === 'asc' ? 'ASC' : 'DESC'}, path ASC`;
    const limitParams = [...params];
    let limitSql = '';
    if (pageSize > 0) {
        limitSql = 'LIMIT ? OFFSET ?';
        limitParams.push(pageSize, (page - 1) * pageSize);
    }
    const [rows] = await this.db.pool.query(
        `SELECT * FROM files ${where} ORDER BY ${orderSql} ${limitSql}`,
        limitParams
    );
    return { items: rows.map(rowToEntry), total, page, pageSize, sort, dir };
}
```

**Import:** `import { globToRegex } from '../Utils/glob.js';` (bereits vorhanden, wird nur zusätzlich genutzt).

### 6.2 `FileService.js` — Änderungen

**Konstruktor** (neues Feld):
```js
this._lastFilesMap = new Map(); // path → entry (letzte Broadcast-Runde, für den Diff)
```

```js
// buildSnapshot(): files[] entfernen, stattdessen stats.files via COUNT.
async buildSnapshot() {
    const st = this.config.storage;
    const stats = this.queue.stats();
    let filesCount = 0;
    if (this._storeConnected) {
        try { filesCount = await this.store.countFiltered(st.whitelist); }
        catch (err) { this.logger.error(this.label, `count failed: ${err.message}`); }
    }
    let queue = [];
    if (this._storeConnected && this.queueStore) {
        try { queue = await this.queueStore.list(); }
        catch (err) { this.logger.error(this.label, `queue list failed: ${err.message}`); }
    }
    const snap = {
        ts: new Date().toISOString(),
        root: st.root,
        dataDir: this.config.dataDir || null,
        enabled: !!st.enabled,
        concurrency: st.concurrency,
        dummyDelaySec: st.dummyDelaySec,
        paused: this.queue.paused,
        store: { connected: this._storeConnected },
        stats: {
            pending: stats.pending, processing: stats.processing, done: stats.done,
            error: stats.error, cancelled: stats.cancelled, files: filesCount
        },
        queue
        // KEIN files[]
    };
    this.lastSnapshot = snap;
    return snap;
}

// _collectFileChanges(): Diff (siehe 5.4). this._lastFilesMap initial = new Map().
async _collectFileChanges() { /* … wie 5.4 … */ }

// scheduleBroadcast(): sendet file/file:removed + slim update.
scheduleBroadcast() {
    if (this._broadcastTimer) clearTimeout(this._broadcastTimer);
    this._broadcastTimer = setTimeout(async () => {
        this._broadcastTimer = null;
        try {
            const snap = await this.buildSnapshot();
            this.lastSnapshot = snap;
            const changes = await this._collectFileChanges();
            this.broadcastFileChanges(changes); // file + file:removed
            this.broadcast(snap);                // slim update
        } catch (err) {
            this.logger.error(this.label, `broadcast failed: ${err.message}`);
        }
    }, this.broadcastDebounceMs);
    if (this._broadcastTimer.unref) this._broadcastTimer.unref();
}

// broadcastFileChanges(): pro added/changed → {type:'file',data:entry};
// pro removed → {type:'file:removed',path}. Nutzt broadcastToListeners().
broadcastFileChanges({ added, changed, removed }) {
    for (const entry of [...added, ...changed]) {
        this._sendRaw(JSON.stringify({ type: 'file', data: entry }));
    }
    for (const path of removed) {
        this._sendRaw(JSON.stringify({ type: 'file:removed', path }));
    }
}

// _sendRaw(payload): broadcastToListeners(this.listeners, payload, …)
_sendRaw(payload) {
    broadcastToListeners(this.listeners, payload, { logger: this.logger, label: this.label });
}

// listPage(params): Delegation an Store (für den Router).
async listPage(params) {
    return this.store.listPage({ ...params, whitelist: this.config.storage.whitelist });
}
```

> **Hinweis:** `getSnapshot()` / `getFreshSnapshot()` liefern jetzt den slim Snapshot (ohne `files[]`). `FilesWebSocket.onConnection()` sendet `getFreshSnapshot()` → automatisch slim.

### 6.3 `FilesRouter.js` — neuer Endpunkt

```js
// Paginierte + sortierte File-Liste (nur eine Seite).
this.router.get('/api/files/list', async (req, res) => {
    const page = Number(req.query.page ?? 1);
    const pageSize = Number(req.query.pageSize ?? 20);
    const sort = String(req.query.sort ?? 'mtime');
    const dir = String(req.query.dir ?? 'desc');

    if (!Number.isInteger(page) || page < 1)
        return res.status(400).json({ error: 'page must be an integer >= 1', code: 'invalid_page' });
    if (![10, 20, 50, 100, 0].includes(pageSize))
        return res.status(400).json({ error: 'pageSize must be one of 10,20,50,100,0', code: 'invalid_page_size' });
    if (!['size', 'duration', 'mtime', 'status', 'lastEvent'].includes(sort))
        return res.status(400).json({ error: 'invalid sort key', code: 'invalid_sort' });
    if (!['asc', 'desc'].includes(dir))
        return res.status(400).json({ error: 'dir must be asc or desc', code: 'invalid_dir' });

    res.status(200).json(await this.fileService.listPage({ page, pageSize, sort, dir }));
});
```

> **Route-Konflikt-Check:** `/api/files/list` vs. bestehende `/api/files/images`, `/api/files/detail`, `/api/files/queue/…`, `/api/files/requeue`. Express matcht exakte Pfade; `/api/files/list` kollidiert mit keiner bestehenden Route (keine `/api/files/:id`-Route existiert). **Aber:** die Route muss **vor** einer allfälligen `/api/files/:something`-Route definiert werden — hier ist das nicht der Fall, da keine Parameter-Route auf `/api/files/*` existiert. Reihenfolge in `define()`: `list` direkt nach `GET /api/files` einfügen.

### 6.4 `FilesWebSocket.js` — keine strukturelle Änderung

`onConnection()` sendet `getFreshSnapshot()` (jetzt slim) + subscribt auf `addListener` (erhält jetzt `file`/`file:removed`/`update`-Payloads). **Kein Code-Change nötig** — die Payload-Änderung kommt aus `FileService`.

> Optional: JSDoc-Kommentar im Protokoll-Block aktualisieren (siehe 5.1).

---

## 7. Sortierung (Details)

### 7.1 Sort-Schlüssel → Spalte

| UI-Label (i18n) | `sort`-Wert | SQL-Spalte | NULL-fähig? |
|---|---|---|---|
| Size | `size` | `size` | ja |
| Duration | `duration` | `processing_duration_ms` | ja |
| Modified | `mtime` | `mtime` | ja |
| Status | `status` | `status` | nein |
| Last event | `lastEvent` | `last_event` | ja |

### 7.2 NULL-Handling + Determinismus

```sql
ORDER BY <col> IS NULL ASC, <col> <ASC|DESC>, path ASC
```

- `<col> IS NULL ASC` → `0` (nicht-NULL) vor `1` (NULL) → **NULLs immer zuletzt**, unabhängig von `dir`.
- `path ASC` → deterministischer Tie-Breaker (gleiche Sort-Werte → stabile Reihenfolge).

### 7.3 UI-Verhalten (Spaltenkopf-Klick)

- Klick auf Spaltenkopf → `sort` = diese Spalte, `dir` = `desc` (Initial).
- Wiederholter Klick auf **aktive** Spalte → `dir` toggeln (`desc` ↔ `asc`).
- Klick auf **andere** Spalte → `sort` wechseln, `dir` = `desc`.
- Sort-Indikator: Pfeil (▲/▼) am aktiven Spaltenkopf (lucide `ArrowUp`/`ArrowDown` oder CSS `::after`).
- **Path**-Spalte ist **nicht** sortierbar (bleibt wie heute, nur Expand-Button + Pfad).

---

## 8. Pagination (Details)

### 8.1 Parameter

- `page`: 1-basiert. Frontend hält `page` im State.
- `pageSize`: `10 | 20 | 50 | 100 | 0` (0 = alle). Frontend-Auswahl: `10 / 20 / 50 / 100 / Alle`.
- `total` (Response) → `pageCount = pageSize === 0 ? 1 : Math.max(1, Math.ceil(total / pageSize))`.

### 8.2 UI-Verhalten

- **Prev/Next**-Buttons (bestehendes Design, `.files__pagination`) + `page / pageCount`-Anzeige.
- **Seitenlängen-Select** (neu, rechts neben der Pagination oder in der Section-Header): Optionen `10 / 20 / 50 / 100 / Alle`.
- Seitenlänge ändern → `page` auf `1` zurücksetzen + neu laden.
- `page` clampen auf `[1, pageCount]` nach jedem erfolgreichen Load (falls `total` gesunken ist).
- Bei `pageSize = 0` (Alle): Prev/Next + `page/pageCount` ausblenden, nur die Liste (alle Einträge).

### 8.3 Lade-Zustände

- `loading` (initial + bei Param-Change): Skeleton/Spinner in der Tabelle (bestehendes `.files__loading`-Muster).
- `error`: Fehlermeldung + Retry-Button (bestehendes `.files__error`-Muster).

---

## 9. Frontend-Implementierung

### 9.1 `services/fileUpdates.js` (neu) — Pub/Sub

```js
// Pub/Sub für WS file-Events (entkoppelt useFilesStream von FilesTable).
const listeners = new Set();

/** @param {{type:'upsert', entry:object} | {type:'removed', path:string}} evt */
export function emitFileUpdate(evt) {
    for (const l of listeners) {
        try { l(evt); } catch { /* isoliert */ }
    }
}

/** @returns {() => void} unsubscribe */
export function onFileUpdate(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}
```

### 9.2 `api/files.js` — neuer Client

```js
/**
 * Paginierte + sortierte File-Liste.
 * @param {{page?:number, pageSize?:number, sort?:string, dir?:string}} params
 */
export const listFiles = ({ page = 1, pageSize = 20, sort = 'mtime', dir = 'desc' } = {}) => {
    const q = new URLSearchParams({ page: String(page), pageSize: String(pageSize), sort, dir });
    return request(`${API_BASE}/list?${q.toString()}`);
};
```

### 9.3 `useFilesStream.js` — file-Events emittieren

In `ws.onmessage`:
```js
} else if (msg.type === 'file') {
    emitFileUpdate({ type: 'upsert', entry: msg.data });
} else if (msg.type === 'file:removed') {
    emitFileUpdate({ type: 'removed', path: msg.path });
}
```
- `data` (Snapshot/Update) bleibt slim (ohne `files[]`) → `FilesPage` nutzt `data` nur noch für `stats`/`queue`/`paused`/`connected`.
- `progress`-Handling unverändert.

### 9.4 `FilesTable.jsx` — Rewrite (Kernstück)

**State:**
```js
const app = useAppSettings(); // für Defaults
const [sort, setSort]       = useState(app.filesSortKey);   // 'mtime'
const [dir, setDir]         = useState(app.filesSortDir);   // 'desc'
const [pageSize, setPageSize] = useState(app.filesPageSize); // 20
const [page, setPage]       = useState(1);
const [items, setItems]     = useState([]);
const [total, setTotal]     = useState(0);
const [loading, setLoading] = useState(true);
const [error, setError]     = useState(null);
const [reloadKey, setReloadKey] = useState(0); // manuelles Refetch-Trigger
// bestehend: expandedPaths, details, loadingPaths, errorPaths, busyPath
```

**Fetch (useEffect auf `[page, pageSize, sort, dir, reloadKey]`):**
```js
useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    listFiles({ page, pageSize, sort, dir })
      .then((res) => {
        if (cancelled) return;
        setItems(res.items);
        setTotal(res.total);
        // page clampen
        const pageCount = pageSize === 0 ? 1 : Math.max(1, Math.ceil(res.total / pageSize));
        if (page > pageCount) setPage(pageCount);
      })
      .catch((err) => { if (!cancelled) setError(err.message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
}, [page, pageSize, sort, dir, reloadKey]);
```

**`refetch()`** (für den `file:removed`-Backfill):
```js
const refetch = useCallback(() => setReloadKey((k) => k + 1), []);
```

**WS-`file`-Events (useEffect, einmalig):**
```js
// itemsRef hält den aktuellen items-State für den Event-Handler (vermeidet Stale-Closure).
const itemsRef = useRef(items);
useEffect(() => { itemsRef.current = items; }, [items]);

useEffect(() => onFileUpdate((evt) => {
    if (evt.type === 'upsert') {
        const cur = itemsRef.current;
        const idx = cur.findIndex((i) => i.path === evt.entry.path);
        if (idx === -1) return;                   // NICHT auf dieser Seite → ignorieren (A4)
        const next = [...cur];
        next[idx] = evt.entry;                     // Zeile ersetzen
        setItems(next);
    } else if (evt.type === 'removed') {
        const cur = itemsRef.current;
        if (!cur.some((i) => i.path === evt.path)) return; // nicht hier → ignorieren
        setItems(cur.filter((i) => i.path !== evt.path));  // Zeile entfernen
        refetch();                                 // Seite neu laden (Backfill)
    }
}), [refetch]);
```

> **A4-Compliance:** `upsert` wird **nur** angewendet, wenn `path` in `items` (aktuelle Seite) ist. `removed` entfernt die Zeile + triggert einen Refetch (damit die Seite wieder voll ist). Beides berührt **nicht** den Server-Zustand, nur den lokalen `items`-State.

**Sort-Handler:**
```js
const handleSort = (key) => {
    if (key === sort) {
        setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
        setSort(key);
        setDir('desc');
    }
    setPage(1); // Sortierung ändert → zur ersten Seite
};
```

**Spaltenkopf-Render (sortable):**
```jsx
const SORTABLE = [
    { key: 'size',      label: 'files.files.size' },
    { key: 'duration',  label: 'files.files.duration' },
    { key: 'mtime',     label: 'files.files.mtime' },
    { key: 'status',    label: 'files.files.status' },
    { key: 'lastEvent', label: 'files.files.lastEvent' },
];
// <th> für Path: nicht sortierbar.
// <th> für SORTABLE: <button onClick={() => handleSort(key)} className={…}>
//   {t(label)} {sort === key && (dir === 'asc' ? <ArrowUp/> : <ArrowDown/>)}
// </button>
```

**Seitenlängen-Select:**
```jsx
<select value={pageSize} onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}>
    <option value={10}>10</option>
    <option value={20}>20</option>
    <option value={50}>50</option>
    <option value={100}>100</option>
    <option value={0}>{t('files.pageSize.all')}</option>
</select>
```

**Pagination (Prev/Next):** wie heute, aber `pageCount` aus `total`/`pageSize` (nicht aus `list.length`). Bei `pageSize === 0` ausblenden.

**Expand/Detail/Requeue:** unverändert (arbeiten auf `f.path`, unabhängig von der Datenquelle).

### 9.5 `FilesPage.jsx` — Anpassung

- `FilesTable` bekommt **keine** `files`-Prop mehr (self-contained).
- `data` (slim Snapshot) wird nur noch für `stats`, `queue`, `paused`, `connected`, `ts` genutzt.
- `QueueTable` + `QueueControls` + Stats-Cards: **unverändert**.

### 9.6 `appSettings.js` — neue Keys

```js
function computeDefaults() {
    return {
        primaryHue: defaultPrimaryHue(),
        secondaryHue: defaultSecondaryHue(),
        radiusFactor: defaultRadiusFactor(),
        // NEU: File-List-Defaults (Standard-Sortierung + Standard-Seitenlänge)
        filesSortKey: 'mtime',     // size|duration|mtime|status|lastEvent
        filesSortDir: 'desc',      // asc|desc
        filesPageSize: 20,         // 10|20|50|100|0
    };
}
```

> `read()` merge-t `{ ...computeDefaults(), ...saved }` → bestehende localStorage-Werte bleiben, neue Keys bekommen Defaults. **Kein Breaking Change.**

### 9.7 `UiSettings.jsx` — neue Controls

In der bestehenden `settings__panel` (UI-Tab) ein neues Feld-Set:

```jsx
<div className="settings__field">
    <label>{t('settings.fields.filesSortKey')}</label>
    <select value={appSettings.filesSortKey}
            onChange={(e) => setAppSettings({ filesSortKey: e.target.value })}>
        <option value="size">{t('files.files.size')}</option>
        <option value="duration">{t('files.files.duration')}</option>
        <option value="mtime">{t('files.files.mtime')}</option>
        <option value="status">{t('files.files.status')}</option>
        <option value="lastEvent">{t('files.files.lastEvent')}</option>
    </select>
</div>
<div className="settings__field">
    <label>{t('settings.fields.filesSortDir')}</label>
    <select value={appSettings.filesSortDir}
            onChange={(e) => setAppSettings({ filesSortDir: e.target.value })}>
        <option value="desc">{t('files.sort.desc')}</option>
        <option value="asc">{t('files.sort.asc')}</option>
    </select>
</div>
<div className="settings__field">
    <label>{t('settings.fields.filesPageSize')}</label>
    <select value={appSettings.filesPageSize}
            onChange={(e) => setAppSettings({ filesPageSize: Number(e.target.value) })}>
        <option value={10}>10</option>
        <option value={20}>20</option>
        <option value={50}>50</option>
        <option value={100}>100</option>
        <option value={0}>{t('files.pageSize.all')}</option>
    </select>
</div>
```

> **Semantik:** Diese Werte sind die **Defaults** (werden beim Laden der `/files`-Seite als Initial-State übernommen). Die **aktive** Sortierung/Seitenlänge in der Tabelle ist eine Session-Präferenz und überschreibt die Defaults, bis der Nutzer sie ändert oder die Seite neu lädt.

### 9.8 i18n-Keys (en/de/it)

**`en.json`** (analog `de.json`, `it.json`):
```json
"files": {
  "…": "…",
  "sort": { "asc": "Ascending", "desc": "Descending" },
  "pageSize": { "label": "Per page", "all": "All" }
},
"settings": {
  "fields": {
    "filesSortKey": "Default sort (file list)",
    "filesSortDir": "Default sort direction",
    "filesPageSize": "Default page size"
  }
}
```

### 9.9 CSS (`style/components/files.css`)

```css
/* Sortable Spaltenkopf */
.files__table th.sortable { cursor: pointer; user-select: none; }
.files__table th.sortable:hover { color: var(--color-primary); }
.files__table th .files__sort-btn {
    display: inline-flex; align-items: center; gap: var(--space-1);
    background: none; border: none; padding: 0; cursor: pointer;
    font: inherit; color: inherit;
}
.files__table th .files__sort-btn:hover { color: var(--color-primary); }
.files__table th .files__sort-icon { width: 12px; height: 12px; }

/* Seitenlängen-Select */
.files__page-size {
    display: inline-flex; align-items: center; gap: var(--space-2);
    font-size: var(--fs-xs); color: var(--color-text-secondary);
}
.files__page-size select {
    font: inherit; font-size: var(--fs-xs);
    padding: var(--space-1) var(--space-2);
    border: 1px solid var(--color-border); border-radius: var(--radius);
    background-color: var(--color-surface); color: var(--color-text);
}
```

---

## 10. Datenfluss (Zielzustand)

```
┌─────────────────────────────────────────────────────────────────────────┐
│                              SERVER                                     │
│                                                                         │
│  storage/ ─chokidar─► FileWatcher ─► FileQueue ─► FileProcessor         │
│                                                      │                  │
│                                                      ▼                  │
│                                              FileStore (MariaDB)        │
│                                                      │                  │
│                                                      ▼                  │
│  FileService ◄───────────────────────────────────────┘                  │
│   │                                                                     │
│   │  refresh() → scheduleBroadcast() [debounce 100ms]                   │
│   │     ├─ buildSnapshot()      → slim (stats+queue, COUNT für files)   │
│   │     ├─ _collectFileChanges()→ Diff (added/changed/removed)          │
│   │     └─ broadcast:  file* → file:removed* → update                   │
│   │                                                                     │
│   ├──────────────────────────────┬──────────────────────────────────────┤
│   ▼                              ▼                                      │
│  WS /files                    GET /api/files/list                      │
│  (slim snapshot/update         (paginiert + sortiert,                  │
│   + file/file:removed           nur eine Seite)                        │
│   + progress)                                                          │
└──────────┬───────────────────────────────────────────┬──────────────────┘
           ▼                                           ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                              FRONTEND                                   │
│                                                                         │
│  useFilesStream ──► FilesPage (stats/queue/connected)                   │
│       │                                                                 │
│       └─ file/file:removed ─► fileUpdates (Pub/Sub)                     │
│                                          │                              │
│                                          ▼                              │
│  FilesTable ◄───────────────────────────┘                               │
│   ├─ fetch GET /api/files/list (page/pageSize/sort/dir)                 │
│   ├─ klickbare Sort-Spalten (Size/Duration/Modified/Status/LastEvent)   │
│   ├─ Seitenlängen-Select (10/20/50/100/Alle)                            │
│   ├─ Prev/Next Pagination                                               │
│   └─ WS file-Event: path ∈ items? → Zeile ersetzen : ignorieren         │
│                                                                         │
│  UiSettings (Settings-Tab)                                              │
│   └─ Standard-Sortierung + Standard-Seitenlänge → appSettings (localStorage)│
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 11. Tests

### 11.1 Server (Vitest, bestehende Konvention)

| Test-Datei | Fälle |
|---|---|
| `fileStore.test.js` (erweitern) | `buildFileFilterSql`: leer → kein WHERE; 1 Pattern → 1 REGEXP-Klausel; ungültiges Pattern → übersprungen; alle ungültig → `WHERE 1=0`; `COLLATE utf8mb4_bin` vorhanden |
| `fileStore.test.js` | `listPage`: korrekte `ORDER BY` (NULLs last + path-Tie-Break); `LIMIT/OFFSET` bei `pageSize>0`; kein `LIMIT` bei `pageSize=0`; `total` = COUNT; `items` = `rowToEntry`-Shape |
| `fileStore.test.js` | `countFiltered`: mit/ohne Whitelist |
| `filesRouter.test.js` (erweitern) | `GET /api/files/list` 200 + Shape; `400 invalid_page` / `invalid_page_size` / `invalid_sort` / `invalid_dir`; `pageSize=0` → alle |
| `fileService.test.js` (erweitern) | `buildSnapshot` enthält **kein** `files[]`, aber `stats.files` (COUNT); `_collectFileChanges`: added/changed/removed korrekt; `scheduleBroadcast` sendet `file` + `file:removed` + `update` (in dieser Reihenfolge) |
| `glob.test.js` (bestehend) | `globToRegex`-Output ist POSIX-ERE-kompatibel (für MariaDB `REGEXP`) — ggf. Fall ergänzen |

### 11.2 Frontend (manuell / Komponente)

| Fall | Erwartung |
|---|---|
| `/files` laden | Liste kommt per `GET /api/files/list` (Network-Tab), **nicht** per WS |
| Spaltenkopf "Size" klicken | `sort=size&dir=desc` im Request; Pfeil-Indikator sichtbar |
| "Size" erneut klicken | `dir` toggelt auf `asc` |
| Seitenlänge auf "50" | `pageSize=50&page=1` im Request; 50 Zeilen |
| Seitenlänge auf "Alle" | `pageSize=0`; alle Zeilen; Prev/Next ausgeblendet |
| WS `file`-Event für Datei **auf** der Seite | Zeile wird aktualisiert (Status/Size/etc.) |
| WS `file`-Event für Datei **nicht** auf der Seite | **nichts** passiert (items unverändert) |
| WS `file:removed` für Datei **auf** der Seite | Zeile verschwindet + Seite wird neu geladen (Backfill) |
| Settings → Standard-Sortierung = "Status" | Neuladen von `/files` → Initial-Sort = `status` |
| Settings → Standard-Seitenlänge = "50" | Neuladen von `/files` → Initial-`pageSize` = 50 |

---

## 12. Kompatibilität & Migration

| Aspekt | Impact |
|---|---|
| **DB-Schema** | **Kein Change.** Alle Sort-Spalten existieren. Optional: Indexe auf `size`, `mtime`, `processing_duration_ms` bei sehr großen Dateimengen (> 50k) — **nicht** im ersten Schritt. |
| **`GET /api/files` (Snapshot)** | `files[]` wird entfernt (slim). **Breaking** für externe Consumer, die `files[]` aus dem Snapshot lesen. MCP nutzt die Liste **nicht** (verifiziert). Frontend nutzt den neuen Endpunkt. Queue-Endpoints liefern jetzt slim Snapshot (Frontend ignoriert die zurückgegebenen Snapshots ohnehin). |
| **WS-Protokoll** | `snapshot`/`update` verlieren `files[]`; neue `type`s `file` / `file:removed`. **Breaking** für alte Frontend-Builds (die `data.files` erwarten) → Frontend + Server müssen **zusammen** deployed werden. |
| **MCP** | Keine Änderung (nutzt `files`-Liste nicht). |
| **Dashboard** | Keine Änderung (nutzt `queue.stats()` + Config, nicht die `files`-Liste). |
| **Rollback** | Git-Revert (kein Env-Flag). |

> **Deploy-Hinweis:** Server + Frontend sind **versiongekoppelt** (neues WS-Protokoll + neuer Endpunkt). Beide zusammen deployen.

---

## 13. Risiken & Offene Punkte

| Risiko | Bewertung | Mitigation |
|---|---|---|
| **REGEXP-Case-Sensitivity** | MariaDB `REGEXP` ist mit `utf8mb4_unicode_ci` case-**IN**sensitive; JS-`globToRegex` ist case-**sensitive** → semantische Abweichung | `path COLLATE utf8mb4_bin REGEXP ?` (case-sensitive, wie JS) |
| **REGEXP-Performance** | `path REGEXP ?` kann keinen Index nutzen → Full-Scan + Filter + Sort | Für typische Größen (< 50k Dateien) unkritisch. Bei > 50k: Whitelist-Filter in eine Materialized-View/Spalte auslagern oder Indexe auf Sort-Spalten ergänzen. **Nicht** im ersten Schritt. |
| **Stale Page nach Sort-relevantem Update** | Eine Datei auf Seite 1 ändert `status` → ihre Sort-Position könnte sich ändern, aber sie bleibt an ihrer alten Stelle (kein Refetch) | **By Design** (A4: nur Eintrag aktualisieren, keine Re-Sortierung). Nutzer kann per Prev/Next oder neuem Klick auf den Spaltenkopf neu laden. |
| **Race: WS-`file`-Event vor REST-Response** | `file`-Event wird ignoriert (items noch leer), REST-Response ist evtl. stale | Kleines Fenster (REST ist lokal + WS debounced 100 ms). Nächstes `file`-Event oder manueller Reload korrigiert. Akzeptabler Eventual-Konsistenz-Trade-off. |
| **`_collectFileChanges` lädt volle Liste** | O(n) pro Broadcast (debounced) | Gleicher Aufwand wie heute (`buildSnapshot` lädt die volle Liste). Kein Regression. Bei sehr großen n: auf Event-basierte Updates umstellen (siehe 3.2, Option B). |
| **`pageSize=0` (Alle) bei sehr großen n** | Große Response | Nutzer-Choice (er hat "Alle" gewählt). Server-seitig keine zusätzliche Begrenzung (Vertrag: 0 = alle). |

---

## 14. Umsetzungsschritte (Checkliste)

### Schritt 1 — Server
- [ ] `FileStore.js`: `SORT_COLUMNS`, `buildFileFilterSql()`, `countFiltered()`, `listFiltered()`, `listPage()` + Import `globToRegex`
- [ ] `FileService.js`: `buildSnapshot()` slim (COUNT statt `files[]`); `_collectFileChanges()`; `scheduleBroadcast()` → `file`/`file:removed` + `update`; `broadcastFileChanges()`; `_sendRaw()`; `listPage()`
- [ ] `FilesRouter.js`: `GET /api/files/list` (Validierung + Delegation)
- [ ] `FilesWebSocket.js`: JSDoc-Protokoll aktualisieren (Code bleibt)
- [ ] Tests: `fileStore.test.js`, `filesRouter.test.js`, `fileService.test.js` erweitern
- [ ] `npm test` (server) grün

### Schritt 2 — Frontend
- [ ] `services/fileUpdates.js` (neu): Pub/Sub
- [ ] `api/files.js`: `listFiles(params)`
- [ ] `useFilesStream.js`: `file` / `file:removed` → `emitFileUpdate`
- [ ] `FilesTable.jsx`: Rewrite (fetch, sort, pagination, pageSize, WS-Events)
- [ ] `FilesPage.jsx`: `files`-Prop entfernen
- [ ] `appSettings.js`: `filesSortKey`, `filesSortDir`, `filesPageSize` (+ Defaults)
- [ ] `UiSettings.jsx`: 3 neue Selects
- [ ] `locales/{en,de,it}.json`: i18n-Keys
- [ ] `style/components/files.css`: Sortable-Header, Seitenlängen-Select
- [ ] `npm run build` (frontend) grün

### Schritt 3 — Verifikation
- [ ] Manuelle Tests (Tabelle 11.2)
- [ ] Network-Tab: `/files`-Liste kommt per Request, **nicht** per WS
- [ ] WS-`file`-Event: nur auf der Seite → Update; nicht auf der Seite → ignorieren
- [ ] Settings: Standard-Sortierung + Standard-Seitenlänge wirken nach Neuladen
- [ ] `npm test` (server) + `npm run build` (frontend) grün

---

## 15. Abgrenzung (ausdrücklich NICHT Teil dieses Plans)

- **Suche/Filter** nach Pfad/Status (nur Sortierung + Pagination, kein Text-Filter).
- **Multi-Sort** (mehrere Sort-Schlüssel gleichzeitig) — nur Einzel-Sort + Richtung.
- **Server-seitige Standard-Sortierung** (in `config.json`) — die Standard-Sortierung ist eine Frontend-View-Präferenz (`appSettings`).
- **Infinite Scroll** — klassische Prev/Next-Pagination.
- **Spalten-Anpassung** (Spalten ein-/ausblenden, Breite) — nicht requested.
- **DB-Index-Optimierung** für Sort-Spalten — optional bei > 50k Dateien, nicht im ersten Schritt.

---

## 16. Sequenzieller Agent-Workflow

Die Umsetzung wird als **sequenzielle Kette von 6 Agenten** ausgeführt — **pro Phase genau ein Agent**, jeder baut auf dem Ergebnis des Vorgängers auf. **Kein Parallelisieren** (harte Abhängigkeiten: Server-API → Frontend-Datenbasis → Frontend-UI → E2E).

**Orchestrierungs-Regeln:**
1. Agenten **strikt nacheinander** starten (Agent N+1 erst nach erfolgreichem Abschluss + Abnahme von Agent N).
2. Jeder Agent bekommt als Kontext: **dieses Plan-Dokument** (vollständig) + die **Handoff-Notizen** der vorherigen Phase(n).
3. Jeder Agent arbeitet **nur in seinem Scope** (Datei-Liste unten) und berührt keine Dateien außerhalb.
4. Abnahme = die **Abnahmekriterien** der Phase sind erfüllt (Tests grün / Build grün / manuelle Checks). Erst dann ist die Phase „done" und der nächste Agent darf starten.
5. Ein Agent, der seine Abnahmekriterien **nicht** erfüllt, wird **nicht** übersprungen — entweder Retry mit konkretem Fehler-Feedback oder manuelle Intervention.

### Phasen-Übersicht

| Phase | Agent | Scope (Kurz) | Abhängigkeit |
|---|---|---|---|
| 1 | **Agent-Store** | `FileStore`: Filter-SQL + `listPage` + `countFiltered` + Tests | — (Start) |
| 2 | **Agent-Service** | `FileService`: slim Snapshot + Diff-Broadcast + Tests | Phase 1 |
| 3 | **Agent-API** | `FilesRouter` `/api/files/list` + WS-Doku + Integrationstest | Phase 2 |
| 4 | **Agent-FE-Data** | Pub/Sub + `listFiles` + `useFilesStream`-Events + `appSettings`-Keys | Phase 3 |
| 5 | **Agent-FE-UI** | `FilesTable`-Rewrite + `UiSettings` + i18n + CSS | Phase 4 |
| 6 | **Agent-E2E** | Manuelle Testmatrix + Build + Verifikation | Phase 5 |

---

### Phase 1 — Agent-Store (Server: `FileStore`)

**Ziel:** Die Datenzugriffsschicht für Filter + Sortierung + Pagination liefern.

**Voraussetzung:** Keine (Start). Bestehender `FileStore` + `glob.js` vorhanden.

**Aufgaben (Scope):**
- `server/src/Models/FileStore.js`:
  - `SORT_COLUMNS`-Map (size/duration/mtime/status/lastEvent → Spalte)
  - `buildFileFilterSql(whitelist)` (exportiert; `COLLATE utf8mb4_bin REGEXP`; Semantik wie `matchesAny`)
  - `countFiltered(whitelist)`
  - `listFiltered(whitelist)`
  - `listPage({ page, pageSize, sort, dir, whitelist })` (ORDER BY mit NULLs-last + `path`-Tie-Breaker; `LIMIT/OFFSET` nur bei `pageSize>0`)
  - Import `globToRegex` aus `../Utils/glob.js`
- `server/test/fileStore.test.js`: Fälle aus Abschnitt 11.1 (Filter-SQL, `listPage`-Order/Limit/Total/Shape, `countFiltered`)

**Lieferung:** `FileStore`-API fertig + Unit-Tests grün.

**Abnahmekriterien:**
- [ ] `npm test` (server) grün, inkl. neuer `fileStore`-Tests
- [ ] `buildFileFilterSql`: leer→kein WHERE; ungültig→übersprungen; alle ungültig→`WHERE 1=0`; `COLLATE utf8mb4_bin` vorhanden
- [ ] `listPage`: korrekte `ORDER BY` (NULLs last + path), `LIMIT/OFFSET` bei `pageSize>0`, kein `LIMIT` bei `pageSize=0`, `total`=COUNT, `items`=`rowToEntry`-Shape

**Handoff → Phase 2:**
> `FileStore` exposing: `listPage(params)`, `countFiltered(whitelist)`, `listFiltered(whitelist)`. Whitelist-Filter ist jetzt **SQL-seitig** (nicht mehr JS `matchesAny`). `FileService` kann diese Methoden direkt aufrufen. Entry-Shape unverändert (`rowToEntry`).

---

### Phase 2 — Agent-Service (Server: `FileService`)

**Ziel:** Snapshot slimmen + Diff-basiertes Broadcast-Protokoll (`file`/`file:removed`/`update`) implementieren.

**Voraussetzung:** Phase 1 (Agent-Store) abgenommen.

**Aufgaben (Scope):**
- `server/src/Services/FileService.js`:
  - Konstruktor: `this._lastFilesMap = new Map()`
  - `buildSnapshot()` → **ohne** `files[]`; `stats.files` via `store.countFiltered(whitelist)`
  - `_collectFileChanges()` (Diff added/changed/removed, shallow-Compare, `_lastFilesMap` aktualisieren)
  - `scheduleBroadcast()` → sendet `file`* → `file:removed`* → slim `update`
  - `broadcastFileChanges({ added, changed, removed })` + `_sendRaw(payload)`
  - `listPage(params)` (Delegation an `store.listPage` mit `whitelist` aus Config)
- `server/test/fileService.test.js`: Snapshot ohne `files[]` + `stats.files`; Diff added/changed/removed; Broadcast-Reihenfolge

**Lieferung:** `FileService` emittiert das neue WS-Protokoll + `listPage`-Delegation.

**Abnahmekriterien:**
- [ ] `npm test` (server) grün, inkl. neuer `fileService`-Tests
- [ ] `buildSnapshot()` enthält **kein** `files[]`, aber `stats.files` (Zahl)
- [ ] `_collectFileChanges`: added/changed/removed korrekt (Test mit 2 aufeinanderfolgenden Listen)
- [ ] Broadcast-Reihenfolge: `file` → `file:removed` → `update`

**Handoff → Phase 3:**
> `FileService.getSnapshot()`/`getFreshSnapshot()` liefern jetzt **slim** Snapshot (ohne `files[]`). `addListener`-Payloads sind jetzt `file` / `file:removed` / `update` (JSON-Strings). `fileService.listPage({page,pageSize,sort,dir})` ist der Aufruf für den Router. `FilesWebSocket` braucht **keinen** Code-Change (nur JSDoc).

---

### Phase 3 — Agent-API (Server: `FilesRouter` + `FilesWebSocket`)

**Ziel:** Den REST-Endpunkt `GET /api/files/list` live schalten + WS-Doku aktualisieren + Integration verifizieren.

**Voraussetzung:** Phase 2 (Agent-Service) abgenommen.

**Aufgaben (Scope):**
- `server/src/Router/FilesRouter.js`: `GET /api/files/list` (Validierung `page`/`pageSize`/`sort`/`dir` + 400-Codes; Delegation an `fileService.listPage`); Route direkt nach `GET /api/files` einfügen
- `server/src/WebSocket/FilesWebSocket.js`: JSDoc-Protokoll-Block auf das neue Protokoll aktualisieren (Code bleibt)
- `server/test/filesRouter.test.js`: `GET /api/files/list` 200 + Shape; `400 invalid_page`/`invalid_page_size`/`invalid_sort`/`invalid_dir`; `pageSize=0`→alle
- Optional: Integrationstest (WS-Connect → slim Snapshot + `file`-Event bei Change)

**Lieferung:** Komplette Server-API (Endpunkt + Protokoll) + Tests grün.

**Abnahmekriterien:**
- [ ] `npm test` (server) grün, inkl. neuer `filesRouter`-Tests
- [ ] `GET /api/files/list?page=1&pageSize=20&sort=mtime&dir=desc` → 200 + `{ items, total, page, pageSize, sort, dir }`
- [ ] Alle 4 `400`-Fälle mit korrektem `code`
- [ ] `pageSize=0` → alle Einträge, kein `LIMIT`
- [ ] **Server-Phase komplett** — API-Vertrag für das Frontend ist final (Abschnitt 4.3)

**Handoff → Phase 4:**
> Server fertig. API-Vertrag (final): `GET /api/files/list` mit Parametern `page`(≥1), `pageSize`(10|20|50|100|0), `sort`(size|duration|mtime|status|lastEvent), `dir`(asc|desc) → Response `{ items[], total, page, pageSize, sort, dir }`. WS `/files` sendet `snapshot`/`update` (slim, **ohne** `files[]`) + `file`(`data`=Entry) + `file:removed`(`path`) + `progress`. Frontend darf sich auf exakt diese Shapes verlassen.

---

### Phase 4 — Agent-FE-Data (Frontend: Datenbasis)

**Ziel:** Die Frontend-Datenschicht (API-Client, Event-Pub/Sub, WS-Events, Settings-Keys) liefern — **noch ohne UI**.

**Voraussetzung:** Phase 3 (Agent-API) abgenommen (API-Vertrag final).

**Aufgaben (Scope):**
- `frontend/src/services/fileUpdates.js` (**neu**): `emitFileUpdate(evt)` + `onFileUpdate(fn)` (Pub/Sub)
- `frontend/src/api/files.js`: `listFiles({ page, pageSize, sort, dir })`
- `frontend/src/hooks/useFilesStream.js`: `file` → `emitFileUpdate({type:'upsert', entry})`; `file:removed` → `emitFileUpdate({type:'removed', path})`; `data` bleibt slim
- `frontend/src/services/appSettings.js`: Keys `filesSortKey`('mtime'), `filesSortDir`('desc'), `filesPageSize`(20) in `computeDefaults()`

**Lieferung:** Datenbasis fertig (Client + Events + Settings-Defaults).

**Abnahmekriterien:**
- [ ] `npm run build` (frontend) grün
- [ ] `listFiles` baut korrekte Query-String (alle 4 Parameter)
- [ ] `useFilesStream` emittiert `upsert`/`removed`-Events bei WS-`file`/`file:removed`
- [ ] `getAppSettings()` liefert die 3 neuen Keys mit Defaults (bestehende Keys unverändert)

**Handoff → Phase 5:**
> Datenbasis fertig. Verfügbare Bausteine: `listFiles(params)` (aus `api/files.js`), `onFileUpdate(fn)`/`emitFileUpdate(evt)` (aus `services/fileUpdates.js`), `useAppSettings()` mit `filesSortKey`/`filesSortDir`/`filesPageSize`. `useFilesStream` liefert `data` (slim: stats/queue/paused) + `progressLogs` + `connected`. Die UI (Phase 5) konsumiert diese Bausteine.

---

### Phase 5 — Agent-FE-UI (Frontend: UI)

**Ziel:** Die sichtbare File-Liste (Sortierung, Pagination, Seitenlänge, WS-Updates) + Settings-Controls umsetzen.

**Voraussetzung:** Phase 4 (Agent-FE-Data) abgenommen.

**Aufgaben (Scope):**
- `frontend/src/components/files/FilesTable.jsx`: **Rewrite** (fetch `listFiles`, klickbare Sort-Spalten, Seitenlängen-Select, Prev/Next, WS-`file`-Events via `onFileUpdate`, `itemsRef` gegen Stale-Closure, `refetch` für Backfill)
- `frontend/src/pages/FilesPage.jsx`: `files`-Prop an `FilesTable` entfernen (self-contained)
- `frontend/src/components/settings/UiSettings.jsx`: 3 neue Selects (Sort-Key, Sort-Dir, PageSize)
- `frontend/src/locales/{en,de,it}.json`: i18n-Keys (`files.sort.*`, `files.pageSize.*`, `settings.fields.files*`)
- `frontend/src/style/components/files.css`: Sortable-Header, Sort-Icon, Seitenlängen-Select

**Lieferung:** Vollständige UI (Tabelle + Settings) + Build grün.

**Abnahmekriterien:**
- [ ] `npm run build` (frontend) grün
- [ ] `/files` lädt die Liste per `GET /api/files/list` (Network-Tab), **nicht** per WS
- [ ] Spaltenkopf-Klick → `sort`/`dir` ändern sich im Request; Pfeil-Indikator sichtbar
- [ ] Seitenlängen-Select (10/20/50/100/Alle) → `pageSize` im Request; „Alle"→`pageSize=0`, Prev/Next ausgeblendet
- [ ] WS-`file`-Event: Datei auf Seite → Zeile aktualisiert; **nicht** auf Seite → nichts passiert
- [ ] WS-`file:removed`: Zeile verschwindet + Backfill-Refetch
- [ ] Settings → Standard-Sortierung/-Seitenlänge wirken nach Neuladen von `/files`

**Handoff → Phase 6:**
> Frontend fertig. `/files`-Seite ist funktional (Sort/Pagination/Seitenlänge/WS-Updates). Settings-Controls sind im UI-Tab. Alle i18n-Keys (en/de/it) + CSS vorhanden. Bereit für E2E-Verifikation.

---

### Phase 6 — Agent-E2E (Verifikation & Integration)

**Ziel:** Das Gesamtsystem end-zu-end verifizieren (Server + Frontend zusammen) und Abnahme erteilen.

**Voraussetzung:** Phase 5 (Agent-FE-UI) abgenommen.

**Aufgaben (Scope):**
- Manuelle Testmatrix aus Abschnitt 11.2 durchspielen (alle Fälle)
- Network-Tab: bestätigen, dass die File-Liste **per Request** kommt und der WS **keine** `files[]` mehr sendet
- Settings-Persistenz: Standard-Sortierung/-Seitenlänge über Reload hinweg stabil
- `npm test` (server) + `npm run build` (frontend) final grün
- Ggf. kleine Fixups (nur innerhalb des bestehenden Scopes, keine neuen Features)

**Lieferung:** Verifiziertes, abgenommenes Feature + grüne Builds/Tests.

**Abnahmekriterien (Feature-Abnahme):**
- [ ] Alle 12 manuellen Fälle aus Abschnitt 11.2 bestanden
- [ ] `npm test` (server) grün
- [ ] `npm run build` (frontend) grün
- [ ] Keine Regression in Queue/Stats/Detail/Requeue (bestehende Funktionen intakt)
- [ ] **Feature komplett** — bereit für Commit/Deploy (Server + Frontend zusammen)

**Handoff → (Fertig):**
> Feature „File Listing: Server-Side Pagination + Sorting" ist umgesetzt und verifiziert. Server + Frontend müssen **zusammen** deployed werden (versiongekoppelt, Abschnitt 12). Rollback = Git-Revert.

---

### Workflow-Steuerung (für den Koordinator)

```
Agent-Store ──abnahme──► Agent-Service ──abnahme──► Agent-API
                                                          │
                                                          ▼
Agent-E2E ◄──abnahme── Agent-FE-UI ◄──abnahme── Agent-FE-Data
```

- **Startbedingung Phase N+1:** Phase N hat ihre Abnahmekriterien erfüllt (Tests/Build grün).
- **Kontext pro Agent:** dieses Plan-Dokument + Handoff-Notizen aller vorherigen Phasen.
- **Scope-Disziplin:** Agent berührt nur die in seiner Phase gelisteten Dateien.
- **Kein Parallelstart** — die Kette ist sequenziell (harte Abhängigkeiten).
- **Fehlerfall:** Phase nicht abnahmefähig → Retry mit konkretem Fehler-Feedback oder manuelle Intervention; **nicht** überspringen.
