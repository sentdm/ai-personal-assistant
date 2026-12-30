/** What this deployment calls itself, and where its code is. Change these when you fork it. */
export const SITE = {
  name: "AI Personal Assistant",
  tagline: "An Assistant With Its Own Phone Number",
  description:
    "Text it or call it. It keeps your calendar and reminders, looks things up, and asks you before it contacts anyone else.",
  /** Leave empty to hide the links to the source. */
  repository: "https://github.com/sentdm/ai-personal-assistant",
} as const;

/** Where a file is on GitHub, or nothing when the code is private. */
export function sourceOf(path: string): string | undefined {
  return SITE.repository && `${SITE.repository}/blob/main/${path}`;
}

/** Where the public demo runs. */
export const DEMO_ORIGIN = "https://ai-personal-assistant-sent.vercel.app";

/** Vercel's page that copies the code, adds a Neon database and asks for three secrets. */
export const DEPLOY_URL = `https://vercel.com/new/clone?${Object.entries({
  "repository-url": SITE.repository,
  "project-name": "ai-personal-assistant",
  "repository-name": "ai-personal-assistant",
  env: "BETTER_AUTH_SECRET,CREDENTIAL_ENCRYPTION_KEY,CRON_SECRET",
  envDescription:
    "Three different random secrets. Make each one with: openssl rand -base64 32",
  envLink: `${SITE.repository}#deploy-your-own`,
  stores: JSON.stringify([
    {
      type: "integration",
      integrationSlug: "neon",
      productSlug: "neon",
      protocol: "storage",
    },
  ]),
  "demo-title": SITE.name,
  "demo-description": SITE.description,
  "demo-url": DEMO_ORIGIN,
  // Vercel's page refuses images from most hosts, this app's own included. GitHub's are fine.
  "demo-image":
    "https://raw.githubusercontent.com/sentdm/ai-personal-assistant/main/src/app/opengraph-image.png",
})
  .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
  .join("&")}`;
