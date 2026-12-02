import {
  IdentityMapEntry,
  identityMapLayer,
} from "@mayflower-sys/private-key-provider"
import { Effect, FileSystem, Layer, Path, Schema } from "effect"
import { AddressBase58 } from "./api.ts"

const IdentityMapFile = Schema.Record(AddressBase58, IdentityMapEntry).check(
  Schema.isMinProperties(1),
)

export class SignerConfigurationError extends Schema.TaggedError<SignerConfigurationError>()(
  "SignerConfigurationError",
  { message: Schema.String },
) {}

/** Relative identity and ciphertext paths are resolved beside the map file. */
export const identityMapLayerFromFile = (file: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const absoluteFile = path.resolve(file)
      const text = yield* fs.readFileString(absoluteFile).pipe(
        Effect.mapError(
          () =>
            new SignerConfigurationError({
              message: `Unable to read identity map: ${absoluteFile}`,
            }),
        ),
      )
      const entries = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(IdentityMapFile),
      )(text, {
        onExcessProperty: "error",
      }).pipe(
        Effect.mapError(
          () =>
            new SignerConfigurationError({
              message:
                "Identity map must contain valid Solana addresses, identityFile, encryptedKeyFile, and an optional keyFormat (raw or solana-keypair-json)",
            }),
        ),
      )
      const directory = path.dirname(absoluteFile)
      return identityMapLayer(
        Object.fromEntries(
          Object.entries(entries).map(([address, entry]) => [
            address,
            {
              ...entry,
              identityFile: path.resolve(directory, entry.identityFile),
              encryptedKeyFile: path.resolve(directory, entry.encryptedKeyFile),
            },
          ]),
        ),
      )
    }),
  )
