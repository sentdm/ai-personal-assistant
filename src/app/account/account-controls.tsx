"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "@/components/auth-client";
import { Field, FormError } from "@/components/field";
import { FormValidationSync } from "@/components/form-validation-sync";

export function AccountControls({ tenantId }: { tenantId?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState<"signing-out" | "deleting" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  async function leave() {
    await authClient.signOut().catch(() => {});
    router.push("/");
    router.refresh();
  }

  async function signOut() {
    setBusy("signing-out");
    await leave();
  }

  async function deleteAccount(event: FormEvent) {
    event.preventDefault();
    setBusy("deleting");
    setProblem(null);
    const response = await fetch("/api/account/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId, confirm: "DELETE" }),
    }).catch(() => null);
    if (response?.ok) return leave();
    setBusy(null);
    setProblem(
      "Your account wasn’t deleted. Wait a minute, then try again. Trying twice is safe.",
    );
  }

  return (
    <div className="space-y-8">
      <section aria-labelledby="sign-out" className="space-y-3">
        <h2 id="sign-out" className="text-base font-semibold text-sent-fg">
          Sign Out
        </h2>
        <p className="text-sm text-pretty text-sent-muted-fg">
          This signs you out of this browser. Your assistant keeps working.
        </p>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void signOut()}
          className="btn"
        >
          {busy === "signing-out" ? "Signing Out…" : "Sign Out"}
        </button>
      </section>

      {tenantId && (
        <form
          id="delete-account-form"
          onSubmit={deleteAccount}
          className="space-y-4 border-t border-sent-border pt-8"
        >
          <FormValidationSync formId="delete-account-form" />
          <h2 className="text-base font-semibold text-sent-fg">
            Delete Your Account
          </h2>
          <p className="text-sm leading-relaxed text-pretty text-sent-muted-fg">
            Stops your assistant, disconnects your apps, and erases your data
            here. You lose its phone number. Sent keeps message and usage
            history under its own retention policy.
          </p>
          <Field
            id="delete-confirm"
            name="confirm"
            label="Type DELETE to confirm"
            error="Type DELETE in capital letters."
            type="text"
            required
            pattern="DELETE"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            placeholder="DELETE…"
          />
          {problem && <FormError>{problem}</FormError>}
          <button
            type="submit"
            disabled={busy !== null}
            className="btn btn-danger"
          >
            {busy === "deleting" ? "Deleting…" : "Delete Account"}
          </button>
          {busy === "deleting" && (
            <p role="status" className="text-sm text-sent-muted-fg">
              This can take a minute. Keep this page open.
            </p>
          )}
        </form>
      )}
    </div>
  );
}
