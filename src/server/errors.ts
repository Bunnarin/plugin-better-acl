/** A request that must be rejected. `message` is an i18n key. */
export class AccessError extends Error {
  name = 'AccessError';

  constructor(
    readonly status: 400 | 403,
    readonly code: string,
    message: string,
    readonly args: Record<string, unknown> = {},
    readonly details: { ruleId?: string; fields?: string[] } = {},
  ) {
    super(message);
  }
}

export const forbidden = (path: string) =>
  new AccessError(403, 'READ_FORBIDDEN', 'No permission to read "{{path}}"', { path });

export const unknownPath = (path: string) =>
  new AccessError(400, 'UNKNOWN_FIELD', 'Unknown field or operator "{{path}}"', { path });

export const badRequest = (message: string, args: Record<string, unknown> = {}) =>
  new AccessError(400, 'BAD_REQUEST', message, args);
