# Frontend-Analyse — rag-qdrant-mcp

> Quelle: `frontend/` (nur Analyse, keine Änderungen). Stand: 2026-11-26.

## 1. Überblick & Ziel

React-SPA (Vite, JSX, kein TypeScript) als Admin-Interface für den rag-qdrant-mcp-Server: Dashboard (Live-Status), File-Verwaltung (Queue + Paginierte Datei-Liste), Settings-Editor (11 Kategorien, Env-Locking), Live-Log-Monitor und eine About-Seite. Same-Origin: REST-API + WebSockets werden direkt vom selben Host geladen (Vite Dev-Middleware oder statisches `dist/` im Production-Build).

**Tech-Stack:** React 19, react-router-dom v7, i18next + react-i18next (en/de/it), lucide-react (Icons), Vite 8 (Dev/Build). Kein State-Library, kein CSS-Framework: eigene CSS-Variablen + Komponenten-CSS, `useSyncExternalStore` für UI-Settings.

## 2. Projektstruktur (frontend/)

```
frontend/
  index.html               # <div id="root"> + Inline-Theme-Skript (vor erstem Paint, kein FOUC)
  vite.config.js           # middlewareMode, CSP-Header, custom appType, WS-Proxy-Config
  package.json             # scripts: dev/build/preview (kein test, kein lint, kein typecheck)
  dist/                    # Build-Output (gitignored/nicht getrackt)
  src/
    main.jsx               # createRoot + BrowserRouter + App
    App.jsx                # Topbar + Routes + Theme-Applier (Hue/Radius)
    i18n.js                # i18next-Init + Sprache-Erkennung (localStorage → navigator → en)
    api/
      files.js             # REST-Client: list/detail/queue/requeue (fetch)
      settings.js          # REST-Client: GET/PUT /api/settings (fetch)
    services/
      appSettings.js       # UI-Settings (localStorage, useSyncExternalStore)
      fileUpdates.js       # Pub/Sub-Bus für WS file-Events (upsert/removed)
    hooks/
      useDashboardStream.js  # WS /dashboard (snapshot/update)
      useFilesStream.js      # WS /files (snapshot/update/file/file:removed/progress)
      useLogStream.js        # WS /logs (history/line/update)
      useSettings.js         # GET/PUT /api/settings (useCallback + reload)
      useSettingsGroup.js    # Draft-State pro Settings-Gruppe
    utils/
      primaryColor.js       # Farbton-Slider → :root --color-primary (HSL-basiert)
      secondaryColor.js     # Farbton-Slider → :root --color-secondary
      radius.js             # Roundness → :root --radius-factor
      format.js             # formatUptime/Bytes/Duration/Time/DateTime/Finished
      filesFilter.js        # Filter-Konstanten + buildApiFilter/hasActiveFilter
    components/
      TopNav.jsx, ThemeToggle.jsx, LanguageSwitcher.jsx
      ui/                   # Toggle, Slider, RangeSlider, Modal
      dashboard/            # InfoCard, McpCard, Countdown
      files/                # FilesTable (+FilesFilter), QueueTable, QueueControls
      logs/                 # LogViewer
      settings/             # 11 Kategorie-Komponenten + SettingsField/SettingsListField/SaveFooter/EnvLockBadge
    pages/                  # DashboardPage, FilesPage, SettingsPage, LogsPage, AboutPage
    locales/                # en.json / de.json / it.json (jede 465 Zeilen, identische Keys)
    style/                  # variables.css, typo.css, global.css, index.css (@import-Aggregator), components/*.css (+ index.css), fonts/*.woff2
                              # (fonts: sora-v17-latin-*.woff2 sind vorhanden, aber nirgends referenziert)
```

## 3. Build & Dev (Vite)

