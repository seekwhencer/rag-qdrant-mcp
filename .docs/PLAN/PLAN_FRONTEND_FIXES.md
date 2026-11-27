# PLAN: Frontend-Tech-Debt-Fixes (DOCS_FRONTEND Punkt 15)

## Ziel

Die 14 Auffälligkeiten aus `DOCS_FRONTEND.md` Punkt 15 (Auffälligkeiten / Tech Debt / Lücken)
wie folgt aufnehmen: je Punkt zwei Lösungsvorschläge (A = konservativ, B = robuster/vollständiger),
mit klarer Empfehlung pro Punkt. **Keine Code-Änderung** in diesem Plan — nur Vorschläge + Roadmap.

Quelle: `.docs/DOCS/DOCS_FRONTEND.md`, Punkt 15, Stand 2026-11-26.

## Ist-Zustand

- Frontend: React 19 + Vite, kein TypeScript, kein Test/Lint/Typecheck.
- `frontend/package.json`: `@tanstack/react-query` + `axios` eingetragen, nirgends importiert.
- `frontend/vite.config.js`: `console.log('VITE CONFIG:', VITE_CONFIG)` beim Modul-Import.
- `frontend/vite.config.js`: CSP `default-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'` (dev).
- `server/src/Server.js:42`: Produktion — `Content-Security-Policy: default-src 'self'`.
- `frontend/src/api/files.js:43`: Docstring sagt Default-Sort `mtime`, Code nutzt `finishedAt`.
- `frontend/src/utils/secondaryColor.js:11`: `SECONDARY_FALLBACK_HEX = '#b45309'`, aber `variables.css` definiert `--color-secondary: #ae09b4` (Primary: Fallback `#17b2ff` = CSS-Regel, konsistent ✓).
- `frontend/src/hooks/useSettingsGroup.js`: `useEffect` mit dep-Liste `[settings, groupKey]`, `fieldKeys`-Referenzinstabilität per `eslint-disable` toleriert.
- `frontend/src/pages/AboutPage.jsx`: `t(..., { returnObjects: true })` ohne Typ-/Key-Validierung.
- `frontend/src/hooks/useLogStream.js`: `update` ersetzt letzte Zeile; Puffer max 2000 Zeilen.
- `frontend/src/hooks/useFilesStream.js:51-55`: Snapshot/update → Puffer komplett ersetzt (Reihenfolge = Queue-Reihenfolge).
- `frontend/src/pages/FilesPage.jsx` + `FilesTable.jsx:180-184`: `filesSortKey/filesSortDir/filesPageSize` werden als `useState`-Initialwert gelesen — spätere `UiSettings`-Änderungen greifen nicht.
- `frontend/index.html:2`: `<html data-theme="dark">` (Markup-Default), Inline-Script setzt nur, wenn localStorage/`light|dark`.
- `.gitignore`: `dist` — Build-Output nicht committed (gewollt).

## Änderungen

### Fix 1 — Nicht genutzte Dependencies entfernen

- **Datei:** `frontend/package.json`
- **Vorschlag A (empfohlen):** `@tanstack/react-query` und `axios` aus `dependencies` entfernen, Lockfile aktualisieren (`npm install`).
- **Vorschlag B:** Beide Dependencies bewusst behalten und als Architektur-Entscheidung dokumentieren (z. B. "werden als Fetch-/Cache-Schicht für kommende Refactorings genutzt"). Nur sinnvoll, wenn klar ist, dass sie bald produktiv eingesetzt werden — sonst unnötige Installgröße + Misconception.

### Fix 2 — Debug-Rest in `vite.config.js`

- **Datei:** `frontend/vite.config.js:31`
- **Vorschlag A (empfohlen):** `console.log('VITE CONFIG:', VITE_CONFIG)` entfernen — kein Nutzen in Dev oder Build.
- **Vorschlag B:** Falls Debug-Ausgabe gewünscht, hinter `if (process.env.VITE_DEBUG === 'true')` (oder `NODE_ENV !== 'production'`) schützen und deaktivieren.

### Fix 3 — Dev-CSP härten

