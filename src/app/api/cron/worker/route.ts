import { handleWorkerRequest } from "@/lib/jobs/worker-route";
import { withApp } from "@/lib/server";

export const maxDuration = 60;

export function GET(request: Request): Promise<Response> {
  return withApp((app) => handleWorkerRequest(app, request));
}

export function POST(request: Request): Promise<Response> {
  return withApp((app) => handleWorkerRequest(app, request));
}
