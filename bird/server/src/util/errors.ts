/**
 * Domain error carrying an HTTP status and a stable machine-readable code.
 * Messages are user-facing (Vietnamese) because clients display them verbatim.
 */
export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 500,
    public readonly details?: unknown,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'AppError';
  }
}

export const Errors = {
  badRequest: (message: string, details?: unknown) =>
    new AppError('BAD_REQUEST', message, 400, details),
  unauthorized: () => new AppError('UNAUTHORIZED', 'Thiếu hoặc sai token xác thực', 401),
  notFound: (what: string) => new AppError('NOT_FOUND', `Không tìm thấy ${what}`, 404),
  conflict: (code: string, message: string, details?: unknown) =>
    new AppError(code, message, 409, details),
  tooBusy: (message: string) => new AppError('QUEUE_FULL', message, 429),
  unavailable: (code: string, message: string, cause?: unknown) =>
    new AppError(code, message, 503, undefined, { cause }),
  forbidden: (code: string, message: string) => new AppError(code, message, 403),
};

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