`vite.config.js`:
- `base: '/'`, `build.outDir: 'dist'`, `appType: 'custom'`.
- **`server.middlewareMode: true`** — Vite läuft als Middleware im Express-Server, nicht als eigener Server.
- `allowedHosts: true`.
- CSP-Header via `configure()` auf jede Response: `default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'` — **locker** (`unsafe-inline` für Script- und Style-Source).
- `ws: { host: VITE_WS_HOST || 'localhost', port: VITE_WS_PORT || 3000, protocol: 'ws' }` — Dev-HMR/WS-Config (Vite-Server-Timeouts sind vom Express-Server getrennt; WS läuft über den zentralen Express-Upgrade-Listener).
- **Debug-Rest:** `console.log('VITE CONFIG:', VITE_CONFIG)` beim Modul-Import — landet in jedem Dev-Start. Offenbar unbeabsichtigt.
- `index.html`: Inline-Script liest `localStorage['ui.theme']` → setzt `data-theme` auf `<html>` vor erstem Paint (vermeidet FOUC). Default/Fallback: `data-theme="dark"` im Markup.

**Scripts (package.json):** `dev` (vite), `build` (vite build), `preview` (vite preview). **Keine** `test`, `lint` oder `typecheck` Skripte.

**Nicht genutzte Dependencies:** `@tanstack/react-query` und `axios` sind in `package.json` eingetragen, aber im `src/` **nirgends importiert** (tatsächlich verwendet: natives `fetch`).

## 4. Entry & Routing

`main.jsx`: `createRoot(...).render(<BrowserRouter><App /></BrowserRouter>)`.

`App.jsx`:
- Header: Link „RAG MCP" (→ /about), `TopNav` (5 NavLinks: Dashboard/Files/Settings/Logs/About), rechts `ThemeToggle` + `LanguageSwitcher`.
- Routes (react-router-dom v7):
  - `/` → redirect `/dashboard`
  - `/dashboard` (DashboardPage), `/files` (FilesPage), `/settings/:category?` (SettingsPage, Default-Kategorie `server`), `/logs` (LogsPage), `/about` (AboutPage), `*` → redirect `/dashboard`
- Drei `useEffect`s: `applyPrimaryHue`, `applySecondaryHue`, `applyRadiusFactor` (App-Settings aus `useAppSettings` → setzen CSS-Variablen live).

`TopNav.jsx`: aktive Link-Heuristik per `location.pathname.startsWith(...)`; Settings-Link deaktiviert bei falschem Präfix (Link geht immer auf `/settings/server`), About-Link via `NavLink isActive`.

## 5. Styling & Theming

`style/variables.css` — Design-Tokens:
- Brand: `--color-primary: #17b2ff`, `--color-secondary: #ae09b4` (+ hover/active/subtle via `color-mix`).
- Neutrals light (`#f5f6f8` bg, `#ffffff` surface …) / Status-Farben (success/validation/error/connection).
- Shape: `--radius-factor: 0.2` → `--radius-*: calc(px * factor)` (sm 6px / 10px / lg 14px / xl 20px / pill 20px).
- Depth: Shadow-Tokens. Layout: `--topbar-height`. Space: 4px-Basis (`--space-1…12`).
- Type: `--font-sans: Sofia Sans`, `--font-mono: JetBrains Mono`; Scale `--fs-3xs…--fs-2xl`.
- **Dark-Mode-Zweiwege:** `@media (prefers-color-scheme: dark)` mit `:root:not([data-theme="light"])` UND explizites `:root[data-theme="dark"]` — beide Blöcke duplizieren die Dark-Werte. Manueller Toggle schlägt System (gespeichert in `localStorage['ui.theme']`; `ThemeToggle` setzt `data-theme` auf `<html>`).

`style/typo.css`: `@font-face` für **Sofia Sans** (100–900, latin + latin-ext) und **JetBrains Mono** (100–800, nur latin), lokale `.woff2`-Dateien in `style/fonts/`, `font-display: swap`. (`sora-v17-latin-*.woff2` existieren, werden aber nirgends referenziert.)

`global.css`: box-sizing, body (Gradient-Hintergrund aus zwei `radial-gradient`s mit primary/secondary), h1/h2/h3/p-Resets, `prefers-reduced-motion: reduce`.

