# Plan Image Extraction (Docling → Disk + DB → MCP + REST)

Ziel: Bilder aus Dokumenten extrahieren — **Teil des File-Processings**. Bilder werden gespeichert (Disk + DB-Metadaten) und später zugänglich:

1. **MCP** (LLM via VUI): Tools `list_images(source)` + `get_image(hash)` — `get_image` liefert ein `ImageContent`-Block im Tool-Result.
2. **REST** (Frontend): Liste (`?path=`) + Binär-Download (`?hash=`).
3. **Frontend** (optional, Phase 2): Galerie in der Files-Ansicht.

> **Zugriffsmodell:** Bilder werden per **Hash** identifiziert (SHA-256 Name+Pfad, in DB). Als Parameter kommt nur der Hash — der Disk-Pfad wird serverseitig aus der DB aufgelöst.

Status: **Konzept final, noch nicht umgesetzt.** Alle offenen Fragen **entschieden** (Abschnitt 14). API-Verträge **live verifiziert** gegen docling-serve 1.38.2 (`localhost:5001`) — Abschnitt 3/4. VUI-Gegenstelle analysiert (`McpManager.js`, `ExecutionGateway.js`, `Router/index.js`, `Llm.js`, `MediaStore.js`) — **keine Änderungen dort nötig** (Abschnitt 2).

**Kernentscheidung 1:** Kein zweiter Docling-Call. Der bestehende Chunk-Call (`POST /v1/chunk/hybrid/file`) bekommt `include_converted_doc=true` + `convert_image_export_mode=embedded` → **Chunks UND Bilder in einer Response** (live verifiziert, Abschnitt 4.2).

**Kernentscheidung 2 (User):** Bilder werden per **Hash** identifiziert (SHA-256 von Name+Pfad), gespeichert in der DB. Als Parameter kommt **nur der Hash** — nie ein Pfad. Der Disk-Pfad wird serverseitig aus der DB aufgelöst. Kein Path-Traversal, keine interne Struktur-Offenlegung.

---

## 1. Einordnung: Ist-Zustand

| Baustein | Status |
|---|---|
| `DoclingProcessor` (chunk → embed → Qdrant) | vorhanden — **erweitern** (Bilder aus Response parsen + speichern) |
| `FileStore` (MariaDB `files`) | vorhanden — **unverändert** |
| `ImageStore` (MariaDB `file_images` + Disk) | **fehlt** — neu |
| Migration `002_file_images.sql` | **fehlt** — neu |
| `McpService` (Tools `ask`, `search`, `get_collections`) | vorhanden — **2 Tools hinzufügen** |
| `FilesRouter` (`/api/files` + Queue) | vorhanden — **2 Endpunkte hinzufügen** |
| `Config` (`docling`-Gruppe) | vorhanden — **5 Felder hinzufügen** |
| Frontend Files-Ansicht | vorhanden — **optional: Galerie** |
| VUI-Gegenstelle (McpManager, ExecutionGateway, Router, Llm) | **unverändert** — versteht `ImageContent`-Blöcke bereits |

---

## 2. Wie die MCP-Bild-Übergabe funktioniert (VUI-Seite — verifiziert, keine Änderung)

**MCP-Protokoll:** Tool-Results dürfen `ImageContent`-Blöcke enthalten (SDK-Schema verifiziert in `@modelcontextprotocol/server` 2.3.1):

```json
{ "type": "image", "data": "<base64>", "mimeType": "image/png" }
```

**VUI-Flow (bestehend, funktioniert so):**

| Schritt | Datei | Verhalten |
|---|---|---|
| 1. Extraktion | `McpManager.js:250-259` | `callTool()` filtert `result.content` auf `block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string'` → `{ content, images: [{mimeType, data}], isError }` |
| 2. Limits | `ExecutionGateway.js:108-116` | `maxToolImageBytes` (Default **2 MB** Base64 pro Bild) — zu große Bilder werden **verworfen** + Text-Hinweis `[IMAGE DROPPED: …]`. Text-Limit `maxToolResultBytes` (Default **64 KB**) |
| 3. Client | `Router/index.js:347-359` | Bilder **IMMER** an den Client (Chat-Anzeige); serverseitig persistiert via `MediaStore` → Client bekommt URL statt Base64 |
| 4. LLM | `Router/index.js:372-379` + `Llm.js:580-592` | Nur in den LLM-Kontext, wenn das LLM `include_image: true` gesetzt UND das Modell Vision kann. `buildToolMessage()`: Ollama `[{type:'text',…},{type:'image',images:[b64]}]` / OpenAI `[{type:'text',…},{type:'image_url',image_url:{url:'data:<mime>;base64,<b64>'}}]` |
| 5. Schema | `McpManager.js:214-230` | `include_image` wird von der VUI in **jedes** Tool-Schema injiziert und **vor dem Forward gestrippt** → unsere Tools sehen das Argument nie |

**Konsequenz für uns:** Unser MCP-Server muss Tool-Results nur mit `ImageContent`-Blöcken befüllen. Alles Weitere (Anzeige, LLM-Feed, Limits) macht die VUI. **Keine Gegenstellen-Änderung.**

