import { Suspense } from "react";
import type { Metadata } from "next";
import { io } from "next/cache";
import { FormPage } from "@/components/form-page";
import { AccountsOff, Loading } from "@/components/notice";
import { appIfReady } from "@/lib/server";
import { SignInForm } from "./sign-in-form";

export const metadata: Metadata = { title: "Sign In" };

async function SignIn() {
  await io();
  return appIfReady() ? <SignInForm /> : <AccountsOff heading="h1" />;
}

export default function SignInPage() {
  return (
    <FormPage>
      <Suspense fallback={<Loading />}>
        <SignIn />
      </Suspense>
    </FormPage>
  );
}
