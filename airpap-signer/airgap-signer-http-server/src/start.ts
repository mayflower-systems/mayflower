import * as NodeServices from "@effect/platform-node/NodeServices"
import { rageDecryptLayer } from "@mayflower-sys/private-key-provider"
import { Effect, Layer, Option, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { identityMapLayerFromFile } from "./configuration.ts"
import { makeServerLayer } from "./server.ts"

const startCommand = Command.make(
  "airgap-signer",
  {
    identityMap: Flag.File("identity-map", { mustExist: true }).pipe(
      Flag.withDescription(
        "JSON map from Solana addresses to identityFile and encryptedKeyFile",
      ),
    ),
    hostname: Flag.String("host").pipe(
      Flag.withSchema(Schema.NonEmptyString),
      Flag.withDefault("127.0.0.1"),
      Flag.withDescription("Private interface to listen on"),
    ),
    port: Flag.Int("port").pipe(
      Flag.withSchema(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 })),
      ),
      Flag.withDefault(8787),
      Flag.withDescription("Listen port; 0 selects an ephemeral port"),
    ),
    rpcUrl: Flag.String("rpc-url").pipe(
      Flag.withSchema(
        Schema.URLFromString.check(
          Schema.makeFilter(
            (url) => url.protocol === "http:" || url.protocol === "https:",
            {
              expected: "an HTTP or HTTPS RPC URL",
            },
          ),
        ),
      ),
      Flag.withDescription(
        "Enable RPC blockhash lookup; omit for offline operation",
      ),
      Flag.optional,
    ),
    rageExecutable: Flag.String("rage-binary").pipe(
      Flag.withSchema(Schema.NonEmptyString),
      Flag.withDefault("rage"),
      Flag.withDescription("Rage executable name or path"),
    ),
  },
  Effect.fn("AirgapSigner.start")(function* (options) {
    const keys = rageDecryptLayer({ executable: options.rageExecutable }).pipe(
      Layer.provide(identityMapLayerFromFile(options.identityMap)),
    )
    yield* Layer.launch(
      makeServerLayer({
        hostname: options.hostname,
        port: options.port,
        ...(Option.isSome(options.rpcUrl) ?
          { rpcUrl: options.rpcUrl.value.toString() }
        : {}),
      }).pipe(Layer.provide(keys)),
    )
  }),
).pipe(
  Command.withDescription(
    "Sign Solana transactions with foreground rage/YubiKey decryption",
  ),
)

/** Parse CLI flags and run until interrupted. Omit args to read the process arguments. */
export const start = (args?: ReadonlyArray<string>) =>
  (args === undefined ?
    Command.run(startCommand, { version: "0.1.0" })
  : Command.runWith(startCommand, { version: "0.1.0" })(args)
  ).pipe(Effect.provide(NodeServices.layer))
