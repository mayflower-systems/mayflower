import assert from "node:assert/strict"
import test from "node:test"
import { layerFromLoader } from "@mayflower-sys/private-key-provider"
import { Effect, Layer } from "effect"
import { makeServerLayer } from "../src/server.ts"

test("the Node server starts on an ephemeral loopback port and shuts down without loading keys", async () => {
  let loads = 0
  const keys = layerFromLoader({
    signerPublicKeys: [],
    loadPrivateKey: () =>
      Effect.sync(() => {
        loads++
        return new Uint8Array(32)
      }),
  })
  await Effect.runPromise(
    Effect.scoped(
      Layer.build(makeServerLayer({ port: 0 }).pipe(Layer.provide(keys))),
    ),
  )
  assert.equal(loads, 0)
})
