import type { HardwareReport } from '@openwebprint/shared';
import { powershell, type PowerShell } from './powershell.js';
import { LIST_PRINTERS } from './print-scripts.js';
import { LIST_SCANNERS } from './scan-scripts.js';

export async function checkWindowsHardware(run: PowerShell = powershell): Promise<HardwareReport> {
  const check = async (id: string, label: string, script: string) => {
    try {
      const found = (await run(script)) as Record<string, unknown[]>;
      return { id, label, state: found[id].length ? ('ok' as const) : ('empty' as const) };
    } catch {
      return { id, label, state: 'unavailable' as const };
    }
  };
  const checks = [
    await check('printers', 'Configured printer search', LIST_PRINTERS),
    await check('scanners', 'Scanner search', LIST_SCANNERS),
  ];
  return {
    checkedAt: new Date().toISOString(),
    platform: 'win32',
    method: 'source',
    ready: checks.every((c) => c.state !== 'unavailable'),
    checks,
    guidance:
      'Printing uses the printers installed in Windows. Scanning uses Windows Image Acquisition (WIA) and the manufacturer’s scanner driver.',
    note: 'Successful checks verify software access, not device compatibility. An empty search means no devices were found; no page was printed or scanned.',
  };
}
