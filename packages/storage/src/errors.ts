/** Work from a transaction that already rolled back. Running it alone would commit half of the transaction. */
export class TransactionClosedError extends Error {
  constructor(cause?: unknown) {
    super("The database transaction this call belongs to has already rolled back", { cause });
    this.name = "TransactionClosedError";
  }
}

/**
 * A unique, foreign-key, not-null or check violation, on either engine.
 * `message` keeps SQLite's text (`UNIQUE constraint failed: files.path, files.drive_id`).
 */
export class ConstraintError extends Error {
  constructor(
    readonly kind: "unique" | "foreign-key" | "not-null" | "check",
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = "ConstraintError";
  }
}

/** Whether `error` is a unique violation on a column of `table`. */
export function isUniqueViolation(error: unknown, table: string): boolean {
  return error instanceof ConstraintError && error.kind === "unique" && error.message.includes(`${table}.`);
}
