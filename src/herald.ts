#!/usr/bin/env node
// repo-herald: deploys a 1Claw automation that turns signed GitHub webhooks into Discord messages.
// Nothing of ours runs when an event arrives: GitHub -> 1Claw automation -> Discord.
import { createClient } from "@1claw/sdk";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BASE = process.env.ONECLAW_BASE_URL || "https://api.1claw.co";
export const NAME = "repo-herald";
const PLACEHOLDER = "__DISCORD_WEBHOOK_URL__";
const DISCORD = /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The trigger URL (its token is the secret) and the GitHub signing secret, kept in the vault so re-deploys can reuse them.
export const TRIGGER_PATH = "herald/trigger-url";
export const SIGNING_PATH = "herald/github-secret";
export const GITHUB_EVENTS = ["star", "fork"];

/** A GitHub `star` payload, used to dry-run the spec before deploying it. */
export const SAMPLE_STAR = {
  action: "created",
  starred_at: "2026-11-30T18:00:00Z",
  sender: { login: "octocat" },
  repository: { full_name: "octocat/hello-world", stargazers_count: 42 },
};

type Res<T> = { data: T | null; error: { message: string; detail?: string } | null; meta?: { status?: number } };
type Client = ReturnType<typeof createClient>;
type Log = (line: string) => void;
export type Config = { vaultId: string; discordPath: string; agentId: string; repos: string[]; githubToken: string };

function ok<T>(res: Res<T>, what: string): T {
  if (!res.error) return res.data as T;
  const status = res.meta?.status;
  if (status === 402) throw new Error(`${what}: HTTP 402 (quota or payment). Stopping, do not retry.`);
  throw new Error(`${what}: ${status ? `HTTP ${status} - ` : ""}${res.error.detail || res.error.message}`);
}

/** Fills the Discord URL into the spec template. The URL is validated first, so it cannot break the JSON. */
export function buildSpec(template: string, discordUrl: string): { steps: Record<string, unknown>[] } {
  if (!DISCORD.test(discordUrl)) throw new Error("the vault value is not a Discord webhook URL");
  return JSON.parse(template.replaceAll(PLACEHOLDER, discordUrl));
}

type DryStep = { name?: string; known?: boolean; unresolved_templates?: string[] };
/** The dry run must know every step type and fully resolve the star message from the sample payload. */
export function checkDryRun(dry: { error?: string; steps?: DryStep[] }): void {
  if (dry.error) throw new Error(`dry run: ${dry.error}`);
  const unknown = dry.steps?.filter((s) => s.known === false).map((s) => s.name);
  if (unknown?.length) throw new Error(`dry run: unknown step types in ${unknown.join(", ")}`);
  const star = dry.steps?.find((s) => s.name === "star");
  if (!star) throw new Error("dry run: no star step");
  if (star.unresolved_templates?.length) throw new Error(`dry run: star step left ${star.unresolved_templates.join(", ")} unresolved`);
}

export function readConfig(env: Record<string, string | undefined>): Config {
  const need = (k: string) => env[k] || (() => { throw new Error(`missing env ${k} (see .env.example)`); })();
  const cfg = {
    vaultId: need("HERALD_VAULT_ID"),
    discordPath: env.HERALD_DISCORD_PATH || "ci/deploy-webhook",
    agentId: need("HERALD_AGENT_ID"),
    repos: need("HERALD_REPOS").split(",").map((r) => r.trim()).filter(Boolean),
    githubToken: need("GITHUB_TOKEN"),
  };
  for (const id of [cfg.vaultId, cfg.agentId]) if (!UUID.test(id)) throw new Error(`not a UUID: ${id}`);
  const bad = cfg.repos.filter((r) => !REPO.test(r));
  if (bad.length || !cfg.repos.length) throw new Error(`HERALD_REPOS must be owner/repo, comma-separated (bad: ${bad.join(", ")})`);
  return cfg;
}

async function vaultValue(client: Client, vaultId: string, path: string): Promise<string> {
  return ok(await client.secrets.get(vaultId, path), `read ${path}`).value;
}

