# Ask Azure: Cloudflare-backed chat and speech

The static app talks only to a Cloudflare Worker for chat, speech recognition,
and speech synthesis. The Worker calls your existing Microsoft Foundry and Azure
Speech resources. Visitors do not provide Azure credentials.

Visitors can hide or show the suggested prompts; their choice is remembered in
the browser when local storage is available.

The configured deployment is `graemesplace-worker` at
<https://graemesplace-worker.graemesplace.workers.dev>, allowing the frontend origin
`https://graememalcolm.github.io`. The public connection values are in `config.mjs`.

## What stays server-side

Store these **encrypted secrets** on the Worker, never in the frontend or Git:

| Secret | Value |
| --- | --- |
| `FOUNDRY_ENDPOINT` | Resource origin, such as `https://your-resource.services.ai.azure.com`. No project path, API path, query string, or trailing path. |
| `FOUNDRY_KEY` | Foundry resource API key. |
| `FOUNDRY_MODEL` | Existing model **deployment name**, not its catalog name. |
| `SYSTEM_PROMPT` | Your full assistant instructions. |
| `TURNSTILE_SECRET_KEY` | Secret key for your Cloudflare Turnstile widget. |
| `SESSION_SECRET` | A randomly generated secret with at least 32 characters, used to sign sessions and conversation continuations. |

For example, generate a signing secret locally with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
Enter it directly into Cloudflare; do not send it through chat or commit it.
Cloudflare limits each secret value to 5 KB, including the system prompt.

By default, speech uses the same key and the corresponding
`https://your-resource.cognitiveservices.azure.com` origin. If your Azure Speech
resource is separate, also configure `SPEECH_ENDPOINT` (that resource's HTTPS
`*.cognitiveservices.azure.com` origin) and `SPEECH_KEY` as secrets.
The Worker supplies Azure TTS's required application `User-Agent` header; no
additional browser setting or credential is needed.

The existing model must support the OpenAI v1 Responses API and Microsoft Learn
remote MCP tools. Both streamed text and non-streamed voice answers offer the
`web_search` tool and Microsoft Learn MCP (`https://learn.microsoft.com/api/mcp`).
Tool selection is automatic: the model need not search for every answer,
especially when the app supplies sufficient context. These are request-level
tools, not tools inherited from a separately configured Foundry agent.
Speech requires Azure Speech recognition and the
`en-US-ChristopherMultilingualNeural` voice. Azure must accept network traffic
from the Worker; this does not add connectivity to private Azure endpoints.

## Set up Cloudflare

1. In the Cloudflare dashboard, create a **Managed Turnstile widget**. Allow only
   the hostname where you publish the app, for example
   `graememalcolm.github.io`. No scheme or path goes in Turnstile's hostname list.
   The frontend uses action `ask-azure`, which the Worker verifies.
2. Edit `worker/wrangler.jsonc`:
   - Choose a Worker `name`.
   - Set `ALLOWED_ORIGINS` to the exact frontend origin, including `https://`,
     but no path or trailing slash. Multiple origins are comma-separated.
     For GitHub Pages this is `https://OWNER.github.io`, **not** the repository
     URL or the `ask-azure` subdirectory.
   - Use rate-limit namespace IDs that do not collide with other Workers in
     your account. The supplied IDs are examples, not resource IDs to look up.
3. From PowerShell:

   ```powershell
   Set-Location C:\Git\GraemeMalcolm\ai-apps\ask-azure\worker
   npm ci
   npx wrangler login
   npm run check
   npm run deploy
   ```

   This initial deployment deliberately returns `503` until its secrets are set.
   No Azure resources are created.
4. Open the deployed Worker in Cloudflare's dashboard, then **Settings >
   Variables and Secrets**. Add the secrets above with type **Secret**, then
   deploy the changes. Use the dashboard's multiline value field for the system
   prompt. Include your desired topic boundaries, teaching style, use of supplied
   context, and Microsoft Learn documentation requirements in those instructions.

   Alternatively, individual secrets can be entered interactively with commands
   such as `npx wrangler secret put FOUNDRY_KEY` from the worker folder. Do not
   put secret values in command arguments, configuration files, or shell history.
5. Edit the two **public** values in `config.mjs`:

   ```javascript
   export const workerConfig = {
       workerUrl: 'https://graemesplace-worker.graemesplace.workers.dev',
       turnstileSiteKey: 'YOUR-PUBLIC-TURNSTILE-SITE-KEY'
   };
   ```

   The Worker URL must be an origin, without an API path. The Turnstile site key
   is intentionally public; its secret key is not.
