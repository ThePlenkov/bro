# Mesh hub/leaf accounts

Mesh NATS is an optional live transport. Beads and git/Dolt remain the
state-of-record; NATS authorization never grants a leaf permission to write a
foreign store.

## Onboard a leaf

An operator creates a leaf account under the hub's operator account, issues a
credential scoped to that account, and stores the credential in an environment
variable or credential helper. The credential value must not be committed or
placed in a command argument. Add the reference to the leaf's
`bro.config.json`:

```json
{
  "mesh": {
    "rig": "mesh://acme/worker",
    "nats": {
      "url": "tls://hub.example:4222",
      "account": "ACME_WORKER",
      "accountRef": "acme-worker",
      "credentialsRef": "BRO_MESH_NATS_CREDS",
      "enabled": true
    }
  }
}
```

`credentialsEnv` remains accepted for compatibility. `credentialsRef` is the
preferred name and may refer to an environment variable or credential-helper
key. `accountRef` is an operator inventory label; `account` is the NATS leaf
account name. The client only resolves the credential at connection time.

The hub provisions each leaf with least-privilege permissions:

- publish to each configured peer's `mesh.<peer>.inbox` and its own
  `mesh.<leaf>.reply`;
- subscribe to its own inbox and reply subjects;
- no publish permission for another rig's reply or inbox.

## JetStream policy

Core NATS remains the default and intentionally has no replay guarantee.
Set `jetStream` on the mesh binding when offline delivery is required. The
binding provisions one stream per rig with limits retention and `discard=old`;
configure `maxAgeMs` and `maxMessages` to bound replay. Consumers use explicit
acknowledgements. `replay: "all"` drains retained messages after reconnect;
`"new"` only receives messages published after the consumer is active.

Workers for the same rig may share `queueGroup` to load-balance each message
to one worker. Omit it for fan-out to every worker. A failed handler does not
ack; JetStream redelivers it up to `maxDeliver`, after which the operator must
inspect the bounded dead-letter policy.

Run `bro doctor --network` after provisioning. Revoking the leaf credential
causes connection failure deterministically; remove the account mapping and
credential reference when retiring a rig.
