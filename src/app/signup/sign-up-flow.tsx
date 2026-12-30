"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { SMS_CONSENT_VERSION } from "./sms-consent";
import { authClient } from "@/components/auth-client";
import { FormValidationSync } from "@/components/form-validation-sync";

const POLL_MS = 2_000;
/** The setup job gives up after about this long. */
const POLL_LIMIT_MS = 120_000;

interface SignUpFlowProps {
  signedInName?: string;
}

export function SignUpFlow({ signedInName }: SignUpFlowProps) {
  const router = useRouter();
  const [step, setStep] = useState<"account" | "phone" | "done" | "waitlist">(
    signedInName ? "phone" : "account",
  );
  const [name, setName] = useState(signedInName ?? "");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [phone, setPhone] = useState("");
  const [timeZone, setTimeZone] = useState("America/New_York");
  const [consentSms, setConsentSms] = useState(false);
  const [senderNumber, setSenderNumber] = useState<string | null>(null);
  const [setup, setSetup] = useState<"working" | "ready" | "slow">("working");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // The number is reserved before the agent exists, so wait for the agent.
  useEffect(() => {
    if (step !== "done" || setup !== "working") return;
    const startedAt = Date.now();
    const timer = setInterval(async () => {
      const res = await fetch("/api/signup", { cache: "no-store" }).catch(
        () => null,
      );
      const data = (await res?.json().catch(() => null)) as {
        ready?: boolean;
      } | null;
      if (data?.ready) setSetup("ready");
      else if (Date.now() - startedAt > POLL_LIMIT_MS) setSetup("slow");
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [step, setup]);

  async function createAccount(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const { error: err } = await authClient.signUp.email({
      name,
      email,
      password,
    });
    setBusy(false);
    if (err) {
      setError(err.message ?? "Could not create account.");
      return;
    }
    setStep("phone");
  }

  async function claimNumber(event: FormEvent) {
    event.preventDefault();
    // Email signup has already created the account. Skipping SMS sends no phone data.
    if (!consentSms) {
      router.replace("/account");
      router.refresh();
      return;
    }
    setBusy(true);
    setError(null);
    const res = await fetch("/api/signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        phone,
        name,
        timeZone,
        consentSms,
        consentVersion: SMS_CONSENT_VERSION,
      }),
    }).catch(() => null);
    if (!res) {
      setBusy(false);
      setError("Could not finish setup. Check your connection and try again.");
      return;
    }
    const data = (await res.json().catch(() => null)) as
      | { status: "provisioning"; senderNumber: string; ready: boolean }
      | { status: "waitlisted" }
      | { error: string }
      | null;
    setBusy(false);
    if (!res.ok || !data || "error" in data) {
      setError("Could not finish setup. Check your phone number.");
      return;
    }
    if (data.status === "waitlisted") {
      setStep("waitlist");
      return;
    }
    setSenderNumber(data.senderNumber);
    setSetup(data.ready ? "ready" : "working");
    setStep("done");
  }

  if (step === "waitlist") {
    return (
      <div className="space-y-2 rounded-xl border border-sent-border bg-sent-bg p-5">
        <p className="text-base font-medium text-sent-fg">
          You’re on the waitlist.
        </p>
        <p className="text-sm text-sent-muted-fg">
          Numbers are currently full. We’ll reach out as soon as one opens.
        </p>
      </div>
    );
  }

  if (step === "done" && senderNumber && setup !== "ready") {
    return (
      <div
        role="status"
        className="space-y-2 rounded-xl border border-sent-border bg-sent-bg p-5"
      >
        <p className="text-base font-medium text-sent-fg">
          {setup === "working"
            ? "Setting up your assistant…"
            : "Setup is taking longer than usual"}
        </p>
        <p className="text-sm text-sent-muted-fg">
          Your number will be{" "}
          <span className="font-mono text-sent-fg">{senderNumber}</span>.{" "}
          {setup === "working" ? (
            "This usually takes a few seconds."
          ) : (
            <>
              Don’t text it yet. Check{" "}
              <Link
                href="/account"
                className="font-medium text-sent-accent underline"
              >
                your account
              </Link>{" "}
              for its status.
            </>
          )}
        </p>
      </div>
    );
  }

  if (step === "done" && senderNumber) {
    return (
      <div className="space-y-4 rounded-xl border border-emerald-500/40 bg-emerald-500/5 p-5">
        <p className="text-base font-medium text-sent-fg">
          Your assistant is ready
        </p>
        <p className="text-sm text-sent-muted-fg">
          Your number is{" "}
          <span className="rounded border border-sent-border bg-sent-card px-1.5 py-0.5 font-mono font-semibold text-sent-fg">
            {senderNumber}
          </span>
          . Connect Google Calendar or Gmail, then text your number to start.
        </p>
        <div className="flex flex-wrap gap-2 pt-1 text-sm font-medium">
          <Link
            href="/integrations"
            className="rounded-lg bg-sent-accent px-3.5 py-2 text-sent-accent-fg transition-opacity hover:opacity-90"
          >
            Connect apps →
          </Link>
          <a
            href={`sms:${senderNumber}`}
            className="rounded-lg border border-sent-line-strong bg-sent-card px-3.5 py-2 text-sent-fg transition-colors hover:border-sent-fg"
          >
            Open Messages
          </a>
          <Link
            href="/account"
            className="rounded-lg px-3 py-2 text-sent-muted-fg hover:text-sent-fg"
          >
            Account
          </Link>
        </div>
      </div>
    );
  }

  if (step === "account") {
    return (
      <form
        id="signup-account-form"
        onSubmit={createAccount}
        className="flex flex-col gap-4"
      >
        <FormValidationSync formId="signup-account-form" />
        <div className="space-y-2">
          <p className="sent-eyebrow">Sent Assistant · Step 1 of 2</p>
          <h1 className="font-display text-3xl text-sent-fg">
            Create your account
          </h1>
          <p className="text-sm text-sent-muted-fg">
            You can turn on text messages in the next step.
          </p>
        </div>

        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="signup-name" className="font-medium text-sent-fg">
            Name
          </label>
          <input
            id="signup-name"
            type="text"
            required
            autoComplete="name"
            data-error="signup-name-error"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="sent-input rounded-lg border px-3 py-2 text-sm"
          />
          <div id="signup-name-error" className="field-error">
            <span role="img" aria-label="Error">
              !
            </span>{" "}
            Enter your name.
          </div>
        </div>

        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="signup-email" className="font-medium text-sent-fg">
            Email
          </label>
          <span id="signup-email-hint" className="text-xs text-sent-muted-fg">
            Example: you@example.com
          </span>
          <input
            id="signup-email"
            type="email"
            required
            autoComplete="email"
            aria-describedby="signup-email-hint"
            data-error="signup-email-error"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="sent-input rounded-lg border px-3 py-2 text-sm"
          />
          <div id="signup-email-error" className="field-error">
            <span role="img" aria-label="Error">
              !
            </span>{" "}
            Enter a valid email address.
          </div>
        </div>

        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="signup-password" className="font-medium text-sent-fg">
            Password
          </label>
          <span
            id="signup-password-hint"
            className="text-xs text-sent-muted-fg"
          >
            At least 8 characters.
          </span>
          <input
            id="signup-password"
            type="password"
            required
            minLength={8}
            autoComplete="new-password"
            aria-describedby="signup-password-hint"
            data-error="signup-password-error"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="sent-input rounded-lg border px-3 py-2 text-sm"
          />
          <div id="signup-password-error" className="field-error">
            <span role="img" aria-label="Error">
              !
            </span>{" "}
            Use at least 8 characters.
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
          {busy ? "Creating account…" : "Continue"}
        </button>

        <p className="text-sm text-sent-muted-fg">
          Already have an account?{" "}
          <Link
            href="/signin"
            className="font-medium text-sent-accent underline"
          >
            Sign in
          </Link>
        </p>
      </form>
    );
  }

  return (
    <form
      id="signup-phone-form"
      onSubmit={claimNumber}
      className="flex flex-col gap-4"
    >
      <FormValidationSync formId="signup-phone-form" />
      <div className="space-y-2">
        <p className="sent-eyebrow">Sent Assistant · Step 2 of 2</p>
        <h1 className="font-display text-3xl text-sent-fg">
          Text your personal assistant
        </h1>
        <p className="text-sm leading-relaxed text-sent-muted-fg">
          Your account is ready. Text messages are optional. You can turn them
          on later from your account.
        </p>
      </div>

      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor="signup-phone" className="font-medium text-sent-fg">
          Mobile number{" "}
          {!consentSms && (
            <span className="font-normal text-sent-muted-fg">(optional)</span>
          )}
        </label>
        <span id="signup-phone-hint" className="text-xs text-sent-muted-fg">
          Include your country code.
        </span>
        <input
          id="signup-phone"
          type="tel"
          required={consentSms}
          disabled={busy}
          pattern="\+[1-9]\d{7,14}"
          placeholder="+12125550100"
          autoComplete="tel"
          aria-describedby="signup-phone-hint"
          data-error="signup-phone-error"
          value={phone}
          onChange={(e) => {
            setPhone(e.target.value);
            setError(null);
          }}
          className="sent-input rounded-lg border px-3 py-2 font-mono text-sm"
        />
        <div id="signup-phone-error" className="field-error">
          <span role="img" aria-label="Error">
            !
          </span>{" "}
          Include your country code starting with +, like +12125550100.
        </div>
      </div>

      <div className="space-y-2.5 rounded-xl border border-sent-border bg-sent-bg p-4 text-sm leading-relaxed">
        <label
          htmlFor="signup-consent"
          className="sent-checkbox-label flex cursor-pointer items-start gap-3 text-sent-fg"
        >
          <input
            id="signup-consent"
            type="checkbox"
            disabled={busy}
            checked={consentSms}
            aria-describedby="signup-sms-details signup-sms-links"
            onChange={(e) => {
              setConsentSms(e.target.checked);
              setError(null);
            }}
            className="sent-checkbox mt-1 size-4 shrink-0"
          />
          <span>
            I agree to receive text messages from my Sent personal assistant,
            including replies, reminders and task updates I request.
          </span>
        </label>
        <p id="signup-sms-details" className="pl-7 text-sent-muted-fg">
          Message frequency varies. Message and data rates may apply. Reply{" "}
          <strong>STOP</strong> to opt out or <strong>HELP</strong> for help.
          Consent is not a condition of purchase.
        </p>
        <p
          id="signup-sms-links"
          className="flex flex-wrap gap-x-4 pl-7 font-medium text-sent-accent"
        >
          <a
            className="underline underline-offset-2"
            href="https://www.sent.dm/legal/terms-of-service"
            target="_blank"
            rel="noopener noreferrer"
          >
            Terms of Service
          </a>
          <a
            className="underline underline-offset-2"
            href="https://www.sent.dm/legal/privacy-policy"
            target="_blank"
            rel="noopener noreferrer"
          >
            Privacy Policy
          </a>
        </p>
      </div>

      {consentSms && (
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="signup-tz" className="font-medium text-sent-fg">
            Time zone
          </label>
          <span id="signup-tz-hint" className="text-xs text-sent-muted-fg">
            Reminders use this time zone.
          </span>
          <input
            id="signup-tz"
            type="text"
            required
            aria-describedby="signup-tz-hint"
            data-error="signup-tz-error"
            value={timeZone}
            onChange={(e) => setTimeZone(e.target.value)}
            className="sent-input rounded-lg border px-3 py-2 font-mono text-sm"
          />
          <div id="signup-tz-error" className="field-error">
            <span role="img" aria-label="Error">
              !
            </span>{" "}
            Enter a time zone.
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      <button
        type="submit"
        formNoValidate={!consentSms}
        disabled={busy}
        className="rounded-lg bg-sent-accent px-4 py-2.5 text-sm font-medium text-sent-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        {busy
          ? "Setting up…"
          : consentSms
            ? "Get my number"
            : "Continue without texts"}
      </button>
    </form>
  );
}