**Unsere Pflichten daraus:**
- Text-Anteil klein halten (< 64 KB) — trivial erfüllt.
- Bilder ≤ 2 MB Base64 anstreben (sonst Drop + Hinweis in der VUI) — `imagesScale`-Config (Abschnitt 6). **Entschieden:** Pass-through, kein `sharp`-Re-Encoding.
- `include_image` ignorieren (wird gestrippt) — kein Code nötig.

---

## 3. Docling-API (live verifiziert, docling-serve 1.38.2)

### 3.1 Endpunkt

`POST {docling.url}/v1/chunk/hybrid/file` — **derselbe Endpunkt wie heute** (`DoclingProcessor.chunk()`), nur mit 3 zusätzlichen Multipart-Feldern.

- **Auth:** `X-Api-Key: {docling.apiKey}` (bestehend).
- **Response:** `ChunkDocumentResponse` = `{ chunks: [...], documents: [...], processing_time }`.

### 3.2 Neue Multipart-Felder (OpenAPI `Body_Chunk_files_with_HybridChunker_…` verifiziert)

| Feld | Typ | Wert | Bedeutung |
|---|---|---|---|
| `include_converted_doc` | boolean | `true` | Response enthält das konvertierte Dokument (`documents[0].content`) |
| `convert_image_export_mode` | enum | `embedded` | Bilder als Base64-Data-URI im Dokument (Alternativen: `placeholder`, `referenced`) |
| `convert_include_images` | boolean | `true` | Picture-Elemente generieren (Default true, explizit setzen) |
| `convert_images_scale` | float | `docling.imagesScale` (Default `1.0`) | Skalierung der extrahierten Bilder (docling-Default 2.0 = zu groß für VUI-2-MB-Limit) |

### 3.3 Response-Shape (live verifiziert mit `2015-01-amtsblatt-bco.pdf`, Seiten 1-2)

```json
{
  "chunks": [ { "chunk_index": 0, "text": "…", "headings": […], "page_numbers": […], "captions": […] } ],
  "documents": [
    {
      "kind": "ExportResult",
      "status": "success",
      "content": {
        "filename": "2015-01-amtsblatt-bco.pdf",
        "json_content": {
          "schema_name": "DoclingDocument",
          "version": "1.10.0",
          "pictures": [
            {
              "label": "picture",
              "prov": [ { "page_no": 1, "bbox": { "l": 36.2, "t": 838.4, "r": 557.4, "b": 738.9 } } ],
              "captions": [],
              "image": {
                "mimetype": "image/png",
                "dpi": 144,
                "size": { "width": 1043.0, "height": 199.0 },
                "uri": "data:image/png;base64,iVBORw0KGgo…"
              }
            }
          ]
        }
      }
    }
  ],
  "processing_time": 12.3
}
```

**Wichtige Fakten (live gemessen):**
- Bilder liegen in **`json_content.pictures[]`** — NICHT in einem `images`-Map (ältere Docling-Versionen). Jedes `pictures[i]` hat `image.uri` (Data-URI mit Base64), `image.mimetype`, `image.size.{width,height}`, `prov[].page_no`, `captions[]`.
- Testbild: 1043×199 PNG, **48 KB raw / 65 KB Base64** — weit unter dem VUI-Limit.
- `chunks` kommen in derselben Response → **ein Call, keine doppelte Parsing-Kosten**.
- Async-Variante (`/v1/convert/file/async` + Poll + Result) existiert, ist aber **nicht nötig**: der Chunk-Endpunkt liefert alles synchron in einem Call.

### 3.4 Parsing-Regeln

```js
// pictures[] → interne Image-Liste
const pics = document?.json_content?.pictures || [];
pics.map((p, i) => {
    const uri = p?.image?.uri || '';
    const m = /^data:([^;,]+)(?:;[^,]*)?,(.*)$/s.exec(uri);   // mime + base64
    return {
        name: `image_${i + 1}.${extFromMime(m?.[1] || p?.image?.mimetype || 'image/png')}`,
        mimeType: m?.[1] || p?.image?.mimetype || 'image/png',
        data: m?.[2] || '',                                    // Base64 (ohne Data-URI-Präfix)
        page: p?.prov?.[0]?.page_no ?? null,
        caption: (Array.isArray(p?.captions) ? p.captions : [])
            .map((c) => (typeof c === 'string' ? c : c?.text))
            .filter(Boolean).join(' ') || null,
        width: Math.round(p?.image?.size?.width || 0),
        height: Math.round(p?.image?.size?.height || 0)
    };
})
.filter((img) => img.data && img.width >= minImageWidth && img.height >= minImageHeight)
.slice(0, maxImagesPerFile);
```

- `extFromMime`: `image/png→png`, `image/jpeg→jpg`, `image/gif→gif`, `image/webp→webp`, `image/bmp→bmp`, sonst `bin`.
- Namen: `image_1.png`, `image_2.png`, … (sequenziell nach Filterung; deterministisch pro Run).
- Filter: `minImageWidth`/`minImageHeight` (Icons/Rauschen raus) + `maxImagesPerFile` (Cap).

---

## 4. Architektur

### 4.1 Datenfluss (erweitert)