`components/`-CSS: `form.css` (Inputs/Buttons/Select/Tabs), `modal.css`, `topbar.css`, `settings.css`, `slider.css`, `toggle.css`, `about.css`, `logviewer.css`, `dashboard.css`, `files.css` (838 Zeilen — das größte Styling-Modul). Keine CSS-Module, keine CSS-in-JS: globale Klassen, BEM-ähnlich (`.files__table`, `.dash-card__rows`).

**Live-Theming (AppSettings):** `utils/primaryColor.js`/`secondaryColor.js` — nur der **Hue** ist einstellbar; Sättigung/Helligkeit kommen aus der CSS-Basisfarbe (`getComputedStyle(document.documentElement)`, Lazy+Cache; Fallback-Hex muss mit `variables.css` synchron bleiben). `radius.js` — `radiusFactor` (0–1) skaliert alle `--radius-*`; Basis 10px. `App.jsx` wendet Änderungen automatisch live an.

## 6. i18n (i18next + react-i18next)

`i18n.js`:
- Resources: `en/de/it` (gleiche Keys, 465 Zeilen je Datei).
- Erkennung: `localStorage['ui.lang']` (wenn in SUPPORTED) → `navigator.language` (de/it-Prefix) → `'en'`.
- `fallbackLng: 'en'`, `interpolation.escapeValue: false` (React escaped), `react.useSuspense: false` (synchrone Bundles).
- `languageChanged`-Event per `localStorage` persistiert.
- `LanguageSwitcher.jsx`: `<select>` mit Globe-Icon, spiegelt `i18n.resolvedLanguage` (Prefix).

**Struktur der Locale-Dateien** (Top-Level Keys): `nav`, `dashboard` (title/mcp/qdrant/database/docling/server/models/files), `files` (title/stats/queue/files/sort/pageSize/detail/event/status/empty/filter), `pages.logs`, `theme.toggle`, `language.label`, `settings` (categories + 11 Kategorie-Gruppen + save/reset/loading/envLocked/uiHint), `about` (hero/features/stack/contact). `AboutPage` nutzt `returnObjects: true` für strukturierte Fragments.

## 7. State Management & Services

### services/appSettings.js (UI-only, nur im Browser)
- Persistiert in `localStorage['rag-qdrant-mcp.appSettings']` (JSON). Keys: `primaryHue` (default aus CSS-Hue), `secondaryHue` (default aus CSS-Hue), `radiusFactor` (default 0.2), `filesSortKey` ('finishedAt'), `filesSortDir` ('desc'), `filesPageSize` (20).
- Implementierung: `useSyncExternalStore` mit eigenem `Set`-Listener-Bus + Modul-Cache; `getAppSettings()`/`setAppSettings(patch)`/`resetAppSettings()`. Defaults werden **lazy** berechnet (erster Zugriff).
- Beobachtbar in `App.jsx` (Theme-Apply) und `FilesPage`/`UiSettings`.

### services/fileUpdates.js (Pub/Sub)
- `onFileUpdate(fn)` / `emitFileUpdate(evt)`: entkoppelt `useFilesStream` von `FilesTable`.
- Events: `{ type:'upsert', entry }` oder `{ type:'removed', path }`. Listener-Fehler isoliert.
- `FilesTable` sichert sich Abonnent und entscheidet, ob die Datei auf der aktuell geladenen Seite ist (A4-Regel).

### hooks/useSettings.js (Server-Settings)
- Lädt via `GET /api/settings`; `save(patch)` via `PUT` → danach **Reload** (authoritative Server-State). Return: `{ settings, loading, saving, error, saved, load, save }`. `saved`-Flag für 2,5 s.

### hooks/useSettingsGroup.js (Draft-State)
- Pro Settings-Gruppe: `draft` aus `settings[groupKey]` (oder Top-Level-Keys bei 'root'), `setField`, `isLocked(key)` → `settings.envLocked[groupKey]?.[key]`, `handleSave` (patch `{ [groupKey]: { …draft } }`), `handleReset` (draft = current).
- Lazy-Init; bei `settings`-Änderung neu gebaut (`useEffect`, eslint-disable).

