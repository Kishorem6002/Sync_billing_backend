import { ErrorCodes, type ErrorCode } from "./error-codes";

/**
 * Expected, classified failure. `retryable` tells workers whether a retry can help:
 * business-rule failures are permanent and must not be retried.
 */
export class AppError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
    this.status = ErrorCodes[code].status;
    this.retryable = ErrorCodes[code].retryable;
  }
}

export const isAppError = (e: unknown): e is AppError => e instanceof AppError;