```
storage/ (Volume)
   │ chokidar
   ▼
FileWatcher ──► FileQueue ──► DoclingProcessor
                              │
  create/modify:              │  1. stat (async, ENOENT-Race → wie delete)          [bestehend]
                              │  2. Size-Limit → skipped                             [bestehend]
                              │  3. POST /v1/chunk/hybrid/file                       [erweitert: +3 Felder]
                              │     → { chunks, documents[0].content.json_content }
                              │  4. extractImages(json_content) → images[]           [NEU]
                              │  5. imageStore.save(path, images)                    [NEU]
                              │     → alte Bilder löschen (Orphan-Schutz)
                              │     → Disk: data/images/<relPath>/image_N.<ext>
                              │     → DB:   file_images (Upsert)
                              │  6. qdrant.deleteBySource + embed + upsert           [bestehend]
                              │  7. store.upsert(path, { status:'done', chunkCount, imageCount })
                              │
  delete:                     │  1. qdrant.deleteBySource(path)                      [bestehend]
                              │  2. imageStore.deleteByFile(path)                    [NEU: DB-Zeilen + Disk-Ordner]
                              │  3. markDeleted(job)                                 [bestehend]
                              ▼
        Qdrant (Chunks)  +  MariaDB (files + file_images)  +  Disk (data/images/)
```

### 4.2 Speicherlayout

**Disk:** `data/images/<relativer Dateipfad>/<Bildname>`

```
data/images/Amtsblatt/2015/2015-01-amtsblatt-bco.pdf/image_1.png
data/images/Amtsblatt/2015/2015-01-amtsblatt-bco.pdf/image_2.jpg
```

- `dataDir` = `config.dataDir` (bestehend, Default `<repo>/data`) — abgeleitete Daten gehören in `data/`, nicht in `storage/` (User-Dokumente).
- Atomares Write: Temp-Datei → Rename (Crash-Schutz, Muster aus VUI `MediaStore.save`).
- **Traversal-Guard:** aufgelöster Pfad muss innerhalb `data/images/` liegen (`resolve().startsWith(imagesDir + '/')`) — Muster aus VUI `MediaStore.get`.

**DB:** neue Tabelle `file_images` (Migration 002, Abschnitt 5).

### 4.3 Zugriffspfade

| Pfad | Wer | Wie |
|---|---|---|
| **MCP `list_images(source)`** | LLM (via VUI) | Text-Liste: **Hash**, Seite, Caption, Größe. Kleiner Text (< 64 KB) |
| **MCP `get_image(hash)`** | LLM (via VUI) | Text-Block (Kontext) + **`ImageContent`-Block** (Base64). VUI zeigt es dem User IMMER; LLM nur bei `include_image` + Vision |
| **REST `GET /api/files/images?path=…`** | Frontend | JSON-Liste (mit **Hashes**) |
| **REST `GET /api/files/images/data?hash=…`** | Frontend | Binär (`Content-Type` aus DB) |
| **Frontend-Galerie** (optional) | User | `<img src="/api/files/images/data?hash=…">` |

**Sicherheit:** Alle Zugriffe (MCP + REST) gehen **erst** über die DB-Zeile (via `hash`), dann Disk-Read der exakten Zeile + Traversal-Guard → kein Arbitrary-File-Read, auch nicht über LLM-gesteuerte Argumente. **Kein Pfad als Parameter** — der Disk-Pfad wird serverseitig aus der DB aufgelöst.

---

## 5. DB (Migration 002)

`server/src/db/migrations/002_file_images.sql` (neu; Runner `migrate.js` läuft automatisch bei `Database.connect()`):

```sql
CREATE TABLE IF NOT EXISTS file_images (
    id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    hash        CHAR(64)        NOT NULL,          -- SHA-256(file_path + '/' + image_name), Opaque-Identifier
    file_path   VARCHAR(768)    NOT NULL,
    image_name  VARCHAR(255)    NOT NULL,
    mime_type   VARCHAR(64)     NOT NULL DEFAULT 'image/png',
    size_bytes  BIGINT UNSIGNED NULL,
    width       INT UNSIGNED    NULL,
    height      INT UNSIGNED    NULL,
    page        INT UNSIGNED    NULL,
    caption     VARCHAR(512)    NULL,
    created_at  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY uq_file_images_hash (hash),
    UNIQUE KEY uq_file_images (file_path, image_name),
    KEY idx_file_images_path (file_path)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

- **`hash` = SHA-256(`file_path` + `'/'` + `image_name`)** (hex, 64 Zeichen) — deterministisch, idempotent, **einziger Identifier** für den Zugriff.
- **Zugriffsmodell (User-Entscheidung):** Als Parameter kommt **nur der Hash** — nie ein Pfad. Der Disk-Pfad wird **aus der DB** aufgelöst (`hash` → `file_path` + `image_name` → `data/images/<file_path>/<image_name>`).
- `file_path` = relativer Pfad (identisch zu `files.path`) — intern, nie als Parameter.
- `UNIQUE (hash)` → eindeutiger Zugriff; `UNIQUE (file_path, image_name)` → idempotenter Upsert.
- **Kein Base64 in der DB** — nur Metadaten; Binär auf Disk.

---

## 6. Config (`docling`-Gruppe erweitern, `DOCLING_PARAMS`)

**Dreifache Einstellbarkeit (User-Anforderung):** Jeder Wert ist einstellbar via **(1) Env**, **(2) Config** (`config.json`, persistiert über die Settings-API) und **(3) Settings-UI** — alle unter dem **Docling-Tab** (`http://localhost:4000/settings/docling`). Env hat Vorrang; ist ein Wert per Env gesetzt, zeigt die UI ihn als **locked** (`envLocked.docling.<key>`, bestehender Mechanismus).

