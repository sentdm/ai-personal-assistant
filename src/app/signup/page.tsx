import { Suspense } from "react";
import { headers } from "next/headers";
import { resolveWebAccount } from "@/lib/auth/session";
import { getApp } from "@/lib/server";
import { SignUpFlow } from "./sign-up-flow";

async function SignUpBody() {
  const requestHeaders = await headers();
  let signedInName: string | undefined;
  try {
    const app = getApp();
    const account = await resolveWebAccount(app.db, requestHeaders, app.now());
    signedInName = account?.name;
  } catch {
    // Allow form to render even before all env vars exist.
  }
  return <SignUpFlow signedInName={signedInName} />;
}

export default function SignUpPage() {
  return (
    <main className="relative flex flex-1 flex-col items-center justify-center px-5 py-12 sm:px-8">
      <div
        aria-hidden="true"
        className="sent-dots pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_60%_60%_at_50%_30%,black_10%,transparent_100%)] opacity-45"
      />
      <div className="relative w-full max-w-md space-y-6 rounded-2xl border border-sent-border bg-sent-card p-6 sm:p-8">
        <div>
          <h1 className="font-display text-3xl text-sent-fg">
            Create your account
          </h1>
          <p className="mt-1.5 text-sm text-sent-muted-fg">
            Set up your account and get your assistant’s phone number.
          </p>
        </div>
        <Suspense
          fallback={<p className="text-sm text-sent-muted-fg">Loading…</p>}
        >
          <SignUpBody />
        </Suspense>
      </div>
    </main>
  );
}
