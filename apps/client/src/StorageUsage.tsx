import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { HardDrive } from 'lucide-react';
import type { StorageUsage as Usage } from '@openwebprint/shared';
import { api } from './api';
import { formatDateTime, formatNumber, t } from './i18n';
import s from './App.module.css';

const pathLabels = {
  data: 'Application data',
  'current-scan': 'Current scan folder',
  'previous-scan': 'Previous scan folder',
};
function size(bytes: number) {
  let index = 0;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return `${formatNumber(bytes, { maximumFractionDigits: 1 })} ${units[index]}`;
}

export function StorageUsage({ folderRevision }: { folderRevision: number }) {
  const [usage, setUsage] = useState<Usage>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      let delay = 30_000;
      try {
        const result = await api<Usage>('/storage/usage', { signal: controller.signal });
        if (!controller.signal.aborted) {
          setUsage(result);
          setFailed(false);
          if (result.stale) delay = 5_000;
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void read(), delay);
      }
    }
    setUsage(undefined);
    setFailed(false);
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [folderRevision]);

  return (
    <section className={s.settingsCard} aria-labelledby="storage-usage-title">
      <div className={s.settingsTitle}>
        <HardDrive size={20} aria-hidden="true" />
        <h2 id="storage-usage-title">{t('Storage usage')}</h2>
      </div>
      {!usage &&
        (failed ? (
          <p role="status">{t('Storage measurements are unavailable.')}</p>
        ) : (
          <p role="status">{t('Checking storage…')}</p>
        ))}
      {usage && (
        <>
          <p>
            {t('Stored documents: {size}', { size: size(usage.documentBytes) })}{' '}
            {usage.documentsPartial && t('(partial estimate)')}
          </p>
          <p className={s.small}>
            {t(
              'Includes retained PDFs, scan images and previews; not the database or print spool.',
            )}
          </p>
          <ul className={s.storageVolumes}>
            {usage.volumes.map(({ paths, freeBytes, low }) => (
              <li key={paths[0].path}>
                <strong>
                  {freeBytes === null
                    ? t('Free space unavailable')
                    : t('{size} free on filesystem', { size: size(freeBytes) })}
                </strong>
                {low && <span className={s.error}> · {t('Low space')}</span>}
                <ul>
                  {paths.map(({ path, kind }) => (
                    <li key={path}>
                      {t(pathLabels[kind])}: <code>{path}</code>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
          {usage.volumesPartial && (
            <p className={s.small}>{t('Some previous scan folders may not be listed.')}</p>
          )}
          <p className={s.small}>
            {t('Measured: {date}', { date: formatDateTime(usage.measuredAt) })}
            {(usage.stale || failed) && ` · ${t('Out of date')}`}
          </p>
          {usage.volumes.some(({ low }) => low) && (
            <p className={s.warning}>
              {t('Free space before large scans or uploads. A job may still run out of space.')}
            </p>
          )}
          <p className={s.storageLinks}>
            <a href="#document-retention">{t('Document retention')}</a>
            <Link to="/jobs">{t('Manage documents in Jobs')}</Link>
          </p>
        </>
      )}
    </section>
  );
}