## 8. API-Clients (same-origin `/api/*`)

`api/files.js` (fetch, kein axios):
- `listFiles({ page=1, pageSize=20, sort='finishedAt', dir='desc', filter? })` — Query-String baut Filter nur aus **aktiven** Werten (`q`, `sizeMin/Max`, `durationMin/Max`, `status[]` Join mit `,`, `lastEvent`; null/undefined → weggelassen). Default-Sort laut Kommentar: `finishedAt desc` (Konstante im Code, in Docstring `mtime` — Inkonsistenz: tatsächlich `finishedAt`).
- Queue-Steuerung: `pauseQueue`/`resumeQueue`/`abortQueue`/`retryErroredQueue` (POST, response = Snapshot), `removeJob(jobId)` (DELETE, nur pending), `requeueFile(path)` (POST, force), `getFileDetail(path)` (GET `?path=`).
- Fehler: `Connection to server failed.` bei Netzwerkfehler; sonst `body.error || status`.

`api/settings.js`: `getSettings()` (GET), `updateSettings(patch)` (PUT) → `{ applied, restartRequired }`. Response-Format `{ success: true }` wird **nicht** gewrapped.

## 9. WebSocket-Hooks (alle: reconnect 2 s, wss/ws nach proto)

Alle drei Hooks folgen dem gleichen Muster: `wsRef`, `timerRef`, `closed`-Flag; bei `close` → `setTimeout(connect, 2000)`. Kein heartbeat, kein Exponential-Backoff, kein Reconnect-Limit. WS-URL: `${proto}://${window.location.host}/<route>`.

| Hook | Endpunkt | Protokoll | Liefert |
|---|---|---|---|
| `useDashboardStream` | `/dashboard` | `snapshot`/`update` (data: status) | `{ data, connected, error }` |
| `useFilesStream` | `/files` | `snapshot`/`update` (slim: stats/queue, **kein** files[]), `file` (Single-Upsert), `file:removed`, `progress` (jobId/line/ts) | `{ data, progressLogs, connected, error }` |
| `useLogStream` | `/logs` | `history` (einmalig), `line` (append), `update` (ersetzt letzte Zeile) | `{ lines, connected, error, clear }` |

Besonderheiten `useFilesStream`:
- `progressLogs` = `{ jobId → [{ts, line}] }`; beim `snapshot`/`update` wird der Puffer aus `queue[].progressLog` **synchronisiert** (History für neue Clients).
- Bei `file`/`file:removed` → **nicht** direkt in `data`, sondern Pub/Sub → `FilesTable` entscheidet.

Log-Puffer: max 2000 Zeilen (`slice` bei Überlauf); `update` ersetzt die letzte Zeile (Live-Updates der Logs — vermutlich ein "letzter Log-Eintrag wurde überschrieben").

## 10. Seiten

### DashboardPage` (`/dashboard`)
- Live-Stream-Ansicht: Header mit Live/Offline-Badge + "Updated <zeit>" (Tooltip = ISO-ts).
- Grid: `McpCard` (sessions live), `InfoCard` Server (uptime/memory heap/node/platform/logLines+errors), `InfoCard` Files (root/pending/processing/done/error/cancelled), `InfoCard` Database (reachable/endpoint), `InfoCard` Qdrant (reachable/endpoint/collection/version/points/attempts/**Countdown**/retryDelay/maxRetries), `InfoCard` Docling (status/endpoint/health/ready/version/memoryRss/cgroup/objects/tasks/pollInterval/checkedAt + **"More"-Button → Modal** mit sources/targets/output_formats), `InfoCard` Models (Embeddings/Chat/Vision — je Status/Endpoint/Model).
- `Countdown.jsx`: taktet jede Sekunde seit `nextAttemptAt` (ISO), "now" / "in Ns".
- Fehler/Loading-States zentral; `arr()`/`mb()`/`dbEndpoint()`/`versionString()`/`endpointRow()`/`modelRows()` helpers.