export async function deploy(client: Client, cfg: Config, gh: typeof fetch = fetch, log: Log = console.log): Promise<string> {
  // 1. The Discord URL comes from the vault, is checked, and goes only into the spec stored inside 1Claw.
  const spec = buildSpec(readFileSync(new URL("../herald.spec.json", import.meta.url), "utf8"),
    await vaultValue(client, cfg.vaultId, cfg.discordPath));

  // 2. Preview on 1Claw's side with a sample star event. Nothing is sent.
  checkDryRun(ok(await client.automations.dryRun(null, { workflowSpec: spec as never, input: SAMPLE_STAR }), "dry run"));
  log("dry run: every step known, the star message resolves");

  // 3. Create the webhook automation once; later deploys update its spec (1Claw keeps every version).
  const existing = ok(await client.automations.list(), "list automations").automations.find((a) => a.name === NAME);
  let id: string;
  if (existing) {
    id = existing.id;
    ok(await client.automations.update(id, { workflow_spec: spec as never, is_active: true, version_note: "repo-herald deploy" }), "update automation");
    log(`automation ${id}: spec updated and active`);
  } else {
    const created = ok(await client.automations.create({ name: NAME, agent_id: cfg.agentId, trigger_type: "webhook", workflow_spec: spec as never }), "create automation");
    id = created.id;
    const url = (created as { webhook_url?: string }).webhook_url;
    if (!url) throw new Error("1Claw returned no webhook_url");
    // The URL is shown only once: store it before anything else can fail.
    ok(await client.secrets.set(cfg.vaultId, TRIGGER_PATH, url, { type: "note" }), `store ${TRIGGER_PATH}`);
    ok(await client.secrets.set(cfg.vaultId, SIGNING_PATH, randomBytes(32).toString("hex"), { type: "password" }), `store ${SIGNING_PATH}`);
    log(`automation ${id}: created, trigger URL and signing secret stored in the vault`);
  }
  const triggerUrl = await vaultValue(client, cfg.vaultId, TRIGGER_PATH);
  const secret = await vaultValue(client, cfg.vaultId, SIGNING_PATH);

  // 4. Unsigned or mis-signed deliveries start nothing (applied every deploy, so a half-finished first deploy heals).
  ok(await client.automations.update(id, { webhook_signature: { scheme: "github", secret } } as never), "set webhook signature");
  log("signature check: github (X-Hub-Signature-256)");

  // 5. Point each repo's webhook at the automation. GitHub sends a `ping` right away, which posts "Now watching".
  const headers = { Authorization: `Bearer ${cfg.githubToken}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" };
  for (const repo of cfg.repos) {
    const list = await gh(`https://api.github.com/repos/${repo}/hooks`, { headers });
    if (!list.ok) throw new Error(`GitHub ${repo} hooks: HTTP ${list.status}`);
    const hooks = (await list.json()) as { id: number; events?: string[]; config?: { url?: string } }[];
    const hook = hooks.find((h) => h.config?.url?.includes(`/v1/automations/webhook/${id}/`));
    if (hook) {
      if (String(hook.events?.slice().sort()) !== String([...GITHUB_EVENTS].sort())) {
        const res = await gh(`https://api.github.com/repos/${repo}/hooks/${hook.id}`, { method: "PATCH", headers, body: JSON.stringify({ events: GITHUB_EVENTS }) });
        if (!res.ok) throw new Error(`GitHub ${repo} update hook: HTTP ${res.status}`);
        log(`${repo}: webhook events set to ${GITHUB_EVENTS.join(", ")}`);
      } else log(`${repo}: webhook already set`);
      continue;
    }
    const res = await gh(`https://api.github.com/repos/${repo}/hooks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "web", active: true, events: GITHUB_EVENTS,
        config: { url: triggerUrl, content_type: "json", secret, insecure_ssl: "0" } }),
    });
    if (!res.ok) throw new Error(`GitHub ${repo} create hook: HTTP ${res.status}`);
    log(`${repo}: webhook created (${GITHUB_EVENTS.join(", ")})`);
  }
  return id;
}

/** The last runs, as 1Claw recorded them: which step fired for which event. */
export async function runs(client: Client, log: Log = console.log, limit = 10): Promise<void> {
  const a = ok(await client.automations.list(), "list automations").automations.find((x) => x.name === NAME);
  if (!a) throw new Error(`no automation named ${NAME}: run deploy first`);
  const rows = ok(await client.automations.listRuns(a.id, { limit }), "list runs").runs ?? [];
  for (const r of rows) {
    const steps = Array.isArray(r.step_results) ? r.step_results as { name?: string; step_name?: string; status?: string }[] : [];
    const fired = steps.filter((s) => s.status && s.status !== "skipped").map((s) => s.name ?? s.step_name ?? "?");
    log(`${r.started_at}  ${r.status.padEnd(20)}  ${(r.trigger_source ?? "").padEnd(8)}  ${fired.join(", ") || "-"}`);
  }
  if (!rows.length) log("no runs yet");
}

async function connect(): Promise<Client> {
  const api_key = process.env.ONECLAW_API_KEY;
  if (!api_key?.startsWith("1ck_")) throw new Error("set ONECLAW_API_KEY to a human 1ck_ key (see .env.example)");
  const client = createClient({ baseUrl: BASE });
  ok(await client.auth.apiKeyToken({ api_key }), "1Claw login"); // sets the bearer token on the client
  return client;
}

async function main([cmd]: string[]) {
  if (cmd === "deploy") {
    const cfg = readConfig(process.env);
    await deploy(await connect(), cfg);
  } else if (cmd === "runs") {
    await runs(await connect());
  } else {
    console.log("usage: herald deploy | herald runs");
    process.exitCode = cmd ? 1 : 0;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:fs")).realpathSync(process.argv[1])) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`herald: ${e.message}`);
    process.exit(1);
  });
}
