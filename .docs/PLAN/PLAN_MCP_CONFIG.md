# PLAN: MCP-Tool-Konfiguration (`/settings/mcp`)

## Ziel

Die MCP-Einstellungsseite (`/settings/mcp`) soll um eine **Tool-Konfiguration** erweitert werden:

- alle registrierten MCP-Tools werden **liste**-artig angezeigt,
- pro Tool wählbar: **aktivieren / deaktivieren**,
- pro Tool editierbar: **Beschreibung** (Default aus dem Code, Override in der UI),
- pro Tool offengelegt: vorhandene Metadaten (Name, Input-Parameter, Dependencies) + **Vorschläge**, was man noch pro Tool sehen oder bearbeiten könnte (nur Konzept, nicht implementieren).

Nur Konzept — **keine** Umsetzung in diesem Plan.

## Ist-Zustand

- MCP-Endpunkt: `McpRouter` (`server/src/Router/McpRouter.js`) baut pro Request einen Server über `mcpFactory = () => this.mcpService.createServer()` (Zeile 82-83). `createMcpHandler(factory)` ruft die Factory **einmal pro HTTP-Request** auf (SDK-Dokumentation `@modelcontextprotocol/server`, `McpServerFactory`) — Änderungen wirken also sofort, ohne Neustart.
- Tool-Registrierung: `McpService.createServer()` (`server/src/Services/McpService.js:52-183`, **vor dem Umzug** in den MCP-Ordner) registriert hartkodiert:
  - `ask` (Zeile 52), `search` (Zeile 72), `get_collections` (Zeile 95),
  - `list_images` + `get_image` (Zeile 135-182, nur wenn `this.images` gesetzt).
- Tools haben **keinen** Per-Tool-Config-Pfad: kein enable/disable, keine editierbare Beschreibung, kein Katalog. Die einzigen MCP-Config-Parameter sind `enabled`, `path`, `allowedHosts` (`server/src/Config.js:75-79`, `MCP_PARAMS`).
- Settings-Flow: `GET/PUT /api/settings` (`server/src/Router/SettingsRouter.js`) — `getSettings()` (`server/src/Config.js:331-364`) liefert das Settings-Objekt (`mcp: { enabled, path, allowedHosts }`), `updateSettings()` merged, validiert, persistiert nach `config.json` (`server/src/Config.js:533-619`). `mcp` ist in `runtimeKeys` (`server/src/Config.js:182`) → ändert sich zur Laufzeit.
- Frontend: `SettingsPage` rendert Tab `mcp` (`settings.categories.mcp`) → `McpSettings.jsx` (`frontend/src/components/settings/McpSettings.jsx`) zeigt nur globale Felder (`enabled`, `path`, `allowedHosts`) via `useSettingsGroup('mcp', …)` + `SaveFooter`. Stil: `settings__panel` / `settings__grid` / `settings__field` (`frontend/src/style/components/settings.css`).
- `mcp`-Env-Locks: kein Lock für Tool-Metadaten nötig (keine Env-Variable für Tools); `mcp.enabled/mcp.path/mcp.allowedHosts` sind env-lockbar, Tool-Konfig ist Datei-Konfig.
- Frontend hat **keinen** Test-Runner (kein vitest/jest in `frontend/package.json`); Backend nutzt Vitest (`server/test/*.test.js`, z. B. `mcpService.test.js`, `config.test.js`).
- Dashboard-Karte `McpCard.jsx` zeigt `server`-Status (enabled/path/Sessions) — **nicht** von dieser Änderung betroffen.

## Feature-Scope

1. **Tool-Liste** auf `/settings/mcp` (alle bekannten Tools inkl. Dependencies-Hinweis).
2. **Tool aktivieren/deaktivieren** pro Tool (Toggle).
3. **Tool-Beschreibung bearbeiten** pro Tool (Override; leer = Code-Default).
4. **Metadaten + Vorschläge** pro Tool (siehe Abschnitt „Vorschläge“).
5. Single Save/Reset über den bestehenden `SaveFooter` (eine Speicherung für die ganze Seite).

Nicht im Scope: Änderungen am Verhalten der Tools, neue MCP-Tools, Client-Erzeugung, Rate-Limits (nur Vorschlag).

## Design & Änderungen

### Ordner-Struktur — `server/src/Services/MCP/`

Analog zum bestehenden `Services/File/`-Muster (FileService + Subfolder) wird der MCP-Bereich gruppiert:

