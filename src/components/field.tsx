import type { ComponentProps, ReactNode } from "react";

type InputProps = Omit<ComponentProps<"input">, "id" | "name">;

/**
 * A labelled input with its hint and error. The error shows once the browser finds the value
 * invalid, and `FormValidationSync` tells screen readers.
 */
export function Field({
  id,
  name,
  label,
  note,
  hint,
  error,
  className = "",
  ...input
}: InputProps & FieldText & { id: string; name: string }) {
  return (
    <FieldFrame {...{ id, label, note, hint, error }}>
      <input
        id={id}
        name={name}
        aria-describedby={hint ? `${id}-hint` : undefined}
        data-error={`${id}-error`}
        className={`sent-input w-full rounded-lg border px-3 py-2 text-base sm:text-sm ${className}`}
        {...input}
      />
    </FieldFrame>
  );
}

interface FieldText {
  label: string;
  /** Said after the label, such as “(optional)”. */
  note?: string;
  hint?: string;
  error: string;
}

/** The label, hint and error around any control. The control has to come first in `children`. */
export function FieldFrame({
  id,
  label,
  note,
  hint,
  error,
  children,
}: FieldText & { id: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 text-sm">
      <label htmlFor={id} className="font-medium text-sent-fg">
        {label}
        {note && (
          <span className="font-normal text-sent-muted-fg"> {note}</span>
        )}
      </label>
      {hint && (
        <span id={`${id}-hint`} className="-mt-1 text-sent-muted-fg">
          {hint}
        </span>
      )}
      <div>
        {children}
        <div id={`${id}-error`} className="field-error">
          {error}
        </div>
      </div>
    </div>
  );
}

/** What went wrong after submitting, next to the button that did it. */
export function FormError({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="rounded-lg bg-sent-danger-bg px-3 py-2 text-sm text-pretty text-sent-danger empty:hidden"
    >
      {children}
    </p>
  );
}
