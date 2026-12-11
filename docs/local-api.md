# Local settings API

An opt-in way for a script on the same computer to read and change a small set of live settings (appearance, notifications, bots and similar: the allowlist in `packages/core/src/settings/live.ts`). It is off by default. Nothing listens on the network.

## Turning it on

Start the desktop app with either:

```bash
xari-bulbul --local-api
HARNESS_LOCAL_API=1 xari-bulbul
```

The app reads the request once at startup and removes `HARNESS_LOCAL_API*` from its own environment, so shells, MCP servers and terminals it starts do not see it. Only the instance that holds the profile's single-instance lock serves the API. It stops when the app quits.

## Transport and token

| OS | Endpoint | Access control |
| --- | --- | --- |
| macOS, Linux | Unix socket `<data dir>/api/local.sock` (falls back to `/tmp/xb-<uid>-<hash>/local.sock` when that path is too long for a socket) | folder `0700`, socket `0600`, checked to be owned by you |
| Windows | named pipe `\\.\pipe\xari-bulbul-api-<hash>` | bearer token only: the pipe itself is readable by other local accounts by default, while the descriptor file holding the token is restricted to your user by ACL |

Every request needs `Authorization: Bearer <token>`. The token is 256 random bits, new on every start, kept in memory and in the descriptor file `<data dir>/local-api.json` (removed on a clean exit). The file is created empty and restricted to you before the token is written, then renamed into place, so it is never visible half-written or readable by others. On macOS and Linux that is mode `0600`. On Windows the mode does nothing, so the app runs `icacls` to drop the inherited permissions and grant full control to your user's SID only; if that fails, the API does not start.

```json
{ "version": 1, "transport": "unix-socket", "path": "/Users/you/Library/Application Support/Xarı Bülbül/api/local.sock", "token": "…", "pid": 1234, "startedAt": "…" }
```

The data dir is `~/Library/Application Support/Xarı Bülbül` (macOS), `%APPDATA%\Xarı Bülbül` (Windows), `$XDG_CONFIG_HOME/Xarı Bülbül` or `~/.config/Xarı Bülbül` (Linux), or `HARNESS_DATA_DIR`.

The token is never placed in an environment variable or command line, and the listening socket is not passed to child processes. Browsers cannot reach a Unix socket or pipe; requests that carry `Origin` or `Sec-Fetch-*` headers are refused anyway.

Anything running as your user can read the descriptor file, including commands an agent runs in the shell tool. Treat the API like access to your settings file: the allowlist in `live.ts` is what limits the damage (no keys, paths, commands, URLs, permission rules or budgets).

## Endpoints

Only `/v1/settings`.

`GET /v1/settings` returns `{ "settings": { … } }`.

`PATCH /v1/settings` with `Content-Type: application/json` and a JSON object body, for example `{"appearance":{"theme":"dark"}}`. The whole patch is validated first; on success the settings are saved, running chats and the window are updated, and the response is `{ "settings": { … } }` with the new values. Patches are applied one at a time, in arrival order. The response never carries more than the allowlisted settings. A bot that has tools, skills, memory, an automatic mode or a gateway keeps its `persona` and `name` (and stays off if it is off); those are changed in the Bots tab.

```bash
D="$HOME/Library/Application Support/Xarı Bülbül/local-api.json"
SOCK=$(jq -r .path "$D"); TOKEN=$(jq -r .token "$D")
curl --unix-socket "$SOCK" -H "Authorization: Bearer $TOKEN" http://localhost/v1/settings
curl --unix-socket "$SOCK" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -X PATCH -d '{"appearance":{"theme":"dark"}}' http://localhost/v1/settings
```

From Node (works for pipes too): `http.request({ socketPath: descriptor.path, path: '/v1/settings', headers: { Authorization: `Bearer ${descriptor.token}` } })`.

## Errors

Errors are `{ "error": { "code": "…", "message": "…" } }`.

| Status | code | When |
| --- | --- | --- |
| 400 | `invalid_json`, `invalid_patch`, `invalid_settings`, `bad_request` | body is not JSON, not an object, or the patch is rejected (message lists the fields) |
| 401 | `unauthorized` | missing or wrong token |
| 403 | `forbidden` | browser-style headers |
| 404 / 405 | `not_found`, `method_not_allowed` | other path or method |
| 413 | `body_too_large` | body over 256 KiB |
| 415 | `unsupported_media_type` | PATCH without `application/json` |
| 429 | `too_many_attempts` | 20 failed authentications in a minute; waits a minute |
| 500 | `internal_error` | anything unexpected; details go to the app log, not to the client |
| 504 | `timeout` | the app took over 30 s |

Other limits: 8 KiB of headers, 5 s to send headers, 15 s per request, 8 simultaneous connections.

## Code

- Transport: `packages/core/src/host/local-api.ts` (`LocalApi`), tests in `packages/core/test/local-api.test.ts`.
- Wiring: `startLocalApi()` in `apps/desktop/src/main/index.ts`, calling `controller.getLiveSettings()` and `controller.updateLiveSettings(patch)`.