- **Neu** (`server/src/Services/MCP/`):
  - `McpToolCatalog.js` (Klasse — Tool-Katalog, siehe 1. Tool-Katalog),
  - `mcpToolDefinitions.js` (Daten — `MCP_TOOLS`-Array),
- **Umzug** (Handler/Logic bleibt, Pfad ändern):
  - `Services/McpService.js` → `Services/MCP/McpService.js`,
  - `Services/McpSessionsService.js` → `Services/MCP/McpSessionsService.js`,
- **Löschen** der alten Pfade, damit die Struktur eindeutig bleibt.

Import-Updates (Dateien inhaltlich unverändert):
- `server/src/Server.js:4`: `import { McpService } from './Services/MCP/McpService.js';`
- `server/src/Router/index.js:13`: `import { McpSessionsService } from '../Services/MCP/McpSessionsService.js';`
- `server/test/mcpService.test.js:16`: `import { McpService } from '../src/Services/MCP/McpService.js';`
- Alt: keine weiteren Module importieren `McpSessionsService` oder `McpService` (prüfen: `grep -R McpService server/`); `McpRouter.js` referenziert nur JSDoc-Typen, kein Import.

### Server

#### 1. Tool-Katalog — neues Modul `server/src/Services/MCP/McpToolCatalog.js` (Klasse)

Single source of truth für Tools (Name, Default-Beschreibung, Input-Schema-Zusammenfassung, Dependencies, Registrierungsregel). Wird als **Klasse** `McpToolCatalog` implementiert — einziges Export, keine zusätzlichen Top-Level-Funktionen. Zustandslos, keine Seiteneffekte, kein I/O.

Die `this.tools`-Daten leben in einer eigenen Datei `server/src/Services/MCP/mcpToolDefinitions.js` (reine, unveränderliche Daten — kein Verhalten, kein Import außerhalb der Katalog-Klasse). Die Katalog-Klasse importiert das Array und referenziert es; das Array ist der einzige Ort, der Tool-Definitionen pflegt.

```js
import { MCP_TOOLS } from './mcpToolDefinitions.js';

class McpToolCatalog {
  constructor() {
    this.tools = MCP_TOOLS;
  }

  getCatalog() { /* Kopie (tief) mit Reihenfolge = UI-Reihenfolge */ }
  get(name) { /* lookup oder null */ }
  getDefaultDescription(name) { /* get(name)?.defaultDescription || null */ }
  has(name) { return this.get(name) !== null; }
  names() { return this.tools.map((t) => t.name); }

  resolveMeta(name, mcpConfig) {
    const catalog = this.get(name);
    if (!catalog) return null;
    const cfg = mcpConfig?.tools?.[name] || {};
    return {
      enabled: cfg.enabled !== false,                 // Default true
      description: (cfg.description || '').trim() || catalog.defaultDescription,
    };
  }
}

export { McpToolCatalog };
```

Datei `server/src/Services/MCP/mcpToolDefinitions.js` (reine Daten, keine Logik):

```js
export const MCP_TOOLS = [
  {
    name: 'ask',
    defaultDescription: 'Answer a question based on the documents indexed in Qdrant (RAG). Uses vector search in Qdrant + LLM answer.', // neu: englisch (derzeit deutsch in McpService.js)
    requires: ['search'],
    params: [{ name: 'question', type: 'string', required: true, description: 'Die Frage, die beantwortet werden soll' }],
  },
  {
    name: 'search',
    defaultDescription: 'Search the documents indexed in Qdrant using vector search. Returns raw hits without LLM.',
    requires: ['search'],
    params: [
      { name: 'question', type: 'string', required: true },
      { name: 'source', type: 'string', required: false },
      { name: 'heading', type: 'string', required: false },
      { name: 'page', type: 'number', required: false },
    ],
  },
  {
    name: 'get_collections',
    defaultDescription: 'List all Qdrant collections with name, point count and vector configuration.',
    requires: ['search'],
    params: [],
  },
  {
    name: 'list_images',
    defaultDescription: 'List all images extracted from a file (hash, page, caption, size). Call this first to learn available image hashes for get_image.',
    requires: ['images'],
    params: [{ name: 'source', type: 'string', required: true }],
    requiresImages: true,
  },
  {
    name: 'get_image',
    defaultDescription: 'Return an extracted image as an image resource, identified by hash (from list_images). The image is shown to the user; vision models see it when include_image=true.',
    requires: ['images'],
    params: [{ name: 'hash', type: 'string', required: true }],
    requiresImages: true,
  },
];
```

