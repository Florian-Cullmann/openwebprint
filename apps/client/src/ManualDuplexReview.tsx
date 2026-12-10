import { useState } from 'react';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { pairDuplexPages, type DuplexPairing, type Job } from '@openwebprint/shared';
import { formatDateTime, jobError, t } from './i18n';
import s from './App.module.css';

export type DraftAction = 'backs' | 'keep' | 'discard-backs' | 'discard';

export function ManualDuplexReview({
  job,
  busy,
  running,
  canceling,
  error,
  act,
  cancel,
  close,
}: {
  job: Job;
  busy: boolean;
  running: boolean;
  canceling: boolean;
  error: string;
  act: (action: DraftAction, pairing?: DuplexPairing) => void;
  cancel: () => void;
  close: () => void;
}) {
  const recovery = job.recovery!;
  const { pageIds, frontCount } = recovery.manualDuplex!;
  const [reverse, setReverse] = useState(false);
  const [rotation, setRotation] = useState<DuplexPairing['rotation']>(0);
  const [accepted, setAccepted] = useState(false);
  const [index, setIndex] = useState(0);
  const backCount = pageIds.length - frontCount;
  const pages = pageIds.map((id, i) => ({ id, number: recovery.pageNumbers[i] }));
  const pairs = pairDuplexPages(pages.slice(0, frontCount), pages.slice(frontCount), reverse);
  const pair = pairs[index];
  const locked = busy || running;
  const mismatch = frontCount !== backCount;
  const frontsOnly = !backCount && !!job.error && !running;
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  return (
    <div className={`${s.modalBody} ${s.scanLayout}`}>
      <section className={s.duplexPreview} aria-label={t('Paired page preview')}>
        <div className={s.duplexNavigation}>
          <h3 aria-live="polite">
            {t('Sheet {current} of {total}', { current: index + 1, total: pairs.length })}
          </h3>
          <button
            type="button"
            className={s.iconButton}
            aria-label={t('Previous sheet')}
            disabled={!index}
            onClick={() => setIndex(index - 1)}
          >
            <ArrowLeft size={17} />
          </button>
          <button
            type="button"
            className={s.iconButton}
            aria-label={t('Next sheet')}
            disabled={index + 1 >= pairs.length}
            onClick={() => setIndex(index + 1)}
          >
            <ArrowRight size={17} />
          </button>
        </div>
        <div className={s.duplexPair}>
          {(['front', 'back'] as const).map((side) => {
            const page = pair[side];
            const label = side === 'front' ? t('Front') : t('Back side');
            return (
              <figure key={side}>
                <figcaption>
                  {label}
                  {page && ` · ${page.number}`}
                </figcaption>
                <div>
                  {page ? (
                    <img
                      alt={label}
                      src={`/api/scans/${job.id}/draft/${page.id}?revision=${recovery.revision}`}
                      style={{ transform: `rotate(${side === 'back' ? rotation : 0}deg)` }}
                    />
                  ) : (
                    <span>{t('No page')}</span>
                  )}
                </div>
              </figure>
            );
          })}
        </div>
      </section>
      <section className={s.scanControls} aria-label={t('Manual two-sided scan')}>
        <div>
          <h3>{backCount ? t('Review page pairs') : t('Reload the feeder')}</h3>
          <p className={s.small}>
            {t('{fronts} fronts · {backs} backs', { fronts: frontCount, backs: backCount })}
          </p>
        </div>
        {!backCount && (
          <p>
            {t(
              'Turn the stack over and reload it with the unscanned sides facing the scanning side of the feeder. Keep the sheets together.',
            )}
          </p>
        )}
        {backCount > 0 && (
          <>
            <label>
              {t('Back-side order')}
              <select
                value={reverse ? 'reverse' : 'same'}
                disabled={locked}
                onChange={(e) => {
                  setReverse(e.target.value === 'reverse');
                  setAccepted(false);
                }}
              >
                <option value="same">{t('Same as fronts')}</option>
                <option value="reverse">{t('Reverse of fronts')}</option>
              </select>
            </label>
            <label>
              {t('Rotate backs clockwise')}
              <select
                value={rotation}
                disabled={locked}
                onChange={(e) => setRotation(Number(e.target.value) as DuplexPairing['rotation'])}
              >
                {[0, 90, 180, 270].map((value) => (
                  <option key={value} value={value}>
                    {value}°
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        {mismatch && (backCount > 0 || frontsOnly) && (
          <label className={s.scanDuplex}>
            <input
              type="checkbox"
              checked={accepted}
              disabled={locked}
              onChange={(e) => setAccepted(e.target.checked)}
            />
            {t('Keep all unmatched pages in the PDF')}
          </label>
        )}
        {(error || job.error) && (
          <p role="alert" className={s.error}>
            {error ? t(error) : jobError(job)}
          </p>
        )}
        <p className={s.small}>
          {t('You can reopen this draft until {date}.', {
            date: formatDateTime(recovery.expiresAt),
          })}
        </p>
        {!locked && backCount > 0 && (
          <button className={s.textButton} type="button" onClick={() => act('discard-backs')}>
            {t('Discard backs and reload')}
          </button>
        )}
        <div className={s.duplexActions}>
          <button className={s.secondary} type="button" onClick={close}>
            {t('Close')}
          </button>
          {frontsOnly && accepted && (
            <button
              className={s.primary}
              type="button"
              disabled={busy || confirmDiscard}
              onClick={() => act('keep', { reverse: false, rotation: 0, acceptUnmatched: true })}
            >
              {t('Save fronts only')}
            </button>
          )}
          {running ? (
            recovery.manualDuplex!.scanningBacks && (
              <button
                className={s.secondary}
                type="button"
                disabled={busy || canceling}
                onClick={cancel}
              >
                {t('Cancel scan')}
              </button>
            )
          ) : (
            <button
              type="button"
              className={s.primary}
              disabled={busy || confirmDiscard || (!!backCount && mismatch && !accepted)}
              onClick={() =>
                backCount
                  ? act('keep', { reverse, rotation, acceptUnmatched: accepted })
                  : act('backs')
              }
            >
              {backCount ? t('Save page pairs') : t('Scan backs')}
            </button>
          )}
        </div>
        {!running && (
          <div className={s.duplexActions}>
            {confirmDiscard && (
              <button
                type="button"
                className={s.secondary}
                disabled={busy}
                onClick={() => setConfirmDiscard(false)}
              >
                {t('Keep draft')}
              </button>
            )}
            <button
              type="button"
              className={s.textButton}
              disabled={busy}
              onClick={() => (confirmDiscard ? act('discard') : setConfirmDiscard(true))}
            >
              {confirmDiscard ? t('Confirm discard') : t('Discard draft')}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
