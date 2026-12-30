"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { authClient } from "@/components/auth-client";
import { Field, FormError } from "@/components/field";
import { FORM_CARD } from "@/components/form-page";
import { FormValidationSync } from "@/components/form-validation-sync";

export function SignInForm() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    const { error: failed } = await authClient.signIn.email({
      email: String(form.get("email")),
      password: String(form.get("password")),
    });
    if (failed) {
      setBusy(false);
      setError(
        failed.status === 401
          ? "That email and password don’t match. Check both and try again."
          : "Couldn’t sign you in. Check your connection and try again.",
      );
      return;
    }
    router.push("/account");
    router.refresh();
  }

  return (
    <form id="signin-form" onSubmit={onSubmit} className={FORM_CARD}>
      <FormValidationSync formId="signin-form" />
      <div className="space-y-2">
        <h1 className="font-display text-4xl text-sent-fg">Sign In</h1>
        <p className="text-base text-sent-muted-fg">
          Manage your assistant, apps, and approvals.
        </p>
      </div>
      <Field
        id="signin-email"
        name="email"
        label="Email"
        error="Enter your full email address, such as you@example.com."
        type="email"
        inputMode="email"
        required
        spellCheck={false}
        autoCapitalize="none"
        autoComplete="email"
        placeholder="you@example.com…"
      />
      <Field
        id="signin-password"
        name="password"
        label="Password"
        error="Enter your password."
        type="password"
        required
        autoComplete="current-password"
      />
      {error && <FormError>{error}</FormError>}
      <button type="submit" disabled={busy} className="btn btn-primary">
        {busy ? "Signing In…" : "Sign In"}
      </button>
      <p className="text-sm text-sent-muted-fg">
        Need an account?{" "}
        <Link href="/signup" className="link">
          Create an Account
        </Link>
      </p>
    </form>
  );
}