| Key | Env | Typ | Default | Bedeutung |
|---|---|---|---|---|
| `extractImages` | `DOCLING_EXTRACT_IMAGES` | boolean | `true` | Bild-Extraktion an/aus (aus = Verhalten wie heute, `include_converted_doc` wird nicht gesendet) |
| `imagesScale` | `DOCLING_IMAGES_SCALE` | number | `1.0` | Docling-Bildskala (2.0 = docling-Default, zu groß für VUI-2-MB-Limit) |
| `minImageWidth` | `DOCLING_MIN_IMAGE_WIDTH` | integer | `100` | Bilder schmaler als das werden verworfen (Icons) |
| `minImageHeight` | `DOCLING_MIN_IMAGE_HEIGHT` | integer | `100` | Bilder kürzer als das werden verworfen (Icons) |
| `maxImagesPerFile` | `DOCLING_MAX_IMAGES_PER_FILE` | integer | `50` | Cap pro Datei (`0` = kein Cap) |

- `validateSettings()`: Booleans; `imagesScale > 0`; Integer `>= 0` (`maxImagesPerFile: 0` = kein Cap, bewusst erlaubt).
- `docling` ist bereits in `runtimeKeys` → wirkt ohne Neustart (Processor liest Config pro Job).
- **Settings-UI:** `DoclingSettings.jsx` → 5 Einträge in `FIELDS` (Typen: `checkbox` für `extractImages`, `number` für die restlichen) + i18n de/en/it (`settings.docling.{extractImages,imagesScale,minImageWidth,minImageHeight,maxImagesPerFile}` + `…Hint`). `useSettingsGroup('docling', FIELD_KEYS, …)` übernimmt Draft/Save/`envLocked` automatisch.

---

## 7. Implementierung

### 7.1 `ImageStore` (neu: `server/src/Models/ImageStore.js`)

Model für `file_images` + Disk-Verwaltung (Muster: `FileStore.js` — nutzt die zentrale `Database`-Instanz, eigener Pool nicht).

```js
class ImageStore {
    constructor({ db, config, logger })
    //   this.imagesDir = join(config.dataDir, 'images')   (mkdir recursive im save())

    static hashOf(filePath, imageName)
    //   → createHash('sha256').update(filePath + '/' + imageName).digest('hex')   (64 Zeichen)

    async save(filePath, images)
    //   1. deleteByFile(filePath)          ← Orphan-Schutz (alte Bilder weg)
    //   2. pro Bild: atomares Write (tmp → rename) nach imagesDir/<filePath>/<name>
    //   3. DB-Upsert (hash = hashOf(filePath, name), …) in einer Transaktion
    //   4. Fehler (Disk/DB) → throw (Job → Retry)

    async list(filePath)         // → rows[] (hash, mime_type, size_bytes, width, height, page, caption)
    async getByHash(hash)        // → row | null
    async resolveByHash(hash)
    //   → { absPath, mimeType, size, page, caption } | null
    //   DB-Zeile via hash lesen → Pfad bauen (imagesDir/<file_path>/<image_name>) → Traversal-Guard
    async deleteByFile(filePath)
    //   DB-Zeilen löschen + Disk-Ordner imagesDir/<filePath>/ entfernen (rm recursive, fehlertolerant)
}
```

- `save()` ist **idempotent** (delete-first + Upsert) → Retry-sicher. Hash ist deterministisch → stabiler Identifier.
- `resolveByHash()` ist die **einzige** Disk-Lese-Funktion (MCP + REST nutzen sie) → Guard zentral.
- **Kein Pfad als Parameter:** Zugriff immer über `hash`; `file_path`/`image_name` nur intern (DB → Disk).

### 7.2 `DoclingProcessor` (erweitern: `server/src/Services/File/DoclingProcessor.js`)

**Konstruktor:** neuer optionaler Parameter `images` (ImageStore). Validierung: `typeof images?.save === 'function'` — **nur wenn `docling.extractImages !== false`** (Crash-Schutz wie `embeddings`/`qdrant`: fehlt → Fallback-Log, aber hier: Extraktion einfach deaktivieren statt Dummy-Fallback, weil Chunking weiterlaufen soll).

**`chunk()` (erweitern):**

```js
const { url, apiKey, timeoutSec, maxTokens, useMarkdownTables, useMarkdownImages, ocr,
        extractImages, imagesScale } = this.doclingConfig;
// … bestehende form.append()-Zeilen …
if (extractImages !== false) {
    form.append('include_converted_doc', 'true');
    form.append('convert_image_export_mode', 'embedded');
    form.append('convert_include_images', 'true');
    form.append('convert_images_scale', String(imagesScale ?? 1.0));
}
const res = await axios.post(/* unverändert */);
return {
    chunks: res.data?.chunks || [],
    document: res.data?.documents?.[0]?.content || null
};
```