- Default-Beschreibungen werden **nicht** doppelt gepflegt: `McpService` liest sie über `this.catalog.getDefaultDescription(name)` (statt hartkodiert im `registerTool`-Call).
- Reihenfolge = UI-Reihenfolge (UI nutzt `getCatalog()`). `requiresImages: true` steuert, ob das Tool nur bei vorhandenem `images` registriert wird (heutiges Verhalten).
- `resolveMeta(name, mcpConfig)` kappt den Merge aus Config und Default — zentral, damit `McpService` und (falls gewünscht) `Config` dasselbe Verhalten teilen. `mcpConfig` ist das `mcp`-Objekt aus `config.getSettings()` bzw. `this.config.mcp` ({ enabled, path, allowedHosts, tools }).
- `McpToolCatalog` importiert **keine** anderen Server-Module → ohne Import-Zyklen nutzbar in `Config.js` (Validierung der Tool-Namen) und `McpService.js`. Nur `mcpToolDefinitions.js` wird importiert (reiner Daten-Module, keine Logik).

#### 2. Config: `mcp.tools` (neuer Parameter)

Datei `server/src/Config.js`:

- `MCP_PARAMS` erweitern (Zeile 75-79): `tools: { env: 'MCP_TOOLS', type: 'object', default: {} }`
  - Optional Env-Lock: `MCP_TOOLS` (JSON-String, z. B. `{"ask":{"enabled":false}}`) — **Empfehlung: Env-Lock bewusst NICHT**, Datei-Konfig stattdessen, um Env-Anonymität zu reduzieren; falls gewünscht, sauber über den bestehenden Env-Lock-Mechanismus in `resolveParams()` (Zeile 290-302).
- `validateSettings()` ergänzen für `s.mcp.tools` (heutige `mcp`-Validierung liegt in `Config.js:419-424`):
  - `tools` muss ein Objekt sein (leer = ok);
  - Keys müssen Katalog-Namen sein → Config importiert `McpToolCatalog` (`const catalog = new McpToolCatalog()`; `catalog.has(key)`) → unbekannte Keys → Fehler (strict, HTTP 400; UI-seitige Stray-Keys sofort sichtbar statt stumm verworfen);
  - Wert pro Tool: Objekt mit `enabled` (boolean, optional, Default `true`) und `description` (string|null, optional, leer = Default);
  - `description` max. 500 Zeichen;
  - unbekannte Felder innerhalb eines Tools → Fehler.
- `getSettings()` (Zeile 331-364): `mcp` enthält dann `{ enabled, path, allowedHosts, tools }`. **Neuer Read-only-Schlüssel `mcpCatalog`** (wie `configPath`, Zeile 338): Array mit `{ name, defaultDescription, params, requiresImages, requires }` — wird von der UI für die Anzeige genutzt. Quelle: `new McpToolCatalog().getCatalog()` (Config importiert die Klasse; kein Zirkelbezug, Katalog importiert nichts).
- `updateSettings()` (Zeile 533-619): `mcpCatalog` aus dem Patch **explizit löschen** (analog `delete p.configPath`, Zeile 539) → wird nie persistiert. `mcp.tools` wird klassisch per `stripEnvLocked` + deep-merge behandelt (`mcp: { ...current.mcp, ...p.mcp }`, Zeile 569) — `tools` wird also komplett ersetzt (Shallow-Merge; gewollt, da der UI-Draft immer den vollständigen `tools`-Baum mitschickt).
- `persist()` (Zeile 621-648): `mcp` persistiert unverändert (enthält jetzt `tools`). `configPath` bleibt read-only.
- `Config.defaults` bleibt unverändert; `mcp.tools` ergibt sich aus dem Default `{}`.

#### 3. Server: `McpService` Tool-Registrierung konfigurationsabhängig

Datei `server/src/Services/MCP/McpService.js`:

- Konstruktor um `config` erweitern: `new McpService({ search, images, logger, config })`. `server/src/Server.js:51` → `new McpService({ search: this.search, images: this.imageStore, logger: this.logger, config: this.config })`.
- Katalog-Instanz: `this.catalog = new McpToolCatalog();` (im Konstruktor, nach `this.config = config`). Stateless, klassen-interne Defaults; Tests können die Instanz über den Konstruktor injizieren.
- Neuer Einstiegspunkt pro Tool: `this.catalog.resolveMeta(name, this.config?.mcp)` → `{ enabled, description }` (bereits validiert/normalisiert; `null` bei unbekanntem Tool-Namen → laut früherer Validierung kann das bei runtime-config nicht mehr passieren, da die Config-Validierung unbekannte Keys ablehnt).

