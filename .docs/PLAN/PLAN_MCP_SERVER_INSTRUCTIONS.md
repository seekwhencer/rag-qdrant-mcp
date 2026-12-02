# PLAN: MCP Server Instructions (`/settings/mcp`)

## Ziel

Die **MCP Server Instructions** — die vom Server an jeden Client per `initialize`-Response (und `server/discover`) gesendeten Anweisungen, wie ein Client diesen Server verwenden soll — sollen **bearbeitbar** gemacht werden:

- neuer `instructions`-Parameter in der MCP-Konfiguration (`mcp.instructions`),
- ein Editierfeld mit **React Markdown Editor + Split-Pane Live-Preview** in `/settings/mcp`,
- env-lockbar über `MCP_INSTRUCTIONS`,
- keine harte Zeichenlimit-Validierung (nur Warnung in der UI),
- hilfreicher Default-Text, der beim Default mitgesendet wird,
- i18n (de/en/it), README-/.env.example-Doku, Server-Tests.

Nur Konzept — **keine** Umsetzung in diesem Plan.

## Ist-Zustand

- **MCP-Endpunkt**: `McpRouter` (`server/src/Router/McpRouter.js:82-91`) baut pro Request einen Server über `createMcpHandler(mcpFactory)` — `mcpFactory = () => this.mcpService.createServer()` (Zeile 82-83). Der SDK ruft die Factory **einmal pro HTTP-Request** auf (`createMcpHandler` / `toNodeHandler`, `@modelcontextprotocol/server` + `/node` v2) — Änderungen wirken daher sofort zur Laufzeit, ohne Neustart.
- **Instructions sind NICHT eingebaut**: `McpService.createServer()` (`server/src/Services/McpService.js:167-192`) instanziiert den Server mit nur `{ name: 'rag-qdrant-mcp', version: '1.0.0' }` (Zeile 168-171). Es wird kein `instructions`-Parameter übergeben — kein einziges Vorkommen von `instructions` im Repo (geprüft über `server/src`, `server/test`, `frontend/src`).
- **SDK-Support ist vorhanden**: `@modelcontextprotocol/server` (`server/node_modules/@modelcontextprotocol/server/dist/mcp-oHn3ureC.mjs`) akzeptiert `options.instructions` (Zeile ~862, `this._instructions = options?.instructions`). Das Feld wird im `initialize`-Response gesendet (Zeile ~1178: `...this._instructions && { instructions: this._instructions }`) und kontextabhängig auch im `server/discover`-Response (Zeile ~1191). Falsy/fehlendes `instructions` → Feld wird **nicht** gesendet (kein Unterschied zum heutigen Verhalten, wenn nichts konfiguriert ist).
- **Config** (`server/src/Config.js:74-81`): `MCP_PARAMS` hat `enabled`, `path`, `allowedHosts`, `tools` — kein `instructions`. `jwt`-Env-Locking erfolgt über `resolveParams()` (Zeile 294-306): `env > config.json > default`, env gelockt → in `envLocked` (geprüft in UI über `isLocked(key)` in `useSettingsGroup.js:33`).
- **Settings-Flow**: `GET/PUT /api/settings` (`server/src/Router/SettingsRouter.js:26-39`) → `Config.getSettings()` (Zeile 335-370) liefert `mcp: { ...this.mcp, tools: {...} }`, `updateSettings()` merged/validiert/persistiert nach `config.json` (`persist()`, Zeile 661-687). `mcp` liegt in `runtimeKeys` (Zeile 184) → wirksam ohne Neustart. Die bestehende Maskierungs-Logik (`getSettings` maskiert `key`/`password`/`apiKey`) gilt **nicht** für Instructions — diese sind kein Secret, überall sichtbar.
- **Frontend**: `SettingsPage` rendert Tab `mcp` → `McpSettings.jsx` (`frontend/src/components/settings/McpSettings.jsx`). Aktuell: globale Felder (`enabled`, `path`, `allowedHosts`) via `useSettingsGroup('mcp', FIELD_KEYS, …)` + Sektion `settings__tools` (Tool-Liste via `useMcpTools.js` + `McpToolCard.jsx`). Stil: `settings__panel` / `settings__grid` / `settings__field` (`frontend/src/style/components/settings.css`). **Keine Markdown-Abhängigkeiten im Frontend** — weder Editor noch Renderer (nur `useMarkdownTables` als Config-Flag).
- **Tests**: Vitest im `server/` (`npm test`). `server/test/mcpService.test.js` mockt `McpServer` (Reg-Capture über `vi.fn().mockImplementation`). `server/test/config.test.js` testet Defaults, Env-Locking, Validierung, Persistenz. Frontend hat **keinen** Test-Runner.
- **README**: MCP-Sektion in `README.md` (Zeile ~370-398) beschreibt Endpoint, Tools, Beispiel-Curls — muss um das Instructions-Feature erweitert werden.
- **Bekannte Stolperstelle — `DEFAULT`-Wert Effekt auf Legacy-Configs**: Heutige `config.json`-Dateien ohne `instructions`-Key liegen weiter vor (kein erneutes Init). Mit einem Code-Default im `MCP_PARAMS`-Spec gilt der Hilfs-Default in-memory (Runtime), persistiert aber erst beim nächsten Save (bestätigt durch bewusst einfach gehaltenen Umfang, vgl. `resolveParams`).

