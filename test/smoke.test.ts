// Live check against the real 1Claw API: npm run smoke (needs .env). Cost: 2 API calls, nothing is sent anywhere.
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createClient } from "@1claw/sdk";
import { buildSpec, checkDryRun, SAMPLE_STAR } from "../src/herald.ts";

test("smoke: 1Claw dry-runs the real spec with a sample star event", { skip: process.env.ONECLAW_SMOKE !== "1" }, async () => {
  const client = createClient({ baseUrl: process.env.ONECLAW_BASE_URL || "https://api.1claw.co" });
  const login = await client.auth.apiKeyToken({ api_key: process.env.ONECLAW_API_KEY! });
  if (login.error) throw new Error(`login: ${login.error.message}`);
  const spec = buildSpec(readFileSync(new URL("../herald.spec.json", import.meta.url), "utf8"), "https://discord.com/api/webhooks/1/smoke-test");
  const dry = await client.automations.dryRun(null, { workflowSpec: spec as never, input: SAMPLE_STAR });
  if (dry.error) throw new Error(`dry run: ${dry.error.message}`);
  checkDryRun(dry.data as never);
});
