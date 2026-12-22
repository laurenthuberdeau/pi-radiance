# pi-radiance

A lightweight [Pi](https://pi.dev) extension for the
[Radiance](https://codeberg.org/StillDeadcode/radiance) inference engine.

- **Dynamic model listing**: Populates your pi's model list with the models listed by Radiance.
- **Periodic polling**: Polls `/v1/models` to track model status in real-time (loaded/unloaded).
- **Warm-model startup**: Starts sessions on an already-loaded model when available to avoid cold loads and evicting other users.
- **Status & guardrails**: Shows live footer status (`rad ● <model> · N up/M cold`) and warns before using cold/parked/evicted models.

## Install

```bash
pi install npm:pi-radiance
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

If you use `enabledModels` in `<pi-agent-dir>/settings.json`, include a wildcard for your provider (e.g. `"local/*"`) so dynamically discovered models appear in `/model`:

```json
{
  "enabledModels": ["local/*"]
}
```

### 2. Extension options (`pi-radiance.json`, optional)

Loaded from `<pi-agent-dir>/pi-radiance.json` and overridden by `<project>/.pi/pi-radiance.json`:

```json
{
  "provider": "local",
  "pollMs": 20000,
  "activePollMs": 4000,
  "notifyOnCold": true,
  "notifyOnEviction": true,
  "notifyOnOtherLoad": true,
  "notifyOnCatalogChange": false,
  "notifyThinkingLevel": true,
  "preferWarmModel": true,
  "showFleet": true,
  "enabled": true
}
```

| Option | Default | Description |
| :--- | :--- | :--- |
| `provider` | `"local"` | Provider key in `models.json` to read connection details from and populate with Radiance models. |
| `pollMs` | `20000` | Polling interval in ms while the active model is loaded and nothing is loading (minimum `1000`). |
| `activePollMs` | `4000` | Faster polling interval in ms while the active model is not loaded or any model is currently loading (minimum `1000`). |
| `notifyOnCold` | `true` | Warn when selecting a cold or parked model while another model is already loaded. |
| `notifyOnEviction` | `true` | Warn if the currently selected model is evicted or parked while idle. |
| `notifyOnOtherLoad` | `true` | Notify when another model is loaded or restored from parked on the server. |
| `notifyOnCatalogChange` | `false` | Notify when the server's model list or probed capabilities change (the catalog still updates silently when `false`). |
| `notifyThinkingLevel` | `true` | Warn when the selected Pi thinking level is not accepted by the active model's `reasoning_efforts`. |
| `preferWarmModel` | `true` | Automatically start new/resumed sessions on an already-loaded model (respecting `enabledModels` and context window size). |
| `showFleet` | `true` | Include GPU telemetry from `GET /admin/fleet` in `/radiance` output. |
| `enabled` | `true` | Set to `false` to disable the extension. |

## Usage

- `/model` — Browse live models discovered from the Radiance server.
- `/radiance [filter]` — Show all models, states
  (`loaded`/`loading`/`parked`/`cold`/`failed`), context sizes, tensor
  parallelism, capabilities, and GPU fleet stats.
