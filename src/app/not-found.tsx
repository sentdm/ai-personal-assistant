import type { Metadata } from "next";
import Link from "next/link";
import { FormPage } from "@/components/form-page";
import { Notice } from "@/components/notice";

export const metadata: Metadata = { title: "Page Not Found" };

export default function NotFound() {
  return (
    <FormPage>
      <Notice
        heading="h1"
        title="There’s No Page Here"
        actions={
          <>
            <Link href="/" className="btn btn-primary">
              Go to the Home Page
            </Link>
            <Link href="/demo/plan-dinner" className="btn">
              Try the Demo
            </Link>
          </>
        }
      >
        The address may be mistyped, or the page may have moved.
      </Notice>
    </FormPage>
  );
}
