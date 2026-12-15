import type { ErrorCode } from "@nodera/contracts";

export class DomainError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly status: number,
    public readonly retryable = false,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DomainError";
  }

  static unauthenticated(message = "Authentication is required.") {
    return new DomainError("UNAUTHENTICATED", message, 401);
  }

  static forbidden(
    message = "You do not have permission to perform this action.",
    details?: Record<string, unknown>,
  ) {
    return new DomainError("FORBIDDEN", message, 403, false, details);
  }

  static notFound(message = "The requested record is unavailable.") {
    return new DomainError("NOT_FOUND", message, 404);
  }

  static validation(message: string, details?: Record<string, unknown>) {
    return new DomainError("VALIDATION_FAILED", message, 422, false, details);
  }

  static conflict(
    code:
      | "VERSION_CONFLICT"
      | "IDEMPOTENCY_CONFLICT"
      | "TREE_CYCLE"
      | "CURSOR_EXPIRED"
      | "ARCHIVE_STATE_CONFLICT"
      | "DEPENDENCY_BLOCKED"
      | "DEPENDENCY_CYCLE"
      | "CLAIM_CONFLICT"
      | "REVIEW_REQUIRED",
    message: string,
    details?: Record<string, unknown>,
  ) {
    return new DomainError(code, message, 409, false, details);
  }
}
