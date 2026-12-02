import { useEffect, useState } from 'react';

const defaultPromptValue = () => ({ enabled: true, description: '' });

export function defaultDraft(settings, catalog) {
  const prompts = settings?.mcp?.prompts || {};
  const list = Array.isArray(catalog) ? catalog : [];
  const draft = {};
  for (const entry of list) {
    const cfg = prompts[entry.name] || {};
    draft[entry.name] = {
      enabled: cfg.enabled !== false,
      description: cfg.description || '',
    };
  }
  return draft;
}

/**
 * Draft-State für den `prompts`-Baum unter `settings.mcp`.
 * Analog zu useMcpTools; teilt denselben `save`-Callback der Seite.
 *
 * @param {object|null} settings - Geladene Settings (von der Seite)
 * @param {Array} catalog - mcpPromptCatalog (read-only, aus GET /api/settings)
 */
export default function useMcpPrompts(settings, catalog) {
  const [draft, setDraft] = useState(() => defaultDraft(settings, catalog));

  // Bei Settings/Katalog-Änderung (z. B. nach Save) Draft neu initialisieren.
  useEffect(() => {
    setDraft(defaultDraft(settings, catalog));
  }, [settings, catalog]);

  const setPromptField = (name, patch) =>
    setDraft((d) => ({ ...d, [name]: { ...(d[name] || defaultPromptValue()), ...patch } }));

  // Reset only the description override (card stays enabled as toggled).
  const resetPrompt = (name) =>
    setDraft((d) => ({ ...d, [name]: { ...(d[name] || defaultPromptValue()), description: '' } }));

  const resetAll = () => setDraft(defaultDraft(settings, catalog));

  const setAll = (enabled) =>
    setDraft((d) => {
      const next = {};
      for (const name of Object.keys(d)) next[name] = { ...d[name], enabled };
      return next;
    });

  const buildPatch = () => ({ prompts: draft });

  return { draft, setPromptField, resetPrompt, resetAll, setAll, buildPatch };
}