→ Rückgabe ändert sich von `chunks[]` zu `{chunks, document}` — **einziger Caller ist `processUpsert()`** (intern, kein API-Bruch).

**`extractImages(document)` (neu):** Parsing nach Abschnitt 3.4 (Filter + Cap aus Config).

**`processUpsert()` (erweitern, zwischen Schritt 3 und 4):**

```js
const { chunks, document } = await this.chunk(job, signal);
progress?.(`${chunks.length} Chunks gefunden`);

// NEU: Bilder extrahieren + speichern
let imageCount = 0;
if (this.images && this.doclingConfig.extractImages !== false) {
    const images = this.extractImages(document);
    progress?.(`${images.length} Bilder extrahiert`);
    if (images.length) {
        await this.images.save(job.path, images);
        imageCount = images.length;
        progress?.('Bilder gespeichert');
    }
}

await this.qdrant.deleteBySource(job.path);
// … Embedding/Upsert-Loop unverändert …
const entry = await this.store.upsert(job.path, { /* …bestehend… */ imageCount });
```

**`processDelete()` (erweitern):**

```js
await this.qdrant.deleteBySource(job.path);
await this.images?.deleteByFile(job.path);   // NEU (DB + Disk)
const entry = await this.markDeleted(job);
```

**Fehler-Semantik:**
- `images.save()` wirft (Disk voll, DB down) → Job `error` → Retry (bestehend). Chunks sind noch nicht upsertet → kein Teilstand in Qdrant.
- `extractImages()` findet 0 Bilder → `done` mit `imageCount: 0` (kein Fehler, wie `chunkCount: 0`).
- `document` ist `null` (docling hat kein Dokument geliefert) → Bilder überspringen, Chunks weiterverarbeiten (Degradation, Log).

### 7.3 `McpService` (2 neue Tools: `server/src/Services/McpService.js`)

**Konstruktor:** neuer optionaler Parameter `images` (ImageStore). Tools werden nur registriert, wenn `images` injiziert ist (sonst: wie heute, 3 Tools).

```js
this.mcpServer.registerTool(
    'list_images',
    {
        description: 'Listet alle aus einer Datei extrahierten Bilder (Hash, Seite, Caption, Größe). Vorher aufrufen, um verfügbare Bild-Hashes für get_image zu erfahren.',
        inputSchema: z.object({
            source: z.string().describe('Datei-Pfad (relativ, wie in den Search-Ergebnissen).')
        })
    },
    async ({ source }) => {
        const rows = await this.images.list(source);
        if (!rows.length) {
            return { content: [{ type: 'text', text: `Keine Bilder für '${source}'.` }], isError: false };
        }
        const lines = rows.map((r) =>
            `- ${r.hash} · S. ${r.page ?? '?'} · ${r.width}x${r.height} · ${Math.round((r.size_bytes || 0) / 1024)} KB${r.caption ? ` · ${r.caption}` : ''}`);
        return {
            content: [{ type: 'text', text: `Bilder für ${source}:\n${lines.join('\n')}\n\nAufruf: get_image(hash='<hash>')` }]
        };
    }
);

this.mcpServer.registerTool(
    'get_image',
    {
        description: 'Liefert ein extrahiertes Bild als Bild-Resource, identifiziert per Hash (aus list_images). Das Bild wird dem Nutzer angezeigt; Vision-Modelle sehen es bei include_image=true.',
        inputSchema: z.object({
            hash: z.string().describe('Bild-Hash (64 Zeichen, aus list_images).')
        })
    },
    async ({ hash }) => {
        const img = await this.images.resolveByHash(hash);
        if (!img) {
            return { content: [{ type: 'text', text: `Bild mit Hash '${hash}' nicht gefunden.` }], isError: true };
        }
        const buf = await readFile(img.absPath);
        return {
            content: [
                { type: 'text', text: `Bild (S. ${img.page ?? '?'}, ${img.width}x${img.height}).` },
                { type: 'image', data: buf.toString('base64'), mimeType: img.mimeType }
            ]
        };
    }
);
```

- **`get_image` nimmt nur den `hash`** — kein Pfad. Pfad wird aus der DB aufgelöst (`resolveByHash`).
- **`ImageContent`-Block** = exakt das, was `McpManager.callTool` (VUI) extrahiert (Abschnitt 2).
- Text-Block klein (< 64 KB VUI-Limit) ✓.
- `isError: true` bei nicht gefunden (VUI zeigt es als Fehler, LLM bricht den Loop).
- `readFile`-Fehler (Datei weg) → `isError: true` + Text (kein Crash).

### 7.4 `FilesRouter` (2 neue Endpunkte: `server/src/Router/FilesRouter.js`)

