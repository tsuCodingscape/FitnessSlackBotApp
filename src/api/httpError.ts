/**
 * An error with an HTTP status, for rules checked inside a transaction:
 * throwing rolls the transaction back, and errorHandler answers with this
 * status and message.
 */
export class HttpError extends Error {
  readonly expose = true;

  constructor(readonly status: number, message: string) {
    super(message);
  }
}
