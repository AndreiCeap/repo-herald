import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSpec, checkDryRun, deploy, readConfig, runs, SIGNING_PATH, TRIGGER_PATH, NAME, type Config } from "../src/herald.ts";

const DISCORD = "https://discord.com/api/webhooks/123456/fake_token-value";
const TRIGGER = "https://api.1claw.co/v1/automations/webhook/aut-1/whk_faketoken";
const SECRET = "f".repeat(64);
const AGENT = "11111111-2222-4333-8444-555555555555";
const VAULT = "66666666-7777-4888-9999-000000000000";
const cfg: Config = { vaultId: VAULT, discordPath: "ci/deploy-webhook", agentId: AGENT, repos: ["me/one", "me/two"], githubToken: "gh-token" };

const ok = (data: unknown) => ({ data, error: null, meta: { status: 200 } });
const err = (status: number) => ({ data: null, error: { message: "error", detail: "nope" }, meta: { status } });
const GOOD_DRY = ok({ ok: false, steps: [{ name: "ping", known: true }, { name: "star", known: true, unresolved_templates: [] }] });

// Fake 1Claw client: an in-memory vault plus recorded automation calls.
function fakeClient(opts: { existing?: boolean; vault?: Record<string, string>; dry?: unknown; set402?: boolean } = {}) {
  const vault: Record<string, string> = { "ci/deploy-webhook": DISCORD, ...opts.vault };
  const calls: Record<string, unknown[][]> = {};
  const rec = <T>(name: string, fn: (...a: never[]) => T) => async (...args: never[]) => {
    (calls[name] ??= []).push(args);
    return fn(...args);
  };
  const client = {
    secrets: {
      get: rec("get", (_v: string, path: string) => (path in vault ? ok({ value: vault[path] }) : err(404))),
      set: rec("set", (_v: string, path: string, value: string) => {
        if (opts.set402) return err(402);
        vault[path] = value;
        return ok({ id: "s" });
      }),
    },
    automations: {
      dryRun: rec("dryRun", () => opts.dry ?? GOOD_DRY),
      list: rec("list", () => ok({ automations: opts.existing ? [{ id: "aut-1", name: NAME }] : [{ id: "x", name: "other" }] })),
      create: rec("create", () => ok({ id: "aut-1", webhook_url: TRIGGER })),
      update: rec("update", () => ok({ id: "aut-1" })),
      listRuns: rec("listRuns", () => ok({ runs: [
        { started_at: "2026-11-30T18:00:00Z", status: "success", trigger_source: "webhook",
          step_results: [{ name: "ping", status: "skipped" }, { name: "star", status: "success" }] },
      ] })),
    },
  };
  return { client: client as never, calls, vault };
}

// Fake GitHub: `me/one` has no hooks yet, `me/two` already points at the automation.
function fakeGitHub() {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const patches: typeof posts = [];
  const fn = (async (url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") {
      patches.push({ url, body: JSON.parse(init.body as string) });
      return new Response("{}", { status: 200 });
    }
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(init.body as string) });
      return new Response("{}", { status: 201 });
    }
    const hooks = url.includes("me/two") ? [{ id: 2, events: ["fork", "star"], config: { url: TRIGGER } }] : [{ id: 1, events: ["push"], config: { url: "https://example.com/other" } }];
    return new Response(JSON.stringify(hooks), { status: 200 });
  }) as typeof fetch;
  return { fn, posts, patches };
}

test("buildSpec fills the Discord URL and refuses anything else", () => {
  const template = readFileSync(new URL("../herald.spec.json", import.meta.url), "utf8");
  const spec = buildSpec(template, DISCORD);
  assert.ok(!JSON.stringify(spec).includes("__DISCORD_WEBHOOK_URL__"));
  for (const bad of ["https://evil.example/x", `${DISCORD}"}`, "http://discord.com/api/webhooks/1/x"]) {
    assert.throws(() => buildSpec(template, bad), /not a Discord webhook URL/);
  }
});

test("every step is gated by skip_if on its own event and can never ping @everyone", () => {
  const spec = JSON.parse(readFileSync(new URL("../herald.spec.json", import.meta.url), "utf8"));
  assert.deepEqual(spec.steps.map((s: { name: string }) => s.name), ["ping", "star", "fork"]);
  for (const s of spec.steps) {
    // Live engine: an unresolved {{field}} counts as true, so only skip_if (never run_if) filters events safely.
    assert.match(s.skip_if, /^\{\{trigger\.[\w.]+\}\} != \w+$/, `${s.name} needs skip_if "{{field}} != value"`);
    assert.equal(s.run_if, undefined, `${s.name} must not use run_if`);
    assert.equal(s.url, "__DISCORD_WEBHOOK_URL__");
    assert.deepEqual(s.body.allowed_mentions, { parse: [] }, `${s.name} allows mentions`);
  }
});

