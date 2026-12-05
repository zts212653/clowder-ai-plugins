# Antigravity Agent adapter

[Chinese](README.md)

The adapter handles Antigravity CLI stream-json framing, native session identity and turn outcomes. The Host provides a private identity file under the selected account's profile and authorizes the executable, profile and working directory.

AGY members with a saved Google ACP configuration can reuse that personal subscription profile. The paired Host supplies the member identity and selected model. Text conversations can resume by native session ID. Managed native CLI accounts continue to use stream JSON.

Current tests cover protocol replay and version detection. Live account routing, approvals, warm turns, login and quota still require product acceptance.

This version is a candidate for the paired Host. Once the official catalog lists it, install and enable it in Settings → Plugins, then select the client in member settings. To resume after disabling it, enable the same plugin entry.
