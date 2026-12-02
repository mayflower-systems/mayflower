import assert from "node:assert/strict"
import test from "node:test"
import { Deferred, Effect, Fiber } from "effect"
import {
  layerFromLoader,
  PrivateKeyProvider,
  withPrivateKey,
} from "../src/index.ts"

test("loading is lazy and unknown signers never invoke the loader", async () => {
  let loads = 0
  const layer = layerFromLoader({
    signerPublicKeys: ["configured"],
    loadPrivateKey: () =>
      Effect.sync(() => {
        loads++
        return new Uint8Array(32)
      }),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* PrivateKeyProvider
      assert.equal(loads, 0)
      const error = yield* provider.getPrivateKey("unknown").pipe(Effect.flip)
      assert.equal(error.reason, "UnknownSigner")
      assert.equal(loads, 0)
    }).pipe(Effect.provide(layer)),
  )
})

test("owned key buffers are cleared on success, failure, and invalid length", async () => {
  for (const outcome of ["success", "failure", "invalid"] as const) {
    const key = new Uint8Array(outcome === "invalid" ? 31 : 32).fill(42)
    const layer = layerFromLoader({
      signerPublicKeys: ["configured"],
      loadPrivateKey: () => Effect.succeed(key),
    })
    const result = await Effect.runPromise(
      withPrivateKey("configured", (bytes) => {
        assert.equal(bytes[0], 42)
        return outcome === "failure" ?
            Effect.fail("use failed")
          : Effect.succeed("used")
      }).pipe(Effect.result, Effect.provide(layer)),
    )
    assert.equal(result._tag, outcome === "success" ? "Success" : "Failure")
    assert.ok(key.every((byte) => byte === 0))
  }
})

test("interrupting use clears the key, and interrupting acquisition stops the prompt", async () => {
  const key = new Uint8Array(32).fill(7)
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const using = yield* Deferred.make<void>()
        const fiber = yield* withPrivateKey("configured", () =>
          Deferred.succeed(using, undefined).pipe(Effect.andThen(Effect.never)),
        ).pipe(
          Effect.provide(
            layerFromLoader({
              signerPublicKeys: ["configured"],
              loadPrivateKey: () => Effect.succeed(key),
            }),
          ),
          Effect.forkScoped,
        )
        yield* Deferred.await(using)
        yield* Fiber.interrupt(fiber)
        assert.ok(key.every((byte) => byte === 0))

        const acquiring = yield* Deferred.make<void>()
        let stopped = false
        const waiting = yield* withPrivateKey(
          "configured",
          () => Effect.void,
        ).pipe(
          Effect.provide(
            layerFromLoader({
              signerPublicKeys: ["configured"],
              loadPrivateKey: () =>
                Deferred.succeed(acquiring, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      stopped = true
                    }),
                  ),
                ),
            }),
          ),
          Effect.forkScoped,
        )
        yield* Deferred.await(acquiring)
        yield* Fiber.interrupt(waiting)
        assert.equal(stopped, true)
      }),
    ),
  )
})