## Entscheidungen (vom User bestätigt)

1. **Default-Text**: Hilfreicher Markdown-Default (statt bewusst leer).
2. **Env-Lock**: Env-Variable `MCP_INSTRUCTIONS`, analog zu den übrigen `mcp.*`-Parametern (Env hat Vorrang, UI-Feld read-only mit `EnvLockBadge`).
3. **Zeichenlimit**: **Keine** harte Validierung — nur eine Warnung in der UI ab ~2 000 Zeichen.
4. **Editor**: React Markdown Editor mit **Split-Pane Live-Preview**.
5. **UI-Umfang**: Nur das Editierfeld + Save/Reset (keine weitere read-only Status-Anzeige).

## Komponente: `@uiw/react-md-editor`

**Empfehlung: `@uiw/react-md-editor`** (MIT, TypeScript, aktiv gepflegt).

| Kriterium | Bewertung |
| --- | --- |
| Bundle | ~6 kB JS (gzip) + separates CSS; `/common`-Subpath schneidet Sprach-Tailing ab, `/nohighlight` das Highlighting komplett |
| Editor-Modell | Quellen-Texteditor (textarea) + Live-Preview — passt 1:1 zu "Kontext an den Client senden" |
| Preview | `preview="live"` (Split-Pane), `"edit"`, `"preview"` — für die Settings-Page gewollt: `"live"` |
| Props (dokumentiert) | `value`/`onChange` (controlled), `disabled` (disables Editor + Toolbar), `previewOptions` (v.a. `rehypePlugins: [[rehypeSanitize]]`, `disallowedElements`), `textareaProps` (`placeholder`), `height`, `visibleDragbar`, `hideToolbar`, `commandsFilter` (z. B. Fullscreen entfernen), `defaultTabEnable` |
| Dark/Light | auto via `prefers-color-scheme`; manuell via `data-color-mode` (README: auf dem Body) — siehe Verifikationspunkte unten |
| XSS | **Kein Sanitizer by default** — Library-README: Abfang-Indizierung mit `rehype-sanitize` empfehlen (User ist hier Browser-Autor = Vertrauensgrenze, trotzdem cheap defense-in-depth) |
| Alternative (falls React-19-Probleme) | `/nohighlight`-Build behält die Kontrolle über das Gesamtpaket |

Abgelehnt: `react-markdown` (Renderer, kein Editor), `@monaco-editor/react` (zu schwergewichtig für ein Settings-Feld), CodeMirror (Raw-Text ohne eingebaute Live-Preview), MDXEditor/Milkdown (WYSIWYG — falsches Modell für Markdowninhalte, >400 kB).