```js
// Liste der Bilder einer Datei.
this.router.get('/api/files/images', async (req, res) => {
    const path = String(req.query.path || '');
    if (!path) return res.status(400).json({ error: 'query param "path" required', code: 'missing_path' });
    res.status(200).json({ path, images: await this.fileService.listImages(path) });
});

// Binär-Download eines Bildes (per Hash).
this.router.get('/api/files/images/data', async (req, res) => {
    const hash = String(req.query.hash || '');
    if (!hash) return res.status(400).json({ error: 'query param "hash" required', code: 'missing_hash' });
    const img = await this.fileService.resolveImageByHash(hash);
    if (!img) return res.status(404).json({ error: 'Image not found', code: 'image_not_found' });
    res.setHeader('Content-Type', img.mimeType);
    res.setHeader('Content-Length', img.size);
    res.setHeader('Content-Disposition', `inline; filename="${img.name}"`);
    createReadStream(img.absPath).pipe(res);
});
```

- **`/api/files/images/data` nimmt nur den `hash`** — kein Pfad. Pfad wird aus der DB aufgelöst.
- `list_images` (Liste) nimmt `path` (Dokument, logisch) und liefert **Hashes**.
- `FileService.listImages()` / `resolveImageByHash()` = dünne Delegation an `ImageStore` (konsistent mit `pause()`/`resume()`-Muster).
- Route-Reihenfolge: `/api/files/images` + `/api/files/images/data` **vor** generischen Routen registrieren (keine Kollision mit `/api/files/queue/…`).

### 7.5 Wiring

**`Server.js` (ändern, Zeile 47):**

```js
this.imageStore = new ImageStore({ db: this.database, config: this.config, logger: this.logger });
this.mcpService = new McpService({ search: this.search, images: this.imageStore, logger: this.logger });
// …
this.router = new Router(this.config, this.search, this.httpServer, this.mcpService,
    this.logService, this.database, this.docling, this.imageStore, this.logger);
```

**`Router/index.js` (ändern, Zeile 85):** `imageStore` an `FileService` durchreichen:

```js
this.fileService = new FileService({
    config: this.config, database: this.database,
    qdrant: this.search?.qdrant, embeddings: this.search?.embeddings,
    images: this.imageStore,          // NEU
    logger: this.logger
});
```

**`FileService` (ändern):** Konstruktor-Parameter `images` (optional) → `createProcessor()` reicht ihn an `DoclingProcessor` durch (wie `qdrant`/`embeddings`). `listImages()`/`resolveImageByHash()`-Delegation (Abschnitt 7.4).

**`index.js`:** keine Änderung (Database + Config existieren bereits).

---

## 8. REST-API (Zusammenfassung)

| Methode | Pfad | Response |
|---|---|---|
| GET | `/api/files/images?path=<relPath>` | `{ path, images: [{hash, mime_type, size_bytes, width, height, page, caption}] }` |
| GET | `/api/files/images/data?hash=<hash>` | Binär (`Content-Type` aus DB, `Content-Disposition: inline`) |
| 400 | — | fehlende Query-Params |
| 404 | — | Bild nicht gefunden |

> **Zugriffsmodell:** `path` (Dokument) nur für die **Liste**; der **Download** nimmt ausschließlich den `hash`. Der Disk-Pfad wird serverseitig aus der DB aufgelöst — nie als Parameter.

---

## 9. Frontend (optional, Phase 2)

- `FilesTable.jsx`: Spalte `Bilder` (Count aus `files[].imageCount` — landet im `meta`-JSON, erscheint automatisch im Snapshot).
- Aufklappbare Galerie pro Datei: `GET /api/files/images?path=…` (liefert Hashes) → `<img src="/api/files/images/data?hash=…">` (Lazy-Load, Thumbnail-Größe via CSS).
- i18n de/en/it: `files.images.{count,empty,open}`.
- **Kein neuer State-Manager** (lokal `useState` + bestehendes `useFilesStream`).

---

## 10. Fehlerbehandlung & Resilienz

| Szenario | Verhalten |
|---|---|
| docling liefert `documents: []` / `json_content: null` | Bilder überspringen (Log), Chunks weiterverarbeiten → `done`, `imageCount: 0` |
| 0 Bilder im Dokument | `done`, `imageCount: 0` (kein Fehler) |
| Disk voll / Write-Fehler | `save()` wirft → Job `error` → Retry (bestehend). Qdrant noch nicht angefasst |
| DB down bei `save()` | throw → Job `error` → Retry (DB-Reconnect-Loop heilt) |
| Datei während Processing gelöscht | ENOENT → `processDelete` → Bilder + Chunks + Tombstone (bestehend + neu) |
| modify: alte Bilder | `save()` = delete-first (Orphan-Schutz, Muster `deleteBySource`) |
| `get_image`: Datei weg (Race) | `readFile` wirft → `isError: true` + Text (kein Crash) |
| Bild > 2 MB Base64 | VUI verwirft es + Text-Hinweis (bestehendes VUI-Verhalten). Mit `imagesScale: 1.0` selten |
| Path-Traversal (MCP/REST) | **Hash-basiert:** kein Pfad als Parameter; DB-Lookup via `hash` + Traversal-Guard in `resolveByHash()` → nur bekannte Zeilen lesbar, keine Arbitrary-File-Reads |
| Ungültiger/unkannter Hash | `resolveByHash()` → `null` → 404 / `isError: true` (kein Crash) |
| `extractImages=false` | `include_converted_doc` wird nicht gesendet → Response wie heute (Backward-Compat) |

---

## 11. Tests

