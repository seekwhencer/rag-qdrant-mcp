import { useTranslation } from 'react-i18next';
import { RotateCcw } from 'lucide-react';
import { useAppSettings, setAppSettings, resetAppSettings } from '../../services/appSettings.js';
import { primaryColorForHue } from '../../utils/primaryColor.js';
import { secondaryColorForHue } from '../../utils/secondaryColor.js';
import { radiusForFactor } from '../../utils/radius.js';
import Slider from '../ui/Slider.jsx';

export default function UiSettings() {
  const { t } = useTranslation();
  const appSettings = useAppSettings();

  return (
    <>
      <div className="settings__body">
        <div className="settings__panel">
          <div className="settings__panel-header">
            <h3>{t('settings.ui.title')}</h3>
          </div>
          <div className="settings__grid">
            <div className="settings__field">
              <Slider
                id="ui-primary"
                name="primaryHue"
                label={t('settings.fields.primaryHue')}
                value={appSettings.primaryHue}
                min={0}
                max={360}
                step={1}
                onChange={(v) => setAppSettings({ primaryHue: v })}
                previewStyle={{ backgroundColor: primaryColorForHue(appSettings.primaryHue) }}
                style={{ '--slider-accent': primaryColorForHue(appSettings.primaryHue) }}
              />
            </div>
            <div className="settings__field">
              <Slider
                id="ui-secondary"
                name="secondaryHue"
                label={t('settings.fields.secondaryHue')}
                value={appSettings.secondaryHue}
                min={0}
                max={360}
                step={1}
                onChange={(v) => setAppSettings({ secondaryHue: v })}
                previewStyle={{ backgroundColor: secondaryColorForHue(appSettings.secondaryHue) }}
                style={{ '--slider-accent': secondaryColorForHue(appSettings.secondaryHue) }}
              />
            </div>
            <div className="settings__field">
              <Slider
                id="ui-radius"
                name="radiusFactor"
                label={t('settings.fields.radiusFactor')}
                value={appSettings.radiusFactor}
                min={0}
                max={1}
                step={0.1}
                onChange={(v) => setAppSettings({ radiusFactor: v })}
                previewStyle={{ borderRadius: radiusForFactor(appSettings.radiusFactor) }}
              />
            </div>
            <div className="settings__field">
              <label htmlFor="ui-files-sort-key">{t('settings.fields.filesSortKey')}</label>
              <select
                id="ui-files-sort-key"
                className="select"
                value={appSettings.filesSortKey}
                onChange={(e) => setAppSettings({ filesSortKey: e.target.value })}
              >
                <option value="path">{t('files.files.path')}</option>
                <option value="size">{t('files.files.size')}</option>
                <option value="duration">{t('files.files.duration')}</option>
                <option value="finishedAt">{t('files.files.finishedAt')}</option>
                <option value="status">{t('files.files.status')}</option>
                <option value="lastEvent">{t('files.files.lastEvent')}</option>
              </select>
            </div>
            <div className="settings__field">
              <label htmlFor="ui-files-sort-dir">{t('settings.fields.filesSortDir')}</label>
              <select
                id="ui-files-sort-dir"
                className="select"
                value={appSettings.filesSortDir}
                onChange={(e) => setAppSettings({ filesSortDir: e.target.value })}
              >
                <option value="desc">{t('files.sort.desc')}</option>
                <option value="asc">{t('files.sort.asc')}</option>
              </select>
            </div>
            <div className="settings__field">
              <label htmlFor="ui-files-page-size">{t('settings.fields.filesPageSize')}</label>
              <select
                id="ui-files-page-size"
                className="select"
                value={appSettings.filesPageSize}
                onChange={(e) => setAppSettings({ filesPageSize: Number(e.target.value) })}
              >
                <option value={10}>10</option>
                <option value={20}>20</option>
                <option value={50}>50</option>
                <option value={100}>100</option>
                <option value={0}>{t('files.pageSize.all')}</option>
              </select>
            </div>
          </div>
        </div>
      </div>
      <div className="settings__footer">
        <span className="settings__saved">{t('settings.uiHint')}</span>
        <div className="settings__actions">
          <button type="button" className="btn btn--secondary" onClick={() => resetAppSettings()}>
            <RotateCcw size={16} />
            <span>{t('settings.reset')}</span>
          </button>
        </div>
      </div>
    </>
  );
}
