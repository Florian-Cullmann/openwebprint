import { useCallback, useEffect, useRef, useState } from 'react';
import {
  blankPageSensitivities,
  type BlankPageCheck,
  type BlankPageSensitivity,
  type Job,
} from '@openwebprint/shared';
import { ApiError, api } from './api';

type Review =
  | { status: 'idle' }
  | { status: 'checking'; checked: number }
  | { status: 'ready'; pages: BlankPageCheck[] };

export function useBlankPageReview(job: Job | undefined, enabled: boolean, busy: boolean) {
  const id = job?.id;
  const revision = job?.scanRevision;
  const pageCount = job?.pages?.length ?? 0;
  const [state, setState] = useState<Review>({ status: 'idle' });
  const [sensitivity, setLevel] = useState<BlankPageSensitivity>('standard');
  const [selected, setSelected] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const stop = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);
  const clear = useCallback(() => {
    stop();
    setState({ status: 'idle' });
    setSelected([]);
    setNotice('');
    setError('');
  }, [stop]);

  useEffect(() => {
    clear();
    return stop;
  }, [id, revision, enabled, clear, stop]);

  const ready = state.status === 'ready';
  useEffect(() => {
    if (!ready || !enabled || busy || !id) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    function invalidate() {
      clear();
      setError('This scan changed. Reopen it before editing.');
    }
    const check = async () => {
      try {
        const current = await api<Job>(`/jobs/${id}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (
          current.scanRevision !== revision ||
          !current.hasFile ||
          current.status !== 'completed' ||
          current.recovery ||
          (current.expiresAt && Date.parse(current.expiresAt) <= Date.now())
        ) {
          invalidate();
          return;
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && [401, 404, 409, 410].includes(error.status)) {
          invalidate();
          return;
        }
      }
      timer = setTimeout(check, 5000);
    };
    timer = setTimeout(check, 5000);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [ready, enabled, busy, id, revision, clear]);

  async function analyze() {
    if (!enabled || busy || !id || !revision || active.current) return;
    clear();
    const controller = new AbortController();
    active.current = controller;
    setState({ status: 'checking', checked: 0 });
    try {
      const pages: BlankPageCheck[] = [];
      while (pages.length < pageCount) {
        const params = new URLSearchParams({ revision, offset: String(pages.length) });
        const batch = await api<BlankPageCheck[]>(`/scans/${id}/blank-pages?${params}`, {
          signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        if (!batch.length) throw new Error('This scan changed. Reopen it before editing.');
        pages.push(...batch);
        setState({ status: 'checking', checked: pages.length });
      }
      setState({ status: 'ready', pages });
    } catch (error) {
      if (!controller.signal.aborted) {
        setState({ status: 'idle' });
        setError((error as Error).message);
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  const candidates = new Set(
    state.status === 'ready'
      ? state.pages
          .filter(
            ({ suggestedAt }) =>
              suggestedAt &&
              blankPageSensitivities.indexOf(suggestedAt) <=
                blankPageSensitivities.indexOf(sensitivity),
          )
          .map(({ id }) => id)
      : [],
  );

  return {
    state,
    sensitivity,
    selected,
    candidates,
    notice,
    error,
    analyze,
    clear,
    cancel() {
      clear();
      setNotice('Blank page check canceled.');
    },
    setSensitivity(level: BlankPageSensitivity) {
      setLevel(level);
      setSelected([]);
    },
    toggle(id: string) {
      setSelected((previous) =>
        previous.includes(id) ? previous.filter((page) => page !== id) : [...previous, id],
      );
    },
  };
}
