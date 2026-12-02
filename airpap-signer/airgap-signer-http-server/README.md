# Airgap signer HTTP server

An Effect v4 HTTP API that compiles plaintext Solana instructions with
`@solana/kit` and returns one detached Ed25519 signature. The caller adds that
signature to its transaction and submits it. A `PrivateKeyProvider` supplies
keys locally on the signing laptop.

The [API definition](./src/api.ts) is available through the `/api` package
export. The `/client` export generates a typed Effect HTTP client without
importing the Node server or private key provider.

## Start from a terminal

Install `rage` and the identity plugin needed by your YubiKey in the signing
laptop's execution environment. First confirm that ordinary interactive
decryption works in the same terminal:

```bash
rage --decrypt --identity /path/to/yubikey-identity.txt /path/to/solana.json.age > /dev/null
```

Create a JSON identity map, for example `/path/to/signer-identities.json`:

```json
{
  "<Solana public address>": {
    "identityFile": "./yubikey-identity.txt",
    "encryptedKeyFile": "./solana.json.age"
  }
}
```

Replace the placeholder with the actual base58 public address. Each address
selects its own identity and ciphertext; multiple addresses can share an
identity. Relative paths in entries are resolved beside the map file. The map
and address list are validated and snapshotted at startup without decrypting
keys. Restart to change the map.

The default ciphertext format is an encrypted Solana JSON key array (32 or 64
integer bytes). Set `"keyFormat": "raw"` in an entry for encrypted raw 32- or
64-byte keys.

From the repository root, build once and start in the foreground:

```bash
pnpm --filter @mayflower-sys/airgap-signer-http-server... build
pnpm --filter @mayflower-sys/airgap-signer-http-server start \
  --identity-map /path/to/signer-identities.json \
  --host 127.0.0.1 \
  --port 8787
```

Use the laptop's private interface address with `--host` for remote clients.
The configured private network controls access to signing with the allowed keys.
`pnpm --filter @mayflower-sys/airgap-signer-http-server start --help` lists flags.
After building, the equivalent direct invocation is
`node airpap-signer/airgap-signer-http-server/dist/cli.js --identity-map /path/to/signer-identities.json`.

| Flag             | Default     | Meaning                                              |
| ---------------- | ----------- | ---------------------------------------------------- |
| `--identity-map` | required    | Path to the JSON identity map                        |
| `--host`         | `127.0.0.1` | Listen interface                                     |
| `--port`         | `8787`      | Listen port, 0–65535; 0 selects an ephemeral port    |
| `--rpc-url`      | omitted     | Optional HTTP(S) RPC URL for `recentBlockhash: null` |
| `--rage-binary`  | `rage`      | Executable name or path                              |

Configuration comes from CLI arguments. Omitting `--rpc-url` selects offline
operation; a client-supplied blockhash never triggers an RPC call.

On each valid signing request, the injected `IdentityMap` selects the identity
and encrypted key file, then the provider runs `rage` with terminal input and
stderr inherited. PIN/touch interaction remains available in the foreground
while decrypted stdout stays in memory. Requests serialize through one permit,
so prompts cannot overlap within a server instance. Disconnecting a request
interrupts decryption and releases the child process scope. The provider does
not cache keys. PIN/touch prompt frequency follows your YubiKey's policy.

`rage` and its identity plugin handle hardware access, including any WSL/Windows
bridge. The server does not configure USB forwarding or change YubiKey policies.

## Start from TypeScript

`start(args?)` is exported and accepts the same argument array as the CLI. With
no argument it reads the process arguments:

```ts
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import { start } from "@mayflower-sys/airgap-signer-http-server"

NodeRuntime.runMain(
  start([
    "--identity-map",
    "/path/to/signer-identities.json",
    "--host",
    "127.0.0.1",
    "--port",
    "8787",
  ]),
)
```

For a different key provider, compose `makeServerLayer({ hostname, port, rpcUrl })`
with your own `PrivateKeyProvider` layer and run it with `Layer.launch`.

## POST /sign

```json
{
  "signerPublicKeyBase58": "<configured signer address>",
  "payerAddressBase58": "<fee payer address>",
  "recentBlockhash": "<blockhash, or null to request RPC lookup>",
  "instructions": [
    {
      "programAddress": "<program address>",
      "accounts": [{ "address": "<account address>", "role": 3 }],
      "data": [1, 2, 3]
    }
  ]
}
```

Account roles use Kit's numeric values: `0` readonly, `1` writable, `2`
readonly signer, `3` writable signer. `accounts` and `data` may be omitted.
Instruction data is a JSON array of integer bytes. `encodeInstructions` on the
client export converts Kit instructions to this representation.

The server compiles a v0 transaction without address lookup tables. It checks
the requested signer is configured, is required by that transaction, and that
the transaction fits Solana's serialized size limit before loading a key. The
fee payer may be a different signer. Unknown JSON fields are rejected, and the
Node server limits request bodies to 64 KiB.

The raw key is cleared immediately after importing it into native crypto. The
derived public address must match the requested signer. Imported signing keys
are not cached. When a blockhash is requested, RPC lookup occurs after the
interactive unlock and has a 15-second timeout.

The successful response is:

```json
{
  "signerPublicKeyBase58": "<requested signer>",
  "signatureBase58": "<64-byte Ed25519 signature encoded as base58>",
  "recentBlockhash": "<blockhash actually signed>",
  "lastValidBlockHeight": null,
  "transactionMessageBase64": "<exact signed message bytes encoded as base64>"
}
```

`lastValidBlockHeight` is a decimal string when RPC supplies it and `null` when
the client supplies the blockhash. Returning the actual blockhash and message
lets the client reconstruct the signed transaction, including after an RPC
lookup. Changing any message bytes invalidates the signature.

Malformed requests return 400, unknown signers 404, unavailable keys or
blockhashes 503, and signing failures 500. Errors contain stable public messages;
provider error details stay local. The server registers only `POST /sign`.

## Call from an Effect client

```ts
import {
  compileSigningTransaction,
  makeSignerClient,
  type SignRequest,
} from "@mayflower-sys/airgap-signer-http-server/client"
import {
  address,
  getBase58Encoder,
  getBase64Decoder,
  getTransactionEncoder,
  signatureBytes,
} from "@solana/kit"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"

export const requestSignature = (payload: SignRequest) =>
  Effect.gen(function* () {
    const client = yield* makeSignerClient("http://127.0.0.1:8787")
    const result = yield* client.signer.sign({ payload })
    const transaction = compileSigningTransaction(
      payload,
      result.recentBlockhash,
    )
    if (
      result.signerPublicKeyBase58 !== payload.signerPublicKeyBase58
      || getBase64Decoder().decode(transaction.messageBytes)
        !== result.transactionMessageBase64
    ) {
      return yield* Effect.fail(new Error("Unexpected signing response"))
    }
    const signed = {
      ...transaction,
      signatures: {
        ...transaction.signatures,
        [address(result.signerPublicKeyBase58)]: signatureBytes(
          getBase58Encoder().encode(result.signatureBase58),
        ),
      },
    }
    // Add any remaining signatures before submitting this transaction.
    return getTransactionEncoder().encode(signed)
  }).pipe(Effect.provide(FetchHttpClient.layer))
```

Run `pnpm --filter @mayflower-sys/airgap-signer-http-server... build` followed by
`pnpm --filter @mayflower-sys/airgap-signer-http-server test` from the repository
root. Tests use throwaway keys, in-memory HTTP transports, and an ephemeral
loopback server for the startup/shutdown check.
