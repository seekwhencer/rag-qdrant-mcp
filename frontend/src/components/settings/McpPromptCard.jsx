import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import Toggle from '../ui/Toggle.jsx';

const MAX_DESCRIPTION = 500;

export default function McpPromptCard({ prompt, state, onChange, onReset }) {
  const { t } = useTranslation();
  const enabled = state?.enabled !== false;
  const description = state?.description || '';
  const defaultDescription = prompt.defaultDescription || '';
  const customized = description.trim() !== '' && description.trim() !== defaultDescription;

  const params = Array.isArray(prompt.params) ? prompt.params : [];
  const id = `mcp-prompt-desc-${prompt.name}`;

  return (
    <article className={`settings__tool${enabled ? '' : ' is-disabled'}`}>
      <header className="settings__tool-header">
        <div className="settings__tool-name">
          <code className="settings__tool-name-text">{prompt.name}</code>
          <span className={`settings__badge${enabled ? ' is-active' : ' is-inactive'}`}>
            {enabled ? t('settings.mcp.prompts.active') : t('settings.mcp.prompts.inactive')}
          </span>
        </div>
        <div className="settings__tool-toggle">
          <Toggle
            checked={enabled}
            onChange={(v) => onChange({ enabled: v })}
            id={`mcp-prompt-enabled-${prompt.name}`}
            name={`mcp-prompt-${prompt.name}`}
          />
        </div>
      </header>

      <div className="settings__tool-desc">
        <div className="settings__tool-desc-head">
          <label htmlFor={id}>{t('settings.mcp.prompts.descriptionLabel')}</label>
          {customized && (
            <span className="settings__badge is-customized">{t('settings.mcp.prompts.customized')}</span>
          )}
        </div>
        <textarea
          id={id}
          className="settings__textarea"
          rows={2}
          maxLength={MAX_DESCRIPTION}
          placeholder={defaultDescription}
          value={description}
          onChange={(e) => onChange({ description: e.target.value })}
        />
        <div className="settings__tool-desc-foot">
          {customized && (
            <span className="settings__tool-default">
              <strong>{t('settings.mcp.prompts.defaultsLabel')}:</strong> {defaultDescription}
            </span>
          )}
          <button
            type="button"
            className="settings__tool-reset"
            title={t('settings.mcp.prompts.resetToDefaultHint')}
            aria-label={t('settings.mcp.prompts.resetToDefaultHint')}
            onClick={onReset}
            disabled={!customized}
          >
            <RotateCcw size={14} />
            <span>{t('settings.mcp.prompts.resetToDefault')}</span>
          </button>
        </div>
      </div>

      {params.length > 0 && (
        <footer className="settings__tool-meta">
          <span className="settings__meta-group">
            <span className="settings__meta-label">{t('settings.mcp.prompts.argumentsLabel')}:</span>
            {params.map((p) => (
              <code key={p.name} className="settings__chip">
                {p.name}{p.required ? ' *' : ''}
              </code>
            ))}
          </span>
        </footer>
      )}
    </article>
  );
}
