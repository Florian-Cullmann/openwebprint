import { AppError } from '../../errors.js';
import { command } from '../command.js';

// Values travel as environment variables, never as script text.
export type PowerShell = (
  script: string,
  env?: Record<string, string>,
  timeout?: number,
  signal?: AbortSignal,
) => Promise<unknown>;

const FAILURES: Record<string, string> = {
  'scanner-missing':
    'Windows no longer lists this scanner. Check its power and connection, then retry.',
  media: 'The printer does not support the selected paper size.',
  failed:
    'Windows could not complete the operation. Check that the device is powered on and reachable, then retry.',
};

export const wrap = (body: string) => `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
function Out-Result($value) { ConvertTo-Json -InputObject $value -Depth 6 -Compress }
try {
${body}
} catch {
  Out-Result @{ error = 'failed'; detail = "$($_.Exception.Message)" }
}`;

export function readResult(output: string): unknown {
  let result: { error?: string; detail?: string };
  try {
    result = JSON.parse(output.trim().split('\n').at(-1)!);
  } catch {
    throw new AppError(502, FAILURES.failed);
  }
  if (result.error) {
    // The server console only; clients receive the curated message.
    console.warn(`Windows hardware: ${result.detail ?? result.error}`);
    throw new AppError(502, FAILURES[result.error] ?? FAILURES.failed);
  }
  return result;
}

export const powershell: PowerShell = async (script, env, timeout = 30_000, signal) =>
  readResult(
    await command(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(wrap(script), 'utf16le').toString('base64'),
      ],
      timeout,
      signal,
      env,
    ),
  );
