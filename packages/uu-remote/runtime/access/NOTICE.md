# Remote access provenance

Derived from [mindfn/Hostlet-plugins remote-access](https://github.com/mindfn/Hostlet-plugins/tree/923fee1d811ac03d95f162ebd5ba3d8c850d3744/remote-access), MIT, copyright 2026 mindfn. See LICENSE and vendor/uqr.LICENSE. The QR renderer is bundled unchanged.

The channel, Cloudflare, SSH, device, passphrase, gateway and pairing modules are adapted from the upstream TypeScript and browser sources. This JavaScript distribution runs inside Clowder without a Hostlet SDK installation. platform.js provides storage and process primitives. index.js uses the existing owner panel. workspace.js maps paired requests to the Clowder mobile workbench allowlist. Public assets and the channel chooser target Clowder. The application uses a separate data directory, cookie, default port and Caddy include path.

No Hostlet credential import, terminal proxy or DNS deletion endpoint is included. Keep the original attribution and licenses when updating these modules.
