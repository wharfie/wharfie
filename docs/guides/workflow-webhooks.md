# Start a workflow with a webhook

The Wharfie worker can receive a POST directly and start a named workflow.
Declare a route alongside `workflows` in `wharfie.app.js`. This example assumes
your manifest already declares the `investigate` workflow:

```js
webhooks: {
  datadog: { workflow: 'investigate', deliveryIdField: 'event_id' },
},
```

The map key is the route: `POST /hooks/datadog`. The entire JSON body becomes
the workflow input. The sender cannot choose another workflow or set the
ledger actor. At most 64 routes may be declared. No listener opens unless
the resident has both a declared route and a configured port.

## Try it locally

Set the port and a different random bearer token for each route in the
**worker's environment**. The variable name is `WHARFIE_WEBHOOK_TOKEN_`
followed by the route ID in uppercase with hyphens replaced by underscores.

```sh
export WHARFIE_WEBHOOK_PORT=8443
export WHARFIE_WEBHOOK_TOKEN_DATADOG="$(openssl rand -hex 32)"
./my-app wharfie worker
```

From source, use `wharfie ops worker --dir ./path/to/app` instead. From a
client with the same token:

```sh
curl -i http://127.0.0.1:8443/hooks/datadog \
  -H "Authorization: Bearer $WHARFIE_WEBHOOK_TOKEN_DATADOG" \
  -H 'Content-Type: application/json' \
  -d '{"event_id":"evt-17","service":"checkout"}'
```

`202 {"runId":"…"}` means the start is durably recorded. It does not mean the
workflow has finished. Use `./my-app wharfie inspect --run-id <runId> --json`.
Repeating the example against the same revision returns the same run ID, even
after a worker restart. The delivery key is scoped to the application and
route. After a lost response, retry with the original delivery ID and input.
If a deploy happened in between, `409` can mean the earlier revision already
started the run. Use `./my-app wharfie list --limit 10 --json` to find the run,
then `inspect` it. A new delivery ID starts separate work.
Reusing the same delivery ID with different input also returns `409`.

Without `deliveryIdField`, the sender must provide an `Idempotency-Key`
header. With it, the named top-level JSON field must contain the delivery ID
as a string (1–256 visible ASCII characters, no spaces). For Datadog, configure
a custom JSON payload with a stable event ID as a **quoted string** and a
custom `Authorization` header. Use an event/delivery identity, not a monitor ID
that would be reused across alerts.

## Receive HTTPS directly

The default listener is loopback HTTP. For a remote sender, configure the
worker with a bind IP and paths to a PEM certificate chain and private key:

```sh
export WHARFIE_WEBHOOK_HOST=0.0.0.0
export WHARFIE_WEBHOOK_TLS_CERT_FILE=/etc/wharfie/webhook-chain.pem
export WHARFIE_WEBHOOK_TLS_KEY_FILE=/etc/wharfie/webhook-key.pem
```

With these settings the same worker serves HTTPS. Point the sender at
`https://<certificate-hostname>:8443/hooks/datadog`. DNS, a reachable port,
and a trusted certificate are deployment inputs. Use a Linux host you manage:
the hosts that Wharfie creates on AWS and Hetzner accept only SSH, and Wharfie
treats any other inbound rule as a conflict.

The listener accepts UTF-8 `application/json` up to 64 KiB, at most 64 levels
deep. Bad credentials return `401`; unknown paths `404`; wrong methods `405`;
invalid input or missing delivery ID `400`; oversized bodies `413`; unsupported
media types `415`. A `503` means admission could not be confirmed: retry with
the same delivery key and input.

A body also returns `400`, and starts nothing, if parsing it would lose data:

- An object repeats a key, at any depth.
- A number would be rounded. For example, `9007199254740993` would become
  `9007199254740992`.

Have the sender quote 64-bit IDs and numbers with more than 15 significant
digits, such as timestamps in nanoseconds: `"orderId":"9007199254740993"`.
Sending the same body again can't succeed.

## Configure an installed Linux service

`service install` does not copy your shell environment. **Don't add a systemd
drop-in to the Wharfie unit.** With one present, `service status` reports
`degraded`, and `start`, `stop`, `restart`, `update` and `uninstall` refuse to run.

Use a dedicated service account: every service its systemd user manager
starts inherits these values. As that account, create a private
[`environment.d`](https://www.freedesktop.org/software/systemd/man/latest/environment.d.html)
file. This example configures loopback HTTP for an installed app:

```sh
umask 077
mkdir -p ~/.config/environment.d
cat > ~/.config/environment.d/60-wharfie-webhook.conf <<EOF
WHARFIE_WEBHOOK_PORT=8443
WHARFIE_WEBHOOK_TOKEN_DATADOG=$(openssl rand -hex 32)
EOF
systemctl --user daemon-reload
./my-app wharfie service restart --json
```

Configure the sender with the token from that file. Add the host and TLS
settings to the same file for HTTPS. Repeat the last two commands after
changing a token.

Repository tests don't cover this setup with a live systemd manager. Before
relying on it, send one request with a bad token and one with the right token,
and expect `401` and `202`.
