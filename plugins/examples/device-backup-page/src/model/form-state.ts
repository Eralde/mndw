import type {Settings} from './api';

/** What the form holds, as the user typed it. */
export interface FormValues {
  enabled: boolean;
  cron: string;
  keepText: string;
  disk: string;
  subfolder: string;
}

/** Spaces between fields and leading zeros ("03" for "3") do not make another schedule. */
export function normalizeCron(text: string): string {
  return text.trim().split(/\s+/u)
    .map((token) => token.replace(/\b0+(?=\d)/gu, ''))
    .join(' ');
}

/** The copies to keep as a number, or null while the text is not a whole number. "07" and "7" are the same value. */
function keepOf(text: string): number | null {
  const trimmed = text.trim();

  return /^\d+$/u.test(trimmed) ? Number(trimmed) : null;
}

/**
 * Whether every field holds the saved value. Values are compared, not the edits made: a change that is put back
 * leaves the form equal to what is saved. A copies text that is not a number differs from any saved value.
 */
export function sameAsSaved(form: FormValues, saved: Settings): boolean {
  return form.enabled === saved.enabled
    && normalizeCron(form.cron) === normalizeCron(saved.cron)
    && form.disk === saved.disk
    && form.subfolder === saved.subfolder
    && keepOf(form.keepText) === saved.keepLocal;
}