- **Datei:** `frontend/vite.config.js:15-21` (+ ggf. `frontend/index.html`)
- **Vorschlag A (empfohlen):** Inline-Skript aus `index.html` auslagern (z. B. `/src/theme-init.js`, als `type="module"`), danach `script-src 'self'` (kein `unsafe-inline`). Vite-HMR bleibt funktionsfähig, da die Inline-Injektion des React-Refresh-Preambles über das Plugin bleibt — CSP testen.
- **Vorschlag B:** Dev-CSP bewusst locker lassen, aber dokumentieren, dass strikte CSP nur der Server in Produktion setzt (`server/src/Server.js:42`), und das Lock-in-com-Kommentar + Test/Check beschriften. Niedrigeres Risk bei Vite-spezifischen Dev-Artefakten.

### Fix 4 — Test/Lint/Typecheck einführen

- **Dateien:** `frontend/package.json` (scripts), neue `frontend/vitest.config.js` (oder `vite.config.js` erweitern), `frontend/eslint.config.js`
- **Vorschlag A (empfohlen):** `vitest` + `@testing-library/react` + `jsdom` für Utils-Tests (`format.js`, `filesFilter.js`, `primaryColor.js`/`secondaryColor.js`, `radius.js`, `appSettings.js`) + `npm test`-Script. ESLint (`eslint`, `eslint-plugin-react`, `eslint-plugin-react-hooks`) + `npm run lint`.
- **Vorschlag B:** Zusätzlich Schritt für Schritt Richtung TypeScript migrieren (`allowJs: true`) + `tsc --noEmit` als Typecheck — größerer Refactor, aber langfristig konsistenter. Nicht Voraussetzung für die ersten Fixes.

### Fix 5 — Docstring vs. Code (Default-Sort)

- **Datei:** `frontend/src/api/files.js:42-48` (+ `appSettings.js:24`)
- **Vorschlag A (empfohlen):** Docstring korrigieren (`sort: … (Default finishedAt)`) und den Default als Named-Export-Konstante (`DEFAULT_SORT = 'finishedAt'`) aus `files.js` ableiten — Docstring und Code greifen dann auf dieselbe Quelle zu.
- **Vorschlag B:** Zusätzlich `appSettings.js` (Default `filesSortKey: 'finishedAt'`) und `FilesTable` auf die gemeinsame Konstante umstellen, damit Docstring, Code und UI-Defaults nicht auseinanderlaufen.

### Fix 6 — Secondary-Fallback-Hex veraltet

- **Datei:** `frontend/src/utils/secondaryColor.js:11`
- **Vorschlag A (empfohlen):** `SECONDARY_FALLBACK_HEX = '#ae09b4'` — exakt wie `variables.css` (`--color-secondary: #ae09b4`) behaupten, als Notfall-Fallback nur, falls CSS noch nicht geladen ist.
- **Vorschlag B:** Sync-Garantie testen: kleines Test-Skript (oder Vitest), das den Hex aus `variables.css` parst und gegen `PRIMARY_FALLBACK_HEX`/`SECONDARY_FALLBACK_HEX` prüft. Verhindert künftige Divergenz. Alternativ gemeinsamen Konstanten-Block in einer einzigen Datei (z. B. `style/tokens.js`) einführen.

### Fix 7 — UiSettings wirkt nicht live (File-List)

- **Dateien:** `frontend/src/components/files/FilesTable.jsx:180-184`, evtl. `FilesPage.jsx`
- **Vorschlag A (empfohlen):** `sort/dir/pageSize` direkt aus dem Store lesen (`useAppSettings()`), statt `useState`-Initialwert zu kopieren; Page-Reset (`page=1`) bei `sort`/`dir`/`pageSize`-Änderung in einen `useEffect` auslagern.
- **Vorschlag B:** Fortlaufende `applyEffect`-Variante: `useAppSettings()` von `FilesTable` aus abhören, bei Änderung `setSort/setDir/setPageSize` sowie Page-Reset triggern. Ist A, aber explizit statt implizit.

### Fix 8 — `useSettingsGroup` Effect-Toleranz

