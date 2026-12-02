import { Effect, Layer } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { AirgapSignerApi } from "./api.ts"
import { TransactionSigner } from "./signing.ts"

export const signerHandlersLayer = HttpApiBuilder.group(
  AirgapSignerApi,
  "signer",
  Effect.fn(function* (handlers) {
    const signer = yield* TransactionSigner
    return handlers.handle("sign", ({ payload }) => signer.sign(payload))
  }),
)

/** Exactly one route; importing the API or creating a client never starts a server. */
export const signerRoutesLayer = HttpApiBuilder.layer(AirgapSignerApi).pipe(
  Layer.provide(signerHandlersLayer),
)
