import { Suspense } from "react";
import type { Metadata } from "next";
import { io } from "next/cache";
import { headers } from "next/headers";
import { FormPage } from "@/components/form-page";
import { AccountsOff, Loading } from "@/components/notice";
import { resolveWebAccount } from "@/lib/auth/session";
import { appIfReady } from "@/lib/server";
import { SignUpFlow } from "./sign-up-flow";

export const metadata: Metadata = { title: "Get Your Number" };

async function SignUp() {
  await io();
  const app = appIfReady();
  if (!app) return <AccountsOff heading="h1" />;
  const account = await resolveWebAccount(app.db, await headers(), app.now());
  return <SignUpFlow signedInName={account?.name} />;
}

export default function SignUpPage() {
  return (
    <FormPage>
      <Suspense fallback={<Loading />}>
        <SignUp />
      </Suspense>
    </FormPage>
  );
}
