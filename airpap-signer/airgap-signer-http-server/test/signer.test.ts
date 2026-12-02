import assert from "node:assert/strict"
import test from "node:test"
import {
  layerFromLoader,
  PrivateKeyProviderError,
} from "@mayflower-sys/private-key-provider"
import {
  address,
  blockhash,
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getBase58Encoder,
  getBase64Encoder,
  getTransactionEncoder,
  partiallySignTransaction,
} from "@solana/kit"
import { Deferred, Effect, Fiber, Layer } from "effect"
import {
  HttpClient,
  HttpClientResponse,
  HttpRouter,
  HttpServer,
} from "effect/http"
import { HttpApiClient } from "effect/http-api"
import {
  AirgapSignerApi,
  BlockhashUnavailable,
  SignRequest,
} from "../src/api.ts"
import {
  offlineBlockhashLayer,
  RecentBlockhashProvider,
} from "../src/blockhash-provider.ts"
import { signerRoutesLayer } from "../src/http.ts"
import { TransactionSigner, transactionSignerLayer } from "../src/signing.ts"
import { compileSigningTransaction } from "../src/transaction.ts"

// Only deterministic, throwaway test keys are used here.
const seed = new Uint8Array(32).fill(17)
const keyPair = await createKeyPairFromPrivateKeyBytes(seed)
const signerAddress = await getAddressFromPublicKey(keyPair.publicKey)
const payerKeyPair = await createKeyPairFromPrivateKeyBytes(
  new Uint8Array(32).fill(18),
)
const payerAddress = await getAddressFromPublicKey(payerKeyPair.publicKey)
const hash = "11111111111111111111111111111111"

const request: SignRequest = {
  signerPublicKeyBase58: signerAddress,
  payerAddressBase58: payerAddress,
  recentBlockhash: hash,
  instructions: [
    {
      programAddress: hash,
      accounts: [{ address: signerAddress, role: 2 }],
      data: [1, 2, 3],
    },
  ],
}

const fixture = (
  options: {
    readonly key?: Uint8Array
    readonly load?: () => Effect.Effect<Uint8Array, PrivateKeyProviderError>
    readonly blockhashLayer?: Layer.Layer<RecentBlockhashProvider>
  } = {},
) => {
  const keys: Uint8Array[] = []
  const events: string[] = []
  const providerLayer = layerFromLoader({
    signerPublicKeys: [signerAddress],
    loadPrivateKey: () =>
      Effect.gen(function* () {
        events.push("unlock")
        const bytes =
          options.load === undefined ?
            (options.key ?? seed).slice()
          : yield* options.load()
        keys.push(bytes)
        return bytes
      }),
  })
  const layer = transactionSignerLayer.pipe(
    Layer.provide(providerLayer),
    Layer.provide(options.blockhashLayer ?? offlineBlockhashLayer),
  )
  return { keys, events, layer }
}

test("the detached signature verifies over the exact message and combines with a separate payer", async () => {
  for (const format of ["seed", "secret-key"]) {
    const bytes =
      format === "seed" ? seed : (
        new Uint8Array([
          ...seed,
          ...new Uint8Array(
            await crypto.subtle.exportKey("raw", keyPair.publicKey),
          ),
        ])
      )
    const f = fixture({ key: bytes })
    const response = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* TransactionSigner).sign(request)
      }).pipe(Effect.provide(f.layer)),
    )
    const message = getBase64Encoder().encode(response.transactionMessageBase64)
    const signature = getBase58Encoder().encode(response.signatureBase58)
    assert.equal(signature.length, 64)
    assert.ok(
      await crypto.subtle.verify(
        "Ed25519",
        keyPair.publicKey,
        signature,
        message,
      ),
    )
    assert.equal(response.recentBlockhash, hash)
    assert.equal(response.lastValidBlockHeight, null)
    assert.ok(f.keys[0]?.every((byte) => byte === 0))

    const transaction = compileSigningTransaction(
      request,
      response.recentBlockhash,
    )
    assert.deepEqual(transaction.messageBytes, message)
    const combined = await partiallySignTransaction([payerKeyPair], {
      ...transaction,
      signatures: {
        ...transaction.signatures,
        [address(signerAddress)]: signature,
      },
    })
    assert.ok(
      Object.values(combined.signatures).every((value) => value !== null),
    )
    assert.ok(getTransactionEncoder().encode(combined).length <= 1232)
  }
})

