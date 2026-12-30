"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { authClient } from "@/components/auth-client";
import { Field, FieldFrame, FormError } from "@/components/field";
import { FORM_CARD } from "@/components/form-page";
import { FormValidationSync } from "@/components/form-validation-sync";
import { readable, toE164 } from "@/components/phone-number";
import { SMS_CONSENT_VERSION } from "./sms-consent";

const POLL_MS = 2_000;
/** The setup job gives up after about this long. */
const POLL_LIMIT_MS = 120_000;

type Step =
  | { name: "account" }
  | { name: "phone" }
  | { name: "waitlist" }
  | { name: "setup"; number: string; state: "working" | "ready" | "slow" };

export function SignUpFlow({ signedInName }: { signedInName?: string }) {
  const [name, setName] = useState(signedInName);
  const [step, setStep] = useState<Step>(
    signedInName ? { name: "phone" } : { name: "account" },
  );

  switch (step.name) {
    case "account":
      return (
        <AccountForm
          onDone={(created) => {
            setName(created);
            setStep({ name: "phone" });
          }}
        />
      );
    case "phone":
      return <PhoneForm name={name ?? ""} onDone={setStep} />;
    case "waitlist":
      return (
        <div role="status" className={FORM_CARD}>
          <h1 className="font-display text-3xl text-sent-fg">
            You’re on the Waitlist
          </h1>
          <p className="text-base text-pretty text-sent-muted-fg">
            Every number is taken right now. We’ll reach out as soon as one
            opens.
          </p>
        </div>
      );
    case "setup":
      return (
        <Setup {...step} onChange={(state) => setStep({ ...step, state })} />
      );
  }
}

function AccountForm({ onDone }: { onDone: (name: string) => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name")).trim();
    setBusy(true);
    setError(null);
    const { error: failed } = await authClient.signUp.email({
      name,
      email: String(form.get("email")),
      password: String(form.get("password")),
    });
    setBusy(false);
    if (!failed) return onDone(name);
    setError(
      failed.code?.startsWith("USER_ALREADY_EXISTS")
        ? "That email already has an account. Sign in instead, or use another email."
        : (failed.message ??
            "Couldn’t create your account. Check your connection and try again."),
    );
  }

  return (
    <form id="signup-account-form" onSubmit={onSubmit} className={FORM_CARD}>
      <FormValidationSync formId="signup-account-form" />
      <div className="space-y-2">
        <p className="text-sm text-sent-muted-fg">Step 1 of 2</p>
        <h1 className="font-display text-4xl text-sent-fg">
          Create Your Account
        </h1>
        <p className="text-base text-sent-muted-fg">
          You can turn on text messages in the next step.
        </p>
      </div>
      <Field
        id="signup-name"
        name="name"
        label="Name"
        hint="What your assistant calls you."
        error="Enter your name."
        type="text"
        required
        maxLength={100}
        autoComplete="name"
      />
      <Field
        id="signup-email"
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
        id="signup-password"
        name="password"
        label="Password"
        hint="At least 8 characters."
        error="Use at least 8 characters."
        type="password"
        required
        minLength={8}
        autoComplete="new-password"
      />
      {error && <FormError>{error}</FormError>}
      <button type="submit" disabled={busy} className="btn btn-primary">
        {busy ? "Creating Account…" : "Create Account"}
      </button>
      <p className="text-sm text-sent-muted-fg">
        Already have an account?{" "}
        <Link href="/signin" className="link">
          Sign In
        </Link>
      </p>
    </form>
  );
}

const REFUSALS: Record<string, string> = {
  in_use:
    "That number or this login already has an assistant. Sign in to the account that uses it, or delete that account first.",
  invalid_body: "Check your phone number and time zone, then try again.",
  not_configured:
    "This site can’t hand out numbers yet. Your account is saved, so you can come back later.",
  unauthorized: "You were signed out. Sign in, then add your number again.",
};