6. Publish the static app as usual, including `config.mjs`, `worker-client.mjs`
   and `sse.mjs`. The `worker` folder is deployment source, not a browser
   dependency. Never add real secrets there, even if it is not published.
7. Test from the published frontend, not by opening the HTML as a `file:` URL:
   - Ask a question and verify streamed output and a relevant documentation link.
   - Ask a follow-up, then use **New Chat** and verify a fresh conversation.
   - Use the microphone and verify transcription and spoken response.
   - Use **Stop** while generating.
   - Inspect browser network requests: only the Worker should receive chat/audio,
     with no Foundry API key, deployment name, or system instructions.

## Protection and limits

- Every Azure request requires a signed, origin-bound, one-hour session obtained
  through server-validated Turnstile. The bearer token is held only in browser
  memory. Renewing a session also starts a new model conversation.
- Conversation continuations are signed and bound to that session, so knowing a
  raw Azure response ID does not authorize another visitor to continue it.
- The Worker accepts only explicit chat/speech fields. It sets the upstream URL,
  model, instructions, tools, SSML voice, and output limits itself. It does not
  forward browser-provided Azure credentials or arbitrary upstream parameters.
- Chat JSON is limited to 32 KB, with at most 16,000 input characters; speech
  synthesis accepts 16,000 characters and transcription accepts 2 MiB of WAV.
  Model output is capped at 2,048 tokens (including reasoning tokens where
  applicable). Reaching the cap produces an explicit incomplete-response error.
  If a reasoning model regularly hits it, adjust `max_output_tokens` in
  `worker/index.mjs` after considering cost.
- Default limits are 60 requests/IP/minute (including session issuance),
  12 Azure requests/session/minute, and 120 Azure requests/minute across visitors
  **per Cloudflare location**. A voice turn generally makes three Azure requests.
  Shared school or office IPs can hit the IP limit. Adjust the bindings to suit
  your audience.
- Cloudflare rate-limit counters are approximate and local to each Cloudflare
  location, **not strict worldwide limits or a spending cap**. Turnstile and CORS
  do not make a public API private. Distributed abuse or a legitimate visitor
  can still incur Azure costs. Configure Azure quotas and budget alerts, monitor
  usage, and disable the Worker if necessary. Budget alerts do not stop spending.
- The [Workers Free plan](https://developers.cloudflare.com/workers/platform/limits/)
  currently allows 100,000 requests/day and 10 ms CPU/request. Waiting on Azure
  does not count as CPU, but processing streamed events does. Monitor actual CPU
  usage after deployment; long responses may need tighter caps or a paid plan.
  No paid Cloudflare storage product is required by this implementation.
  Azure model, search-tool, and speech charges remain separate.
- Responses and error bodies are filtered rather than forwarded wholesale:
  Azure payloads can echo the system instructions. This keeps configuration out
  of normal browser responses, but **a system prompt is not a confidentiality
  boundary against model prompt extraction**. Never put credentials or other
  confidential information in its text.
- Azure Requests use `store: true` for conversation continuity. Session expiration
  and **New Chat** do not delete stored Azure Responses. Follow your Azure data
  retention requirements. Prompts, supplied context and voice audio pass through
  Cloudflare to Microsoft; Turnstile also processes verification data. Worker
  observability is disabled by default; do not add request-body or credential
  logging. Completed model requests emit only web-search/MCP call counts and MCP
  failure counts, available through `npx wrangler tail`. Tool arguments, results,
  prompts and upstream errors are not logged. The browser intentionally receives
  no raw tool events or tool configuration.

## Local checks and development

From `worker`, run:

```powershell
npm test
npm run check
```

Tests mock Turnstile and Azure; they do not consume model tokens or prove your
live deployment credentials, model tools, or Speech resource are configured.
The deployment dry-run validates the bundle and rate-limit configuration.
Keep the `fetch_redirect_error` compatibility flag in the Worker configuration:
chat and speech reject upstream redirects to avoid forwarding credentials to a
redirect target. Cloudflare requires this flag for the `error` redirect policy;
Node-based tests alone do not catch its absence.

For local development, create an ignored `worker/.dev.vars` with development-only
secrets, add your local frontend origin to `ALLOWED_ORIGINS`, and use a separate
real Turnstile widget that permits your local hostname, such as `localhost`.
Cloudflare's [dummy testing keys](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)
do not return the real hostname or action, so this Worker's strict checks
intentionally reject them. The automated tests mock those responses instead.
Use `npm run dev`, serve the frontend over local HTTP, and temporarily set the
public Worker URL to the local Worker origin. Never deploy a Turnstile validation
bypass.

References: [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/),
[Turnstile validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/),
and [rate-limit bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).
