/**
 * An error the caller can fix. Its message is written for whoever made the
 * request (a person or an AI): it says what went wrong and how to correct it.
 */
export class UserError extends Error {
  override readonly name = 'UserError';

  constructor(
    message: string,
    /** invalid: the request must change; forbidden: not allowed for this person; not_found: does not exist for them. */
    readonly kind: 'invalid' | 'forbidden' | 'not_found' = 'invalid',
  ) {
    super(message);
  }
}

export function isUserError(err: unknown): err is UserError {
  return err instanceof UserError;
}
