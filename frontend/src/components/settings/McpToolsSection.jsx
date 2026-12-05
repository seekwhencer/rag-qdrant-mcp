import { useTranslation } from 'react-i18next';
import SaveFooter from './SaveFooter.jsx';
import McpToolCard from './McpToolCard.jsx';
import McpToolsPreview from './McpToolsPreview.jsx';
import useMcpTools from '../../hooks/useMcpTools.js';

export default function McpToolsSection({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const catalog = Array.isArray(settings?.mcpCatalog) ? settings.mcpCatalog : [];
  const { draft, setToolField, resetTool, resetAll, setAll, buildPatch } =
    useMcpTools(settings, catalog);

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
          <section className="settings__tools" aria-label={t('settings.mcp.tools.title')}>
            <div className="settings__tools-header">
              <h3>{t('settings.mcp.tools.title')}</h3>
              <span className="settings__tools-badge">
                {t('settings.mcp.tools.activeCount', { active: activeCount, total: totalCount })}
              </span>
              <div className="settings__tools-actions">
                <button
                  type="button"
                  className="btn btn--secondary"
                  onClick={() => setAll(true)}
                  disabled={allActive}
                >
                  {t('settings.mcp.tools.activateAll')}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary"
                  onClick={() => setAll(false)}
                  disabled={allInactive}
                >
                  {t('settings.mcp.tools.deactivateAll')}
                </button>
              </div>
            </div>

            {!loading && totalCount > 0 && <McpToolsPreview draft={draft} />}

            {totalCount === 0 ? (
              <p className="settings__tools-empty">{t('settings.mcp.tools.empty')}</p>
            ) : (
              <div className="settings__tools-list">
                {catalog.map((tool) => (
                  <McpToolCard
                    key={tool.name}
                    tool={tool}
                    state={draft?.[tool.name]}
                    onChange={(patch) => setToolField(tool.name, patch)}
                    onReset={() => resetTool(tool.name)}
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
