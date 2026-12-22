# pi-radiance

A lightweight [Pi](https://pi.dev) extension for [Radiance](https://codeberg.org/StillDeadcode/radiance) multi-model inference servers.

- **Dynamic model catalog**: Populates your configured provider's models from `GET /v1/models` (filtering out non-chat/virtual models) and maps context windows, supported modalities, and `reasoning_efforts`.
- **Periodic polling**: Polls `/v1/models` every 20s (4s while the active model is non-resident or any model is loading) and keeps `/model` sorted with resident models first.
- **Warm-model startup**: Starts sessions on an already-resident model when available so you avoid cold loads and evicting other users.
- **Status & guardrails**: Shows live footer status (`rad ● <model> · N up/M cold`), warns on cold/parked/evicted models, rewrites unsupported `reasoning_effort` values to the nearest accepted level, and provides `/radiance` for a full model + GPU fleet table.
- **Read-only by design**: Only issues `GET` requests (`/v1/models` and `/admin/fleet`); never triggers loads, unloads, or idle-TTL resets.

## Install

```bash
pi install npm:pi-radiance
```

Or install locally during development:

```bash
pi -e ./radiance.ts
# or
pi install ./
```

## Configuration

### 1. Server connection (`models.json`)

Connection details (`baseUrl`, `api`, `apiKey`) are read from `<pi-agent-dir>/models.json` under the matching provider (default `"local"`):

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

If you use `enabledModels` in `<pi-agent-dir>/settings.json`, include a wildcard for your provider (e.g. `"local/*"`) so dynamically discovered Radiance models appear in `/model`:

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
  "notifyThinkingLevel": true,
  "preferWarmModel": true,
  "showFleet": true,
  "enabled": true
}
```

## Usage

- `/radiance [filter]` — Show all models, states (`resident`/`loading`/`parked`/`cold`/`failed`), context sizes, tensor parallelism, capabilities, and GPU fleet stats.
- `/model` — Browse live models with resident models sorted first.