test("checkDryRun needs known steps and a fully resolved star message", () => {
  checkDryRun(GOOD_DRY.data as never);
  assert.throws(() => checkDryRun({ error: "bad spec" }), /bad spec/);
  assert.throws(() => checkDryRun({ steps: [{ name: "star", known: false }] }), /unknown step types/);
  assert.throws(() => checkDryRun({ steps: [{ name: "star", unresolved_templates: ["{{trigger.sender.login}}"] }] }), /unresolved/);
  assert.throws(() => checkDryRun({ steps: [] }), /no star step/);
});

test("readConfig validates IDs and repo names before any call", () => {
  const env = { HERALD_VAULT_ID: VAULT, HERALD_AGENT_ID: AGENT, HERALD_REPOS: "me/one, me/two", GITHUB_TOKEN: "t" };
  assert.deepEqual(readConfig(env).repos, ["me/one", "me/two"]);
  assert.throws(() => readConfig({ ...env, HERALD_REPOS: "me/one,../../etc" }), /owner\/repo/);
  assert.throws(() => readConfig({ ...env, HERALD_AGENT_ID: "nope" }), /not a UUID/);
  assert.throws(() => readConfig({ ...env, GITHUB_TOKEN: "" }), /missing env GITHUB_TOKEN/);
});

test("first deploy: dry run, create, store URL + secret, sign, wire missing hooks, log no secrets", async () => {
  const { client, calls, vault } = fakeClient();
  const gh = fakeGitHub();
  const lines: string[] = [];
  assert.equal(await deploy(client, cfg, gh.fn, (l) => lines.push(l)), "aut-1");

  const [created] = calls.create[0] as [{ trigger_type: string; agent_id: string; workflow_spec: { steps: { url: string }[] } }];
  assert.equal(created.trigger_type, "webhook");
  assert.equal(created.agent_id, AGENT);
  assert.ok(created.workflow_spec.steps.every((s) => s.url === DISCORD));
  assert.equal(calls.dryRun.length, 1);

  assert.equal(vault[TRIGGER_PATH], TRIGGER);
  assert.match(vault[SIGNING_PATH], /^[0-9a-f]{64}$/);
  const sig = calls.update.at(-1)![1] as { webhook_signature: { scheme: string; secret: string } };
  assert.deepEqual(sig.webhook_signature, { scheme: "github", secret: vault[SIGNING_PATH] });

  assert.equal(gh.posts.length, 1, "me/two already had the hook");
  assert.match(gh.posts[0].url, /repos\/me\/one\/hooks$/);
  assert.deepEqual(gh.posts[0].body.events, ["star", "fork"]);
  assert.deepEqual(gh.posts[0].body.config, { url: TRIGGER, content_type: "json", secret: vault[SIGNING_PATH], insecure_ssl: "0" });

  const out = lines.join("\n");
  for (const s of [DISCORD, TRIGGER, vault[SIGNING_PATH], "whk_"]) assert.ok(!out.includes(s), `log leaked ${s.slice(0, 12)}`);
});

test("re-deploy: updates the spec in place and reuses the stored URL and secret", async () => {
  const { client, calls } = fakeClient({ existing: true, vault: { [TRIGGER_PATH]: TRIGGER, [SIGNING_PATH]: SECRET } });
  const gh = fakeGitHub();
  await deploy(client, cfg, gh.fn, () => {});
  assert.equal(calls.create, undefined);
  assert.ok((calls.update[0][1] as { workflow_spec?: unknown }).workflow_spec);
  assert.equal((calls.update[0][1] as { is_active?: boolean }).is_active, true);
  assert.equal((gh.posts[0].body.config as { secret: string }).secret, SECRET);
});

test("re-deploy fixes the events of an existing hook instead of adding a second one", async () => {
  const { client } = fakeClient({ existing: true, vault: { [TRIGGER_PATH]: TRIGGER, [SIGNING_PATH]: SECRET } });
  const gh = fakeGitHub();
  // me/two's hook already has star+fork, so nothing to patch; make it stale and re-run.
  const stale = (async (url: string, init?: RequestInit) =>
    !init?.method && url.includes("me/two") ? new Response(JSON.stringify([{ id: 2, events: ["star", "fork", "release"], config: { url: TRIGGER } }]))
      : gh.fn(url, init)) as typeof fetch;
  await deploy(client, cfg, stale, () => {});
  assert.equal(gh.patches.length, 1);
  assert.match(gh.patches[0].url, /repos\/me\/two\/hooks\/2$/);
  assert.deepEqual(gh.patches[0].body, { events: ["star", "fork"] });
});

test("a failing dry run stops before anything is created", async () => {
  const { client, calls } = fakeClient({ dry: ok({ steps: [{ name: "star", known: false }] }) });
  await assert.rejects(deploy(client, cfg, fakeGitHub().fn, () => {}), /unknown step types/);
  assert.equal(calls.create, undefined);
});

test("402 stops the deploy without retrying", async () => {
  const { client, calls } = fakeClient({ set402: true });
  await assert.rejects(deploy(client, cfg, fakeGitHub().fn, () => {}), /402.*do not retry/);
  assert.equal(calls.set.length, 1);
});

test("runs lists which step fired for each event", async () => {
  const lines: string[] = [];
  await runs(fakeClient({ existing: true }).client, (l) => lines.push(l));
  assert.match(lines[0], /success\s+webhook\s+star$/);
});
