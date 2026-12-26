import type { Config } from '../config.js';
import { HardwareProvider } from './hardware.js';
import { HardwareOrchestrator } from './orchestrator.js';
import type { Provider } from './types.js';
import { WindowsPrinterBackend } from './windows/print.js';
import { WiaScannerBackend } from './windows/scan.js';

export function createHardwareProvider(
  config: Pick<Config, 'cupsServer' | 'hostDiscoveryFile'>,
  platform: NodeJS.Platform = process.platform,
): Provider {
  // Windows uses its own spooler and WIA; it has no CUPS or SANE tools.
  if (platform === 'win32')
    return new HardwareOrchestrator({
      printers: [new WindowsPrinterBackend()],
      scanners: [new WiaScannerBackend()],
    });
  return new HardwareProvider(config.cupsServer, undefined, undefined, config.hostDiscoveryFile);
}
