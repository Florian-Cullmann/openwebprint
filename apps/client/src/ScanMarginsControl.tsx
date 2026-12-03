import { useEffect, useState } from 'react';
import { Ruler } from 'lucide-react';
import {
  MAX_SCAN_MARGIN_MM,
  hasScanMargins,
  scanMarginsSchema,
  supportsScanMargins,
  type ScanMargins,
  type ScanSources,
} from '@openwebprint/shared';
import { getLocale, t } from './i18n';
import { api, post } from './api';
import s from './App.module.css';

const EDGES = ['top', 'left', 'right', 'bottom'] as const;
type Edge = (typeof EDGES)[number];
const label = (edge: Edge) =>
  ({ top: t('Top'), left: t('Left'), right: t('Right'), bottom: t('Bottom') })[edge];
const draftOf = (margins?: ScanMargins) =>
  Object.fromEntries(EDGES.map((edge) => [edge, String(margins?.[edge] ?? 0)])) as Record<
    Edge,
    string
  >;

// Edges skipped at acquisition for the selected scanner and paper source, for
// example a flatbed's dark frame. Saved on the server and applied to every scan.
export function ScanMarginsControl({
  deviceId,
  deviceAddress,
  source,
  sources,
  feeder,
  disabled,
  saved,
}: {
  deviceId: string;
  deviceAddress: string;
  source: string;
  sources: ScanSources;
  feeder: boolean;
  disabled: boolean;
  saved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => draftOf(sources.margins));
  const [busy, setBusy] = useState<'measure' | 'save'>();
  const [error, setError] = useState('');
  // How the last measurement was confirmed, until the values are edited.
  const [measured, setMeasured] = useState<'measured' | 'checked' | 'raised'>();
  useEffect(() => {
    setEditing(false);
    setError('');
    setMeasured(undefined);
  }, [deviceId, deviceAddress, source]);
  // Hidden where the source cannot move its scan origin; saved edges are not applied there.
  if (!supportsScanMargins(sources)) return null;
  const margins = sources.margins;
  const mm = (value: number) =>
    new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(value);
  const body = { deviceAddress, source: source || undefined };
  const path = `/devices/${deviceId}/scan-margins`;
  async function measure() {
    setBusy('measure');
    setError('');
    setMeasured(undefined);
    try {
      const result = await post<{ margins: ScanMargins; checked: boolean; raised: boolean }>(
        `${path}/measure`,
        body,
      );
      setDraft(draftOf(result.margins));
      setMeasured(result.raised ? 'raised' : result.checked ? 'checked' : 'measured');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  }
  async function save() {
    const parsed = scanMarginsSchema.safeParse(
      Object.fromEntries(EDGES.map((edge) => [edge, Number(draft[edge].replace(',', '.'))])),
    );
    if (!parsed.success) {
      setError(t('Enter each edge between 0 and {max} mm.', { max: MAX_SCAN_MARGIN_MM }));
      return;
    }
    setBusy('save');
    setError('');
    try {
      await api(path, {
        method: 'PUT',
        body: JSON.stringify({ ...body, margins: parsed.data }),
      });
      saved();
      setEditing(false);
      setMeasured(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  }
  return (
    <div className={s.scanMargins}>
      <p className={s.small}>
        {hasScanMargins(margins)
          ? t('Skipped edges: {edges}.', {
              edges: EDGES.filter((edge) => margins[edge] > 0)
                .map((edge) => `${label(edge)} ${mm(margins[edge])} mm`)
                .join(' · '),
            })
          : t('The whole scan area is used. Skip edges to keep a dark scanner frame out.')}
      </p>
      {!editing ? (
        <button
          type="button"
          className={s.textButton}
          disabled={disabled}
          onClick={() => {
            setDraft(draftOf(margins));
            setEditing(true);
          }}
        >
          <Ruler size={14} />
          {t('Adjust edges')}
        </button>
      ) : (
        <fieldset className={s.scanMarginEditor} disabled={disabled || !!busy}>
          <legend>{t('Edges to skip (mm)')}</legend>
          <div className={s.scanMarginInputs}>
            {EDGES.map((edge) => (
              <label key={edge}>
                {label(edge)}
                <input
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={MAX_SCAN_MARGIN_MM}
                  step={0.1}
                  value={draft[edge]}
                  onChange={(e) => {
                    setDraft({ ...draft, [edge]: e.target.value });
                    setMeasured(undefined);
                  }}
                />
              </label>
            ))}
          </div>
          <p className={s.small}>
            {feeder
              ? t('To measure, load one blank white sheet into the feeder.')
              : t('To measure, leave the glass empty and close the lid.')}
          </p>
          {measured && (
            <p role="status" className={s.small}>
              {measured === 'raised'
                ? t(
                    'Measured and checked with test scans. This scanner ignores small edges, so some values are larger than the frame. Check them and save.',
                  )
                : measured === 'checked'
                  ? t('Measured and checked with a test scan. Check the values and save.')
                  : t('Measured. Check the values and save.')}
            </p>
          )}
          {busy === 'measure' && (
            <p role="status" className={s.small}>
              {t('Measuring the scanner frame. This can take a minute or two…')}
            </p>
          )}
          {error && (
            <p role="alert" className={s.error}>
              {t(error)}
            </p>
          )}
          <div className={s.scanMarginActions}>
            <button type="button" className={s.secondary} onClick={measure}>
              {t('Measure automatically')}
            </button>
            <button type="button" className={s.primary} onClick={save}>
              {t('Save edges')}
            </button>
            <button
              type="button"
              className={s.textButton}
              onClick={() => {
                setEditing(false);
                setError('');
                setMeasured(undefined);
              }}
            >
              {t('Cancel')}
            </button>
          </div>
        </fieldset>
      )}
    </div>
  );
}
