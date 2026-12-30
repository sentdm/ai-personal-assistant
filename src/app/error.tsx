"use client";

import { FormPage } from "@/components/form-page";
import { Notice } from "@/components/notice";

export default function ErrorPage({ retry }: { retry: () => void }) {
  return (
    <FormPage>
      <Notice
        heading="h1"
        title="This Page Didn’t Load"
        actions={
          <button type="button" onClick={retry} className="btn btn-primary">
            Try Again
          </button>
        }
      >
        Something went wrong on our side. Your assistant isn’t affected, and
        nothing you approved was lost.
      </Notice>
    </FormPage>
  );
}
