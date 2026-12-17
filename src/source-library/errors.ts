export const SOURCE_LIBRARY_STATUS = {
  SOURCE_NOT_FOUND: 404,
  SOURCE_EXISTS: 409,
  SOURCE_INVALID: 400,
  ASSET_NOT_FOUND: 404,
  ASSET_DUPLICATE: 409,
  ASSET_INVALID: 400,
  ASSET_INCOMPLETE: 409,
  ARCH_MISMATCH: 400,
  NO_ELF: 400,
  SOURCE_UPLOAD_FAILED: 502,
  FORBIDDEN: 403,
} as const;

export type SourceLibraryErrorCode = keyof typeof SOURCE_LIBRARY_STATUS;

export class SourceLibraryError extends Error {
  readonly status: number;
  constructor(readonly code: SourceLibraryErrorCode, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'SourceLibraryError';
    this.status = SOURCE_LIBRARY_STATUS[code];
  }
}