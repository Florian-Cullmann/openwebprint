import { useEffect, useRef, useState } from 'react';
import { t } from './i18n';
import s from './App.module.css';

export function ScanBlankPreview({
  url,
  number,
  back,
}: {
  url: string;
  number: number;
  back: () => void;
}) {
  const backButton = useRef<HTMLButtonElement>(null);
  const [actualSize, setActualSize] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    backButton.current?.focus();
  }, []);
  const title = t('Preview page {value1}', { value1: number });
  return (
    <div className={s.modalBody}>
      <div className={s.blankPageActions}>
        <button ref={backButton} type="button" className={s.secondary} onClick={back}>
          {t('Back to pages')}
        </button>
        <h3>{title}</h3>
        <button
          type="button"
          className={s.secondary}
          disabled={!loaded}
          onClick={() => setActualSize(!actualSize)}
        >
          {actualSize ? t('Fit page') : t('Show actual size')}
        </button>
      </div>
      {failed ? (
        <p role="alert" className={s.error}>
          {t('Page unavailable.')}
        </p>
      ) : (
        <>
          {!loaded && (
            <p role="status" className={s.small}>
              {t('Loading preview…')}
            </p>
          )}
          <div
            className={s.blankPageFullPreview}
            data-actual-size={actualSize}
            tabIndex={actualSize ? 0 : undefined}
            role={actualSize ? 'region' : undefined}
            aria-label={actualSize ? title : undefined}
          >
            <img
              src={url}
              alt={t('Scanned page {value1}', { value1: number })}
              onLoad={() => setLoaded(true)}
              onError={() => setFailed(true)}
            />
          </div>
        </>
      )}
    </div>
  );
}
