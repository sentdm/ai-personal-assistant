"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "@/components/auth-client";
import { FormValidationSync } from "@/components/form-validation-sync";

export function AccountControls({ tenantId }: { tenantId?: string }) {
  const router = useRouter();
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function signOut() {
    await authClient.signOut();
    router.push("/");
    router.refresh();
  }

  async function deleteAccount(event: FormEvent) {
    event.preventDefault();
    if (!tenantId || confirm !== "DELETE") return;
    setBusy(true);
    setMessage(null);
    const res = await fetch("/api/account/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenantId, confirm: "DELETE" }),
    });
    setBusy(false);
    if (!res.ok) {
      setMessage("Could not delete account. Please try again.");
      return;
    }
    await authClient.signOut().catch(() => {});
    router.push("/");
    router.refresh();
  }

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-sent-border bg-sent-card p-5">
        <h2 className="text-sm font-medium text-sent-fg">Sign out</h2>
        <p className="mt-1 text-xs text-sent-muted-fg">
          Sign out of this browser. Your assistant keeps running.
        </p>
        <button
          type="button"
          onClick={() => void signOut()}
          className="mt-3 rounded-lg border border-sent-line-strong bg-sent-bg px-3.5 py-1.5 text-sm font-medium text-sent-fg transition-colors hover:border-sent-fg"
        >
          Sign out
        </button>
      </section>

      {tenantId && (
        <form
          id="delete-account-form"
          onSubmit={deleteAccount}
          className="space-y-3 rounded-xl border border-red-500/35 bg-red-500/5 p-5"
        >
          <FormValidationSync formId="delete-account-form" />
          <h2 className="text-base font-medium text-sent-fg">Delete account</h2>
          <p className="text-xs leading-relaxed text-pretty text-sent-muted-fg">
            Stops your assistant, disconnects your apps, and erases your data
            from Personal Agent Platform. Sent keeps message and usage history
            under Sent’s retention policy.
          </p>
          <div className="flex flex-col gap-1 text-sm">
            <label
              htmlFor="delete-confirm"
              className="font-medium text-sent-fg"
            >
              Type DELETE to confirm
            </label>
            <input
              id="delete-confirm"
              type="text"
              required
              pattern="DELETE"
              data-error="delete-error"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              placeholder="DELETE"
              className="sent-input rounded-lg border px-3 py-2 font-mono text-sm"
            />
            <div id="delete-error" className="field-error">
              <span role="img" aria-label="Error">
                !
              </span>{" "}
              Type DELETE in all caps to confirm.
            </div>
          </div>
          {message && (
            <p role="alert" className="text-xs text-red-600 dark:text-red-400">
              {message}
            </p>
          )}
          <button
            type="submit"
            disabled={busy || confirm !== "DELETE"}
            className="rounded-lg bg-red-600 px-3.5 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45"
          >
            {busy ? "Deleting…" : "Delete account"}
          </button>
        </form>
      )}
    </div>
  );
}
