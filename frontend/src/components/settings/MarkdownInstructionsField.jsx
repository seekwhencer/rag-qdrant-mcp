import { useTranslation } from 'react-i18next';
import MDEditor from '@uiw/react-md-editor';
import rehypeSanitize from 'rehype-sanitize';
import '@uiw/react-md-editor/markdown-editor.css';
import '@uiw/react-markdown-preview/markdown.css';
import EnvLockBadge from './EnvLockBadge.jsx';

export default function MarkdownInstructionsField({ value, locked, envName, onChange }) {
  const { t } = useTranslation();
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const len = (value || '').length;
  return (
    <div className="settings__instructions" data-color-mode={theme}>
      <div className="settings__instructions-header">
        <span>{locked && <EnvLockBadge envName={envName} />}</span>
      </div>
      <p className="settings__hint">{t('settings.mcp.instructionsHint')}</p>
      <MDEditor
        value={value || ''}
        onChange={(v) => onChange?.(v ?? '')}
        preview="live"
        disabled={Boolean(locked)}
        height={300}
        visibleDragbar={false}
        commandsFilter={(c) => (c.keyCommand === 'fullscreen' ? false : c)}
        textareaProps={{ placeholder: t('settings.mcp.instructionsPlaceholder') }}
        previewOptions={{ rehypePlugins: [[rehypeSanitize]], disallowedElements: ['style'] }}
      />
      <span className={`settings__hint ${len > 2000 ? 'settings__hint--warning' : ''}`}>
        {len > 2000
          ? t('settings.mcp.instructionsWarning')
          : t('settings.mcp.instructionsChars', { count: len })}
      </span>
    </div>
  );
}
