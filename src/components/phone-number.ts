/**
 * What someone typed as a phone number, in the form the server takes. A bare ten-digit number is
 * a US one. Anything else is left for the field's own check.
 */
export function toE164(typed: string): string {
  const digits = typed.replace(/[\s().-]/g, "");
  if (/^[2-9]\d{9}$/.test(digits)) return `+1${digits}`;
  if (/^1[2-9]\d{9}$/.test(digits)) return `+${digits}`;
  return digits;
}

/** A number the way people read it aloud. The links around it keep the full form. */
export function readable(e164: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : e164;
}
