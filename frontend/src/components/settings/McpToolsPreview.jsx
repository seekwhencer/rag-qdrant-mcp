import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, Copy, Check } from 'lucide-react';
import { previewMcpTools } from '../../api/settings.js';

export default function McpToolsPreview({ draft }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const data = await previewMcpTools(draft);
        if (!cancelled) {
          setPreview(data);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(err.message || 'Preview failed');
      }
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [draft]);

  const json = preview ? JSON.stringify(preview, null, 2) : '';
  const toolCount = Array.isArray(preview?.tools) ? preview.tools.length : 0;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(json);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard nicht verfügbar (z. B. HTTP) — ohne Feedback
    }
  };

  return (
    <section className="settings__preview" aria-label={t('settings.mcp.tools.previewTitle')}>
      <button
        type="button"
        className="settings__preview-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="settings__preview-title">
          <Eye size={16} aria-hidden="true" />
          {t('settings.mcp.tools.previewTitle')}
        </span>
        <span className="settings__preview-badge">
          {toolCount > 0 ? t('settings.mcp.tools.previewToolCount', { count: toolCount }) : t('settings.mcp.tools.previewEmpty')}
        </span>
        <span className={`settings__preview-chevron${open ? ' is-open' : ''}`} aria-hidden="true">▾</span>
      </button>

      {open && (
        <div className="settings__preview-body">
          <p className="settings__hint">{t('settings.mcp.tools.previewHint')}</p>
          {error && <p className="settings__preview-error">{error}</p>}
          {!error && preview === null && <p className="settings__preview-loading">{t('settings.loading')}</p>}
          {!error && preview !== null && (
            <div className="settings__preview-code-wrap">
              <div className="settings__preview-code-head">
                <span className="settings__preview-code-label">tools/list</span>
                <button type="button" className="settings__preview-copy" onClick={copy} disabled={!json}>
                  {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  <span>{copied ? t('settings.mcp.tools.previewCopied') : t('settings.mcp.tools.previewCopy')}</span>
                </button>
              </div>
              {toolCount === 0 ? (
                <p className="settings__preview-empty-inline">{t('settings.mcp.tools.previewEmpty')}</p>
              ) : (
                <pre className="settings__preview-code"><code>{json}</code></pre>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
