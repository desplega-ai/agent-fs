import { ValidationError } from "../errors.js";

/** The longest address that mail can be sent to (RFC 5321). */
const EMAIL_MAX = 254;
/**
 * Org and drive names. Not below EMAIL_MAX: a personal org is named after the
 * part of the email before the first "@".
 */
const NAME_MAX = 255;

export function assertEmailLength(email: string): void {
  if (email.length > EMAIL_MAX) {
    throw new ValidationError(`email must be at most ${EMAIL_MAX} characters`, { field: "email" });
  }
}

/** The name of an org or a drive. It comes from a JSON body, so its type is checked too. */
export function assertName(name: unknown): void {
  if (typeof name !== "string" || name.length > NAME_MAX) {
    throw new ValidationError(`name must be a string of at most ${NAME_MAX} characters`, { field: "name" });
  }
}
