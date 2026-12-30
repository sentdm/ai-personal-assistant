import type { ReactNode } from "react";
import Link from "next/link";
import { SITE } from "./site";

/** Says why a page has nothing to show, and what to do about it. */
export function Notice({
  title,
  children,
  actions,
  heading: Heading = "h2",
}: {
  title: string;
  children: ReactNode;
  actions?: ReactNode;
  /** `h1` when the page has no other heading. */
  heading?: "h1" | "h2";
}) {
  return (
    <div className="rounded-2xl border border-sent-border bg-sent-card px-6 py-8 sm:px-8">
      <Heading className="text-lg font-semibold text-sent-fg">{title}</Heading>
      <p className="mt-2 max-w-prose text-base leading-relaxed text-pretty text-sent-muted-fg">
        {children}
      </p>
      {actions && <div className="mt-5 flex flex-wrap gap-2.5">{actions}</div>}
    </div>
  );
}

/** For a deployment without a database and keys, such as the public demo. */
export function AccountsOff({ heading }: { heading?: "h1" }) {
  return (
    <Notice
      heading={heading}
      title="Accounts Are Off on This Site"
      actions={
        <>
          <Link href="/demo/plan-dinner" className="btn btn-primary">
            Try the Demo
          </Link>
          {SITE.repository && (
            <a
              href={`${SITE.repository}#deploy-your-own`}
              className="btn"
              target="_blank"
              rel="noopener noreferrer"
            >
              Deploy Your Own
            </a>
          )}
        </>
      }
    >
      Signing up needs a database and a Sent account, and this site isn’t
      connected to either. The demo works without them.
    </Notice>
  );
}

export function SignInFirst({ to }: { to: string }) {
  return (
    <Notice
      title={`Sign In to ${to}`}
      actions={
        <>
          <Link href="/signin" className="btn btn-primary">
            Sign In
          </Link>
          <Link href="/signup" className="btn">
            Create an Account
          </Link>
        </>
      }
    >
      This page shows only what belongs to your own assistant.
    </Notice>
  );
}

export function Loading() {
  return (
    <p role="status" className="text-sm text-sent-muted-fg">
      Loading…
    </p>
  );
}
