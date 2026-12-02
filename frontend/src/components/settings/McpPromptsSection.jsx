import { useTranslation } from 'react-i18next';
import SaveFooter from './SaveFooter.jsx';
import McpPromptCard from './McpPromptCard.jsx';
import useMcpPrompts from '../../hooks/useMcpPrompts.js';

export default function McpPromptsSection({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const catalog = Array.isArray(settings?.mcpPromptCatalog) ? settings.mcpPromptCatalog : [];
  const { draft, setPromptField, resetPrompt, resetAll, setAll, buildPatch } =
    useMcpPrompts(settings, catalog);

  const handleSave = async () => {
    if (!draft) return;
    await save({ mcp: buildPatch() });
  };

  const activeCount = Object.values(draft || {}).filter((v) => v?.enabled !== false).length;
  const totalCount = catalog.length;
  const allActive = activeCount === totalCount && totalCount > 0;
  const allInactive = activeCount === 0 && totalCount > 0;

  return (
    <>
      <div className="settings__body">
        {loading && <p className="settings__loading">{t('settings.loading')}</p>}
        {!loading && (
          <section className="settings__tools" aria-label={t('settings.mcp.prompts.title')}>
            <div className="settings__tools-header">
              <h3>{t('settings.mcp.prompts.title')}</h3>
              <span className="settings__tools-badge">
                {t('settings.mcp.prompts.activeCount', { active: activeCount, total: totalCount })}
              </span>
              <div className="settings__tools-actions">
                <button
                  type="button"
                  className="btn btn--secondary"
                  onClick={() => setAll(true)}
                  disabled={allActive}
                >
                  {t('settings.mcp.prompts.activateAll')}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary"
                  onClick={() => setAll(false)}
                  disabled={allInactive}
                >
                  {t('settings.mcp.prompts.deactivateAll')}
                </button>
              </div>
            </div>

            {totalCount === 0 ? (
              <p className="settings__tools-empty">{t('settings.mcp.prompts.empty')}</p>
            ) : (
              <div className="settings__tools-list">
                {catalog.map((prompt) => (
                  <McpPromptCard
                    key={prompt.name}
                    prompt={prompt}
                    state={draft?.[prompt.name]}
                    onChange={(patch) => setPromptField(prompt.name, patch)}
                    onReset={() => resetPrompt(prompt.name)}
                  />
                ))}
              </div>
            )}
          </section>
        )}
      </div>
      <SaveFooter error={error} saving={saving} saved={saved} onSave={handleSave} onReset={resetAll} />
    </>
  );
}
