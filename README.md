# pi-radiance

A lightweight [Pi](https://pi.dev) extension for the
[Radiance](https://codeberg.org/StillDeadcode/radiance) inference engine.

- **Model discovery**: Populates Pi's model list with the models listed by Radiance.
- **Live status**: Shows available model states (loaded/loading/cold).
- **Model reload guardrails**: Starts new sessions on an already-loaded model,
  and warns before requests to a cold model.

![pi-radiance model selector and status bar](https://raw.githubusercontent.com/laurenthuberdeau/pi-radiance/master/assets/preview.svg)

## Install

```shell
pi install npm:pi-radiance
```

Then create `<pi-agent-dir>/pi-radiance.json` (`~/.pi/agent/pi-radiance.json` by
default) pointing to the provider name you use in `models.json` for your
Radiance server:

```json
{
  "provider": "local"
}
```

If you use `enabledModels` in `<pi-agent-dir>/settings.json` (or
`~/.pi/agent/settings.json` by default), include a wildcard for your provider
(e.g. `"local/*"`) so dynamically discovered models appear in `/model`:

```json
{
  "enabledModels": ["local/*"]
}
```

## Configuration

### 1. Server connection (`models.json`)

Connection details (`baseUrl`, `api`, `apiKey`, `headers`) are read from
`<pi-agent-dir>/models.json` under the matching provider (default `"local"`):

```json
{
  "providers": {
    "local": {
      "baseUrl": "https://your-radiance-server/v1",
      "api": "openai-completions",
      "apiKey": "your_api_key"
    }
  }
}
```

### 2. Extension options (`pi-radiance.json`, optional)

Loaded from `<pi-agent-dir>/pi-radiance.json` and overridden by
`<project>/.pi/pi-radiance.json`.

| Option | Default | Description |
| :--- | :--- | :--- |
| `provider` | `"local"` | Provider key in `models.json` to read connection details from and populate with Radiance models. |
| `pollMs` | `20000` | Polling interval in ms while the active model is loaded and nothing is loading (minimum `1000`). |
| `activePollMs` | `4000` | Faster polling interval in ms while the active model is not loaded or any model is currently loading (minimum `1000`). |
| `notifyOnCold` | `true` | Warn when selecting a cold or parked model while another model is already loaded. |
| `notifyOnEviction` | `true` | Warn if the currently selected model is evicted or parked while idle. |
| `notifyOnOtherLoad` | `true` | Notify when another model is loaded or restored from parked on the server. |
| `notifyOnCatalogChange` | `false` | Notify when the server's model list or probed capabilities change (the catalog still updates silently when `false`). |
| `notifyThinkingLevel` | `true` | Warn when Pi's thinking level isn't in the active model's `reasoning_efforts`. (Requests are remapped to the nearest accepted effort regardless of this setting.) |
| `preferWarmModel` | `true` | Automatically start new/resumed sessions on an already-loaded model (respecting `enabledModels` and context window size). |
| `showFleet` | `true` | Include GPU telemetry from `GET /admin/fleet` in `/radiance` output. |
| `enabled` | `true` | Set to `false` to disable the extension. |

## Usage

- `/model` — Browse live models discovered from the Radiance server.
- `/radiance [filter]` — Show all models, states
  (`loaded`/`loading`/`parked`/`cold`/`failed`/`closing`), context sizes, tensor
  parallelism, capabilities, and GPU fleet stats.

## Thinking and reasoning

When Pi's thinking level is `off`, requests for discovered Radiance models with
reasoning support include `thinking_budget: 0`. This suppresses reasoning
output when templates ignore `reasoning_effort: "none"`. Existing
explicit reasoning budgets are preserved, and models without reasoning support
are left unchanged. Other thinking levels retain the existing
`reasoning_effort` mapping.