**Verifikationspunkt beim Einbau** (nicht im Plan blind vertrauen):
- React-19-Kompatibilität von `@uiw/react-md-editor` prüfen (Repo nutzt `react ^19.3.0`, Vite 8). Wenn peer-dependenziert fehlschlägt → Fallback: `@uiw/react-md-editor/nohighlight` oder `/common`-Subpath, ggf. zweitbeste Option `react-markdown` + eigenes Textarea-Feld.
- Theme-Synchronisation mit dem App-Theme (`document.documentElement.dataset.theme`) prüfen: sauberster Weg wäre Wrapper `<div data-color-mode={theme}>` (README belegt `data-color-mode` auf `<body>`); alternativ direkte CSS-Variable-Overrides über `.wmde-markdown-var`. Entpackung/Akzeptanz im Implementierungsschritt + visuelle Prüfung im Settings-Tab.

## Design & Änderungen

### Server

**1. `server/src/Config.js`**

- Neues Modul-const `DEFAULT_INSTRUCTIONS` (Hilfs-Markdown-Text) mit `es-template`-Literal, da MCP-Endpunkt einfach und langweilig sein soll:

  ```markdown
  # RAG Qdrant MCP

  This server answers questions and searches documents indexed in Qdrant.

  Ground every answer in what the tools return. If a tool returns nothing, say so instead of guessing. For unfamiliar tasks, start by reading the tool descriptions returned by `tools/list`.
  ```

  (Hinweis: Text bewusst **nicht** tool-name-basiert — keine Tool-Namen, die driften können. Drift-freier, kurzer, hilfreicher Text.)

- `MCP_PARAMS` (Zeile ~76-81) um einen Eintrag erweitern:
  ```js
  instructions: { env: 'MCP_INSTRUCTIONS', type: 'string', default: DEFAULT_INSTRUCTIONS },
  ```
- `getSettings()` (Zeile ~335): keine Änderung — `mcp: { ...this.mcp, tools: { ... } }` liefert `instructions` automatisch.
- `validateSettings()` (`mcp`-Block, Zeile ~425-432): ergänzen —
  ```js
  if (m.instructions !== undefined && typeof m.instructions !== 'string')
      errors.push('mcp.instructions muss ein String sein');
  ```
  Explizit **kein** Längenlimit (bewusst), nur Typ-Validierung.
- `saveDefaults()` (Zeile ~311-329): `default`-Text wird automatisch als `mcp.instructions` geschrieben (gespeicherte Defaults bleiben explizit im `config.json`).
- Legacy-`config.json` ohne `instructions`: in-memory via `resolveParams()`-Default gültig; persistiert erst beim nächsten Save (kein auto-write beim Laden — consistent mit bestehenden defaulted keys).

**2. `server/src/Services/McpService.js`** — `createServer()` (Zeile 167-171):

```js
const instructions = (this.config?.mcp?.instructions || '').trim();
this.mcpServer = new McpServer({
    name: 'rag-qdrant-mcp',
    version: '1.0.0',
    ...(instructions ? { instructions } : {})
});
```

Leer/getrimmt-leer → `instructions` wird weggelassen (SDK sendet dann nichts), exakt das heutige Verhalten bei Leer-Konfiguration. Kein Neuaufbau des Servers nötig — `createServer()` läuft pro Request.

**3. Env-Lock / multiline-Caveat** (`MCP_INSTRUCTIONS`):
- Env-Wert wird unverändert als String verwendet (bestehende `parseEnvValue`-Default-Branch, Config.js:282-283) — POSIX/Docker `-e` unterstützen echte Zeilenumbrüche, Docker `env_file` / `.env` **nicht** zuverlässig → in `.env.example` mit Kommentar dokumentieren ("bevorzugt UI-Editor; für Umgebungs-Config ist das UI der Primärweg"). Optionaler Folge-Patch (NICHT Pflicht): `\n`-Escape in `parseEnvValue` (für `instructions`-Typ) — explizit als "optional" markiert.
- `envLocked.mcp.instructions` wird automatisch gesetzt (Config.js resolveParams, Zeile 294-306) → UI-Feld read-only mit `EnvLockBadge`.

**4. Runtime-Wirkung**: keine Änderung nötig — `mcp` ist bereits in `runtimeKeys` (Config.js:184), der MCP-Endpunkt ist stateless (pro Request `createServer()`) → Instructions wirken sofort nach Save.