- `createServer()`: pro Tool aus dem Katalog:
  - `requiresImages` und `!this.images` → überspringen (heutiges Verhalten);
  - `resolveMeta(name, this.config?.mcp)` → `enabled === false` → überspringen;
  - `registerTool(name, { description: meta.description, inputSchema, ... })` — **Handler-Code bleibt unverändert**, nur Register-Meta und Payload-Beschreibung hängen vom Meta-Helper ab. Default-Beschreibung aus dem Katalog statt hartkodierter Strings.
- Kein Neustart nötig: die Factory wird pro Request aufgerufen; der Config-Zustand wird frisch gelesen (`this.config.mcp.tools`). **Kein** Event-Listener nötig.
- `McpRouter.js`: **keine Änderung** (Factory bleibt generisch).

#### 4. Tests (Backend, `server/test/`)

- `config.test.js` (MCP-Block):
  - `mcp.tools` Default `{}` in `getSettings()`.
  - Valider `mcp.tools`-Patch wird in `config.json` persistiert (`mcp: { enabled, path, allowedHosts, tools: {…} }`).
  - Unbekannter Tool-Name → `validateSettings` lehnt mit `mcp.tools.<key>` ab → HTTP 400 (`invalid_settings`).
  - `description` > 500 Zeichen → Fehler.
  - `description: ''` / `null` → Default-Beschreibung (UI zeigt leeres Feld, Server nutzt Katalog-Default).
  - `mcpCatalog` wird nicht persistiert (Patch-`mcpCatalog` wird verworfen, auch nach Save unsichtbar in `config.json`).
  - `mcpCatalog` stammt aus `new McpToolCatalog().getCatalog()` (Config-Validierer kennt Katalog-Namen, damit `mcp.tools`-Keys validiert werden können).
- `mcpService.test.js`:
  - Disabled-Tool (`mcp.tools.ask.enabled = false`) → `ask` nicht in `registered`.
  - `description`-Override → registrierte `config.description` = Override; Leerstring → Katalog-Default.
  - `requiresImages` (`list_images`) ohne `images` → nicht registriert (wie heute).
  - Ohne Config → alle Tools registriert (heutiges Default-Verhalten unverändert).
- Aktualisierte bestehende Test-Dateien nur erweitern, nicht bestehende Assertions ändern (`npm test` grün).

### Frontend

#### 1. `McpSettings.jsx` um Tool-Sektion erweitern

Datei `frontend/src/components/settings/McpSettings.jsx` (bestehend, Zeile 1-44):

- Top-Level-Zustand bleibt wie heute (`<SettingsField>` für `enabled`/`path`/`allowedHosts`).
- Neue Sektion **Tools** unter der globalen Gruppe:
  - Header: Titel + Zähler-Badge (`3 von 5 aktiv`).
  - Liste der Tool-Cards, geordnet nach Katalog-Reihenfolge.
  - Bulk-Aktionen: `Alle aktivieren` / `Alle deaktivieren` (setzen in Draft alle enabled=true/false).
  - Keine Ergebnisse-Nachricht (Katalog ist statisch; allenfalls Katalog leer → Meldung).
- `SaveFooter` bleibt **eine** Leiste pro Seite (siehe `SaveFooter.jsx`): `onSave` speichert `{ mcp: { enabled, path, allowedHosts, tools } }`. **Nicht** pro Tool speichern.

#### 2. Neue Komponenten

