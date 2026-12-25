import { AgentError } from '../types/errors.js';

export function assertSafeId(label: string, value: string): string {
  if (!value || value.length > 128) {
    throw new AgentError('STORAGE_ERROR', `Invalid ${label}: must be 1-128 characters.`);
  }
  if (value.includes('..') || value.includes('/') || value.includes('\\') || value.includes('\0')) {
    throw new AgentError(
      'STORAGE_ERROR',
      `Unsafe ${label} "${value}": path traversal characters are not allowed.`,
    );
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) {
    throw new AgentError(
      'STORAGE_ERROR',
      `Invalid ${label} "${value}": use only letters, digits, ".", "_", or "-".`,
    );
  }
  return value;
}