### Frontend

**5. `frontend/src/components/settings/MarkdownInstructionsField.jsx` (neu)**

```jsx
import { useTranslation } from 'react-i18next';
import MDEditor from '@uiw/react-md-editor';
import rehypeSanitize from 'rehype-sanitize';
import '@uiw/react-md-editor/markdown-editor.css';
import EnvLockBadge from './EnvLockBadge.jsx';

export default function MarkdownInstructionsField({ value, locked, envName, onChange }) {
  const { t } = useTranslation();
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const len = (value || '').length;
  return (
    <div className="settings__instructions" data-color-mode={theme}>
      <div className="settings__instructions-header">
        <span>{t('settings.mcp.instructions')} {locked && <EnvLockBadge envName={envName} />}</span>
      </div>
      <p className="settings__hint">{t('settings.mcp.instructionsHint')}</p>
      <MDEditor
        value={value || ''}
        onChange={(v) => onChange?.(v ?? '')}
        preview="live"
        disabled={Boolean(locked)}
        height={300}
        visibleDragbar={false}
        commandsFilter={(c) => (c.keyCommand === 'fullscreen' ? false : c)}
        textareaProps={{ placeholder: t('settings.mcp.instructionsPlaceholder') }}
        previewOptions={{ rehypePlugins: [[rehypeSanitize]], disallowedElements: ['style'] }}
      />
      <span className={`settings__hint ${len > 2000 ? 'settings__hint--warning' : ''}`}>
        {len > 2000
          ? t('settings.mcp.instructionsWarning')
          : t('settings.mcp.instructionsChars', { count: len })}
      </span>
    </div>
  );
}
```

- Kontrolliert (`value`/`onChange`), kein eigener State außer dem Draft aus `useSettingsGroup`.
- `disabled={locked}` → Toolbar/Editor/Fullscreen aus (SDK-`disabled`-Prop).
- `commandsFilter` → Fullscreen-Button weg (Settings-Page-Kontext).
- `previewOptions` mit `rehype-sanitize` (Library-empfohlen; Inhalts-Autor = der eigene User — Schutz als Default).
- Warning-Schwellwert **2000 Zeichen** in einem `settings__hint`-Span; `settings__hint--warning` im CSS (Amber).
- **Kein** `maxLength` auf dem Textarea (bewusste Entscheidung — nur Warnung).

**6. `frontend/src/components/settings/McpSettings.jsx`** — Feld zur `FIELDS`-Sektion hinzufügen. Da Instructions ein eigenes Panel braucht (nicht passend ins `settings__grid`), **separates Panel** einfügen, **zwischen** Global-Panel und Tools-Sektion:

```jsx
// zwischen settings__panel (globals) und settings__tools
<section className="settings__instructions-panel" aria-label={t('settings.mcp.instructions')}>
  <div className="settings__panel-header">
    <h3>{t('settings.mcp.instructions')}</h3>
  </div>
  <MarkdownInstructionsField
    value={globalDraft?.instructions}
    locked={isLocked('instructions')}
    envName={settings?.envLocked?.mcp?.instructions}
    onChange={(v) => setField('instructions', v)}
  />
</section>
```

- `FIELD_KEYS` bleibt `[enabled, path, allowedHosts]` (kein key in `useSettingsGroup` zusätzlich — Felder bleiben explizit); Instructions-State lebt ebenfalls im `globalDraft`-Objekt (`setField('instructions', v)`), damit `handleSave` denselben Patch-Pfad nutzt (`mcp: { enabled, path, allowedHosts, instructions, ...tools }`).
- Reset: `handleReset` → `resetGlobal()` (Draft zurück auf geladene Settings) — Instructions enthalten automatisch im globalen Draft.
- `useSettingsGroup` bleibt unverändert (`buildDraft()` liest `source?.[key]` für die expliziten FIELD_KEYS — **Achtung**: `instructions` wird NICHT in FIELD_KEYS → Draft-Init und Save-Patch ignorieren es!). Design-Entscheidung: entweder
  - **(a)** `instructions` zur `FIELD_KEYS`-Liste hinzufügen (einmalige Veränderung: `FIELD_KEYS = [...FIELDS.map(f => f.key), 'instructions']`, `handleSave` sendet `instructions` automatisch, `resetGlobal` resettet automatisch) — **empfohlen** — oder
  - **(b)** separater Draft-State wie `useMcpTools` (komplexer, kein Vorteil).

