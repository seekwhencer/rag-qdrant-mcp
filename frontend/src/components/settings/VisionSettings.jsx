import { useTranslation } from 'react-i18next';
import SettingsField from './SettingsField.jsx';
import SaveFooter from './SaveFooter.jsx';
import useSettingsGroup from '../../hooks/useSettingsGroup.js';

const FIELDS = [
  { key: 'api', type: 'select', label: 'settings.vision.api', options: ['openai', 'ollama'] },
  { key: 'url', type: 'text', label: 'settings.vision.url', hint: 'settings.vision.urlHint' },
  { key: 'model', type: 'text', label: 'settings.vision.model' },
  { key: 'key', type: 'password', label: 'settings.vision.key', hint: 'settings.vision.keyHint' },
  { key: 'statusPollIntervalSec', type: 'number', label: 'settings.vision.statusPollIntervalSec', hint: 'settings.vision.statusPollIntervalSecHint', min: 1, step: 1 },
  { key: 'analyzeImages', type: 'checkbox', label: 'settings.vision.analyzeImages', hint: 'settings.vision.analyzeImagesHint' },
  { key: 'analysisConcurrency', type: 'number', label: 'settings.vision.analysisConcurrency', hint: 'settings.vision.analysisConcurrencyHint', min: 1, max: 16, step: 1 },
  { key: 'analysisPollIntervalSec', type: 'number', label: 'settings.vision.analysisPollIntervalSec', hint: 'settings.vision.analysisPollIntervalSecHint', min: 1, step: 1 },
  { key: 'analysisMaxRetries', type: 'number', label: 'settings.vision.analysisMaxRetries', hint: 'settings.vision.analysisMaxRetriesHint', min: 0, step: 1 },
  { key: 'analysisRetryDelaySec', type: 'number', label: 'settings.vision.analysisRetryDelaySec', hint: 'settings.vision.analysisRetryDelaySecHint', min: 0, step: 1 },
  { key: 'analysisTimeoutSec', type: 'number', label: 'settings.vision.analysisTimeoutSec', hint: 'settings.vision.analysisTimeoutSecHint', min: 1, step: 1 },
  { key: 'analysisPrompt', type: 'textarea', label: 'settings.vision.analysisPrompt', hint: 'settings.vision.analysisPromptHint' },
  { key: 'analysisTemperature', type: 'number', label: 'settings.vision.analysisTemperature', hint: 'settings.vision.analysisTemperatureHint', min: 0, max: 2, step: 0.1 },
  {
    // Dreiergruppe: Max-Tokens-Limit pro Detailgrad der Bild-Re-Analyse.
    type: 'group',
    label: 'settings.vision.maxTokensGroup',
    fields: [
      { key: 'analysisMaxTokens', type: 'number', label: 'settings.vision.analysisMaxTokens', hint: 'settings.vision.analysisMaxTokensHint', min: 1, step: 1 },
      { key: 'analysisMaxTokensDetailed', type: 'number', label: 'settings.vision.analysisMaxTokensDetailed', hint: 'settings.vision.analysisMaxTokensDetailedHint', min: 1, step: 1 },
      { key: 'analysisMaxTokensExhaustive', type: 'number', label: 'settings.vision.analysisMaxTokensExhaustive', hint: 'settings.vision.analysisMaxTokensExhaustiveHint', min: 1, step: 1 }
    ]
  },
  { key: 'analysisIncludeContext', type: 'checkbox', label: 'settings.vision.analysisIncludeContext', hint: 'settings.vision.analysisIncludeContextHint' },
  { key: 'analysisIndexTargets', type: 'select', label: 'settings.vision.analysisIndexTargets', hint: 'settings.vision.analysisIndexTargetsHint', options: ['description', 'table', 'both'] },
  { key: 'analysisMaxImageBytes', type: 'number', label: 'settings.vision.analysisMaxImageBytes', hint: 'settings.vision.analysisMaxImageBytesHint', min: 1, step: 1 },
  { key: 'analysisMultipleTables', type: 'checkbox', label: 'settings.vision.analysisMultipleTables', hint: 'settings.vision.analysisMultipleTablesHint' },
  { key: 'resolveImageLinks', type: 'checkbox', label: 'settings.vision.resolveImageLinks', hint: 'settings.vision.resolveImageLinksHint' },
  { key: 'maxImagesPerResult', type: 'number', label: 'settings.vision.maxImagesPerResult', hint: 'settings.vision.maxImagesPerResultHint', min: 0, step: 1 },
  { key: 'linkFallbackPages', type: 'number', label: 'settings.vision.linkFallbackPages', hint: 'settings.vision.linkFallbackPagesHint', min: 0, step: 1 },
];
// Flache Liste aller Feld-Keys (Gruppen tragen ihre Unterfelder bei) —
// wird vom useSettingsGroup-Hook für Draft/Save/Env-Lock benötigt.
const FIELD_KEYS = FIELDS.flatMap((f) => (f.type === 'group' ? f.fields.map((sub) => sub.key) : [f.key]));

/** Rendert ein Settings-Feld oder eine Feldgruppe (fieldset + 3-spaltige Zeile). */
function SettingsEntry({ entry, draft, setField, isLocked }) {
  const { t } = useTranslation();
  if (entry.type === 'group') {
    return (
      <fieldset className="settings__fieldgroup">
        <legend>{t(entry.label)}</legend>
        <div className="settings__fieldgroup-row">
          {entry.fields.map((sub) => (
            <SettingsField
              key={sub.key}
              field={sub}
              value={draft?.[sub.key]}
              onChange={(v) => setField(sub.key, v)}
              locked={isLocked(sub.key)}
            />
          ))}
        </div>
      </fieldset>
    );
  }
  return (
    <SettingsField
      field={entry}
      value={draft?.[entry.key]}
      onChange={(v) => setField(entry.key, v)}
      locked={isLocked(entry.key)}
    />
  );
}

export default function VisionSettings({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const { draft, setField, isLocked, handleSave, handleReset } =
    useSettingsGroup('vision', FIELD_KEYS, settings, save);

  return (
    <>
      <div className="settings__body">
        {loading && <p className="settings__loading">{t('settings.loading')}</p>}
        {!loading && (
          <div className="settings__panel">
            <div className="settings__panel-header">
              <h3>{t('settings.vision.title')}</h3>
            </div>
            <div className="settings__grid">
              {FIELDS.map((f) => (
                <SettingsEntry
                  key={f.type === 'group' ? f.label : f.key}
                  entry={f}
                  draft={draft}
                  setField={setField}
                  isLocked={isLocked}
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
