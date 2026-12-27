"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { authClient } from "@/components/auth-client";
import { FormValidationSync } from "@/components/form-validation-sync";

export function SignInForm() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const { error: err } = await authClient.signIn.email({ email, password });
    setBusy(false);
    if (err) {
      setError(err.message ?? "Sign in failed.");
      return;
    }
    router.push("/account");
    router.refresh();
  }

  return (
    <form id="signin-form" onSubmit={onSubmit} className="flex flex-col gap-4">
      <FormValidationSync formId="signin-form" />

      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor="signin-email" className="font-medium text-sent-fg">
          Email
        </label>
        <span id="signin-email-hint" className="text-xs text-sent-muted-fg">
          Format: you@example.com
        </span>
        <input
          id="signin-email"
          type="email"
          required
          autoComplete="email"
          aria-describedby="signin-email-hint"
          data-error="signin-email-error"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="sent-input rounded-lg border px-3 py-2 text-sm"
        />
        <div id="signin-email-error" className="field-error">
          <span role="img" aria-label="Error">
            !
          </span>{" "}
          Enter a valid email address such as you@example.com.
        </div>
      </div>

      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor="signin-password" className="font-medium text-sent-fg">
          Password
        </label>
        <input
          id="signin-password"
          type="password"
          required
          autoComplete="current-password"
          data-error="signin-password-error"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="sent-input rounded-lg border px-3 py-2 text-sm"
        />
        <div id="signin-password-error" className="field-error">
          <span role="img" aria-label="Error">
            !
          </span>{" "}
          Enter your password.
        </div>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={busy}
        className="rounded-lg bg-sent-accent px-4 py-2.5 text-sm font-medium text-sent-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        {busy ? "Signing in…" : "Sign in"}
      </button>

      <p className="text-sm text-sent-muted-fg">
        Need an account?{" "}
        <Link href="/signup" className="font-medium text-sent-accent underline">
          Sign up
        </Link>
      </p>
    </form>
  );
}