**7. `frontend/src/style/components/settings.css`** — neue Klassen:
- `.settings__instructions-panel` (Volle Breite wie `.settings__tools`)
- `.settings__instructions-header h3`, `.settings__instructions { … }`
- `.settings__hint--warning` (Amber-Hint)
- CSS-Anpassung der `@uiw`-Editor-Container (Border-Radius, Theme-Colors via CSS-Custom-Properties) — **kein** harter Reset des SDK-CSS, nur die visuelle Fusion mit dem App-Design-System (z. B. Radius, Border, Background, Padding analog zu `.settings__panel`).

**8. locales** (`settings.mcp`-Block, gleicher Ort wie `pathHint` etc.):
- `settings.mcp.instructions`: Bezeichnung ("Instructions")
- `settings.mcp.instructionsHint`: Hinweis ("Markdown, gesendet an den MCP-Client im `initialize`-Response.")
- `settings.mcp.instructionsPlaceholder`: Placeholder für leeres Feld
- `settings.mcp.instructionsWarning`: Warnung oberhalb 2000 Zeichen ("Lange Instructions können von einigen Clients gekürzt werden…")
- `settings.mcp.instructionsChars`: Chars-Zähler ("{{count}} Zeichen")

de/en/it jeweils +1 key-Set.

**9. `frontend/package.json`** — Dependencies ergänzen:
- `@uiw/react-md-editor` (Editor + Preview)
- `rehype-sanitize` (Sanitizer)
- (CSS via `@uiw/react-md-editor/markdown-editor.css` importiert — keine extra package)
- Vite 8 + React 19: **PEER-CONTRACT prüfen** (s.o.), bei Bedarf Fallback `/nohighlight` oder zweitbeste Option.

Durchordnung der Änderungen (kein Neustart):
- `mcp.instructions` in `runtimeKeys` → Save wirken sofort, kein Neustart/Neuladen.

### Config-Dateien / Doku / .env

**10. `.env.example`** — unter MCP-Block (nach `MCP_ALLOWED_HOSTS`, Zeile ~65):
```
# Multi-line-Instructions via Env funktionieren nur mit echter Zeilenumbruch-Env-Variable
# (Docker -e / CI); in .env-Dateien keine Multi-line Values verwenden. UI-Editor ist der Primärweg.
# MCP_INSTRUCTIONS=
```

**11. `README.md`** — MCP-Sektion (Zeile ~370-398) erweitern:
- Verweis auf `mcp.instructions` (UI: Settings → MCP → Instructions)
- Erklärung, dass das Feld an jeden Client per `initialize` mitgesendet wird
- `.env`-Hinweis analog zu `MCP_INSTRUCTIONS`
- Beispiel des Default-Texts kurz zeigen (verweis auf Config)
- Auf die gesendeten Felder (`instructions` im `initialize`-Response via SDK) aufmerksam machen

## Tests

### Server (Vitest, `server/test/`)

**12. `server/test/config.test.js`** (ergänzen):
- `instructions`-Default ist gesetzter Hilfs-Text (leerer `config.json` / keine env)
- `MCP_INSTRUCTIONS` env überschreibt Datei-Wert (Primärweg UI)
- `instructions` wird in `config.json` persistiert (`persist()` umgang-frei)
- `getSettings()` liefert `mcp.instructions` im Klartext (kein Maskieren)
- `validateSettings()`: `instructions: 42` → Fehler; `instructions: 'ok'` → ok; `instructions: ''` → ok (bewusste leere Konfig = keine Instructions)
- `saveDefaults()` schreibt `mcp.instructions` in `config.json`
- `mcp.instructions` mit `envLocked` → `updateSettings()`-Patch lässt Feld unverändert (Strip + Warnung — verankert den Env-Vorrang)

