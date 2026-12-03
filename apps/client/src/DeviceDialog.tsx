import { t, plural } from './i18n';
import { useState, type FormEvent } from 'react';
import { Check, Plus, Radar, ArrowLeft, Printer, ScanLine, AlertCircle } from 'lucide-react';
import type { Device, DeviceInput, DiscoveryResult } from '@openwebprint/shared';
import { api, post } from './api';
import { Modal, Spinner } from './ui';
import s from './App.module.css';
export function DeviceDialog({
  devices,
  demo,
  close,
  changed,
  onlyKind,
  device,
}: {
  devices: Device[];
  demo: boolean;
  close: () => void;
  changed: () => void;
  onlyKind?: DeviceInput['kind'];
  device?: Device;
}) {
  const [tab, setTab] = useState<'discover' | 'manual'>(device ? 'manual' : 'discover');
  const [result, setResult] = useState<DiscoveryResult>();
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState('');
  const [error, setError] = useState('');
  const [kind, setKind] = useState<DeviceInput['kind']>(device?.kind ?? onlyKind ?? 'printer');
  const [added, setAdded] = useState<string[]>([]);
  async function discover() {
    setBusy(true);
    setError('');
    try {
      setResult(await post<DiscoveryResult>('/devices/discover'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function save({ kind, ...settings }: DeviceInput) {
    setSaving(settings.address);
    setError('');
    try {
      if (device) {
        const { name, location, address } = device;
        await api(`/devices/${device.id}`, {
          method: 'PUT',
          body: JSON.stringify({ ...settings, previous: { name, location, address } }),
        });
      } else {
        await post('/devices', { ...settings, kind });
        setAdded((current) => [...current, settings.address]);
      }
      changed();
      if (tab === 'manual') close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving('');
    }
  }
  function manual(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    void save({
      kind,
      name: String(data.get('name')),
      address: String(data.get('address')),
      location: String(data.get('location')),
    });
  }
  return (
    <Modal
      title={device ? t('Edit device') : t('Add device')}
      subtitle={
        device
          ? device.name
          : demo
            ? t('Only simulated devices are available in demo mode.')
            : t('Printers and scanners compatible with CUPS or SANE.')
      }
      close={() => {
        if (!saving) close();
      }}
    >
      <div className={s.modalBody}>
        {!device && (
          <div className={s.tabs}>
            <button
              className={tab === 'discover' ? s.activeTab : ''}
              onClick={() => setTab('discover')}
            >
              <Radar size={16} />
              {t('Discover devices')}
            </button>
            <button
              className={tab === 'manual' ? s.activeTab : ''}
              onClick={() => setTab('manual')}
            >
              <Plus size={16} />
              {t('Add manually')}
            </button>
          </div>
        )}
        {error && (
          <p className={s.error} role="alert">
            {t(error)}
          </p>
        )}
        {tab === 'discover' ? (
          <>
            <div className={s.discoveryIntro}>
              <span className={s.radar}>
                <Radar size={36} strokeWidth={1.4} />
              </span>
              <h3>{busy ? t('Searching for devices…') : t('Find devices on your network')}</h3>
              <p>
                {demo
                  ? t('Find the prepared demo devices.')
                  : t('Searches mDNS, CUPS and SANE. This can take up to 35 seconds.')}
              </p>
              <button
                className={s.primary}
                disabled={busy || !!saving}
                onClick={() => void discover()}
              >
                {busy ? <Spinner /> : <Radar size={17} />}{' '}
                {result ? t('Search again') : t('Search devices')}
              </button>
            </div>
            {result && (
              <div className={s.discoveryResults}>
                <span className={s.eyebrow}>
                  {plural(
                    '{count} DEVICE FOUND',
                    '{count} DEVICES FOUND',
                    result.devices.filter((d) => !onlyKind || d.kind === onlyKind).length,
                  )}
                </span>
                {result.hostDiscovery && (
                  <p className={s.small}>{t('Network discovery via macOS Bonjour.')}</p>
                )}
                {result.devices
                  .filter((d) => !onlyKind || d.kind === onlyKind)
                  .map((d) => {
                    const exists =
                      devices.some((existing) => existing.address === d.address) ||
                      added.includes(d.address);
                    const Icon = d.kind === 'printer' ? Printer : ScanLine;
                    return (
                      <div className={s.discoveryRow} key={`${d.kind}-${d.address}`}>
                        <Icon size={23} />
                        <div>
                          <h3>{d.name}</h3>
                          <p>{d.address}</p>
                        </div>
                        <button
                          className={s.secondary}
                          disabled={exists || !!saving}
                          onClick={() => void save(d)}
                        >
                          {saving === d.address ? (
                            <Spinner />
                          ) : exists ? (
                            <Check size={16} />
                          ) : (
                            <Plus size={16} />
                          )}{' '}
                          {exists ? t('Connected') : t('Add')}
                        </button>
                      </div>
                    );
                  })}
                {!result.devices.some((d) => !onlyKind || d.kind === onlyKind) && (
                  <p>{t('No devices found. Check the network or add an address manually.')}</p>
                )}
                {result.warnings.map((w) => (
                  <p className={s.warning} key={t(w)}>
                    <AlertCircle size={16} />
                    {t(w)}
                  </p>
                ))}
              </div>
            )}
          </>
        ) : (
          <form className={s.form} onSubmit={manual}>
            <div className={s.formGrid}>
              <label>
                {t('Device type')}
                <select
                  value={kind}
                  disabled={!!onlyKind || !!device}
                  onChange={(e) => setKind(e.target.value as DeviceInput['kind'])}
                >
                  <option value="printer">{t('Printer')}</option>
                  <option value="scanner">{t('Scanner')}</option>
                </select>
              </label>
              <label>
                {t('Name')}
                <input
                  name="name"
                  defaultValue={device?.name}
                  disabled={!!saving}
                  required
                  maxLength={80}
                  placeholder={t('Brother in the study')}
                />
              </label>
            </div>
            <label>
              {demo
                ? t('Demo address')
                : kind === 'printer'
                  ? t('IPP address or CUPS queue')
                  : t('SANE device ID')}
              <input
                name="address"
                defaultValue={device?.address}
                disabled={!!saving}
                required
                maxLength={512}
                placeholder={
                  demo
                    ? 'demo://mein-geraet'
                    : kind === 'printer'
                      ? 'ipp://192.168.1.50/ipp/print'
                      : 'airscan:e0:Brother MFC-L2750DW'
                }
              />
            </label>
            <label>
              {t('Location')} <span className={s.optional}>{t('optional')}</span>
              <input
                name="location"
                defaultValue={device?.location}
                disabled={!!saving}
                maxLength={80}
                placeholder={t('e.g. Study')}
              />
            </label>
            <p className={s.small}>
              {demo
                ? t('Demo devices do not connect to hardware.')
                : kind === 'printer'
                  ? t(
                      'Use IPP Everywhere / AirPrint, or an existing CUPS queue as cups://QUEUE. Configure models that require a driver in CUPS first.',
                    )
                  : t(
                      'Find the complete ID with scanimage -L. Depending on the model, scanners use eSCL, WSD or another installed SANE backend.',
                    )}
            </p>
            <div className={s.modalActions}>
              <button
                type="button"
                className={s.secondary}
                disabled={!!saving}
                onClick={() => (device ? close() : setTab('discover'))}
              >
                {!device && <ArrowLeft size={16} />}
                {device ? t('Cancel') : t('Back')}
              </button>
              <button className={s.primary} disabled={!!saving}>
                {saving ? <Spinner /> : device ? <Check size={16} /> : <Plus size={16} />}
                {device ? t('Save changes') : t('Add device')}
              </button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