test("unknown signers, non-signers, and oversized transactions fail before unlocking", async () => {
  const f = fixture()
  await Effect.runPromise(
    Effect.gen(function* () {
      const signer = yield* TransactionSigner
      const unknown = yield* signer
        .sign({ ...request, signerPublicKeyBase58: payerAddress })
        .pipe(Effect.flip)
      assert.equal(unknown._tag, "SignerNotFound")
      const nonSigner = yield* signer
        .sign({ ...request, instructions: [] })
        .pipe(Effect.flip)
      assert.equal(nonSigner._tag, "InvalidSignRequest")
      const oversized = yield* signer
        .sign({
          ...request,
          instructions: [
            {
              ...request.instructions[0],
              programAddress: hash,
              data: Array(1232).fill(1),
            },
          ],
        })
        .pipe(Effect.flip)
      assert.equal(oversized._tag, "InvalidSignRequest")
      assert.equal(f.keys.length, 0)
      assert.equal(f.events.length, 0)
    }).pipe(Effect.provide(f.layer)),
  )
})

test("blockhash lookup occurs after unlocking and is skipped for supplied hashes", async () => {
  const events: string[] = []
  const f = fixture({
    load: () =>
      Effect.sync(() => {
        events.push("unlock")
        return seed.slice()
      }),
    blockhashLayer: Layer.succeed(RecentBlockhashProvider, {
      getLatest: () =>
        Effect.sync(() => {
          events.push("blockhash")
          return {
            blockhash: blockhash(hash),
            lastValidBlockHeight: 12345678901234567890n,
          }
        }),
    }),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const signer = yield* TransactionSigner
      yield* signer.sign(request)
      assert.deepEqual(events, ["unlock"])
      const response = yield* signer.sign({ ...request, recentBlockhash: null })
      assert.deepEqual(events, ["unlock", "unlock", "blockhash"])
      assert.equal(response.lastValidBlockHeight, "12345678901234567890")
    }).pipe(Effect.provide(f.layer)),
  )
  assert.ok(f.keys.every((key) => key.every((byte) => byte === 0)))
})

test("offline and RPC failures are typed and clear acquired buffers", async () => {
  const failingRpc = Layer.succeed(RecentBlockhashProvider, {
    getLatest: () =>
      Effect.fail(new BlockhashUnavailable({ message: "RPC failed" })),
  })
  for (const blockhashLayer of [offlineBlockhashLayer, failingRpc]) {
    const f = fixture({ blockhashLayer })
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* TransactionSigner)
          .sign({ ...request, recentBlockhash: null })
          .pipe(Effect.flip)
      }).pipe(Effect.provide(f.layer)),
    )
    assert.equal(error._tag, "BlockhashUnavailable")
    assert.ok(f.keys[0]?.every((byte) => byte === 0))
  }
})

test("invalid keys and keys for the wrong address cannot produce a signature", async () => {
  for (const key of [
    new Uint8Array(31).fill(3),
    new Uint8Array(32).fill(3),
    new Uint8Array(64).fill(3),
  ]) {
    const f = fixture({ key })
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* TransactionSigner).sign(request).pipe(Effect.flip)
      }).pipe(Effect.provide(f.layer)),
    )
    assert.equal(error._tag, "KeyUnavailable")
    assert.ok(f.keys[0]?.every((byte) => byte === 0))
  }
})

