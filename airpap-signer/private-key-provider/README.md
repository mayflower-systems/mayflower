# Private key provider

An Effect v4 service for loading Solana signing keys on demand. It depends only
on `effect` and includes an interactive `rage` decryptor.

## Rage and IdentityMap

`rageDecryptLayer({ executable: "rage" })` provides `PrivateKeyProvider` and
requires two injected services: `IdentityMap` and
`ChildProcessSpawner.ChildProcessSpawner`. The server composes these services;
this package has no Node dependency.

```ts
import * as NodeServices from "@effect/platform-node/NodeServices"
import {
  identityMapLayer,
  rageDecryptLayer,
} from "@mayflower-sys/private-key-provider"
import { Layer } from "effect"

export const Keys = rageDecryptLayer().pipe(
  Layer.provide(
    identityMapLayer({
      "<Solana public address>": {
        identityFile: "/keys/yubikey-identity.txt",
        encryptedKeyFile: "/keys/solana.json.age",
      },
    }),
  ),
  Layer.provide(NodeServices.layer),
)
```

An `IdentityMapEntry` selects an identity file, an encrypted key file, and an
optional `keyFormat`. The default, `solana-keypair-json`, decodes an encrypted
JSON array of 32 or 64 integer bytes. Use `keyFormat: "raw"` for encrypted raw
32- or 64-byte keys. `IdentityMap.getIdentity(address)` returns the configured
entry or a typed `UnknownSigner` failure. Listing addresses never loads keys.

Each acquisition runs `rage --decrypt --identity=IDENTITY -- CIPHERTEXT` directly
without a shell. The process inherits terminal input and stderr so rage and its
YubiKey plugin can prompt; stdout is captured as plaintext. Detached mode is
disabled to preserve the controlling terminal. Keep the calling application in
the foreground. The identity file selects the YubiKey; rage and its plugin own
PIN/touch handling and any WSL/Windows integration.

Stdout is collected into a mutable byte buffer to support raw keys and clearing
plaintext; rage owns terminal interaction through inherited stdin and stderr.
Captured output is capped at 4 KiB and cleared on all exits. Nonzero process
exit codes never yield a key. Interruption closes the child scope, terminating
rage with a two-second grace period before forced termination. No plaintext is
cached or written to disk by this provider. JSON decoding necessarily creates
temporary JavaScript values that cannot all be explicitly erased.

## Other implementations

Implement `PrivateKeyProviderService` or adapt a loader with `layerFromLoader`:

```ts
import {
  layerFromLoader,
  type PrivateKeyProviderService,
} from "@mayflower-sys/private-key-provider"

export const makeKeys = (
  signerPublicKeys: ReadonlyArray<string>,
  loadPrivateKey: PrivateKeyProviderService["getPrivateKey"],
) => layerFromLoader({ signerPublicKeys, loadPrivateKey })
```

`signerPublicKeys` contains public metadata available without decryption.
`getPrivateKey(address)` returns an `Effect<Uint8Array, PrivateKeyProviderError>`
and can perform foreground interaction. The loader runs only when requested;
the adapter rejects unknown signers without invoking it. There is no key cache.

Return a fresh, caller-owned buffer containing either a 32-byte Ed25519 seed or
a 64-byte Solana secret key (seed followed by public key). The provider owns
cleanup until acquisition succeeds, including when acquisition is interrupted.
Never put private key bytes, decrypted output, or a PIN in errors or logs.

Consumers should use `withPrivateKey(address, use)`. It validates the key length
and overwrites the acquired buffer on success, failure, or interruption. The
raw bytes must not escape `use`. JavaScript and native crypto APIs can make
copies that this helper cannot erase.

`PrivateKeyProviderError.reason` distinguishes `UnknownSigner`, `Unavailable`,
`Cancelled`, and `InvalidKey`. An interactive implementation should fail with
`Cancelled` when the operator cancels, and release any child process or terminal
resources on interruption.

Run `pnpm --filter @mayflower-sys/private-key-provider build` and
`pnpm --filter @mayflower-sys/private-key-provider test` from the repository root.