- `frontend/src/components/settings/McpToolCard.jsx` — eine Tool-Karte:
  - linke Spalte: mono-font Tool-Name + Status-Badge (aktiv/inaktiv, farbig),
  - `Toggle` (bestehendes `ui/Toggle.jsx`) für `enabled`,
  - Beschreibung: `textarea` (rows 2-3, `max-length=500`, `placeholder=defaultDescription`), darunter Reset-Button (`RotateCcw`/`RefreshCcw`, Tooltip „Auf Standard zurücksetzen"),
  - Badge `angepasst` wenn Override ≠ Default (Farbe: gelb/muted),
  - Footer-Meta: Parameter-Chips (`question: string *`), Dependencies (`search`, `images`) als Mono-Chips, ggf. `images`-Hinweis „nur mit Images-Service".
- `frontend/src/hooks/useMcpTools.js` — Draft-State für den Tools-Baum:

```js
defaultDraft(settings, catalog) → { [name]: { enabled, description } }
```

  - Lazy-init aus `settings.mcp.tools` (Missing = volle Katalog-Liste mit Defaults),
  - `setToolField(name, patch)` (enabled/description), `resetTool(name)` (Default), `setAll(enabled)`,
  - `buildPatch(settings)` → `{ tools: draft }` für den bestehenden `save()`-Flow.
- Keine Duplizierung des bestehenden Draft-Patterns: `useSettingsGroup` bleibt für die globale Gruppe; `useMcpTools` für den `tools`-Baum. Beide teilen denselben `save`-Callback von der Seite.
- Neuer CSS-Block in `settings.css` (`frontend/src/style/components/settings.css`): `settings__tools`, `settings__tool`, `settings__tool-header`, `settings__tool-meta`, `settings__tool-desc`, `settings__chip`, `settings__tools-actions`, `is-disabled`-Variante (opacity/gray) — gleichem Stil: flex/gap, 12-14px Texte, muted hints, `var(--radius-*)`-Radien wie bestehende `settings__field`.
- Keine neuen UI-Bibliotheken; bestehende `Toggle`, `SettingsListField`-Logik und Icons aus `lucide-react` (`RefreshCcw`/`RotateCcw`, `Copy`, `FlaskConical` falls später Test-Button).

#### 3. i18n

Neue Keys in allen drei Locales (`frontend/src/locales/de.json`, `en.json`, `it.json`) unter `settings.mcp.tools.*`:

- `tools.title` („Tools"), `tools.activeCount` ("{{active}} von {{total}} aktiv"),
- `tools.activateAll` / `tools.deactivateAll`,
- `tools.resetToDefault`, `tools.resetToDefaultHint`,
- `tools.customized` ("angepasst"),
- `tools.descriptionLabel` ("Beschreibung"),
- `tools.paramsLabel` ("Parameter"), `tools.dependenciesLabel` ("Abhängigkeiten"), `tools.requiresImages` ("nur mit Images-Service"),
- `tools.defaultsLabel` ("Standardbeschreibung"),
- `tools.empty` (Fallback, falls Katalog leer).

Default-Beschreibungen aus dem Katalog sind **immer englisch** (UI-Override frei editierbar) — Tool-Texte sind bewusst **nicht** lokalisiert: MCP-Clients und das Protokoll rechnen mit englisch; i18n-Keys decken nur die UI-Chrome (Titel, Buttons, Chips) ab. Der Deutsch-Default aus dem Code wird durch diese Änderung bewusst ersetzt.

#### 4. Settings-Payload / API-Vertrag

`GET /api/settings` liefert zusätzlich `mcpCatalog` (Read-only, wie `configPath`). Validierung in `updateSettings()` verwirft `mcpCatalog` im Patch (analog `configPath`). Keine neue Route notwendig — `SettingsRouter.js` bleibt unverändert.

## UI-Konzept (`/settings/mcp`)

```
┌ Settings-Seite (Tab: MCP) ───────────────────────────────────────────────┐
│ SettingsSection: Globale MCP-Einstellungen                                │
│  [Aktiviert]  [Pfad]  [Erlaubte Hosts]                                    │
│                                                                          │
│ SettingsSection: Tools  ──────────────────── [3 von 5 aktiv]              │
│  [Alle aktivieren]  [Alle deaktivieren]                                    │
│  ┌ ask ──────────────────────┐ ┌ search ────────────────────┐            │
│  │ ● Aktiv   [Toggle]        │ │ ● Aktiv    [Toggle]        │            │
│  │ Frage beantworten …       │ │ Such-Chunks liefern …      │            │
│  │ [angepasst] [Reset]       │ │ [Standard]                 │            │
│  │ question: string *        │ │ question: string *         │            │
│  │ source/heading/page …     │ │ source/heading/page …      │            │
│  └───────────────────────────┘ └───────────────────────────┘            │
│  ┌ get_collections ──────────┐ ┌ list_images ───────────────┐           │
│  │ …                         │ │ …                          │           │
│  └───────────────────────────┘ └───────────────────────────┘           │
│  …/get_image
│  └────────────────────────────────────────────────────────────────────  │
└ SaveFooter: [Fehler] [Neu speichern] [Zurücksetzen] ─────────────────────┘
```

- Tools mit `images`-Dependency, ohne `images` verfügbar: Karte mit muted Hinweis „nur mit Images-Service verfügbar"; Toggle deaktiviert (Enableout/sendete disabled-Tool verwirft).
- Fehlende (alte) `mcp.tools`-Einträge: UI zeigt Katalog-Default (alle aktiv, Default-Beschreibung); erst nach Save wird `config.json` umbenannt.

## Vorschläge: was man noch pro Tool sehen/bearbeiten könnte

Nicht umsetzen — nur Konzept. Pro Tool jeweils:

1. **Test-Run**: Button „Test“ → ruft das Tool mit Beispiel-Argumenten auf (`POST /api/mcp/tools/:name/test` mit Default-Argumenten), zeigt Ergebnis/Fehler in der Karte (Ergebnis ist Text/JSON; `get_image` → 404-Hinweis, kein Bild-Rendering).
2. **Aufrufe / Fehler zählen**: `McpService` incrementiert pro Tool `{ calls, errors, lastAt }` (TTL/Reset über `McpSessionsService`-Muster oder eigenen `McpToolMetrics`-Service). Wird in der Karte wie Dashboard-Karte angezeigt („42 Aufrufe · 1 Fehler · zuletzt vor 2 Min").
3. **Roh-Definition kopieren**: „Copy as JSON“-Button (Name, Beschreibung, Schema) für die Tool-Definition — z. B. zum Inspektionieren der MCP-API.
4. **Per-Tool-Input-Defaults bearbeiten** (Advanced): pro Parameter Default-Werte (z. B. `search.page` → `1`) — erfordert Schema-basierten Defaulting-Layer im Handler; im 1. Schritt **nicht** vorgesehen.
5. **Output-Format**: z. B. `search` optional als kompaktes JSON oder Markdown-Text — z. B. pro Tool-Toggle „Kompakte Ausgabe".
6. **Beschreibung in mehreren Locales**: Default-Beschreibungen derzeit englisch (bewusst); falls später lokalisiert, Katalog pro Locale (`ask.de.md` statt `.js`) und UI-Override pro Sprache — Out of Scope, da Tool-Texte nicht übersetzt werden und die UI derzeit keine Übersetzung anbietet.
7. **Sichtbarkeit vs. Deaktivierung**: „ausgeblendet“ (nicht in `tools/list`, aber Daten bleiben) vs. echtes Deaktivieren (nicht registriert) — derzeit eins und dasselbe (nicht registriert); auf Wunsch differenzierbar.
8. **Reset/Alles-default**: Bulk „Alle auf Standard zurücksetzen“ für die gesamte Tools-Sektion.
9. **Export/Import**: JSON-Download der aktuellen `mcp.tools`-Konfig für Backups/Migrationen.
10. **Version/Changelog**: Katalog-Version (z. B. `v1`) im Footer anzeigen, wenn Default-Beschreibungen sich ändern („Default geändert, Override behalten?").
11. **Env-Lock-Badge** für `tools` (falls `MCP_TOOLS` gewünscht) — wird derzeit bewusst nicht gelockt.

Global (Sektion): Tool-Zähler (aktiv/total), Bulk-Aktionen, „Alle auf Default zurücksetzen", „Test-Modus gesamt aktivieren“ (pro Tool ein Button), Suche/Filter nach Tool-Namen.

## Sequenzieller Sub-Agent-Workflow (Phasen)

Die Umsetzung läuft in **4 aufeinander aufbauenden Phasen**, jeweils von einem dedizierten Sub-Agenten (fresche Kontext-Instanz) bearbeitet — **sequenziell**, d. h. Phase N startet erst, wenn Phase N-1 vollständig geprüft grün ist. Kein Phase parallelisieren: jede Phase braucht das, was die vorherige liefert, und die Tests/Verifizierung dienen als Gate.

**Globale Regeln für alle Phasen:**
- Der Sub-Agent liest zuerst diese Plan-Datei (`.docs/PLAN/PLAN_MCP_CONFIG.md`), dann die betroffenen Dateien, dann fasst er die geplante Umsetzung kurz zusammen.
- Keine Tool-Verhalten ändernd: Handler-Code (`ask`/`search`/`get_collections`/`list_images`/`get_image`) bleibt unverändert.
- Kein Commit ohne User-Auftrag.
- `npm test` (`server/`) ist das Gate pro Backend-Phase; `npm run build` (`frontend/`) pro Frontend-Phase.
- Jede Phase endet mit einer knappen Zusammenfassung: geänderte Dateien, Verifikationsergebnis, offene Punkte.
- Fehler in einer Phase: stoppen, reporten, nicht in die nächste Phase springen.

### Phase 1 — Ordner-Struktur (Server-Layout)

**Ziel:** MCP-Bereich nach `server/src/Services/MCP/` verlagern, bestehende Tests bleiben grün.

**Umfang:**
- Umzug `Services/McpService.js` → `Services/MCP/McpService.js` und `Services/McpSessionsService.js` → `Services/MCP/McpSessionsService.js` (Inhalt unangetastet, Altpfade löschen).
- Import-Updates: `server/src/Server.js:4`, `server/src/Router/index.js:13`, `server/test/mcpService.test.js:16`.
- Import-Prüfung: keine weiteren Imports auf die alten Pfade (`grep -R "Services/Mcp" server/`).

**Verifikation:** `npm test` (`server/`) — alle bestehenden Tests grün, keine Änderung an Assertions.

**Kein** neuer Config-/Katalog-Code (das kommt in Phase 2). Keine Änderungen an Frontend/Style/Tests-Inhalt.

### Phase 2 — Server: Tool-Konfiguration

**Ziel:** Config-driven Tool-Kategorie (aktiviert/deaktiviert, Default-Beschreibung englisch) für den MCP-Endpunkt.

**Umfang (alle in `server/src/` + `server/test/`):**
- Neu: `server/src/Services/MCP/mcpToolDefinitions.js` (daten: `MCP_TOOLS` mit englischen Default-Beschreibungen) und `server/src/Services/MCP/McpToolCatalog.js` (Klasse: `getCatalog()`, `get(name)`, `getDefaultDescription(name)`, `has(name)`, `names()`, `resolveMeta(name, mcpConfig)`).
- `Config.js`: `tools`-Param in `MCP_PARAMS` (Default `{}`), Validierung (`has(key)`, pro Tool `enabled`/`description` ≤500 Zeichen, unbekannte Keys/Felder → 400), `mcp.tools` in `getSettings()`, `mcpCatalog` als read-only Payload-Schlüssel, `mcpCatalog`-Strip in `updateSettings()`, `persist()` unverändert (enthält `tools`).
- `McpService.js` (nach Umzug in `Services/MCP/`, in Phase 1 verschoben): Konstruktor bekommt `config`; `this.catalog = new McpToolCatalog()`; `createServer()` registriert pro Katalog-Eintrag: `requiresImages && !this.images` → skip, `resolveMeta` → `enabled === false` → skip, sonst `registerTool(name, { description: <Meta-Beschreibung>, inputSchema, … })` (Handler unverändert).
- `Server.js:51`: `new McpService({ search, images, logger, config: this.config })`.
- Tests: `config.test.js` (Default `{}`, Persistenz, unbekannte Key → 400, Beschreibung >500 → 400, leer/`null` → Default, `mcpCatalog` nicht persistiert) und `mcpService.test.js` (Disabled → übersprungen, Override → registriert, leer → Default, `requiresImages` ohne `images` → übersprungen, ohne Config → alles registriert).

**Verifikation:** `npm test` (`server/`) — bestehend + neu, grün.

**Nicht:** Frontend (Phase 3), neue Routes, andere Services, Dashboard-Flow.

### Phase 3 — Frontend: Tools-Sektion unter `/settings/mcp`

**Ziel:** Tool-Liste mit aktivieren/deaktivieren + editierbare Beschreibung, inkl. Metadaten-Chips.

**Umfang (alle unter `frontend/`):**
- Neu: `frontend/src/hooks/useMcpTools.js` (Draft-State `{ [name]: { enabled, description } }`, `setToolField`, `resetTool`, `setAll`, `buildPatch`) und `frontend/src/components/settings/McpToolCard.jsx` (Name, Status-Badge, Toggle, Textarea mit `max-length=500`, Reset-Button, `angepasst`-Badge, Parameter-/Dependency-Chips).
- `McpSettings.jsx` rework: globale Gruppe (unverändert) + Tools-Sektion (Header mit Zähler-Badge, Bulk-Aktionen, Tool-Card-Liste) unter derselben `SaveFooter` (ein Save/Reset pro Seite, **nicht** pro Tool). `buildPatch` persistiert `{ mcp: { enabled, path, allowedHosts, tools } }`.
- `frontend/src/style/components/settings.css`: neuer CSS-Block für Tools-Sektion (`settings__tools`, `settings__tool`, `settings__tool-header`, `settings__tool-meta`, `settings__chip`, `settings__tools-actions`, `is-disabled`) — flex/gap, 12-14 px Texte, `var(--radius-*)`-Radien wie bestehende `settings__field`.
- `frontend/src/locales/{de,en,it}.json`: `settings.mcp.tools.*` (title, activeCount, activateAll, deactivateAll, resetToDefault, customized, descriptionLabel, paramsLabel, dependenciesLabel, requiresImages, defaultsLabel, empty) — nur UI-Chrome; **Tool-Texte nicht lokalisieren**.
- `images`-Tools ohne aktiven `images`-Service: Karte muted + Toggle deaktiviert.

**Verifikation:** `npm run build` (`frontend/`) — Build erfolgreich. Keine neuen Tests im Frontend (kein Runner) — visuell prüfen.

**Nicht:** Backend-Änderungen (Phase 2 ist abgeschlossen), andere Settings-Tabs, Dashboard.

### Phase 4 — Integration & Verifikation

**Ziel:** End-to-End-Verifikation und Smoke-Test der kompletten MCP-Tool-Konfiguration.

**Umfang (keine Code-Änderungen, nur Prüfung):**
1. `npm test` (`server/`) — alle Tests grün.
2. `npm run build` (`frontend/`) — Build grün.
3. Manuell / MCP-Client: `GET /api/settings` → `mcp.tools` + `mcpCatalog` vorhanden; `PUT /api/settings` mit `{ mcp: { tools: { ask: { enabled: false } } } }` → 200, `config.json` persistiert; `tools/list` (über MCP-Endpoint `/mcp`) zeigt `ask` nicht (andere Tools sichtbar); `description`-Override in `tools/list` sichtbar.
4. Frisch installierte `config.json` ohne `mcp.tools` → alle Tools aktiv, Default-Beschreibungen (englisch).
5. `mcpCatalog` nicht persistiert (kein `mcpCatalog` in `config.json`).

**Keine Änderung** an Code oder Tests in Phase 4 — nur Verifikation + Eintrag der Befunde in die Phase-Note.

### Orchestrierung (Reihenfolge & Handoff)

- Phase 1 → 2 → 3 → 4, jeweils **sequenziell** und **hintereinander** — Phase N startet nur, wenn Phase N-1 explizit grün ist (Tests/Build + kurze Verifikation statt reiner Annahme).
- Jeder Phase wird ein frischer Sub-Agent (freies Kontext-Fenster) mit genau diesem Phasen-Block geprompt — keine Vermischung der Phasen in einem Agenten.
- Zwischen den Phasen: Plan-Notiz "Phase N abgeschlossen" (geänderte Dateien, Test-/Build-Ergebnis, offene Punkte). Stoppen + reporten bei Fehler, kein Überspringen.
- Bei Abweichung von Plan/Feature-Scope: Sub-Agent stoppt und fragt, statt eigenständig Scope zu erweitern.

## Nicht ändern

- Tool-Handler-Code (`ask`/`search`/`get_collections`/`list_images`/`get_image`) — Verhalten bleibt.
- `McpRouter.js` (Factory-Markierung bleibt).
- `dashboard`-Flow (`McpCard.jsx`, `/api/settings`-Aufruf).
- `SettingsPage`-Routing und `useSettings`-Pattern.
- Keine neue Dependency, keine neue Route, keine neue Config-Datei — alles innerhalb der bestehenden `mcp`-Gruppe.

## Verifikation

1. `npm test` in `server/` — alle bestehenden Tests grün + neue Tests (Config, McpService).
2. Manuell: `/settings/mcp` im Browser laden → Tools aufgelistet, Toggle setzt/resettet, Speichern, `config.json` zeigt `mcp.tools`, Server-Start/Reload → `tools/list` (MCP-Client) zeigt deaktivierte Tools nicht.
3. `default`-UI: frisch installierte config ohne `mcp.tools` → alle Tools aktiv, Default-Beschreibungen.

## Aufwand

- 2 neue Dateien Server (beide unter `Services/MCP/`: `McpToolCatalog.js` Klasse; `mcpToolDefinitions.js` Daten) + 2 Umzüge (`Services/McpService.js` → `Services/MCP/McpService.js`, `Services/McpSessionsService.js` → `Services/MCP/McpSessionsService.js`) + 6 Edits (`Config.js`, `McpService.js`, `Server.js`, `Router/index.js`, `mcpService.test.js`, `config.test.js`).
- Frontend: 3 Dateien (`McpToolCard.jsx`, `useMcpTools.js`, Styles + i18n) + `McpSettings.jsx` rework.
- Keine Migration (Missing → Standardverhalten), kein Breaking Change, Token-Aufwand gering.
