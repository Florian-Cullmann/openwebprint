import type { Config } from '../config.js';
import { HardwareProvider } from './hardware.js';
import { HardwareOrchestrator } from './orchestrator.js';
import type { Provider } from './types.js';

export function createHardwareProvider(
  config: Pick<Config, 'cupsServer' | 'hostDiscoveryFile'>,
  platform: NodeJS.Platform = process.platform,
): Provider {
  // Windows has no print or scan backend yet. Say so instead of probing for
  // CUPS/SANE tools that Windows does not provide. Demo mode is unaffected.
  if (platform === 'win32') return new HardwareOrchestrator({ printers: [], scanners: [] });
  return new HardwareProvider(config.cupsServer, undefined, undefined, config.hostDiscoveryFile);
}
