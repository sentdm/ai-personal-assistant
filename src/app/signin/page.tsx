import { SignInForm } from "./sign-in-form";

export default function SignInPage() {
  return (
    <main className="relative flex flex-1 flex-col items-center justify-center px-5 py-12 sm:px-8">
      <div
        aria-hidden="true"
        className="sent-dots pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_60%_60%_at_50%_30%,black_10%,transparent_100%)] opacity-45"
      />
      <div className="relative w-full max-w-md space-y-6 rounded-2xl border border-sent-border bg-sent-card p-6 sm:p-8">
        <div>
          <h1 className="font-display text-3xl text-sent-fg">Sign in</h1>
          <p className="mt-1.5 text-sm text-sent-muted-fg">
            Manage your assistant, apps, and approvals.
          </p>
        </div>
        <SignInForm />
      </div>
    </main>
  );
}