**13. `server/test/mcpService.test.js`** (ergänzen):
- `createServer()` ruft `new McpServer({ name, version, instructions })` — capture constructor-Args (vi.fn-Mock wie bisher)
- Keine Config → `instructions` ist **ausgelassen** (`undefined`), kein leeres Feld gesendet
- Config mit `instructions: ''` → ausgelassen (trim-Leer)
- Config mit `instructions: 'Test'` → exakt `'Test'` übergeben
- Config mit `instructions: '   '` → ausgelassen (trim)
- Config mit `instructions: '# X'` → `'# X'` übergeben (kein Trim-Mangel — kein Wert verändert normalisieren)

### Frontend (kein Test-Runner — bewusst)

- `npm run build` nach Änderungen (Kompilierung + Import-Konsistenz)
- Manueller Sicht-Check: Settings → MCP → Instructions-Panel (Split-Pane sichtbar, Warnung bei >2000 Zeichen, disabled+Badge bei `MCP_INSTRUCTIONS` env)

## Verifikation

1. `docker exec rag-qdrant-mcp /bin/sh -c "npm test"` im Server (Vitest) — bestehenden 448 Tests + neue müssen grün sein
2. Frontend: `npm install && npm run build` (Vite) — keine Import-Fehler, Build erfolgreich
3. Manueller Check via MCP-Client (Claude Code / `curl initialize`): Response enthält `instructions` (Default-Text),
   `initialize`-Response mit leerem `instructions` enthält das Feld gar nicht
4. Settings → MCP → Instructions: Default-Text gerendert (Preview sichtbar), editieren → Save → Wert erkennbar,
   `MCP_INSTRUCTIONS`-Env → UI read-only + Badge, Reset → zurück auf Default
5. Runtime-Wirkung sofort (kein Neustart) — MCP-Client-Reconnect sieht neuen Wert

## Sub-Agent-Workflow (sequenziell)

Die Implementierung dieses Plans läuft als **Kette von 3 sequenziell verketteten Sub-Agenten** ab. Keine Parallelisierung — es gibt ein gemeinsames In-Memory-/File-System-Setup und einen laufenden DEV-Server. Jeder Stage endet mit explizitem "Done when", bevor der nächste Stage beginnt. Jeder Stage bekommt den vollen Plan-Kontext (dieser Dokumenten-Pfad) plus genaue Stage-Scoper — kein Stage darf außerhalb seiner Dateien schreiben.

**Context-Eskalation:** Jeder Stage prüft zuerst `git status` und `git diff` — bei fremden Änderungen in den Ziel-Dateien stoppen, fragen, nichts überschreiben.

**Reihenfolge & Abhängigkeiten:**
- Stage 1 (Server) ist die Voraussetzung für Stage 2 (Frontend) — das Frontend liest `settings.mcp.instructions` via `GET /api/settings` und würde sonst immer den leer-/Default-Zustand rendern. Stage 3 hängt an beiden.
- Stage 3 darf erst starten, wenn Stage 1 UND 2 grün geliefert wurden.
- Keine Stage darf in den Dateibesitz einer anderen Stage greifen; gemeinsame Dateien (`README.md`, `.env.example`) gehören ausschließlich Stage 1.

### Stage 1 — Server-Backend + Tests + Doku

- **Sub-Agent**: derjenige mit Server-Schreibrechten (oder der ausführende Session-Agent, falls Stage 1 im `server/`-Kontext fährt)
- **Dateien**: `server/src/Config.js`, `server/src/Services/McpService.js`, `server/test/config.test.js`, `server/test/mcpService.test.js`, `.env.example`, `README.md`
- **Arbeit**:
  1. `DEFAULT_INSTRUCTIONS`-Const (hilfreicher, tool-name-freier Markdown-Text) in `Config.js`
  2. `MCP_PARAMS` um `instructions: { env: 'MCP_INSTRUCTIONS', type: 'string', default: DEFAULT_INSTRUCTIONS }` erweitern
  3. `validateSettings()`: `mcp.instructions` als String validieren (kein Längenlimit)
  4. `McpService.createServer()`: `instructions` übergeben (getrimmt, leer → weglassen)
  5. Tests in `config.test.js` + `mcpService.test.js` ergänzen (siehe Abschnitt "Tests")
  6. `.env.example` um `MCP_INSTRUCTIONS` (kommentar-only) + `README.md` MCP-Sektion um das Feature erweitern
