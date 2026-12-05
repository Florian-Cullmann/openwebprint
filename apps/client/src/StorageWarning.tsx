import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { StorageAvailability } from '@openwebprint/shared';
import { api } from './api';
import { t } from './i18n';
import s from './App.module.css';

export function useStorageAvailability(operation: 'print' | 'scan', jobId?: string) {
  const query = new URLSearchParams({ operation });
  if (jobId) query.set('jobId', jobId);
  const url = '/storage/availability?' + query;
  const [result, setResult] = useState<{ url: string; status: StorageAvailability }>();
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function check() {
      if (pending) return;
      pending = true;
      try {
        const { status } = await api<{ status: StorageAvailability }>(url, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setResult({ url, status });
      } catch {
        if (!controller.signal.aborted) setResult({ url, status: 'unavailable' });
      } finally {
        pending = false;
      }
    }
    void check();
    const timer = setInterval(() => void check(), 15_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [url]);
  return result?.url === url ? result.status : undefined;
}

export function StorageWarning({ status }: { status?: StorageAvailability }) {
  if (!status || status === 'available') return null;
  return (
    <p className={s.warning} role="status">
      <AlertTriangle size={16} aria-hidden="true" />
      {status === 'low'
        ? t('Server storage is low. Free space before continuing; this job might not fit.')
        : t('Available storage could not be checked. This job might not fit.')}
    </p>
  );
}