test("concurrent requests serialize key access, and interruption releases the permit", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let loads = 0
        let cancelled = false
        const f = fixture({
          load: () =>
            Effect.gen(function* () {
              loads++
              if (loads === 1) {
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release).pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      cancelled = true
                    }),
                  ),
                )
              }
              return seed.slice()
            }),
        })
        yield* Effect.gen(function* () {
          const signer = yield* TransactionSigner
          const first = yield* signer.sign(request).pipe(Effect.forkScoped)
          yield* Deferred.await(entered)
          const second = yield* signer.sign(request).pipe(Effect.forkScoped)
          yield* Effect.yieldNow
          assert.equal(loads, 1)
          yield* Fiber.interrupt(first)
          const response = yield* Fiber.join(second)
          assert.equal(response.signerPublicKeyBase58, signerAddress)
          assert.equal(loads, 2)
          assert.equal(cancelled, true)
        }).pipe(Effect.provide(f.layer))
        assert.ok(f.keys[0]?.every((byte) => byte === 0))
      }),
    ),
  )
})

test("HTTP validates plaintext payloads, exposes one route, and supports a generated client", async () => {
  const f = fixture()
  const { handler, dispose } = HttpRouter.toWebHandler(
    signerRoutesLayer.pipe(
      Layer.provide(f.layer),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  )
  const post = (payload: unknown) =>
    handler(
      new Request("http://signer/sign", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
    )
  try {
    for (const payload of [
      { ...request, payerAddressBase58: "bad" },
      { ...request, recentBlockhash: "0".repeat(32) },
      { ...request, instructions: [{ programAddress: hash, data: [256] }] },
      {
        ...request,
        instructions: [
          {
            programAddress: hash,
            accounts: [{ address: signerAddress, role: 4 }],
          },
        ],
      },
      { ...request, version: "legacy" },
      {
        ...request,
        instructions: [{ programAddress: hash, unexpected: true }],
      },
      { ...request, recentBlockhash: undefined },
    ]) {
      assert.equal((await post(payload)).status, 400, JSON.stringify(payload))
    }
    assert.equal(f.events.length, 0)
    assert.equal(
      (await handler(new Request("http://signer/unknown"))).status,
      404,
    )
    assert.equal((await handler(new Request("http://signer/sign"))).status, 404)
    const unknown = await post({
      ...request,
      signerPublicKeyBase58: payerAddress,
    })
    assert.equal(unknown.status, 404)

    // Use the actual HTTP encoding/decoding path with an in-memory transport.
    const client = await Effect.runPromise(
      HttpApiClient.makeWith(AirgapSignerApi, {
        httpClient: HttpClient.make((httpRequest, url) =>
          Effect.promise(async () => {
            const body = httpRequest.body
            const response = await handler(
              new Request(url, {
                method: httpRequest.method,
                headers: httpRequest.headers,
                ...(body._tag === "Uint8Array" ?
                  { body: new Uint8Array(body.body) }
                : {}),
              }),
            )
            return HttpClientResponse.fromWeb(httpRequest, response)
          }),
        ),
        baseUrl: "http://signer",
      }),
    )
    const response = await Effect.runPromise(
      client.signer.sign({ payload: request }),
    )
    assert.equal(response.signerPublicKeyBase58, signerAddress)
    assert.ok(f.keys[0]?.every((byte) => byte === 0))
  } finally {
    await dispose()
  }
})

test("provider details stay private in HTTP errors", async () => {
  const f = fixture({
    load: () =>
      Effect.fail(
        new PrivateKeyProviderError({
          reason: "Unavailable",
          signerPublicKeyBase58: signerAddress,
          message: "sensitive-provider-detail",
        }),
      ),
  })
  const { handler, dispose } = HttpRouter.toWebHandler(
    signerRoutesLayer.pipe(
      Layer.provide(f.layer),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  )
  try {
    const response = await handler(
      new Request("http://signer/sign", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      }),
    )
    assert.equal(response.status, 503)
    assert.ok(!(await response.text()).includes("sensitive-provider-detail"))
  } finally {
    await dispose()
  }
})
