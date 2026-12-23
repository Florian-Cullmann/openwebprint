import { command, type Command } from './command.js';
import { CupsPrinterBackend, validatePrinterUri, type IppRequest } from './cups.js';
import { hostDiscovery } from './host-discovery.js';
import { networkPrinterDiscovery } from './mdns.js';
import { HardwareOrchestrator } from './orchestrator.js';
import { SaneScannerBackend, validateHostScanner } from './sane.js';
import type { DiscoverySource } from './types.js';

export { cupsIpp, validatePrinterUri, validateQueue, type IppRequest } from './cups.js';
export { validateHostScanner, validateScanner } from './sane.js';

function hostSnapshot(path: string): DiscoverySource {
  return {
    discover: () =>
      hostDiscovery(path, (address, kind) =>
        kind === 'printer' ? validatePrinterUri(address) : validateHostScanner(address),
      ),
  };
}

// CUPS + SANE: the backend set for Linux, macOS and the Docker image.
export class HardwareProvider extends HardwareOrchestrator {
  constructor(
    server: string,
    run: Command = command,
    request?: IppRequest,
    hostDiscoveryFile?: string,
  ) {
    super({
      printers: [new CupsPrinterBackend(server, run, request)],
      scanners: [new SaneScannerBackend(run)],
      discovery: [
        networkPrinterDiscovery,
        ...(hostDiscoveryFile ? [hostSnapshot(hostDiscoveryFile)] : []),
      ],
    });
  }
}
