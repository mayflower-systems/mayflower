import { Effect, Exit, Layer, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { IdentityMap, type IdentityMapEntry } from "./identity-map.ts"
import {
  PrivateKey,
  PrivateKeyProvider,
  PrivateKeyProviderError,
} from "./provider.ts"

const JsonKey = Schema.Array(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
).check(
  Schema.makeFilter((bytes) => bytes.length === 32 || bytes.length === 64, {
    expected: "a JSON array containing 32 or 64 integer bytes",
  }),
)

export interface RageDecryptOptions {
  /** Executable name or path; invoked directly, without a shell. Defaults to rage. */
  readonly executable?: string
}

/**
 * Inject an IdentityMap and a platform ChildProcessSpawner. stdin/stderr inherit
 * the foreground terminal; only stdout (the plaintext) is captured. Keep the
 * controlling terminal by disabling detached mode. The child is request-scoped.
 */
export const rageDecryptLayer = (options: RageDecryptOptions = {}) =>
  Layer.effect(
    PrivateKeyProvider,
    Effect.gen(function* () {
      const identities = yield* IdentityMap
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

      const getPrivateKey = Effect.fn("PrivateKeyProvider.rageDecrypt")(
        function* (signerPublicKeyBase58: string) {
          const identity = yield* identities.getIdentity(signerPublicKeyBase58)
          return yield* decryptKey(
            spawner,
            makeRageCommand(options.executable ?? "rage", identity),
            identity,
            signerPublicKeyBase58,
          )
        },
      )

      return PrivateKeyProvider.of({
        signerPublicKeys: Object.freeze([...identities.signerPublicKeys]),
        getPrivateKey,
      })
    }),
  )

const makeRageCommand = (executable: string, identity: IdentityMapEntry) =>
  ChildProcess.make(
    executable,
    [
      "--decrypt",
      `--identity=${identity.identityFile}`,
      "--",
      identity.encryptedKeyFile,
    ],
    {
      stdin: "inherit",
      stdout: "pipe",
      stderr: "inherit",
      detached: false,
      windowsHide: false,
      shell: false,
      forceKillAfter: "2 seconds",
    },
  )

const decryptKey = Effect.fn("PrivateKeyProvider.decryptRageKey")(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  command: ChildProcess.Command,
  identity: IdentityMapEntry,
  signerPublicKeyBase58: string,
) {
  let key: Uint8Array | undefined
  const decrypt = Effect.gen(function* () {
    const handle = yield* spawner
      .spawn(command)
      .pipe(
        Effect.mapError(() =>
          failure(
            signerPublicKeyBase58,
            "Unavailable",
            "Unable to start rage decryption",
          ),
        ),
      )
    const plaintext = yield* readPlaintext(handle.stdout, signerPublicKeyBase58)
    yield* ensureSuccessfulExit(handle, signerPublicKeyBase58)
    key = yield* decodeKey(plaintext, identity).pipe(
      Effect.mapError(() =>
        failure(
          signerPublicKeyBase58,
          "InvalidKey",
          "Rage did not return a valid Solana private key",
        ),
      ),
    )
    return key
  })

  return yield* decrypt.pipe(
    Effect.scoped,
    Effect.onExit((exit) =>
      Effect.sync(() => {
        // Ownership transfers only after the child scope has closed successfully.
        if (Exit.isFailure(exit)) key?.fill(0)
      }),
    ),
  )
})

const readPlaintext = Effect.fn("PrivateKeyProvider.readRagePlaintext")(
  function* (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
    signerPublicKeyBase58: string,
  ) {
    // Mutable bytes preserve raw keys and allow wiping; terminal prompts use inherited stderr.
    const buffer = yield* Effect.acquireRelease(
      Effect.sync(() => new Uint8Array(4096)),
      (bytes) => Effect.sync(() => bytes.fill(0)),
    )
    let size = 0
    yield* stdout.pipe(
      Stream.mapError(() =>
        failure(
          signerPublicKeyBase58,
          "Unavailable",
          "Unable to read rage decryption output",
        ),
      ),
      Stream.runForEach((chunk) =>
        Effect.suspend(() => {
          if (size + chunk.length > buffer.length) {
            chunk.fill(0)
            return failure(
              signerPublicKeyBase58,
              "InvalidKey",
              "Decrypted key exceeds the output limit",
            )
          }
          buffer.set(chunk, size)
          size += chunk.length
          chunk.fill(0)
          return Effect.void
        }),
      ),
    )
    return buffer.subarray(0, size)
  },
)

const ensureSuccessfulExit = Effect.fn("PrivateKeyProvider.ensureRageExit")(
  function* (
    handle: ChildProcessSpawner.ChildProcessHandle,
    signerPublicKeyBase58: string,
  ) {
    const code = yield* handle.exitCode.pipe(
      Effect.mapError(() =>
        failure(
          signerPublicKeyBase58,
          "Unavailable",
          "Rage decryption was interrupted",
        ),
      ),
    )
    if (code !== 0) {
      return yield* failure(
        signerPublicKeyBase58,
        code === 130 ? "Cancelled" : "Unavailable",
        "Rage decryption did not succeed",
      )
    }
  },
)

const decodeKey = Effect.fn("PrivateKeyProvider.decodeRageKey")(function* (
  plaintext: Uint8Array,
  identity: IdentityMapEntry,
) {
  if (identity.keyFormat === "raw") {
    yield* Schema.decodeUnknownEffect(PrivateKey)(plaintext)
    return plaintext.slice()
  }

  const parsed = yield* Effect.try((): unknown =>
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)),
  )
  return yield* Schema.decodeUnknownEffect(JsonKey)(parsed).pipe(
    Effect.map((bytes) => new Uint8Array(bytes)),
    Effect.ensuring(
      Effect.sync(() => {
        if (Array.isArray(parsed)) parsed.fill(0)
      }),
    ),
  )
})

const failure = (
  signerPublicKeyBase58: string,
  reason: PrivateKeyProviderError["reason"],
  message: string,
) => new PrivateKeyProviderError({ signerPublicKeyBase58, reason, message })
