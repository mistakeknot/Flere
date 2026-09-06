# Provider authentication over RPC

RPC hosts use Pi's provider registry and shared credential store. Authentication
is a separate transient control plane: never persist its commands, responses,
events, prompts, codes, callback URLs or provider errors in session history,
review records, debug logs or capture evidence.

`get_providers` reloads configured providers from `models.json` without a network
catalog refresh, checks credential availability and returns `RpcAuthState`.
`get_auth_status` returns the current operation without restarting it. Responses
use the existing `response` envelope. Changes also emit
`{"type":"auth_state","data":...}`.

The state includes a runtime identity, provider IDs/names, OAuth/API-key methods,
whether each method is interactive, configured status/source, available model
IDs and the selected conversation model. Ambient-only providers remain listed.
Configured endpoints come from the existing Pi configuration.

Commands:

| Type | Required fields |
| --- | --- |
| `get_providers` | none |
| `get_auth_status` | none |
| `auth_login` | `runtimeId`, `provider`, `authType` (`oauth` or `api_key`) |
| `auth_response` | `runtimeId`, `operationId`, `promptId`, `value` |
| `auth_cancel` | `runtimeId`, `operationId` |
| `auth_logout` | `runtimeId`, `provider` |

An operation has a generated ID, provider, status, expiry time in Unix milliseconds,
transient provider events, and optionally a prompt. Prompt kinds are `text`,
`secret`, `manual_code`, or `select`; select responses use option IDs. Empty
responses are permitted for provider defaults and device-code fallback. Mask
input, and show instructions on a surface excluded from any active recording.

Only one login is pending per runtime. Operations expire after ten minutes.
Reconnect by discovering the same runtime and retrieving its outstanding prompt.
Cancelled, expired, consumed, wrong-runtime and wrong-operation responses fail.
Session invalidation disposes authentication before replacing the runtime.
Terminal operation states erase prompts and events. Storage and catalog errors
have fixed non-secret error codes; raw provider exceptions are never returned.

Login/logout reuse `ModelRuntime` credential synchronization. After login, a valid
selected model is retained; otherwise the connected provider's Pi default is
selected, falling back to its first available model. Execution routing remains
the host's policy decision.

For a restricted host, `flere --auth-storage-prepare --deny-project /project`
initializes the resolved shared credential file through trusted controller code
and prints only `authPath` and `lockPath`, or a fixed storage failure code.
The deny-project check runs before creating directories/files. Permit writes to
that exact file and its lock directory. `FLERE_MODELS_STORE_PATH` can place the
provider catalog cache in the host's writable runtime directory; it does not
move credentials or `models.json`. Keep project writes denied.

The fixed governed worker policy does not expose authentication commands.
