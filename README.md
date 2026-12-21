# OpenClaw Notebook

Keep private notes and edit shared pages together in the OpenClaw Control UI. Built for [OpenClaw’s multiplayer architecture](https://docs.openclaw.ai/start/multiplayer): one trusted team, one Gateway, individual sign-ins.

![Alex and Morgan editing a shared checklist with different ink colors](https://raw.githubusercontent.com/service-cyber/openclaw-notebook/main/docs/multiplayer.png)

*Example with fictional profiles. Personal Ink helps distinguish contributions, but color is not proof of authorship.*

- Maintainer: [service-cyber](https://github.com/service-cyber/openclaw-notebook) · [Report an issue](https://github.com/service-cyber/openclaw-notebook/issues)
- Package: `@service-cyber/openclaw-notebook` (publisher verification pending; not yet listed or reviewed on ClawHub)
- Runtime plugin ID: `openclaw-notebook`
- Compatibility: OpenClaw `>=2026.12.3`, Node `>=24.22.1` (built against pinned `openclaw` SDK `2026.12.14`)

## Multiplayer architecture and trust boundary

OpenClaw Notebook is designed specifically for **OpenClaw's multiplayer architecture**: one trusted shared Gateway where each teammate signs in with an individual OpenClaw profile (for example through Tailscale Serve or an identity-aware proxy such as Cloudflare Access).

- **Individual profiles required:** All RPC methods fail closed unless the request carries an individually authenticated `personProfileId` and required operator scopes (`operator.read` for viewing/export; `operator.write` for editing, presence, and preferences). Shared-secret owner sessions and synthetic identities cannot access Notebook.
- **No strong isolation from host administrators:** All notebook records live in the Gateway's retained V2 keyed storage under one trust domain. Host administrators and processes with direct access to the Gateway state store can read or modify stored notebook data. If you need strong isolation between mutually untrusted people or organizations, run separate Gateways on isolated hosts or OS users.

## What it provides

- **Per-person private notebooks:** Multi-page plain-text notebooks scoped to each signed-in profile (`private:<personProfileId>`).
- **Shared Team Notebook:** Optional CRDT-backed collaborative multi-page notebook (`team:default`) restricted to explicitly configured `teamMembers`.
- **Workspace controls:** 1, 2, or 3 split panes, Personal Ink per-author text tinting, live presence cursors, and per-person Team unread indicators.
- **Durability and recovery:** Browser IndexedDB offline outbox, non-destructive conflict handling, bounded revision history/recovery, and UTF-8 `.txt` export.

## Install from source

Review the source before installing. Use a compatible Node.js version and a trusted OpenClaw Gateway. From the repository root:

```bash
npm ci
npm run build
npm run pack:artifact
openclaw plugins install ./openclaw-notebook.tgz --no-enable
```

Review any permission prompts, then configure the plugin below. Do not replace another installation with the same plugin ID without a backup. The pack command refuses to overwrite an existing archive.

## Setup

1. Ensure your OpenClaw Gateway uses per-person sign-in (Tailscale Serve or trusted-proxy auth) rather than a single shared secret.
2. List verified Gateway profile IDs on the host:

   ```bash
   openclaw users list --json
   ```

3. Configure `plugins.entries.openclaw-notebook.config` in your OpenClaw configuration. Team Notebook has **no default members** and denies all Team access until you explicitly list authorized profiles in `teamMembers`:

   ```json5
   {
     plugins: {
       entries: {
         "openclaw-notebook": {
           enabled: true,
           config: {
             teamMembers: [
               {
                 profileId: "00000000-0000-4000-8000-000000000001",
                 displayName: "Alex",
                 color: "#2563eb",
               },
               {
                 profileId: "00000000-0000-4000-8000-000000000002",
                 displayName: "Morgan",
                 color: "#16a34a",
               },
             ],
           },
         },
       },
     },
   }
   ```

   If `teamMembers` is omitted or empty, individually signed-in operators still have their own private notebooks, and Team Notebook remains unavailable.

4. Apply the configuration, then run `openclaw plugins reload openclaw-notebook`. Follow any restart guidance from the CLI. Refresh all open Control UI tabs before editing. Choose **Notebook → My Notebook** for personal notes, or **Team Notebook → My Ink** to choose a writing color.

## Optional agent integration

Agent tool access is **disabled by default** (`agentAccess.enabled: false`). When disabled, no agent tools are registered.

To opt in, set `agentAccess.enabled: true` and specify the exact OpenClaw `agentId` allowed to read and append to Team Notebook pages:

```json5
{
  plugins: {
    entries: {
      "openclaw-notebook": {
        config: {
          agentAccess: {
            enabled: true,
            agentId: "assistant",
            displayName: "Team Assistant",
            allowedPageIds: ["default"],
          },
        },
      },
    },
  },
}
```

- `agentId` is required when `enabled` is `true`; only that agent receives `notebook_team_read` and `notebook_team_append`.
- `allowedPageIds` restricts reads and appends to the listed active Team page IDs (omitting it or passing an empty array allows all active Team pages).
- `displayName` sets the label shown in attributed appends and Team history (formatted as `<displayName> (Agent)`, or `Agent (<agentId>)` when omitted).
- The plugin’s agent tools have no private-notebook access. Anyone able to direct the configured agent may share its delegated Team access. Only enable it for a trusted audience.

## Privacy and data handling

- **Server storage:** Data is stored exclusively in OpenClaw's host-managed V2 keyed stores (`notebook-manifests`, `notebook-chunks`, `notebook-unread`, `notebook-team-inks`, and bounded `notebook-page-indexes`). Disabling or uninstalling the plugin leaves retained server data intact until purged by the host administrator.
- **Browser storage:** Offline drafts, CRDT outbox entries, and pane layout preferences are stored locally in IndexedDB, partitioned by Gateway origin and authenticated `personProfileId`. On account change or revocation, pending local edits are quarantined for export rather than leaked across accounts.
- **Network behavior:** The plugin communicates only through authenticated OpenClaw Gateway RPC methods and makes no external network calls.

## Building and packaging

```bash
npm ci
npm run build
npm run pack:artifact
```

`npm run pack:artifact` produces a self-contained native tarball containing `package.json`, `openclaw.plugin.json`, `README.md`, `LICENSE`, `THIRD_PARTY_NOTICES.md`, bundled backend (`dist/index.js`) and CRDT worker (`dist/server/team-worker-entry.js`), and content-hashed Control UI assets (`dist/control-ui/<sha256>/`).

## License

MIT License. Copyright (c) 2026 service-cyber contributors. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