### FilesPage` (`/files`)
- Header (live-Badge + updated), Fehler/Loading.
- Stat-Leiste: pending/processing/done/error/cancelled/files/chunks/images (8 KPIs).
- **Queue-Sektion:** `QueueControls` (Pause/Resume/Abort/Retry-Errored, busy-State), `QueueTable` (25/Seite, expandierende Progress-Log-Zeilen, Remove bei pending, Blinken bei neuen Lines).
- **Files-Sektion:** `FilesTable` (Details unten).

### SettingsPage` (`/settings/:category?`)
- Tabs (11 Kategorien, `role=tab`): server, storage, database, qdrant, docling, embeddings, chat, vision, mcp, search, ui.
- `useSettings()` wird **einmalig** geladen (über Tab-Wechsel erhalten, kein Leerblitz).
- `ActiveComponent` empfängt `settings/loading/error/saving/saved/save` → fachliche Komponenten mit `useSettingsGroup`.

### LogsPage` (`/logs`)
- Level-Filter (ALL/ERR/WAR/INF/DBG), Suchfeld (message, case-insensitive), Pause (**client-seitig** einfrieren — Snapshot, WS bleibt verbunden), Clear.
- `LogViewer`: Auto-Scroll bei bottom, "Jump to latest"-Button (Threshold 40px), leere/error-Zustände.

### AboutPage` (`/about`)
- Hero (name/role/intro1/intro2) + Feature-Grid (lucide Icons Search/MessageSquare/Plug/Server, strukturell aus i18n `features.items`) + Tech-Stack-Tags + Kontakt-Links (mailto/external mit `target=_blank rel=noreferrer`).

## 11. Files-Liste (Details)

`FilesTable.jsx` (501 Zeilen — größte Komponente):
- DIV-Grid (kein `<table>`): Wrapper + Kopf + Pagination bleiben montiert, Body tauscht; keine Umschaltung auf `loading` (Alt-Zeilen bleiben sichtbar).
- Server-seitig geladen via `GET /api/files/list` (sort/pageSize/filter) — **nicht** via WS.
- WS-Single-File-Events: `upsert` → ersetzen wenn auf Seite, sonst Debounced Refetch (**200 ms Trailing-Debounce**, alle Events → ein Refetch); `removed` → Zeile entfernen + Debounced Refetch.
- **Memoisierte** Zeilen (`FileRow`/`FileDetail`): Re-render nur bei eigenen Änderungen.
- Detail-Cache (`details[path]`) mit Staleness-Check via `updatedAt`; beim Aufklappen On-Demand-Load (`getFileDetail`), Fehler-State, Loading-State.
- Sortieren: Spaltenkopf-Klick → neues Sort-Feld: `dir=desc`; aktive Spalte: `dir` toggeln; immer Page 1. Aria-Sort gesetzt.
- Ganze/Page-Size: 10/20/50/100/0; `total` aus API; Page clampen nach Reload.
- **Requeue**-Action pro Zeile (RefreshCw, Spinner-Busy) → `POST /api/files/requeue`.
- **FilesFilter** (oben): `q` (Stichwort), Size-RangeSlider (0–1 GB, Step 1 MB), Duration-RangeSlider (0–1 h, Step 1 s), Last-Event single-select (inkl. "Alle" = '', inkl. `null`), Status multi-select Chips (Auswahlreihenfolge = Badge-Nummer), Reset-Button (nur sichtbar bei aktiver Filterung).
- **Filter → API:** nur aktive Werte (Rand 0/Max = kein Filter) — `buildApiFilter` gibt `null` zurück wenn leer.
- UiSettings-Defaults (`filesSortKey`, `filesSortDir`, `filesPageSize`) kommen aus `appSettings` — die Defaults wirken nur bei erstem Mount; UiSettings-Änderungen greifen nicht live ein (nur als Initialwert).

