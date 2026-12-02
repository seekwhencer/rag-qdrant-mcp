import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import SettingsSubNav from './SettingsSubNav.jsx';
import McpGeneralSection from './McpGeneralSection.jsx';
import McpInstructionsSection from './McpInstructionsSection.jsx';
import McpToolsSection from './McpToolsSection.jsx';
import McpPromptsSection from './McpPromptsSection.jsx';

const SECTIONS = [
  { id: 'mcp', label: 'settings.mcp.title', to: '/settings/mcp' },
  { id: 'instructions', label: 'settings.mcp.instructions', to: '/settings/mcp/instructions' },
  { id: 'tools', label: 'settings.mcp.tools.title', to: '/settings/mcp/tools' },
  { id: 'prompts', label: 'settings.mcp.prompts.title', to: '/settings/mcp/prompts' },
];

export default function McpSettings({ settings, loading, error, saving, saved, save }) {
  const { t } = useTranslation();
  const { sub } = useParams();
  const activeId = SECTIONS.some((s) => s.id === sub) ? sub : 'mcp';
  const items = SECTIONS.map((s) => ({ ...s, label: t(s.label) }));

  return (
    <>
      <SettingsSubNav items={items} activeId={activeId} ariaLabel={t('settings.mcp.title')} />
      {activeId === 'mcp' && (
        <McpGeneralSection settings={settings} loading={loading} error={error} saving={saving} saved={saved} save={save} />
      )}
      {activeId === 'instructions' && (
        <McpInstructionsSection settings={settings} loading={loading} error={error} saving={saving} saved={saved} save={save} />
      )}
      {activeId === 'tools' && (
        <McpToolsSection settings={settings} loading={loading} error={error} saving={saving} saved={saved} save={save} />
      )}
      {activeId === 'prompts' && (
        <McpPromptsSection settings={settings} loading={loading} error={error} saving={saving} saved={saved} save={save} />
      )}
    </>
  );
}
