import { useSyncExternalStore } from 'react';
import { defaultPrimaryHue } from '../utils/primaryColor.js';
import { defaultSecondaryHue } from '../utils/secondaryColor.js';
import { defaultRadiusFactor } from '../utils/radius.js';

const KEY = 'rag-qdrant-mcp.appSettings';

// UI-Settings (nur Frontend, lokal im Browser):
// primaryHue:    Farbton (0-360); Sättigung + Helligkeit fix (s. primaryColor.js)
// secondaryHue:  Farbton (0-360); Sättigung + Helligkeit fix (s. secondaryColor.js)
// radiusFactor:  Roundness (0-1); skaliert --radius-* (s. radius.js)
// filesSortKey:  Standard-Sortierung der File-Liste (path|size|duration|finishedAt|status|lastEvent)
// filesSortDir:  Standard-Sortrichtung der File-Liste (asc|desc)
// filesPageSize: Standard-Seitenlänge der File-Liste (10|20|50|100|0, 0=alle)
//
// Defaults werden LAZY berechnet (erster Zugriff, nicht Modul-Init), damit die
// CSS-Basisfarbe (Hue) schon geladen ist, wenn sie gelesen wird.
function computeDefaults() {
  return {
    primaryHue: defaultPrimaryHue(),
    secondaryHue: defaultSecondaryHue(),
    radiusFactor: defaultRadiusFactor(),
    // File-List-Defaults (Standard-Sortierung + Standard-Seitenlänge)
    filesSortKey: 'finishedAt',
    filesSortDir: 'desc',
    filesPageSize: 20,
  };
}

function read() {
  try {
    const raw = localStorage.getItem(KEY);
    const saved = raw ? JSON.parse(raw) : {};
    return { ...computeDefaults(), ...saved };
  } catch {
    return computeDefaults();
  }
}

let cache = null;
const listeners = new Set();

export function getAppSettings() {
  if (cache === null) cache = read();
  return cache;
}

export function setAppSettings(patch) {
  if (cache === null) cache = read();
  cache = { ...cache, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // localStorage nicht verfügbar (z. B. Private Mode) → nur In-Memory
  }
  listeners.forEach((listener) => listener());
}

export function resetAppSettings() {
  setAppSettings(computeDefaults());
}

export function subscribeAppSettings(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React-Hook: reagiert auf Änderungen der UI-Settings. */
export function useAppSettings() {
  return useSyncExternalStore(subscribeAppSettings, getAppSettings, getAppSettings);
}
