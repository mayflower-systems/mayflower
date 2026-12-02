import { createSolanaRpc, type Blockhash } from "@solana/kit"
import { Context, Effect, Layer } from "effect"
import { BlockhashUnavailable } from "./api.ts"

export interface RecentBlockhash {
  readonly blockhash: Blockhash
  readonly lastValidBlockHeight: bigint
}

export class RecentBlockhashProvider extends Context.Service<
  RecentBlockhashProvider,
  {
    readonly getLatest: () => Effect.Effect<
      RecentBlockhash,
      BlockhashUnavailable
    >
  }
>()("@mayflower-sys/airgap-signer/RecentBlockhashProvider") {}

/** No RPC client is created and no outbound requests are made in offline mode. */
export const offlineBlockhashLayer = Layer.succeed(
  RecentBlockhashProvider,
  RecentBlockhashProvider.of({
    getLatest: () =>
      Effect.fail(
        new BlockhashUnavailable({
          message: "Supply recentBlockhash when the server is offline",
        }),
      ),
  }),
)

/** RPC adapter uses Kit's transport and propagates Effect cancellation to it. */
export const rpcBlockhashLayer = (rpcUrl: string) =>
  Layer.effect(
    RecentBlockhashProvider,
    Effect.gen(function* () {
      const rpc = createSolanaRpc(rpcUrl)
      const getLatest = Effect.fn("RecentBlockhashProvider.getLatest")(
        function* () {
          const response = yield* Effect.tryPromise({
            try: (abortSignal) =>
              rpc
                .getLatestBlockhash({ commitment: "confirmed" })
                .send({ abortSignal }),
            catch: () =>
              new BlockhashUnavailable({
                message: "Unable to fetch a recent blockhash",
              }),
          }).pipe(
            Effect.timeout("15 seconds"),
            Effect.mapError(
              () =>
                new BlockhashUnavailable({
                  message: "Unable to fetch a recent blockhash",
                }),
            ),
          )
          return response.value
        },
      )
      return RecentBlockhashProvider.of({ getLatest })
    }),
  )