function PhoneForm({
  name,
  onDone,
}: {
  name: string;
  onDone: (step: Step) => void;
}) {
  const router = useRouter();
  const [consentSms, setConsentSms] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function claimNumber(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Email signup has already created the account. Skipping SMS sends no phone data.
    if (!consentSms) {
      router.replace("/account");
      router.refresh();
      return;
    }
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    const response = await fetch("/api/signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        phone: form.get("phone"),
        name,
        timeZone: form.get("timeZone"),
        consentSms,
        consentVersion: SMS_CONSENT_VERSION,
      }),
    }).catch(() => null);
    const data = (await response?.json().catch(() => null)) as
      | { status: "provisioning"; senderNumber: string; ready: boolean }
      | { status: "waitlisted" }
      | { error: string }
      | null
      | undefined;
    setBusy(false);
    if (!data || "error" in data) {
      const why = data && REFUSALS[data.error];
      setError(
        why || "Couldn’t finish setup. Check your connection and try again.",
      );
    } else if (data.status === "waitlisted") {
      onDone({ name: "waitlist" });
    } else {
      onDone({
        name: "setup",
        number: data.senderNumber,
        state: data.ready ? "ready" : "working",
      });
    }
  }

  return (
    <form id="signup-phone-form" onSubmit={claimNumber} className={FORM_CARD}>
      <FormValidationSync formId="signup-phone-form" />
      <div className="space-y-2">
        <p className="text-sm text-sent-muted-fg">Step 2 of 2</p>
        <h1 className="font-display text-4xl text-sent-fg">
          Text Your Personal Assistant
        </h1>
        <p className="text-base leading-relaxed text-pretty text-sent-muted-fg">
          Your account is ready. Text messages are optional. You can turn them
          on later from your account.
        </p>
      </div>

      <Field
        id="signup-phone"
        name="phone"
        label="Mobile number"
        note={consentSms ? undefined : "(optional)"}
        hint="Outside the US, start with + and your country code."
        error="Enter the full number, such as +12125550100."
        type="tel"
        inputMode="tel"
        required={consentSms}
        disabled={busy}
        pattern="\+[1-9]\d{7,14}"
        placeholder="+12125550100…"
        autoComplete="tel"
        className="tabular-nums"
        onBlur={(event) => {
          event.target.value = toE164(event.target.value);
        }}
        onKeyDown={(event) => {
          // Enter submits without leaving the field first.
          if (event.key === "Enter")
            event.currentTarget.value = toE164(event.currentTarget.value);
        }}
      />

      <div className="space-y-2.5 rounded-xl border border-sent-border bg-sent-bg p-4 text-sm leading-relaxed">
        <label
          htmlFor="signup-consent"
          className="sent-checkbox-label flex cursor-pointer items-start gap-3 text-sent-fg"
        >
          <input
            id="signup-consent"
            name="consentSms"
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
          className="flex flex-wrap gap-x-4 pl-7 font-medium"
        >
          <a
            className="link"
            href="https://www.sent.dm/legal/terms-of-service"
            target="_blank"
            rel="noopener noreferrer"
          >
            Terms of Service
          </a>
          <a
            className="link"
            href="https://www.sent.dm/legal/privacy-policy"
            target="_blank"
            rel="noopener noreferrer"
          >
            Privacy Policy
          </a>
        </p>
      </div>

      {consentSms && <TimeZoneField disabled={busy} />}
      {error && <FormError>{error}</FormError>}

      <button
        type="submit"
        formNoValidate={!consentSms}
        disabled={busy}
        className="btn btn-primary"
      >
        {busy
          ? "Setting Up…"
          : consentSms
            ? "Get My Number"
            : "Continue Without Texts"}
      </button>
    </form>
  );
}

/** Rendered only after the visitor agrees, so it always runs in their browser. */
function TimeZoneField({ disabled }: { disabled: boolean }) {
  const [zones] = useState(() => {
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const all = Intl.supportedValuesOf("timeZone");
    return { own, all: all.includes(own) ? all : [own, ...all] };
  });
  return (
    <FieldFrame
      id="signup-tz"
      label="Time zone"
      hint="Reminders use this time zone."
      error="Choose a time zone."
    >
      <select
        id="signup-tz"
        name="timeZone"
        required
        disabled={disabled}
        defaultValue={zones.own}
        aria-describedby="signup-tz-hint"
        data-error="signup-tz-error"
        className="sent-input w-full rounded-lg border px-3 py-2 text-base sm:text-sm"
      >
        {zones.all.map((zone) => (
          <option key={zone} value={zone}>
            {zone.replaceAll("_", " ")}
          </option>
        ))}
      </select>
    </FieldFrame>
  );
}

function Setup({
  number,
  state,
  onChange,
}: {
  number: string;
  state: "working" | "ready" | "slow";
  onChange: (state: "ready" | "slow") => void;
}) {
  // The number is reserved before the agent exists, so wait for the agent.
  useEffect(() => {
    if (state !== "working") return;
    const startedAt = Date.now();
    const timer = setInterval(async () => {
      const response = await fetch("/api/signup", { cache: "no-store" }).catch(
        () => null,
      );
      const data = (await response?.json().catch(() => null)) as {
        ready?: boolean;
      } | null;
      if (data?.ready) onChange("ready");
      else if (Date.now() - startedAt > POLL_LIMIT_MS) onChange("slow");
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [state, onChange]);

  const title = {
    working: "Setting Up Your Assistant…",
    slow: "Setup Is Taking Longer Than Usual",
    ready: "Your Assistant Is Ready",
  }[state];

  return (
    <div role="status" className={FORM_CARD}>
      <h1 className="font-display text-3xl text-sent-fg">{title}</h1>
      <p className="text-3xl font-semibold tracking-tight text-sent-fg tabular-nums">
        {readable(number)}
      </p>
      {state === "working" && (
        <p className="text-base text-sent-muted-fg">
          This is your assistant’s number. Setup usually takes a few seconds.
        </p>
      )}
      {state === "slow" && (
        <p className="text-base text-pretty text-sent-muted-fg">
          Don’t text this number yet. Check{" "}
          <Link href="/account" className="link">
            your account
          </Link>{" "}
          for its status.
        </p>
      )}
      {state === "ready" && (
        <>
          <p className="text-base text-pretty text-sent-muted-fg">
            Text it to start. Calls can take up to an hour longer to work, and
            your assistant will ask you to text a code on each one.
          </p>
          <div className="flex flex-wrap gap-2.5">
            <a href={`sms:${number}`} className="btn btn-primary">
              Text Your Assistant
            </a>
            <Link href="/integrations" className="btn">
              Connect Apps
            </Link>
          </div>
        </>
      )}
    </div>
  );
}
