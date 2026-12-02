import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import Toggle from '../ui/Toggle.jsx';

const MAX_DESCRIPTION = 500;

export default function McpToolCard({ tool, state, onChange, onReset }) {
  const { t } = useTranslation();
  const enabled = state?.enabled !== false;
  const description = state?.description || '';
  const defaultDescription = tool.defaultDescription || '';
  const customized = description.trim() !== '' && description.trim() !== defaultDescription;

  const params = Array.isArray(tool.params) ? tool.params : [];
  const deps = Array.isArray(tool.requires) ? tool.requires : [];
  const id = `mcp-tool-desc-${tool.name}`;

  return (
    <article className={`settings__tool${enabled ? '' : ' is-disabled'}`}>
      <header className="settings__tool-header">
        <div className="settings__tool-name">
          <code className="settings__tool-name-text">{tool.name}</code>
          <span className={`settings__badge${enabled ? ' is-active' : ' is-inactive'}`}>
            {enabled ? t('settings.mcp.tools.active') : t('settings.mcp.tools.inactive')}
          </span>
        </div>
        <div className="settings__tool-toggle">
          <Toggle
            checked={enabled}
            onChange={(v) => onChange({ enabled: v })}
            id={`mcp-tool-enabled-${tool.name}`}
            name={`mcp-tool-${tool.name}`}
          />
        </div>
      </header>

      <div className="settings__tool-desc">
        <div className="settings__tool-desc-head">
          <label htmlFor={id}>{t('settings.mcp.tools.descriptionLabel')}</label>
          {customized && (
            <span className="settings__badge is-customized">{t('settings.mcp.tools.customized')}</span>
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
              <strong>{t('settings.mcp.tools.defaultsLabel')}:</strong> {defaultDescription}
            </span>
          )}
          <button
            type="button"
            className="settings__tool-reset"
            title={t('settings.mcp.tools.resetToDefaultHint')}
            aria-label={t('settings.mcp.tools.resetToDefaultHint')}
            onClick={onReset}
            disabled={!customized}
          >
            <RotateCcw size={14} />
            <span>{t('settings.mcp.tools.resetToDefault')}</span>
          </button>
        </div>
      </div>

      {(params.length > 0 || deps.length > 0 || tool.requiresImages) && (
        <footer className="settings__tool-meta">
          {params.length > 0 && (
            <span className="settings__meta-group">
              <span className="settings__meta-label">{t('settings.mcp.tools.paramsLabel')}:</span>
              {params.map((p) => (
                <code key={p.name} className="settings__chip">
                  {p.name}: {p.type}{p.required ? ' *' : ''}
                </code>
              ))}
            </span>
          )}
          {deps.length > 0 && (
            <span className="settings__meta-group">
              <span className="settings__meta-label">{t('settings.mcp.tools.dependenciesLabel')}:</span>
              {deps.map((d) => (
                <code key={d} className="settings__chip">{d}</code>
              ))}
            </span>
          )}
          {tool.requiresImages && (
            <span className="settings__tool-hint">{t('settings.mcp.tools.requiresImages')}</span>
          )}
        </footer>
      )}
    </article>
  );
}
