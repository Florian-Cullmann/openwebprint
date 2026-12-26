import { Bonjour } from 'bonjour-service';
import type { DeviceInput } from '@openwebprint/shared';
import { validatePrinterUri } from './cups.js';
import type { DiscoverySource } from './types.js';

function networkPrinters(): Promise<DeviceInput[]> {
  return new Promise((resolve, reject) => {
    const found = new Map<string, DeviceInput>();
    const bonjour = new Bonjour(undefined, () => {
      cleanup();
      reject(new Error('mDNS unavailable'));
    });
    let timer: ReturnType<typeof setTimeout>;
    const browsers: ReturnType<Bonjour['find']>[] = [];
    function cleanup() {
      clearTimeout(timer);
      browsers.forEach((b) => b.stop());
      bonjour.destroy();
    }
    for (const type of ['ipp', 'ipps']) {
      browsers.push(
        bonjour.find({ type }, (service) => {
          const host =
            service.addresses?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? service.host;
          const path = String(service.txt?.rp ?? 'ipp/print').replace(/^\/+/, '');
          try {
            const address = validatePrinterUri(`${type}://${host}:${service.port}/${path}`);
            found.set(address, {
              name: service.name.slice(0, 80),
              kind: 'printer',
              address,
              location: String(service.txt?.note ?? '').slice(0, 80),
            });
          } catch {
            /* Ignore malformed network advertisements. */
          }
        }),
      );
    }
    timer = setTimeout(() => {
      cleanup();
      resolve([...found.values()]);
    }, 4000);
  });
}

export const networkPrinterDiscovery: DiscoverySource = {
  async discover() {
    try {
      return { devices: await networkPrinters(), warnings: [] };
    } catch {
      return { devices: [], warnings: ['mDNS discovery is unavailable. Add devices manually.'] };
    }
  },
};
