# Kimi Code adapter

[Chinese](README.md)

Adapts discovery, native session receipts, streamed events, and PTY quota output to the agent contract. The package has no dependency on Host sources. Its invocation context requires Host-owned runtime grants for the executable, workspace, credentials, process and history authorization.

This is local candidate source. Install it only for isolated integration until Host ports, legacy routing and live CLI acceptance have been completed. The candidate is not registered for public release.

Run `npm test` for protocol fixtures and `npm pack` for the local archive.

This version is a candidate for the paired Host. Once the official catalog lists it, install and enable it in Settings → Plugins, then select the client in member settings. To resume after disabling it, enable the same plugin entry.
