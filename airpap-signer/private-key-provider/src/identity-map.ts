import { Context, Effect, Layer, Schema } from "effect"
import { PrivateKeyProviderError } from "./provider.ts"

const FilePath = Schema.NonEmptyString.check(
  Schema.makeFilter((path) => path !== "-" && !path.includes("\0"), {
    expected: "a file path, excluding stdin (-) and NUL bytes",
  }),
)

/** Public configuration selecting an age identity and the ciphertext it can decrypt. */
export const IdentityMapEntry = Schema.Struct({
  identityFile: FilePath,
  encryptedKeyFile: FilePath,
  /** Defaults to the Solana CLI's JSON byte-array representation. */
  keyFormat: Schema.optionalKey(
    Schema.Literals(["solana-keypair-json", "raw"]),
  ),
})
export interface IdentityMapEntry extends Schema.Schema.Type<
  typeof IdentityMapEntry
> {}

export interface IdentityMapService {
  readonly signerPublicKeys: ReadonlyArray<string>
  readonly getIdentity: (
    signerPublicKeyBase58: string,
  ) => Effect.Effect<IdentityMapEntry, PrivateKeyProviderError>
}

export class IdentityMap extends Context.Service<
  IdentityMap,
  IdentityMapService
>()("@mayflower-sys/private-key-provider/IdentityMap") {}

/** Snapshot trusted configuration without reading identity files or decrypting any key. */
export const identityMapLayer = (
  entries: Readonly<Record<string, IdentityMapEntry>>,
) =>
  Layer.effect(
    IdentityMap,
    Effect.gen(function* () {
      const identities = new Map(
        Object.entries(entries).map(([address, entry]) => [
          address,
          Object.freeze({ ...entry }),
        ]),
      )
      const signerPublicKeys = Object.freeze([...identities.keys()])
      const getIdentity = Effect.fn("IdentityMap.getIdentity")(function* (
        signerPublicKeyBase58: string,
      ) {
        const entry = identities.get(signerPublicKeyBase58)
        if (entry === undefined) {
          return yield* new PrivateKeyProviderError({
            signerPublicKeyBase58,
            reason: "UnknownSigner",
            message: "The requested signer has no configured identity",
          })
        }
        return entry
      })
      return IdentityMap.of({ signerPublicKeys, getIdentity })
    }),
  )
