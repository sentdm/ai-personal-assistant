import type { ReactNode } from "react";

/** A page with one form in the middle, or a notice in its place. */
export function FormPage({ children }: { children: ReactNode }) {
  return (
    <main
      id="main"
      className="relative flex flex-1 flex-col items-center px-5 py-12 sm:px-8 sm:py-20"
    >
      <div
        aria-hidden="true"
        className="sent-dots pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_60%_60%_at_50%_30%,black_10%,transparent_100%)] opacity-45"
      />
      <div className="relative w-full max-w-md">{children}</div>
    </main>
  );
}

export const FORM_CARD =
  "flex flex-col gap-5 rounded-2xl border border-sent-border bg-sent-card p-6 sm:p-8";
