import { useEffect, useState } from 'react';

const defaultToolValue = () => ({ enabled: true, description: '' });

export function defaultDraft(settings, catalog) {
  const tools = settings?.mcp?.tools || {};
  const list = Array.isArray(catalog) ? catalog : [];
  const draft = {};
  for (const entry of list) {
    const cfg = tools[entry.name] || {};
    draft[entry.name] = {
      enabled: cfg.enabled !== false,
      description: cfg.description || '',
    };
  }
  return draft;
}

/**
 * Draft-State für den `tools`-Baum unter `settings.mcp`.
 * Neben `useSettingsGroup` (globale Gruppe) genutzt; beide teilen denselben
 * `save`-Callback der Seite.
 *
 * @param {object|null} settings - Geladene Settings (von der Seite)
 * @param {Array} catalog - mcpCatalog (read-only, aus GET /api/settings)
 */
export default function useMcpTools(settings, catalog) {
  const [draft, setDraft] = useState(() => defaultDraft(settings, catalog));

  // Bei Settings/Katalog-Änderung (z. B. nach Save) Draft neu initialisieren.
  useEffect(() => {
    setDraft(defaultDraft(settings, catalog));
  }, [settings, catalog]);

  const setToolField = (name, patch) =>
    setDraft((d) => ({ ...d, [name]: { ...(d[name] || defaultToolValue()), ...patch } }));

  // Reset only the description override (card stays enabled as toggled).
  const resetTool = (name) =>
    setDraft((d) => ({ ...d, [name]: { ...(d[name] || defaultToolValue()), description: '' } }));

  const resetAll = () => setDraft(defaultDraft(settings, catalog));

  const setAll = (enabled) =>
    setDraft((d) => {
      const next = {};
      for (const name of Object.keys(d)) next[name] = { ...d[name], enabled };
      return next;
    });

  const buildPatch = () => ({ tools: draft });

  return { draft, setToolField, resetTool, resetAll, setAll, buildPatch };
}
