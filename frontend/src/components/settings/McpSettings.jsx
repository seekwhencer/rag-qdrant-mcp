import { useTranslation } from 'react-i18next';
import SettingsField from './SettingsField.jsx';
import SaveFooter from './SaveFooter.jsx';
import McpToolCard from './McpToolCard.jsx';
import useSettingsGroup from '../../hooks/useSettingsGroup.js';
import useMcpTools from '../../hooks/useMcpTools.js';

const FIELDS = [
  { key: 'enabled', type: 'checkbox', label: 'settings.mcp.enabled' },
  { key: 'path', type: 'text', label: 'settings.mcp.path', hint: 'settings.mcp.pathHint' },
  { key: 'allowedHosts', type: 'list', label: 'settings.mcp.allowedHosts', hint: 'settings.mcp.allowedHostsHint', placeholder: 'settings.mcp.allowedHostsPlaceholder' },
];
const FIELD_KEYS = FIELDS.map((f) => f.key);

export default function McpSettings({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const { draft: globalDraft, setField, isLocked, handleReset: resetGlobal } =
    useSettingsGroup('mcp', FIELD_KEYS, settings, save);
  const catalog = Array.isArray(settings?.mcpCatalog) ? settings.mcpCatalog : [];
  const { draft: toolsDraft, setToolField, resetTool, resetAll, setAll, buildPatch } =
    useMcpTools(settings, catalog);

  const handleSave = async () => {
    if (!globalDraft || !toolsDraft) return;
    await save({
      mcp: {
        enabled: globalDraft.enabled,
        path: globalDraft.path,
        allowedHosts: globalDraft.allowedHosts,
        ...buildPatch(),
      },
    });
  };

  const handleReset = () => {
    resetGlobal();
    resetAll();
  };

  const activeCount = Object.values(toolsDraft || {}).filter((v) => v?.enabled !== false).length;
  const totalCount = catalog.length;
  const allActive = activeCount === totalCount && totalCount > 0;
  const allInactive = activeCount === 0 && totalCount > 0;

  return (
    <>
      <div className="settings__body">
        {loading && <p className="settings__loading">{t('settings.loading')}</p>}
        {!loading && (
          <>
            <div className="settings__panel">
              <div className="settings__panel-header">
                <h3>{t('settings.mcp.title')}</h3>
              </div>
              <div className="settings__grid">
                {FIELDS.map((f) => (
                  <SettingsField
                    key={f.key}
                    field={f}
                    value={globalDraft?.[f.key]}
                    onChange={(v) => setField(f.key, v)}
                    locked={isLocked(f.key)}
                  />
                ))}
              </div>
            </div>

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

              {totalCount === 0 ? (
                <p className="settings__tools-empty">{t('settings.mcp.tools.empty')}</p>
              ) : (
                <div className="settings__tools-list">
                  {catalog.map((tool) => (
                    <McpToolCard
                      key={tool.name}
                      tool={tool}
                      state={toolsDraft?.[tool.name]}
                      onChange={(patch) => setToolField(tool.name, patch)}
                      onReset={() => resetTool(tool.name)}
                    />
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
      <SaveFooter error={error} saving={saving} saved={saved} onSave={handleSave} onReset={handleReset} />
    </>
  );
}