- **Datei:** `frontend/src/hooks/useSettingsGroup.js:26-29`
- **Vorschlag A (empfohlen):** `fieldKeys` als stabile Modul-/Konstanten-Referenz in den Kategorie-Komponenten definieren (kein Array in-render) — dann `eslint-disable` entfernen und deps `[settings, groupKey, fieldKeys]` aufnehmen.
- **Vorschlag B:** `fieldKeys` per `useMemo`/stabilem Getter in den Kategorie-Komponenten halten und im Effect deps belassen; alternativ `buildDraft` per `useCallback` stabilisieren und `setDraft` in einem separaten `useEffect([settings, groupKey, fieldKeysKey])` mit `JSON.stringify(fieldKeys)`-Schlüssel ausführen. Letztgenannte Lösung ist, wenn `fieldKeys` tatsächlich in-render entstehen sollte.

### Fix 9 — AboutPage i18n ohne Validierung

- **Datei:** `frontend/src/pages/AboutPage.jsx:9-12`
- **Vorschlag A (empfohlen):** Nach `t(..., { returnObjects: true })` Typ-/Struktur-Check hinzufügen (`typeof hero !== 'object' || !hero.name → fallback/null`) — bei Missmatch keine Komponente rendern, sondern verständliche Error-/Fallback-Ansicht.
- **Vorschlag B:** Locale-Parität per Test absichern (en/de/it laden, `about.hero`, `about.features.items`, `about.stack.items`, `about.contact.links` struktur­vergleichend prüfen) + Test-Skript. Baut auf Fix 4 (Vitest) auf.

### Fix 10 — WS-Fehler verschlucken

- **Dateien:** `frontend/src/hooks/useFilesStream.js:68`, `useLogStream.js:51`, `useDashboardStream.js:43`
- **Vorschlag A (empfohlen):** `error`-State um `lastMalformed` (Message-Count/`JSON.parse`-Fehlerrate) erweitern — UI-Fehleranzeige zeigt "Verbindung/Feed fehlerhaft" statt eines generischen `error`-Flags. Mindestens Dev-`console.warn` (einmalig) entfernen den "stummen" `catch`.
- **Vorschlag B:** Fehler sammeln und parallel ein `console.warn` mit `msg.type` + Inhalt ausgeben — hilft bei Debugging im Dev-Modus. Kein globales Error-Toast (zu laut).

### Fix 11 — `useFilesStream.progressLogs` Puffer ersetzt alte Zeilen

- **Datei:** `frontend/src/hooks/useFilesStream.js:47-55`
- **Vorschlag A (empfohlen):** Snapshot/update: Puffer **mergen** statt ersetzen — für jedes `jobId` im Snapshot die Progress-Lines ersetzen, die nicht im Snapshot vorkommen, behalten (alte Lines, die Realtime doppelt hätten anzeigen können). Dadurch werden Lines nicht verloren.
- **Vorschlag B:** Server sendet den diff bzw. `progress`-Message mit jedem `update`/`snapshot` statt den vollständigen Puffer; Frontend merged rein client-seitig (append-only mit `id`/`ts`-Dedupe). Größere Server-Änderung, aber saubere Architektur.

### Fix 12 — `useLogStream` update ersetzt letzte Zeile

- **Datei:** `frontend/src/hooks/useLogStream.js:48-50`
- **Vorschlag A (empfohlen):** Server-Protokoll klären: `update` eindeutig als "letzter Eintrag aktualisiert" dokumentieren + Implementierung dahingehend absichern: **nur ersetzen, wenn die letzte Zeile ein Match hat** (z. B. `ts`-Vergleich oder `id`-Feld), sonst anhängen.
- **Vorschlag B:** Server → Frontend-Protokoll auf `line` + `update` trennen: `update` = "letzte Eintrag geändert" (mit klaren Regeln in der Docstring), `line` = append. Alternativ: `update` aus dem Protokoll entfernen, durch append-only-`line` ersetzen.

### Fix 13 — `data-theme` Markup-Default + SSR-Fallback