### 11.1 `server/test/imageStore.test.js` (neu, vitest + testcontainers-MariaDB wie `fileStore.test.js`)

| Test | Inhalt |
|---|---|
| save + list | 2 Bilder → Disk-Dateien existieren, DB-Zeilen korrekt (**hash**, mime, size, page, caption) |
| save idempotent | 2× save → keine Duplikate (UNIQUE-Constraint) |
| save Orphan-Schutz | save mit 2 Bildern, dann save mit 1 → alte Datei + Zeile weg |
| getByHash/resolveByHash | vorhandener Hash → `{absPath, mimeType, size}`; unbekannter Hash → `null` |
| hash deterministisch | `hashOf(path, name)` stabil über Aufrufe; `hashOf('a','bc') !== hashOf('ab','c')` (Separator) |
| resolveByHash Guard | Hash einer gültigen Zeile → OK; gefälschter Hash → `null` (keine Zeile in DB) |
| deleteByFile | Zeilen + Disk-Ordner weg |
| save DB-Fehler | throw (Job-Retry-Voraussetzung) |

### 11.2 `server/test/doclingProcessor.test.js` (erweitern)

| Test | Inhalt |
|---|---|
| chunk() sendet neue Felder | `extractImages=true` → Form enthält `include_converted_doc=true`, `convert_image_export_mode=embedded`, `convert_images_scale` |
| chunk() extractImages=false | keine der 3 Felder (Backward-Compat) |
| processUpsert: Bilder | Fake-`images.save` wird aufgerufen mit geparsten Bildern (Name, mime, page, caption, w/h); `imageCount` im Store-Update |
| processUpsert: 0 Bilder | `save()` NICHT aufgerufen, `imageCount: 0`, `done` |
| processUpsert: document=null | Chunks werden trotzdem upsertet, `imageCount: 0` |
| processUpsert: save wirft | `process()` rejectet (→ Retry) |
| processDelete | `images.deleteByFile` wird aufgerufen (vor `markDeleted`) |
| extractImages-Filter | zu kleine Bilder raus, Cap `maxImagesPerFile` greift |

### 11.3 `server/test/mcpService.test.js` (erweitern)

| Test | Inhalt |
|---|---|
| list_images: Treffer | Text enthält **Hash** + Seite + Caption; `isError` nicht gesetzt |
| list_images: leer | `Keine Bilder für …` |
| get_image: Treffer | `content[1] = {type:'image', data:<base64>, mimeType}` (exakte Shape für VUI `McpManager.callTool`) |
| get_image: unbekannter Hash | `isError: true` |
| get_image: Datei weg | `isError: true` (kein Throw) |
| ohne `images`-Injection | nur die 3 alten Tools (Backward-Compat) |

### 11.4 `server/test/filesRouter.test.js` (erweitern)

| Test | Inhalt |
|---|---|
| GET /api/files/images | 200 + `{path, images:[{hash,…}]}` |
| GET /api/files/images (ohne path) | 400 |
| GET /api/files/images/data?hash=… | 200 + `Content-Type` aus DB + Binär-Inhalt |
| GET /api/files/images/data (ohne hash) | 400 |
| GET /api/files/images/data (unbekannter Hash) | 404 |

### 11.5 E2E (manuell)

1. `docker compose -f compose.yml -f compose-db.yml -f compose-docling.yml up`
2. PDF mit Bildern in `storage/` legen → Queue-UI: Job `done`, `imageCount > 0`.
3. `data/images/<pfad>/` → Bilddateien vorhanden.
4. MariaDB: `SELECT * FROM file_images WHERE file_path = '…'` → Zeilen korrekt.
5. `curl 'http://localhost:3000/api/files/images?path=<pfad>'` → JSON-Liste (mit **Hashes**).
6. `curl -o /tmp/img.png 'http://localhost:3000/api/files/images/data?hash=<hash>'` → gültiges PNG.
7. VUI: Frage stellen, die ein Bild braucht → LLM ruft `list_images` + `get_image` auf → Bild erscheint im Chat.
8. Datei löschen → `file_images`-Zeilen + Disk-Ordner weg.
9. `DOCLING_EXTRACT_IMAGES=false` → Verhalten wie heute (keine Bilder, keine neuen Form-Felder).

---

## 12. Dateien

### Neu

```
server/src/Models/ImageStore.js
server/src/db/migrations/002_file_images.sql
server/test/imageStore.test.js
```

### Geändert

```
server/src/Services/File/DoclingProcessor.js   # chunk() +3 Felder, extractImages(), processUpsert/Delete + Bilder
server/src/Services/McpService.js               # + list_images(source), get_image(hash) (nur wenn images injiziert)
server/src/Services/FileService.js              # + images-Parameter, listImages()/resolveImageByHash()
server/src/Router/FilesRouter.js                # + GET /api/files/images, /api/files/images/data?hash=
server/src/Router/index.js                      # imageStore an FileService durchreichen
server/src/Server.js                            # ImageStore erzeugen, an McpService + Router durchreichen
server/src/Config.js                            # docling.extractImages/imagesScale/minImageWidth/minImageHeight/maxImagesPerFile + Validierung
server/test/doclingProcessor.test.js            # Bild-Fälle (11.2)
server/test/mcpService.test.js                  # list_images/get_image (11.3)
server/test/filesRouter.test.js                 # Image-Endpunkte (11.4)
server/test/config.test.js                      # neue Config-Felder
frontend/src/components/settings/DoclingSettings.jsx  # + 5 Felder in FIELDS (extractImages checkbox, rest number)
frontend/src/locales/{de,en,it}.json            # settings.docling.{extractImages,imagesScale,minImageWidth,minImageHeight,maxImagesPerFile}+Hint (Kern) + files.images.* (Phase 2)
frontend/src/components/files/FilesTable.jsx    # (Phase 2) Bilder-Spalte + Galerie
```