`QueueTable.jsx`: 25/Seite, expandierende Log-Zeilen (Toggle + Blink-Anzeige bei neuen Lines seit dem letzten Aufklappen), Remove-Button nur für `pending` Jobs.

`QueueControls.jsx`: Pause/Resume (toggle auf `paused`), Abort, Retry-Errored — Busy-State sperrt alle Buttons.

## 12. Settings-System

- 11 Kategorie-Komponenten (je mit `FIELDS`-Array: key/type/label/hint/min/max/step/options/placeholder).
- `SettingsField.jsx` typed Rendern: `text` (default), `number`, `checkbox` (→ Toggle), `textarea`, `select`, `list` (→ SettingsListField), `readonly` (z. B. configPath, immer disabled + Lock), `password` (→ input type=password).
- `SettingsListField.jsx`: Komma-separierte Eingabe (textfeld mit lokal Text-State; Blur → parse → array); externe Änderungen (Save/Reset) überschreiben nur bei Nicht-Fokus.
- `EnvLockBadge.jsx`: Lock-Icon + Tooltip (`settings.envLocked` mit Env-Variablenname). Env-gelockte Felder: Input disabled, kein Save.
- Save-Flow: `useSettingsGroup.handleSave()` → `save(patch)` (Server PUT) → Reload → `saved`-Flag. Save/Reset/Error über `SaveFooter.jsx`.
- `UiSettings.jsx` (ui) **lokal** (kein Server): Hue-Slider Primär/Sekundär (0–360), Radius-Slider (0–1, Step 0.1), Selects filesSortKey/filesSortDir/filesPageSize; Reset (`resetAppSettings`). Kein Save-Footer (live + sofort).
- Tabs: **alle** Kategorien (inkl. `ui`) gehen über `/settings/<category>` — die URL ist tab-State (Sharebare Links).

## 13. UI-Bausteine

| Baustein | Details |
|---|---|
| `ui/Toggle.jsx` | Checkbox als switch (`role=switch`), track/thumb, optional `labelExtra` (EnvLockBadge) |
| `ui/Slider.jsx` | Range-Input mit Fill-Track, linear-preview, `previewStyle` (z. B. Farbe/BorderRadius), Clamping |
| `ui/RangeSlider.jsx` | Dual-Thumb-Range (Min/Max), Z-Index-Heuristik bei überlappenden Daumen, Min ≤ Max, `formatValue` |
| `ui/Modal.jsx` | Backdrop + Panel, Escape-Close, Backdrop-Klick, `aria-modal`, Kopf/Fuß |
| `dashboard/InfoCard.jsx` | Generische Karte: `rows` (Label→Value, mono/status) oder `blocks` (Überschrift + Zeilen) + `footer` |
| `dashboard/McpCard.jsx` | MCP-Status (enabled/disabled), `/mcp`-Pfad, Session-Liste mit Dot + Requests + firstSeen, Leer-State |
| `dashboard/Countdown.jsx` | Ticker jede Sekunde, "in Ns"/"now"/— |

`ui/*.css`: `slider.css`, `toggle.css` (62 Zeilen je), `modal.css`, `form.css` (Inputs/Buttons/Tabs/select/checkbox …).

## 14. Persistenz & Browser-APIs

| Key | Ort | Inhalt |
|---|---|---|
| `ui.theme` | localStorage | `light`/`dark` (ThemeToggle + index.html inline) |
| `ui.lang` | localStorage | `en`/`de`/`it` (i18n.js) |
| `rag-qdrant-mcp.appSettings` | localStorage | `{ primaryHue, secondaryHue, radiusFactor, filesSortKey, filesSortDir, filesPageSize }` |

`index.html` setzt Theme vor erstem Paint (inline script, try/catch); `App.jsx` wendet Hue/Radius live via `document.documentElement.style.setProperty`.

## 15. Auffälligkeiten / Tech Debt / Lücken

