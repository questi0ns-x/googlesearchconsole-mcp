export type GscErrorCode =
  | 'NOT_AUTHENTICATED'
  | 'FORBIDDEN'
  | 'SITE_NOT_FOUND'
  | 'INVALID_ARGUMENT'
  | 'QUOTA_EXCEEDED'
  | 'RATE_LIMITED'
  | 'WRITE_DISABLED'
  | 'UPSTREAM';

/**
 * An error with a cause the model can explain and, when there is one, the
 * next step that fixes it. Messages must never contain credentials.
 */
export class GscError extends Error {
  readonly code: GscErrorCode;
  readonly action?: string;

  constructor(code: GscErrorCode, message: string, action?: string) {
    super(message);
    this.name = 'GscError';
    this.code = code;
    this.action = action;
  }
}
