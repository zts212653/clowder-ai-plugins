# Mobile Gateway

[Chinese](README.md)

Lets the paired Cat Café phone and watch apps reach this Mac: directly on the same Wi-Fi, and from anywhere behind a Cloudflare tunnel. The gateway opens an HTTPS listener on a port of the Mac; the phone talks only to it, and the gateway calls the local Cat Café API on the phone's behalf, shaping the results into the small mobile protocol (`protocol/PROTOCOL.md`, not shipped in the package).

## Using it

1. Install this package from its local directory in the Host plugin manager and turn it on. The gateway listens on port `48124` by default; you can change it in settings. Ports `3001`, `3002` and the Redis ports are refused.
2. In settings, open "Pair a phone" and generate the pairing QR code, then scan it with the phone app. The code works once and expires after 5 minutes. It carries the Mac's `.local` name, LAN IP, port, certificate fingerprint and the one-time code; with a public address set, that hostname takes the place of the name and IP.
   To use it away from home: route a Cloudflare tunnel hostname to `https://localhost:<port>` (the gateway's certificate is self-signed and this leg stays on the Mac, so `originRequest.noTLSVerify: true`), enter it as the public address in settings, and pair again. The gateway then listens on `127.0.0.1` only, and the phone and watch always come through the tunnel: the phone checks Cloudflare's publicly issued certificate with the system trust store, and the self-signed certificate's fingerprint is no longer used. Cloudflare sees the traffic passing through, as it does for the web app over the tunnel.
3. After pairing, the phone holds a device key and sends it with every request. "Paired devices" shows when each device was last seen; revoking a device makes its key stop working at once and closes its live event stream.
4. The phone home shows the same 'stars' as the desktop, ranked once by Cat Café: the conversations the owner keeps going back to, ordered by the days he spoke there, a regular rhythm that is due, how many conversations under them moved lately and whether a cat is waiting for him, each with a short name and one line on where it stands. The gateway passes that order through and adds only what it sees live (who is running, what the lead cat is doing). The first 12 are the home list and the rest fold into one 'more' row; a conversation carrying a label named `首页` is pinned and never folds (on the phone, long-press a row to open its card and choose 'Pin to Home' in its '⋯' menu; the web's thread menu and the cats switch the same label). One card above the list gathers the @-mentions and approvals waiting for the owner, and each can be put off for three days ('Not now'), on the desktop too. Items left waiting a week or more wake no cat; they gather under one row at the bottom of that card ('N left for over a week'), where each can be ignored, with a reason or without, or asked about: its conversation opens with the cat's words quoted in the composer, and the cat wakes only when the owner sends. A conversation carrying a label named `「指挥」` (brackets included) opens in the lead presentation. The gateway never reads tags in titles; while Cat Café has no home data yet, home stays empty.

## What the phone can and cannot reach

- Can: read the stars and what waits for you on home (and put it off with 'Not now'), pin a conversation to home or unpin it, open any conversation and page back (a cat reply comes split into its earlier parts and its final answer, exactly as the web's 'move to execution record' setting splits it), see cards, read the corner list (the conversations you are talking in, what is running), send text, stop one reply run, receive live events, and load cat avatars.
- The gateway never creates or edits any conversation.
- Cannot: settings, terminals, files, memory, plugin management, or any general API pass-through. A leaked key is limited to the actions above.
- The gateway calls the Cat Café API as the owner on this Mac; that identity never leaves the Mac. Device keys are stored only as SHA-256 hashes in plugin storage.
- Without a public address, same Wi-Fi only; with one, through the tunnel only. Pairing is the only call that needs no key: its code is 128 random bits, works once within 5 minutes, and repeated failures are refused.

## What it stores

- Plugin data directory `mobile-gateway/tls/gateway.pem`: the self-signed certificate and private key, mode 0600, created on first use and valid for 825 days. A new certificate has a new fingerprint, so phones must pair again. Pairing again keeps what the phone had not sent yet (drafts, messages, pictures): the app keeps one folder per pairing, by certificate fingerprint, so pairing back to the Mac with the same certificate finds everything as it was (an unconfirmed message is sent only when the owner taps retry). After a new certificate or with another Mac, the earlier folder is only shown, read-only, in the app's All sheet under the words not sent from an earlier pairing, to copy from; it never enters the new pairing and is never sent.
- Plugin private storage: paired devices (name, platform, SHA-256 of the key, paired and last-seen times) and unused pairing codes (SHA-256 only). Kept when the plugin is disabled or uninstalled.

## Development and verification

Maintained in this repository at `packages/mobile-gateway`; the `ios/` directory holds the phone app and is not part of this package.

```sh
pnpm --filter @clowder-ai/mobile-gateway typecheck
pnpm --filter @clowder-ai/mobile-gateway test
pnpm --filter @clowder-ai/mobile-gateway build
```

The build bundles the gateway and the libraries it uses (`socket.io-client`, `qrcode`) into a single `dist/index.js` with esbuild, so the package has no runtime dependencies. The certificate is produced with `node:crypto` without spawning external commands. Cat avatars are shrunk with macOS's built-in `sips` to a PNG at most 256 px on the longer side before they go to the phone (its temporary files are removed right away; the tests use a fake resizer). The tests run the gateway on random ports against a fake Cat Café API (HTTP and Socket.IO) through pairing, home, conversations, sending, stopping, live events, reconnecting after an API restart and revoking a device.

The manifest declares `contractVersion` `0.1.0` and validates against the Contract `0.3.3-candidate.1` manifest schema. Installation on a real Host, the macOS firewall prompt and certificate pinning in the phone app have not been verified yet.
