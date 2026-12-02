import { useTranslation } from 'react-i18next';
import SettingsField from './SettingsField.jsx';
import SaveFooter from './SaveFooter.jsx';
import useSettingsGroup from '../../hooks/useSettingsGroup.js';

const FIELDS = [
  { key: 'url', type: 'text', label: 'settings.docling.url', hint: 'settings.docling.urlHint', placeholder: 'settings.docling.urlPlaceholder' },
  { key: 'apiKey', type: 'password', label: 'settings.docling.apiKey', hint: 'settings.docling.apiKeyHint' },
  { key: 'statusPollIntervalSec', type: 'number', label: 'settings.docling.statusPollIntervalSec', hint: 'settings.docling.statusPollIntervalSecHint', min: 1, step: 1 },
  { key: 'timeoutSec', type: 'number', label: 'settings.docling.timeoutSec', hint: 'settings.docling.timeoutSecHint', min: 1, step: 1 },
  { key: 'maxTokens', type: 'number', label: 'settings.docling.maxTokens', hint: 'settings.docling.maxTokensHint', min: 0, step: 1 },
  { key: 'useMarkdownTables', type: 'checkbox', label: 'settings.docling.useMarkdownTables', hint: 'settings.docling.useMarkdownTablesHint' },
  { key: 'useMarkdownImages', type: 'checkbox', label: 'settings.docling.useMarkdownImages', hint: 'settings.docling.useMarkdownImagesHint' },
  { key: 'ocr', type: 'checkbox', label: 'settings.docling.ocr', hint: 'settings.docling.ocrHint' },
  { key: 'mergePeers', type: 'checkbox', label: 'settings.docling.mergePeers', hint: 'settings.docling.mergePeersHint' },
  { key: 'extractImages', type: 'checkbox', label: 'settings.docling.extractImages', hint: 'settings.docling.extractImagesHint' },
  { key: 'imagesScale', type: 'number', label: 'settings.docling.imagesScale', hint: 'settings.docling.imagesScaleHint', min: 0.1, step: 0.1 },
  { key: 'minImageWidth', type: 'number', label: 'settings.docling.minImageWidth', hint: 'settings.docling.minImageWidthHint', min: 0, step: 1 },
  { key: 'minImageHeight', type: 'number', label: 'settings.docling.minImageHeight', hint: 'settings.docling.minImageHeightHint', min: 0, step: 1 },
  { key: 'maxImagesPerFile', type: 'number', label: 'settings.docling.maxImagesPerFile', hint: 'settings.docling.maxImagesPerFileHint', min: 0, step: 1 },
  { key: 'batchSize', type: 'number', label: 'settings.docling.batchSize', hint: 'settings.docling.batchSizeHint', min: 1, max: 1000, step: 1 },
  { key: 'async', type: 'checkbox', label: 'settings.docling.async', hint: 'settings.docling.asyncHint' },
];
const FIELD_KEYS = FIELDS.map((f) => f.key);

export default function DoclingSettings({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const { draft, setField, isLocked, handleSave, handleReset } =
    useSettingsGroup('docling', FIELD_KEYS, settings, save);

  return (
    <>
      <div className="settings__body">
        {loading && <p className="settings__loading">{t('settings.loading')}</p>}
        {!loading && (
          <div className="settings__panel">
            <div className="settings__panel-header">
              <h3>{t('settings.docling.title')}</h3>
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
