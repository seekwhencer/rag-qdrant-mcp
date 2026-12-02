import { useTranslation } from 'react-i18next';
import SaveFooter from './SaveFooter.jsx';
import MarkdownInstructionsField from './MarkdownInstructionsField.jsx';
import useSettingsGroup from '../../hooks/useSettingsGroup.js';

export default function McpInstructionsSection({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const { draft, setField, isLocked, handleSave, handleReset } =
    useSettingsGroup('mcp', ['instructions'], settings, save);

  return (
    <>
      <div className="settings__body">
        {loading && <p className="settings__loading">{t('settings.loading')}</p>}
        {!loading && (
          <section className="settings__instructions-panel" aria-label={t('settings.mcp.instructions')}>
            <div className="settings__panel-header">
              <h3>{t('settings.mcp.instructions')}</h3>
            </div>
            <MarkdownInstructionsField
              value={draft?.instructions}
              locked={isLocked('instructions')}
              envName={settings?.envLocked?.mcp?.instructions}
              onChange={(v) => setField('instructions', v)}
            />
          </section>
        )}
      </div>
      <SaveFooter error={error} saving={saving} saved={saved} onSave={handleSave} onReset={handleReset} />
    </>
  );
}