- **Done-when**: `docker exec rag-qdrant-mcp /bin/sh -c "npm test"` → **alle** Tests grün (inkl. neuer), inkl. mindestens dieser neuen Tests:
  - `instructions`-Default ist hilfreicher Text (leer config)
  - env `MCP_INSTRUCTIONS` schlägt Datei + Default
  - `getSettings()` liefert `mcp.instructions` im Klartext
  - Validierung: `instructions: 42` → Fehler; `''` → ok
  - `mcpService.test.js`: Constructor-Args werden gecapturen; leere/getrimmt-leere Instructions werden **nicht** übergeben
- **Handoff an Stage 2**: `mcp.instructions` existiert in `GET /api/settings` und ist validiert/persistiert.

### Stage 2 — Frontend-UI

- **Sub-Agent**: Frontend-Agent (JSX/CSS/locales-Verständnis)
- **Dateien**: `frontend/package.json`, `frontend/src/components/settings/MarkdownInstructionsField.jsx` (neu), `frontend/src/components/settings/McpSettings.jsx`, `frontend/src/style/components/settings.css`, `frontend/src/locales/de.json`, `frontend/src/locales/en.json`, `frontend/src/locales/it.json`
- **Arbeit**:
  1. `npm install @uiw/react-md-editor rehype-sanitize` im `frontend/` — **PEER-CHECK React 19 erst**; bei Konflikt → `/nohighlight`-Subpath bzw. Fallback-Plan
  2. `MarkdownInstructionsField.jsx` nach Design-Abschnitt 5 (Split-Pane `preview="live"`, `disabled` bei Lock, `rehype-sanitize`, Warnung > 2000 Zeichen, kein `maxLength`)
  3. `McpSettings.jsx`: separates Panel "Instructions" zwischen Global- und Tools-Panel; `FIELD_KEYS` um `instructions` erweitern (Design-Option (a))
  4. `settings.css`: `.settings__instructions-panel`, `.settings__instructions-header`, `.settings__hint--warning`, CSS-Fusion mit Design-System (kein SDK-Reset)
  5. locales (de/en/it): `instructions`, `instructionsHint`, `instructionsPlaceholder`, `instructionsWarning`, `instructionsChars` in den `settings.mcp`-Block
  6. `npm run build` — erfolgreich
- **Done-when**: `npm run build` grün; im laufenden DEV-Server ist `/settings/mcp` noch nutzbar (auto-restart erfolgt) und `settings.mcp.instructions` aus `GET /api/settings` wird gerendert (Default-Text sichtbar)
- **Handoff an Stage 3**: Frontend baut, DEV-UI zeigt den Editor mit Default-Text.

### Stage 3 — Live-Verifikation (DEV-Server)

- **Sub-Agent**: Verifikations-Agent (read-mostly, keine Produktiv-Code-Änderungen; Fixes → Stage 1/2 zurückmelden)
- **Env**: DEV-Version läuft unter `http://localhost:4000/settings/mcp` (Auto-Restart bei Datei-Änderungen aktiv — nach Stage-1-/Stage-2-Änderungen ggf. ein manuelles Reload/Restart nötig; im Zweifel Server neu starten lassen und prüfen, dass `/settings/mcp` erreichbar ist)
- **Arbeit**:
  1. `curl POST http://localhost:4000/mcp` `initialize` → Response enthält `instructions` (Default-Text) — Feld "absent" wenn leer
  2. Browser: `http://localhost:4000/settings/mcp` → Instructions-Panel sichtbar, Split-Pane-Preview rendert den Default-Text, Speichern via SaveFooter → Wert erkennbar
  3. Reset → zurück auf Default
  4. Optional (env-lock): `MCP_INSTRUCTIONS` setzen + DEV-Server neu starten → Panel read-only mit `EnvLockBadge` (ggf. Out-of-Scope/gefragt → dokumentieren, nicht blockieren)
  5. Wechsel zwischen de/en/it → kein missing-key im Panel
