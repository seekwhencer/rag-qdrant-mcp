import { useNavigate } from 'react-router-dom';

/**
 * Wiederverwendbare Unternavigation unter der Hauptnavigation.
 * Rendert eine Zeile von Pill-Buttons; ein Eintrag = ein Ziel im aktuellen Kontext.
 *
 * @param {object} props
 * @param {Array<{id: string, label: string, to: string}>} props.items - Tab-Definitionen
 * @param {string} props.activeId - ID des aktiven Tabs
 * @param {string} [props.ariaLabel] - aria-label des nav-Elements
 */
export default function SettingsSubNav({ items, activeId, ariaLabel }) {
  const navigate = useNavigate();

  return (
    <nav className="settings__subnav" role="tablist" aria-label={ariaLabel}>
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="tab"
          aria-selected={activeId === item.id}
          className={`settings__subnav-item${activeId === item.id ? ' settings__subnav-item--active' : ''}`}
          onClick={() => navigate(item.to)}
        >
          {item.label}
        </button>
      ))}
    </nav>
  );
}
