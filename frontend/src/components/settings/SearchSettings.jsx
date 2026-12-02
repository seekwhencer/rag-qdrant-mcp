import { useTranslation } from 'react-i18next';
import SettingsField from './SettingsField.jsx';
import SaveFooter from './SaveFooter.jsx';
import useSettingsGroup from '../../hooks/useSettingsGroup.js';

// Root-Level-Feld (wird nie in der 'search'-Gruppe gespeichert).
const TOPK_FIELD = {
  key: 'searchTopK',
  type: 'number',
  label: 'settings.search.topK',
  hint: 'settings.search.topKHint',
  min: 1,
  step: 1,
};

const FIELDS = [
  { key: 'rerankEnabled', type: 'checkbox', label: 'settings.search.rerankEnabled', hint: 'settings.search.rerankEnabledHint' },
  { key: 'rerankBoost', type: 'number', label: 'settings.search.rerankBoost', hint: 'settings.search.rerankBoostHint', min: 0, step: 0.01 },
  { key: 'citationEnabled', type: 'checkbox', label: 'settings.search.citationEnabled', hint: 'settings.search.citationEnabledHint' },
];
const FIELD_KEYS = FIELDS.map((f) => f.key);

export default function SearchSettings({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const {
    draft: topKDraft,
    setField: setTopKField,
    isLocked: isTopKLocked,
    handleReset: resetTopK,
  } = useSettingsGroup('root', ['searchTopK'], settings, save);
  const {
    draft,
    setField,
    isLocked,
    handleReset: resetSearch,
  } = useSettingsGroup('search', FIELD_KEYS, settings, save);

  const handleSave = async () => {
    if (!draft || !topKDraft) return;
    await save({
      searchTopK: topKDraft.searchTopK,
      search: { ...draft },
    });
  };

  const handleReset = () => {
    resetTopK();
    resetSearch();
  };

  return (
    <>
      <div className="settings__body">
        {loading && <p className="settings__loading">{t('settings.loading')}</p>}
        {!loading && (
          <div className="settings__panel">
            <div className="settings__panel-header">
              <h3>{t('settings.search.title')}</h3>
            </div>
            <div className="settings__grid">
              <SettingsField
                field={TOPK_FIELD}
                value={topKDraft?.searchTopK}
                onChange={(v) => setTopKField('searchTopK', v)}
                locked={isTopKLocked('searchTopK')}
              />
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
