import { useTranslation } from 'react-i18next';
import SettingsField from './SettingsField.jsx';
import SaveFooter from './SaveFooter.jsx';
import useSettingsGroup from '../../hooks/useSettingsGroup.js';

const FIELDS = [
  { key: 'enabled', type: 'checkbox', label: 'settings.mcp.enabled' },
  { key: 'path', type: 'text', label: 'settings.mcp.path', hint: 'settings.mcp.pathHint' },
  { key: 'allowedHosts', type: 'list', label: 'settings.mcp.allowedHosts', hint: 'settings.mcp.allowedHostsHint', placeholder: 'settings.mcp.allowedHostsPlaceholder' },
];
const FIELD_KEYS = FIELDS.map((f) => f.key);

export default function McpGeneralSection({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const { draft, setField, isLocked, handleSave, handleReset } =
    useSettingsGroup('mcp', FIELD_KEYS, settings, save);

  return (
    <>
      <div className="settings__body">
        {loading && <p className="settings__loading">{t('settings.loading')}</p>}
        {!loading && (
          <section className="settings__panel" aria-label={t('settings.mcp.title')}>
            <div className="settings__panel-header">
              <h3>{t('settings.mcp.title')}</h3>
            </div>
            <div className="settings__grid">
              {FIELDS.map((f) => (
                <SettingsField
                  key={f.key}
                  field={f}
                  value={draft?.[f.key]}
                  onChange={(v) => setField(f.key, v)}
                  locked={isLocked(f.key)}
                />
              ))}
            </div>
          </section>
        )}
      </div>
      <SaveFooter error={error} saving={saving} saved={saved} onSave={handleSave} onReset={handleReset} />
    </>
  );
}