- **Done-when**: Alle Checks bestanden ODER explizit dokumentierte "nicht verifizierbar"-Punkte (mit Grund)

### Workflow-Regeln

- **Sequentiell**: Stage n+1 startet erst nach grünem Stage n (Done-when). Kein "overlapping".
- **Keine Stage-Wiederholung**: Stage 2 repariert nicht Stage-1-Fehler (→ dokumentieren, zurückmelden an Stage 1). Analog für Stage 3.
- **Nach jedem Stage**: kurz in die Antwort/Status protokollieren — was fertig ist, was noch offen ist.
- **Bei Fehlschlag**: Stage stops; kein Blind-Retry; Blocker wird zur User-Frage eskaliert (inkl. konkreter Identifikation des Blockers).
- **Nach Stage 3 (grün)**: PLAN_MCP_SERVER_INSTRUCTIONS.md ist abgearbeitet; `.HANDOFF_STATE.md` nur auf ausdrückliche Request-Aufgabe aktualisieren (nicht automatisch, da andere laufenden Ziele).

## Nicht im Scope

- Keine Änderung am Tool-Verhalten, keine neuen Tools
- Keine Historisierung/Versionierung der Instructions
- Kein MCP-Resources/-Prompts-Anhang
- Keine dynamische Generierung aus dem Tool-Katalog (statischer Hilfs-Text ist bewusste Vereinfachung — Vorschlag für spätere Verfeinerung)
- Keine Änderungen an der Maskierung für vorhandene Felder (key/password/apiKey)
- Kein anderes MCP-Kapitel/-UI (Tools-Config bleibt unverändert)

## Risiken / Offene Punkte

1. **React-19-Peer**: `@uiw/react-md-editor` könnte in der aktuellen Version React 19 nicht (cleanly) unterstützen → Build schlägt fehl oder Warnung im Dev-Server. Mitigation: Fallback `/nohighlight`-Build oder zweitbeste Option (`react-markdown` + eigenes Textarea-Feld), ggf. in einem separaten kleinen Plan erfassen.
2. **Theme-Sync**: `data-color-mode` funktioniert auf `<body>` laut README; Wrapper-div-Ansatz muss ggf. mit CSS-Variablen (`.wmde-markdown-var`) statt Wrapper-Attribute ersetzt werden. Im Implementierungsschritt visuell prüfen + dokumentieren.
3. **Multiline-env**: `MCP_INSTRUCTIONS` in `.env`-Dateien — Dokumentation statt Anspruch "funktioniert überall". Optional: `\n`-Escape-Handling (nicht Pflicht).
4. **Default-Text-Drift**: der statische Text erwähnt keine Tools → ausreichend driftefrei. Sollte der Tool-Katalog wachsen, kann der Default nachträglich dynamisch aus dem Katalog erzeugt werden (Vorgriff: nie implementiert, kein Scope-Creep).
5. **i18n-Sprachen**: dreisprachig nötig (de/en/it), Keys als Neu-Set — alle Sprachen aktualisieren (keine "missing key" in der UI).

## Weitere Vorschläge (NICHT zu implementieren)

- Eigener "Preview"-Button, der die `initialize`-Response im Dashboard zeigt (zusätzlich zur Settings-Sektion)
- MCP-Server-Info-Block in der Dashboard-Karte (`McpCard.jsx`) um aktuelle Instructions-Info (Länge, Stats) zu erweitern
- Option: `instructions` dynamisch aus dem Tool-Katalog generieren (`mcpCatalog.getDefaultInstructions()` ähnlich `resolveMeta`) — sauberere Synchronisation, aber mehr Logik; statischer Text ist der minimal-invasive Pfad
- Option: Warnung bereits auf der Dashboard-Karte anzeigen, wenn der aktuelle Wert > 2000 Zeichen ist
- Option: MCP-Client-seitige "instructions"-Logik testen (z. B. automatischer Smoketest in CI gegen `curl initialize`)