- **Datei:** `frontend/index.html:2,8-19`
- **Vorschlag A (empfohlen):** Markup-Default wegnehmen (`data-theme` nicht in HTML) → Inline-Script setzt `data-theme` aus `localStorage['ui.theme']` oder `navigator.prefers-color-scheme` (Default: `dark`) **zuvor** → FOUC-Abhilfe bleibt wirksam + konsistent mit User-Präferenz.
- **Vorschlag B:** Markup-Default `data-theme="dark"` behalten + dokumentieren; nur `localStorage` im Script prüfen (aktuelles Vorgehen) — minimal. Als SSR-/Headless-Option reicht dies nicht, da das Script bei Server-Side-Rendering nicht ausgeführt wird. Bei Bedarf: SSR-Ready-Hydrate-Branch im React-App-Bootstrap.

### Fix 14 — `dist/` ignorieren (so soll es bleiben)

- **Datei:** `.gitignore`
- **Vorschlag A (empfohlen):** Keine Änderung — absichtliche Entscheidung. Optional Kommentar in `.gitignore` dokumentieren: `# Build-Output (dist) — wird nicht committed`.
- **Vorschlag B:** Optional: `dist/`-Snapshots in CI build-Outputs emittieren und dort publik machen (Artefakt), Repository bleibt sauber.

## Nicht ändern

- Server-Logik (`server/src/**`), Qdrant, Docling, Queue-Dispatcher.
- `package.json` `type: module`, Build-Config Base/outDir (`vite.config.js`).
- Tests: keine bestehenden Tests vorhanden — nicht aus bestehenden Tests entfernen (keine vorhanden).
- Diese Liste schlägt keine größeren Architektur-Änderungen vor (kein State-Library, kein TypeScript-Migration) — nur Tech-Debt-Reduktion.

## Verifikation

1. Nach den Fixes 1–6: `npm run build` + `npm run dev` in `frontend/` — Build grün, kein `console.log` mehr, CSP-Header korrekt.
2. Fix 4 (wenn implementiert): `npm test` (Vitest) — Utils-Tests grün; `npm run lint` — 0 Fehler.
3. Fix 7: `UiSettings`-Seite öffnen → Settings anpassen → `FilesTable` passt Sort/Dir/PageSize live an (kein Remount).
4. Fixes 11/12: LogsPage + FilesPage im Live-Modus öffnen, Disconnect/Reconnect → kein Verlust von Progress-Lines/Log-Zeilen.
5. Fix 13: `index.html` im Browser öffnen mit `localStorage['ui.theme'] = 'light'` → Light-Theme ohne Flicker; mit `dark` → Dark-Theme.
6. Fix 6: Test (Fix 6, Vorschlag B) gegen `variables.css` laufen lassen — Fallback-Hexes matchen.

## Aufwand

- Fixes 1, 2, 5, 6, 13 (klare Trivial-Fixes): < 1 Tag inkl. Verify.
- Fixes 3 (CSP), 4 (Tests/Lint), 11, 12 (WS-Protokoll): 1–3 Tage (mit Tests).
- Fixes 7, 8, 9, 10 (Verhaltens-Sicherheit + Validierung): 0,5–2 Tage.
- Fix 14 (Dokumentation): < 1 Stunde.
- Kein Breaking Change; Frontend-only; kein Server-/API-Änderung (außer Fix 11, wenn Server-Diff-Pfad gewählt).

## Empfohlene Reihenfolge

1. Fix 1 (Deps entfernen), 2 (Debug-Rest), 5 (Docstring), 6 (Fallback-Hex), 13 (data-theme) — Trivial, risikolos.
2. Fix 3 (CSP), 4 (Tests/Lint) — Grundlagen-Infrastruktur.
3. Fix 10 (WS-Fehler), 11 (progressLogs-Merge), 12 (useLogStream) — WS-Härtung.
4. Fix 7 (UiSettings live), 8 (useSettingsGroup), 9 (AboutPage-Validierung) — Verhaltens-Fixes.
5. Fix 14 (dist/-Dokumentation) — bewusst keine Änderung.