### Unverändert

```
server/src/Services/File/FileProcessor.js   # Base-Klasse
server/src/Services/File/FileQueue.js
server/src/Services/File/FileWatcher.js
server/src/Models/FileStore.js
server/src/Services/QdrantService.js
server/src/Services/SearchService.js
vui/server/src/*                            # Gegenstelle: versteht ImageContent bereits
```

---

## 13. Umsetzungsschritte

1. **Migration + ImageStore** (`002_file_images.sql`, `ImageStore.js`, `imageStore.test.js`) — `npm test` grün
2. **Config** (`docling`-Erweiterung + Validierung + `config.test.js`) — `npm test` grün
3. **DoclingProcessor** (chunk-Felder, extractImages, save/delete, Tests 11.2) — `npm test` grün
4. **Wiring** (`Server.js`, `Router/index.js`, `FileService`) — `npm test` grün
5. **MCP-Tools** (`McpService` + Tests 11.3) — `npm test` grün
6. **REST** (`FilesRouter` + Tests 11.4) — `npm test` grün
7. **Settings-UI + i18n** — `npm run build` (frontend) grün
8. **E2E** (Abschnitt 11.5) — alle 9 Punkte bestanden
9. **(Phase 2, optional)** Frontend-Galerie — `npm run build` grün

> **Abarbeitung:** sequenziell, Verifikation pro Schritt (`npm test` server / `npm run build` frontend). Ausführung erst auf explizite Anweisung.

---

## 14. Edge-Cases & offene Entscheidungen

| Thema | Entscheidung / Option |
|---|---|
| Zweiter Docling-Call (convert-Endpunkt) | **Abgelehnt:** Chunk-Endpunkt liefert mit `include_converted_doc` alles in einem Call (live verifiziert) — keine doppelten Parsing-Kosten |
| Async-Endpunkt (`/v1/convert/file/async` + Poll) | **Nicht nötig:** Sync-Call + `timeoutSec` reicht (Concurrency 1). Für sehr große Files später: async + Poll (Muster `TaskStatusResponse` bekannt) |
| Base64 in MariaDB | **Abgelehnt / Entschieden:** Binär auf Disk (`data/images/`), nur Metadaten in DB (`file_images`) — Payload-Bloat + Backup-Größe vermieden |
| Bilder in Qdrant-Payload | **Abgelehnt:** Vektor-DB ist kein Blob-Store; `file_images` + Disk ist der richtige Ort |
| Bild-Größe für VUI (2-MB-Limit) | **Entschieden:** `imagesScale: 1.0` (Default) + Pass-through (VUI droppt mit Hinweis). Kein `sharp`-Re-Encoding |
| Kleine Icons | **Entschieden:** Filter `minImageWidth/Height` (Default 100 px) |
| Bestehende Files (15 Jahre Amtsblatt) | **Entschieden:** nur neu/geändert (Bestand kann später per Queue-Re-Run nachgeholt werden) |
| `ask`-Tool: Bilder mitsenden | **Nein:** LLM ruft `get_image` selbst auf (Tool-Description leitet). `ask` bleibt textuell |
| `include_image`-Argument | Wird von VUI gestrippt → unsere Tools sehen es nie. Kein Code |
| Caption-Quelltext | `pictures[].captions[]` (live: oft leer). Fehlt → `null` (Anzeige `S. N` reicht) |
| DPI-Metadaten | Nicht gespeichert (für uns irrelevant; `size` + `page` + `caption` genügen) |
| Mehrere Seiten pro Bild | `prov[0].page_no` (erste Seite) — genügt für Zitat |
| MIME-Erweiterung | `extFromMime()` (png/jpg/gif/webp/bmp/bin) — deterministisch |
| Frontend-Galerie | **Entschieden:** Phase 2 in diesem Plan (+0,5 Tag) |

---

## 15. Aufwand

| Block | Schätzung |
|---|---|
| Migration + ImageStore + Tests | 0,5 Tag |
| Config + Validierung + Tests | 0,25 Tag |
| DoclingProcessor-Erweiterung + Tests | 0,5 Tag |
| Wiring (Server/Router/FileService) | 0,25 Tag |
| MCP-Tools + Tests | 0,25 Tag |
| REST-Endpunkte + Tests | 0,25 Tag |
| Settings-UI + i18n | 0,25 Tag |
| E2E + Doku | 0,25 Tag |
| **Gesamt (ohne Phase 2)** | **~2,5 Tage** |
| Phase 2 (Frontend-Galerie) | +0,5 Tag |
