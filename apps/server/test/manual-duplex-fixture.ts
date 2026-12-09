import sharp from 'sharp';
import type { Device } from '@openwebprint/shared';
import { DemoProvider } from '../src/providers/demo.js';
import type { AcquisitionOptions } from '../src/providers/types.js';

interface Pass {
  side: 'Front' | 'Back';
  sheets: number[];
  outcome?: 'jam' | 'wait-for-cancel';
}

// Each original is visibly numbered. Its width also identifies it in the exported PDF.
export class ManualDuplexScanner extends DemoProvider {
  constructor(private passes: Pass[]) {
    super();
  }
  calls: { options: AcquisitionOptions; limit: number }[] = [];
  private entered!: () => void;
  readonly waiting = new Promise<void>((resolve) => {
    this.entered = resolve;
  });
  override async scan(
    _device: Device,
    output: string,
    options: AcquisitionOptions,
    limit = 100,
    signal?: AbortSignal,
  ) {
    const pass = this.passes.shift();
    if (!pass) throw new Error('Unexpected scan in fixture');
    this.calls.push({ options, limit });
    for (const [index, sheet] of pass.sheets.slice(0, limit).entries()) {
      const width = 300 + sheet + (pass.side === 'Back' ? 100 : 0);
      const ink = pass.side === 'Back' ? '#375e55' : '#354f72';
      await sharp(
        Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="440" viewBox="0 0 300 440" preserveAspectRatio="none">
        <rect width="300" height="440" fill="white"/><rect x="22" y="24" width="56" height="5" fill="${ink}"/>
        <g font-family="sans-serif" fill="${ink}"><text x="22" y="63" font-size="12">OPENWEBPRINT / SCAN SAMPLE</text>
        <text x="22" y="120" font-size="32">Sheet ${sheet}</text><text x="22" y="151" font-size="19">${pass.side}</text></g>
        <path d="M22 207h245M22 225h245M22 243h180M22 286h245M22 304h190" stroke="#d7dee2" stroke-width="4"/>
        <text x="22" y="404" font-family="sans-serif" font-size="11" fill="#586772">Two-pass feeder fixture</text></svg>`),
      )
        .png()
        .toFile(output.replace('%d', String(index + 1)));
    }
    if (pass.outcome === 'jam') throw new Error('The document feeder is empty.');
    if (pass.outcome === 'wait-for-cancel') {
      this.entered();
      signal!.throwIfAborted();
      await new Promise<void>((_, reject) =>
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }),
      );
    }
  }
}