- **Nicht genutzte Deps:** `@tanstack/react-query` und `axios` im `package.json`, keine Imports in `src/`.
- **Debug-Rest:** `console.log('VITE CONFIG:', VITE_CONFIG)` in `vite.config.js`.
- **CSP locker:** `script-src 'self' 'unsafe-inline'` + `style-src 'self' 'unsafe-inline'` (nur dev-fällig; in `NODE_ENV=production` setzt der **Server** die striktere CSP).
- **Kein Test/Lint/Typecheck** — nirgends gemeldet oder implementiert.
- **Inkonsistenz in Kommentaren:** `api/files.js` listFiles docstring sagt `mtime` als Default-Sort, Code nutzt `finishedAt`; UI-Default-Sort `finishedAt` (appSettings) stimmt mit Code, nicht mit Docstring.
- **Secondary-Fallback-Hex veraltet:** `utils/secondaryColor.js` nutzt `#b45309`, `variables.css` definiert `--color-secondary: #ae09b4` — der Fallback-Hex-Sync-Vertrag ist verletzt (Primary-Fallback `#17b2ff` stimmt). Sollte mit `variables.css` synchronisiert werden.
- **UiSettings wirkt nicht live:** Änderungen an `filesSortKey/filesSortDir/filesPageSize` greifen erst beim nächsten Mount von FilesTable (Init-Werte), nicht live.
- **`useSettingsGroup`:** `useEffect` für Rebuild mit dep-Liste `[settings, groupKey]` — `fieldKeys`-Referenzinstabilität wird per eslint-disable toleriert.
- **i18n-Verantwortung:** `AboutPage` rendert strukturierte Fragmente (`returnObjects`) — bei Missmatch (Keys) frisst es nichts ab, bevor die Komponenten rendern (keine Validierung).
- **Logs/WS-Fehler** werden intern verschluckt (malformed Messages ignoriert); kein User-Feedback bis auf die globale `error`-Flag der Hooks.
- **`useFilesStream.progressLogs`**-Sync über Snapshot: beim `update` wird der Puffer vollständig ersetzt (Reihenfolge = `queue[]`-Reihenfolge, Latest- zuerst — progress Log-Reihenfolge könnte vertauschen, siehe `QueueTable`).
- **Queue-Progress-Log max 2000 Zeilen** in `useLogStream`; bei `update` ersetzt die letzte Zeile überschrieben (vermutlich "letzter Eintrag aktualisiert").
- **`data-theme`** im Markup default `dark` (FOUC-Abhilfe): Wenn localStorage-Lang nicht `dark`, z. B. `light`, wird `<html>` erst nach Script-Ausführung richtig gestellt — in echten Headless-Rendering-Szenarien (SSR) ignoriert.
- **`dist/`** ist vorhanden, aber in `.gitignore` (`dist`) — nicht committed; so soll es bleiben.

## 16. Lokalisierungen

- **en.json / de.json / it.json** (465 Zeilen, identische Keys).
- Top-Level: `nav` (5 Keys), `dashboard` (title/mcp/qdrant/database/docling/server/models/files), `files` (title/stats/queue/files/sort/pageSize/detail/event/status/empty/filter), `pages.logs` (title/subtitle/live/offline/error/empty/levelFilter/levelAll/search/pause/resume/clear/jumpToLatest), `theme.toggle`, `language.label`, `settings` (categories + 11 Kategorie-Gruppen + save/reset/loading/envLocked/uiHint), `about` (hero/features/stack/contact).
- About-Seite nutzt `returnObjects: true` für strukturierte Fragments (hero/features/stack/contact) — muss in allen 3 Locales synchron sein.

## 17. Hinweise für weitere Arbeit

- Absturz-/Fehlerklassen: `fetch`-Fehler → `'Connection to server failed.'`; WS-Fehler → `Error('WebSocket-Fehler')` (deutsche Meldung in englischem UI); `useSettings.load` → message-Fallback.
- SettingsPage-Tab-Wechsel: URL-basiert (`/settings/<id>`) — dadurch Teil-Route, kein Flatten in einer Komponente.
- `dist/` (Build-Output): bereits in `.gitignore` (`dist`) — nicht getrackt, keine Änderung nötig.
