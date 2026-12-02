import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { ByteSize, Effect, Layer } from "effect"
import { HttpIncomingMessage, HttpRouter } from "effect/http"
import { createServer } from "node:http"
import {
  offlineBlockhashLayer,
  rpcBlockhashLayer,
} from "./blockhash-provider.ts"
import { signerRoutesLayer } from "./http.ts"
import { transactionSignerLayer } from "./signing.ts"

export interface ServerOptions {
  /** Defaults to loopback. Set the laptop's private interface explicitly for remote access. */
  readonly hostname?: string
  readonly port?: number
  /** Omit to disable outbound networking. */
  readonly rpcUrl?: string
}

/** Supply a PrivateKeyProvider layer, then run this layer with Layer.launch / NodeRuntime.runMain. */
export const makeServerLayer = (options: ServerOptions = {}) =>
  HttpRouter.serve(signerRoutesLayer, {
    middleware: (effect) =>
      Effect.provideService(
        effect,
        HttpIncomingMessage.MaxBodySize,
        ByteSize.kibibytes(64),
      ),
  }).pipe(
    Layer.provide(transactionSignerLayer),
    Layer.provide(
      options.rpcUrl === undefined ?
        offlineBlockhashLayer
      : rpcBlockhashLayer(options.rpcUrl),
    ),
    Layer.provide(
      NodeHttpServer.layer(createServer, {
        host: options.hostname ?? "127.0.0.1",
        port: options.port ?? 8787,
      }),
    ),
  )
