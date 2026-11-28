import { useTranslation } from 'react-i18next';
import SettingsField from './SettingsField.jsx';
import SaveFooter from './SaveFooter.jsx';
import useSettingsGroup from '../../hooks/useSettingsGroup.js';

const FIELDS = [
  { key: 'api', type: 'select', label: 'settings.chat.api', options: ['openai', 'ollama'] },
  { key: 'url', type: 'text', label: 'settings.chat.url', hint: 'settings.chat.urlHint' },
  { key: 'model', type: 'text', label: 'settings.chat.model' },
  { key: 'key', type: 'password', label: 'settings.chat.key', hint: 'settings.chat.keyHint' },
  { key: 'statusPollIntervalSec', type: 'number', label: 'settings.chat.statusPollIntervalSec', hint: 'settings.chat.statusPollIntervalSecHint', min: 1, step: 1 },
  { key: 'systemPrompt', type: 'textarea', label: 'settings.chat.systemPrompt', hint: 'settings.chat.systemPromptHint' },
];
const FIELD_KEYS = FIELDS.map((f) => f.key);

export default function ChatSettings({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const { draft, setField, isLocked, handleSave, handleReset } =
    useSettingsGroup('chat', FIELD_KEYS, settings, save);

  return (
    <>
      <div className="settings__body">
        {loading && <p className="settings__loading">{t('settings.loading')}</p>}
        {!loading && (
          <div className="settings__panel">
            <div className="settings__panel-header">
              <h3>{t('settings.chat.title')}</h3>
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
          </div>
        )}
      </div>
      <SaveFooter error={error} saving={saving} saved={saved} onSave={handleSave} onReset={handleReset} />
    </>
  );
}
