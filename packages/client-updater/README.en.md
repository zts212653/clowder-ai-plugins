# Client Updater

[Chinese guide](README.md)

`official.client-updater` is the Host-neutral update provider. It only reads manifests, compares versions and selects a fast-runtime or full-installer target. The Host handles downloads, SHA-256 and size verification, A/B slot switching, silent installer launch and restart. The plugin never spawns installers and never writes the application directory.

Install this version from the local `.tgz` after verifying the package digest. Catalog publication follows acceptance on a compatible installed Windows desktop. Portable and development clients do not self-update.

## Configuration

| Key | Purpose |
| --- | --- |
| `source` | `github-releases` (default) or `generic-manifest`. |
| `owner` / `repo` | GitHub repository, default `zts212653/clowder-ai`. |
| `githubBase` | GitHub API base, default `https://api.github.com`. Compatible servers can use `/api/v3`. GitHub manifest and asset URLs must allow anonymous downloads. |
| `githubToken` | Optional secret read only through `host.secrets.get`. Sent only to the GitHub API origin. |
| `manifestUrl` | Static internal manifest URL used with `generic-manifest`. Query and fragment are rejected. |
| `headers` | Optional secret JSON read only through `host.secrets.get`. Used for both manifest and file downloads on the same origin. |
| `channel` | `stable` or `beta`. `stable` rejects prereleases. |
| `autoCheck` / `autoDownload` | Silent check and background download policy. Manual checks still work when `autoCheck=false`. |
| `allowInsecureOrigin` | At most one loopback or RFC 1918 origin allowed to use plain HTTP. LAN credentials require HTTPS. |

Non-secret settings use only `host.config.get`. `githubToken` and `headers` use only `host.secrets.get`. Results never contain tokens, request headers or the trusted-origin setting.

## Integration

`plugin.yaml` declares `resources: [{ type: host-capability, id: client-updates }]` on its feature. `create().start(host)` returns:

```ts
{
  actions: {
    'clientUpdates.check': ({ info, manual }) => provider.check(info, { manual }),
    'clientUpdates.present': (state) => provider.present(state),
  },
  configRefresh,
  stop,
}
```

No `host.clientUpdates.register` is needed. When settings are saved the Host calls `configRefresh`, which re-reads configuration and swaps the provider. `createUpdateProvider` remains exported for isolated tests and controlled callers.

`clientUpdates.check` returns `{ autoCheck, autoDownload, target, fallback?, manifestUrl?, failure? }`. When there is no update, `target` is null. On a failed manual check, `failure` is either `configuration` or `source` so the desktop can offer a retry. Automatic checks stay silent in those cases. Installed Windows clients require a same-origin full installer with integrity metadata. The fast target includes that installer as its `fallback`. Desktop verifies the files independently. Only the full installer may repair a version in `failedVersions`.

`clientUpdates.present({ phase, version, progress })` returns one exact Chinese status line. `progress` is normalized to `0..1` internally and only the text renders a percentage:

- `checking` / `idle`: `null` (fully silent)
- `available`: `发现新版本 vX.Y.Z · 立即下载` (`download`)
- `downloading`: `正在更新 vX.Y.Z · 48%` (`progress: 0.48`)
- `verifying`: `正在校验 vX.Y.Z`
- `ready`: `vX.Y.Z 已就绪 · 立即重启更新` (`restart`)
- `applying`: `正在应用 vX.Y.Z · 即将重启`
- `failed`: `更新失败 · 重试` (`retry`)

## Manifest

A generic source reads a standard `update-manifest.json`. assets must stay on the manifest origin:

```json
{
  "version": "1.6.0",
  "publishedAt": "2026-11-01T12:00:00.000Z",
  "releaseNotes": "Fix things",
  "channel": "stable",
  "fastRuntime": {
    "win32-x64": {
      "minShellVersion": "1.4.0",
      "maxShellVersion": "1.5.9",
      "url": "https://updates.example.com/releases/runtime-1.6.0.tar.gz",
      "sha256": "<64-hex>",
      "size": 1048576,
      "assetName": "runtime-1.6.0.tar.gz",
      "entry": "packages/api/dist/index.js"
    }
  },
  "fullInstaller": {
    "win32-x64": {
      "url": "https://updates.example.com/releases/app-1.6.0-setup.exe",
      "sha256": "<64-hex>",
      "size": 8388608,
      "assetName": "app-1.6.0-setup.exe"
    }
  }
}
```

The fast track accepts only `.tar.gz`, keeps the fixed entry `packages/api/dist/index.js`, and requires a valid `minShellVersion`/`maxShellVersion`. An incompatible shell, a missing or malformed fast entry, or a previously rolled-back version falls back to the full installer. For GitHub, the release tag (optional leading `v`) must exactly match the manifest `version` and the manifest asset is `update-manifest.json`. The `stable` channel rejects prerelease releases and tags.

## Local installation

Upload the built plugin archive under Settings → Plugin Integrations, then enable it. `package.json` `files` includes `dist`, `plugin.yaml`, `assets` and both READMEs, so `assets/icon.svg` ships with the package.
