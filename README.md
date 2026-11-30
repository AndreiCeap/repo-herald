# repo-herald

**Your GitHub repos announce their stars and forks in Discord, with no server, no GitHub Actions and no bot process.**
GitHub sends each event straight to a [1Claw](https://1claw.co) automation. 1Claw checks GitHub's signature, works out
which event it is, and posts to Discord itself. This repo is the workflow as code plus a deploy script. Nothing from
this repo runs when an event arrives.

```
GitHub (star / fork) ──signed webhook──▶ 1Claw automation ──skip_if per event──▶ Discord
                                         └ unsigned or forged: 401, nothing runs
```

## How 1Claw is used

| What | File | 1Claw endpoint / feature |
|---|---|---|
| The workflow: one `http` step per event, each gated by `skip_if`, retried on Discord 429s | `herald.spec.json` | automation `workflow_spec`, `skip_if`, `on_error: retry` |
| Preview before deploying: every step known, the star message fully resolved | `src/herald.ts` `deploy()` step 2 | `POST /v1/automations/dry-run` |
| Webhook-triggered automation, versioned on every deploy | `src/herald.ts` `deploy()` step 3 | `POST /v1/automations`, `PATCH /v1/automations/:id` |
| GitHub signature check done by 1Claw | `src/herald.ts` `deploy()` step 4 | `webhook_signature: {scheme: "github"}` |
| Discord URL, trigger URL and signing secret kept in the vault, read just in time | `src/herald.ts` | `GET/PUT /v1/vaults/:id/secrets/*` (`ci/deploy-webhook`, `herald/*`) |
| An agent the automation runs as, with no secret access at all | setup below | agent with zero policies |
| Run history straight from 1Claw | `src/herald.ts` `runs()` | `GET /v1/automations/:id/runs` |

## Demo

Real output (`npm run deploy`, then a GitHub ping, a star, an unstar and a forged request):

```
$ npm run deploy
dry run: every step known, the star message resolves
automation 6d9f3521-…: spec updated and active
signature check: github (X-Hub-Signature-256)
AndreiCeap/repo-herald: webhook events set to star, fork
AndreiCeap/burn-note: webhook events set to star, fork
…

$ curl -X POST <trigger-url> -d '{"zen":"forged","hook":{"type":"Repository"}}'   # no signature
401 Missing X-Hub-Signature-256 header

$ npm run runs
2026-11-30T17:37:48  completed_with_skips  webhook   -        ← unstar: nothing posted
2026-11-30T17:37:43  completed_with_skips  webhook   star     ← "⭐ AndreiCeap starred AndreiCeap/repo-herald (now 1 ⭐)"
2026-11-30T17:37:40  completed_with_skips  webhook   ping     ← "🔔 Now watching AndreiCeap/repo-herald"
```

What lands in Discord (the ping, then the star):

![repo-herald posting in Discord](docs/discord.png)

## Setup

Node 22.18+ (it runs the `.ts` files directly), the `1claw` CLI logged in as the owner, and `gh` logged in.

```bash
npm install
# 1. A Discord webhook URL in a vault you already have
1claw secret set ci/deploy-webhook --vault <vault-id> --type note --stdin     # paste the URL, Enter, Ctrl-D
# 2. An agent for the automation to run as. Give it no policies.
1claw agent create repo-herald --token-ttl 300 --vault-ids <vault-id>         # note the agent ID
# 3. Fill in .env (see .env.example): a human 1ck_ key, the vault and agent IDs, the repos
cp .env.example .env
# 4. Deploy: dry run, create or update the automation, sign it, wire the GitHub webhooks
GITHUB_TOKEN=$(gh auth token) npm run deploy
npm run runs
```

Re-running `deploy` is safe. It updates the spec in place (1Claw keeps every version), re-applies the signature,
fixes the events on existing hooks, and only adds hooks that are missing.

## Things worth knowing

- **Filter events with `skip_if`, not `run_if`.** In a live run, a `{{template}}` whose field is missing is not
  replaced, and a condition containing one counts as true. So `run_if: "{{trigger.starred_at}}"` lets every event
  through, and `skip_if: "{{trigger.action}} != created"` skips every event that has no `action`. Each step compares
  a field that only its own event carries. The dry run shows those templates as empty, which hides this. A unit test
  guards the rule.
- **Release events are left out on purpose.** Publishing a release also sends `action: created`, the same value a
  star sends, and no step can tell the two apart with `skip_if` alone.
- **Where the Discord URL lives.** Automation steps cannot reference vault secrets, so `deploy` reads the URL from the
  vault and writes it into the workflow stored inside 1Claw. It never appears in this repo or in any log. Messages set
  `allowed_mentions: {parse: []}`, so a GitHub username can never ping `@everyone`.
- **Secrets the deploy creates:** `herald/trigger-url` (the trigger URL's token is a secret) and
  `herald/github-secret` (the HMAC secret GitHub signs with). Both are stored in the vault and never printed.

## Tests

- `npm test`: unit tests with a mocked 1Claw client and GitHub API. No network.
- `npm run smoke`: one live check. 1Claw dry-runs the real spec with a sample star event (2 API calls, nothing is sent).
