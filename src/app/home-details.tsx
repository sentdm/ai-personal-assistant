import { DEPLOY_URL, SITE, sourceOf } from "@/components/site";

/** In the order they happen. Each one can stop the message. */
const CHECKS = [
  {
    title: "Each User Has Their Own Agent",
    body: "Signup sets up a separate Sender Profile, number, and agent on Sent, so no two people share a conversation.",
    file: "src/lib/provisioning/provisioner.ts",
  },
  {
    title: "The Webhook Is Verified",
    body: "The app checks the signature against that agent’s own secret, and drops a delivery it has already seen.",
    file: "src/lib/sent/webhooks.ts",
  },
  {
    title: "The Owner Is Checked",
    body: "Before each tool call, the app asks Sent who is in the conversation. If it can’t be sure, the tool refuses.",
    file: "src/lib/mcp/owner-check.ts",
  },
  {
    title: "Policy Decides",
    body: "Reading and changing your own things is allowed. Anything that reaches someone else waits for your code.",
    file: "src/lib/instinct/policy.ts",
  },
  {
    title: "Postgres Limits the Rows",
    body: "Row-level security shows each request one user’s data, even if a query forgets to filter.",
    file: "src/lib/db/client.ts",
  },
];

/** What a developer wants to know. An app for real users would say something else here. */
export function HomeDetails() {
  return (
    <>
      <section
        aria-labelledby="checks"
        className="border-y border-sent-line bg-sent-card"
      >
        <div className="mx-auto grid w-full max-w-5xl gap-10 px-5 py-14 sm:px-8 sm:py-20 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] lg:gap-16">
          <div>
            <h2
              id="checks"
              className="font-display text-3xl text-sent-fg sm:text-4xl"
            >
              Five Checks on Every Request
            </h2>
            <p className="mt-3 text-base leading-relaxed text-pretty text-sent-muted-fg">
              The model never decides who it’s talking to or whether it may act.
              The code does.
            </p>
          </div>
          <ol>
            {CHECKS.map(({ title, body, file }, i) => (
              <li
                key={title}
                className="step relative flex gap-4 pb-8 last:pb-0"
              >
                <span
                  aria-hidden="true"
                  className="relative z-10 grid size-5 shrink-0 place-items-center rounded-full bg-sent-fg text-xs leading-none font-semibold text-sent-bg tabular-nums"
                >
                  {i + 1}
                </span>
                <div className="min-w-0 space-y-1">
                  <h3 className="text-base leading-5 font-semibold text-sent-fg">
                    {title}
                  </h3>
                  <p className="max-w-prose text-base leading-relaxed text-pretty text-sent-muted-fg">
                    {body}
                  </p>
                  <a
                    href={sourceOf(file)}
                    target="_blank"
                    rel="noopener noreferrer"
                    translate="no"
                    className="link inline-block py-0.5 font-mono text-xs break-all"
                  >
                    {file}
                  </a>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section
        id="deploy"
        aria-labelledby="deploy-title"
        className="mx-auto w-full max-w-5xl px-5 py-14 sm:px-8 sm:py-20"
      >
        <h2
          id="deploy-title"
          className="font-display text-3xl text-sent-fg sm:text-4xl"
        >
          Deploy Your Own
        </h2>
        <p className="mt-3 max-w-2xl text-base leading-relaxed text-pretty text-sent-muted-fg">
          The button copies the code to your GitHub account, creates a Postgres
          database, and sets it up. To hand out real numbers, you also need a
          Sent account with an approved US texting campaign.
        </p>
        <div className="mt-6 flex flex-wrap gap-2.5">
          <a
            href={DEPLOY_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-primary"
          >
            Deploy to Vercel
          </a>
          <a
            href={SITE.repository}
            target="_blank"
            rel="noopener noreferrer"
            className="btn"
          >
            Read the Code
          </a>
        </div>
      </section>
    </>
  );
}
