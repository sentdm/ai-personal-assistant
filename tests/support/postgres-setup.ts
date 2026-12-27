import type { TestProject } from "vitest/node";
import { Client } from "pg";
import {
  migrateDatabase,
  startPostgres,
  type LocalPostgres,
} from "../../dev/postgres";

declare module "vitest" {
  interface ProvidedContext {
    postgresAdminUrl: string;
    postgresTemplate: string;
  }
}

export function withDatabase(url: string, database: string): string {
  const next = new URL(url);
  next.pathname = `/${database}`;
  return next.toString();
}

/** Starts one server and migrates one template. Each test file then copies the template. */
export default async function setup(project: TestProject) {
  const provided = process.env.TEST_DATABASE_URL;
  let local: LocalPostgres | undefined;
  if (!provided) local = await startPostgres();
  const adminUrl = provided ?? local!.adminUrl();
  const template = `instinct_template_${process.pid}`;

  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`create database ${template}`);
  await migrateDatabase(withDatabase(adminUrl, template));

  project.provide("postgresAdminUrl", adminUrl);
  project.provide("postgresTemplate", template);
  return async () => {
    if (provided) await admin.query(`drop database if exists ${template}`);
    await admin.end();
    await local?.stop();
  };
}
