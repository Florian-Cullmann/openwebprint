export class AppError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}
export const missingDevice = () => new AppError(404, 'Device not found.');

export const STORAGE_FULL =
  'Server storage is full or its quota was reached. Free space and try again.';
export const STORAGE_FULL_AFTER_PRINT =
  'Print status could not be saved because server storage is full. Check the printer before trying again.';

export class InsufficientStorageError extends AppError {
  constructor() {
    super(507, STORAGE_FULL);
  }
}

export function storageError(error: unknown): InsufficientStorageError | undefined {
  if (error instanceof InsufficientStorageError) return error;
  const { code, errcode } = (error ?? {}) as { code?: string; errcode?: number };
  if (
    code === 'ENOSPC' ||
    code === 'EDQUOT' ||
    (code === 'ERR_SQLITE_ERROR' && errcode !== undefined && (errcode & 255) === 13)
  )
    return new InsufficientStorageError();
}
