const status = {
  MACHINE_OFFLINE: 503, UPLOAD_FAILED: 502, PARSE_EMPTY: 422, NUMA_UNAVAILABLE: 409,
  PATH_INVALID: 400, SERVER_MISMATCH: 409, INVALID_STATE: 409, RUN_NOT_FOUND: 404,
  INVALID_ARGUMENT: 400, SETUP_REQUIRED: 422, UPLOAD_CHANGED: 409, MODEL_KEY_UNAVAILABLE: 422,
  SOURCE_UNAVAILABLE: 409, BRANCH_UNAVAILABLE: 409,
} as const;
export type OptErrorCode = keyof typeof status;
export class OptRunError extends Error {
  readonly status: number;
  constructor(readonly code: OptErrorCode, message: string) { super(message); this.status = status[code]; }
}
