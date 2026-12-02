import { Context, Effect, Layer, Schema } from "effect"

/** An Ed25519 seed (32 bytes) or a Solana secret key (64 bytes: seed + public key). */
export const PrivateKey = Schema.Uint8Array.check(
  Schema.makeFilter((bytes) => bytes.length === 32 || bytes.length === 64, {
    expected: "a 32-byte seed or a 64-byte Solana secret key",
  }),
)

export type PrivateKey = typeof PrivateKey.Type

export class PrivateKeyProviderError extends Schema.TaggedError<PrivateKeyProviderError>()(
  "PrivateKeyProviderError",
  {
    signerPublicKeyBase58: Schema.String,
    reason: Schema.Literals([
      "UnknownSigner",
      "Unavailable",
      "Cancelled",
      "InvalidKey",
    ]),
    message: Schema.String,
  },
) {}

export interface PrivateKeyProviderService {
  /** Public metadata only; listing supported signers must not decrypt keys. */
  readonly signerPublicKeys: ReadonlyArray<string>
  /**
   * Load on demand, including any foreground interaction. Return a fresh,
   * caller-owned buffer on every call; the caller must clear it after use.
   * Implementations own cleanup until acquisition succeeds, including on
   * interruption, and must not retain plaintext or include it in errors/logs.
   */
  readonly getPrivateKey: (
    signerPublicKeyBase58: string,
  ) => Effect.Effect<PrivateKey, PrivateKeyProviderError>
}

export class PrivateKeyProvider extends Context.Service<
  PrivateKeyProvider,
  PrivateKeyProviderService
>()("@mayflower-sys/private-key-provider/PrivateKeyProvider") {}

/** Adapt a lazy loader without reading or caching any key during layer acquisition. */
export const layerFromLoader = (options: {
  readonly signerPublicKeys: ReadonlyArray<string>
  readonly loadPrivateKey: PrivateKeyProviderService["getPrivateKey"]
}) =>
  Layer.effect(
    PrivateKeyProvider,
    Effect.gen(function* () {
      const signerPublicKeys = Object.freeze([
        ...new Set(options.signerPublicKeys),
      ])
      const getPrivateKey = Effect.fn("PrivateKeyProvider.getPrivateKey")(
        function* (signerPublicKeyBase58: string) {
          if (!signerPublicKeys.includes(signerPublicKeyBase58)) {
            return yield* new PrivateKeyProviderError({
              signerPublicKeyBase58,
              reason: "UnknownSigner",
              message: "The requested signer is not configured",
            })
          }
          return yield* options.loadPrivateKey(signerPublicKeyBase58)
        },
      )
      return PrivateKeyProvider.of({ signerPublicKeys, getPrivateKey })
    }),
  )

/**
 * Validate and use an acquired key, then overwrite its buffer on every exit.
 * Acquisition remains interruptible so an abandoned interactive prompt can stop.
 * Native crypto objects and copies held by the runtime cannot be explicitly wiped.
 */
export const withPrivateKey = Effect.fn("PrivateKeyProvider.withPrivateKey")(
  function* <A, E, R>(
    signerPublicKeyBase58: string,
    use: (key: PrivateKey) => Effect.Effect<A, E, R>,
  ) {
    const provider = yield* PrivateKeyProvider
    return yield* Effect.acquireUseRelease(
      Effect.interruptible(provider.getPrivateKey(signerPublicKeyBase58)),
      (key) =>
        Schema.decodeUnknownEffect(PrivateKey)(key).pipe(
          Effect.mapError(
            () =>
              new PrivateKeyProviderError({
                signerPublicKeyBase58,
                reason: "InvalidKey",
                message: "The provider returned an invalid private key",
              }),
          ),
          Effect.flatMap(use),
        ),
      (key) => Effect.sync(() => key.fill(0)),
    )
  },
)
