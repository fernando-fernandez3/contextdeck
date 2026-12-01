# ChatGPT subscription capture

ContextDeck can process enrolled public-hook observations with an app-owned **Sign in with ChatGPT** connection. It uses the documented subscription Responses endpoint with no tools and no command executor. Native Codex, Cursor and Claude logins are separate and are never read or copied by this transport. This is an optional user-local setup; it creates no work-project files.

This implementation has deterministic protocol tests. Live subscription authorization, selected-model availability and native end-to-end generation still require validation. Explicit local project/profile enrollment authorizes evidenced project decisions independently of human authorship. Completed eligible observations carry a scoped source witness; default-ON accepts actual commitments and witnessed approvals, while OFF and uncertain/conflicting intent produce proposals. Generic public-hook user messages retain unknown origin. Enrollment never proves human authorship or authorizes execution, provider changes or publishing. This transport does not complete multi-harness acceptance.

## Setup

Enroll the project and its public hooks using [continuous context setup](continuous-context.md#public-hook-observation-enrollment). Then run:

```sh
cdeck capture subscription login personal
```

Open the printed **Continue with ChatGPT** link on the same computer. The loopback listener expires after five minutes. Authorize ContextDeck through the normal OpenAI browser flow, selecting the intended account/workspace and plan-usage limits. ContextDeck cannot perform this consent on your behalf. No API key or alternate billing path is accepted.

Inspect the account-specific model catalog and explicitly select the model and reasoning effort for this project:

```sh
cdeck capture subscription models personal
cdeck capture subscription enable personal --dir /absolute/project --model gpt-6-astra --reasoning high
cdeck capture subscription status --dir /absolute/project
```

Enabling authorizes extraction of this project's retained and future observations, including its relevant accepted board decisions. The account selection binds to the canonical project, enrollment revision, board identity and validated account registration. Re-enrollment or a new login requires explicit enablement again. An unavailable model is an error; ContextDeck does not substitute another model or provider.

The ordinary server/daemon capture loop processes observations. For a one-shot run, use `cdeck capture process --dir /absolute/project`. Successful source receipts are replayed without another inference request. The existing **Automatically accept captured decisions** setting stays unchanged; it can accept only decisions whose source already establishes the required authority.

## Pausing and recovery

Authentication, quota, refusal, unsupported capability, incomplete output and protocol failures preserve source evidence and pause the selected account. No automatic inference retries or billing fallbacks occur. `status` shows the original safe failure classification. Review [ChatGPT usage](https://chatgpt.com/settings/usage), resolve the reported restriction, then explicitly retry:

```sh
cdeck capture subscription resume personal
cdeck capture retry --dir /absolute/project
```

To stop this project's extraction while keeping its evidence, run:

```sh
cdeck capture subscription disable --dir /absolute/project
```

To sign out of the app-owned connection, run `cdeck capture subscription logout personal`. ContextDeck attempts session revocation, clears its local tokens, and retains the host/account registration for later sign-in. It reports if remote revocation could not be confirmed; disconnect the app in ChatGPT Settings in that case. Other source logins are untouched. In-flight processing observes selection/sign-out changes and cannot commit against a changed selection.

## Protocol and storage

OAuth uses PKCE, state, nonce and signature-validated OpenID identity. Account records live under the private ContextDeck user home, with owner-only directories/files. Refreshes serialize across processes and atomically replace the rotating token set. Tokens never enter command arguments, model input, environment variables or status output. Account labels are local names; distinct labels keep workspace registrations separate.

Requests use only fixed OpenAI HTTPS endpoints, reject redirects, and set `tools: []`, `tool_choice: "none"`, `store: false`, and `stream: true`. Generation starts no native harness process and loads no hooks, plugins or project instructions. A 120-second deadline, bounded UTF-8 event stream and strict response/item/model/effort checks precede semantic evidence validation and the canonical transaction. Partial text, refusal and tool-call output cannot publish a decision. The deadline and output bounds are local; unsupported subscription parameters such as `max_output_tokens` are omitted.

Official contracts: [registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), [account lifecycle](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions), [models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), [preview limits](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), and [error recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery).
