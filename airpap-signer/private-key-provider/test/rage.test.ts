import assert from "node:assert/strict"
import test from "node:test"
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  PlatformError,
  Sink,
  Stream,
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  identityMapLayer,
  PrivateKeyProvider,
  rageDecryptLayer,
  withPrivateKey,
  type IdentityMapEntry,
} from "../src/index.ts"

const entries: Record<string, IdentityMapEntry> = {
  first: {
    identityFile: "/config/first identity.txt",
    encryptedKeyFile: "/keys/first; $(do-not-execute).age",
    keyFormat: "raw",
  },
  second: {
    identityFile: "/config/second.txt",
    encryptedKeyFile: "/keys/second.json.age",
  },
}

const fixture = (options: {
  readonly output: () => ChildProcessSpawner.ChildProcessHandle["stdout"]
  readonly code?: number
  readonly exitCode?: ChildProcessSpawner.ChildProcessHandle["exitCode"]
}) => {
  const commands: ChildProcess.Command[] = []
  let releases = 0
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      commands.push(command)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          releases++
        }),
      )
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        exitCode:
          options.exitCode
          ?? Effect.succeed(ChildProcessSpawner.ExitCode(options.code ?? 0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: options.output(),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      })
    }),
  )
  const layer = rageDecryptLayer({ executable: "/custom/rage" }).pipe(
    Layer.provide(identityMapLayer(entries)),
    Layer.provide(
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
  )
  return { layer, commands, releases: () => releases }
}

test("rage selects the injected identity lazily and preserves terminal access without a shell", async () => {
  const chunks: Uint8Array[] = []
  const f = fixture({
    output: () => {
      const bytes = new Uint8Array(32).fill(41)
      chunks.push(bytes)
      return Stream.succeed(bytes)
    },
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* PrivateKeyProvider
      assert.deepEqual(provider.signerPublicKeys, ["first", "second"])
      assert.equal(f.commands.length, 0)
      const unknown = yield* provider.getPrivateKey("unknown").pipe(Effect.flip)
      assert.equal(unknown.reason, "UnknownSigner")
      assert.equal(f.commands.length, 0)
      for (let i = 0; i < 2; i++) {
        yield* withPrivateKey("first", (key) =>
          Effect.sync(() => {
            assert.equal(key.length, 32)
            assert.ok(key.every((byte) => byte === 41))
          }),
        )
      }
    }).pipe(Effect.provide(f.layer)),
  )
  assert.equal(f.commands.length, 2)
  const command = f.commands[0]
  assert.ok(command?._tag === "StandardCommand")
  assert.equal(command.command, "/custom/rage")
  assert.deepEqual(command.args, [
    "--decrypt",
    "--identity=/config/first identity.txt",
    "--",
    "/keys/first; $(do-not-execute).age",
  ])
  assert.equal(command.options.stdin, "inherit")
  assert.equal(command.options.stderr, "inherit")
  assert.equal(command.options.stdout, "pipe")
  assert.equal(command.options.detached, false)
  assert.equal(command.options.shell, false)
  assert.equal(f.releases(), 2)
  assert.ok(chunks.every((chunk) => chunk.every((byte) => byte === 0)))
})

test("rage accepts JSON and raw keys across output chunks, and clears captured plaintext", async () => {
  for (const address of ["first", "second"]) {
    for (const length of [32, 64]) {
      const bytes = new Uint8Array(length).fill(93)
      const output =
        address === "first" ? bytes : (
          new TextEncoder().encode(JSON.stringify([...bytes]))
        )
      const chunks = [output.slice(0, 10), output.slice(10)]
      let returned: Uint8Array | undefined
      const f = fixture({ output: () => Stream.fromIterable(chunks) })
      await Effect.runPromise(
        withPrivateKey(address, (key) =>
          Effect.sync(() => {
            returned = key
            assert.deepEqual(key, bytes)
          }),
        ).pipe(Effect.provide(f.layer)),
      )
      assert.ok(chunks.every((chunk) => chunk.every((byte) => byte === 0)))
      assert.ok(returned?.every((byte) => byte === 0))
    }
  }
})

test("rage rejects unsuccessful, malformed, and excessive output and clears it", async () => {
  const cases = [
    {
      address: "first",
      output: new Uint8Array(32).fill(9),
      code: 1,
      reason: "Unavailable",
    },
    {
      address: "first",
      output: new Uint8Array(32).fill(9),
      code: 130,
      reason: "Cancelled",
    },
    {
      address: "first",
      output: new Uint8Array(31).fill(9),
      code: 0,
      reason: "InvalidKey",
    },
    {
      address: "second",
      output: new TextEncoder().encode("secret-invalid-output"),
      code: 0,
      reason: "InvalidKey",
    },
    {
      address: "second",
      output: new TextEncoder().encode(JSON.stringify(Array(32).fill(256))),
      code: 0,
      reason: "InvalidKey",
    },
    {
      address: "first",
      output: new Uint8Array(4097).fill(9),
      code: 0,
      reason: "InvalidKey",
    },
  ]
  for (const item of cases) {
    const f = fixture({
      output: () => Stream.succeed(item.output),
      code: item.code,
    })
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* PrivateKeyProvider)
          .getPrivateKey(item.address)
          .pipe(Effect.flip)
      }).pipe(Effect.provide(f.layer)),
    )
    assert.equal(error.reason, item.reason)
    assert.ok(!JSON.stringify(error).includes("secret-invalid-output"))
    assert.ok(item.output.every((byte) => byte === 0))
    assert.equal(f.releases(), 1)
  }
})

test("rage enforces the cumulative stdout limit, including the exact boundary", async () => {
  for (const size of [4096, 4097]) {
    const output = new TextEncoder().encode(
      JSON.stringify(Array(32).fill(93)).padEnd(size, " "),
    )
    const chunks = [output.subarray(0, 2048), output.subarray(2048)]
    const f = fixture({ output: () => Stream.fromIterable(chunks) })
    await Effect.runPromise(
      Effect.gen(function* () {
        if (size === 4096) {
          yield* withPrivateKey("second", (key) =>
            Effect.sync(() =>
              assert.deepEqual(key, new Uint8Array(32).fill(93)),
            ),
          )
          return
        }
        const provider = yield* PrivateKeyProvider
        const error = yield* provider.getPrivateKey("second").pipe(Effect.flip)
        assert.equal(error.reason, "InvalidKey")
        assert.equal(error.message, "Decrypted key exceeds the output limit")
      }).pipe(Effect.provide(f.layer)),
    )
    assert.ok(output.every((byte) => byte === 0))
    assert.equal(f.releases(), 1)
  }
})

test("rage sanitizes stdout and exit-code failures and clears captured output", async () => {
  for (const stage of ["stdout", "exitCode"]) {
    const output = new Uint8Array(32).fill(9)
    const detail = PlatformError.systemError({
      module: "ChildProcessSpawner",
      method: stage,
      _tag: "Unknown",
      cause: new Error("sensitive-platform-detail"),
    })
    const f = fixture({
      output: () =>
        stage === "stdout" ?
          Stream.concat(Stream.succeed(output), Stream.fail(detail))
        : Stream.succeed(output),
      exitCode:
        stage === "exitCode" ?
          Effect.fail(detail)
        : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    })
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const provider = yield* PrivateKeyProvider
        return yield* provider.getPrivateKey("first").pipe(Effect.flip)
      }).pipe(Effect.provide(f.layer)),
    )
    assert.equal(error.reason, "Unavailable")
    assert.equal(error.signerPublicKeyBase58, "first")
    assert.ok(!JSON.stringify(error).includes("sensitive-platform-detail"))
    assert.ok(output.every((byte) => byte === 0))
    assert.equal(f.releases(), 1)
  }
})

test("interrupting decryption closes the child scope and wipes partial output", async () => {
  const partial = new Uint8Array(10).fill(8)
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const read = yield* Deferred.make<void>()
        const f = fixture({
          output: () =>
            Stream.concat(
              Stream.succeed(partial),
              Stream.fromEffect(
                Deferred.succeed(read, undefined).pipe(
                  Effect.andThen(Effect.never),
                ),
              ),
            ),
        })
        yield* Effect.gen(function* () {
          const provider = yield* PrivateKeyProvider
          const fiber = yield* provider
            .getPrivateKey("first")
            .pipe(Effect.forkScoped)
          yield* Deferred.await(read)
          yield* Fiber.interrupt(fiber)
        }).pipe(Effect.provide(f.layer))
        assert.equal(f.releases(), 1)
        assert.ok(partial.every((byte) => byte === 0))
      }),
    ),
  )
})

test("interrupting after stdout completes closes the child scope and clears output", async () => {
  const output = new Uint8Array(32).fill(8)
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const waiting = yield* Deferred.make<void>()
        const f = fixture({
          output: () => Stream.succeed(output),
          exitCode: Deferred.succeed(waiting, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
        })
        yield* Effect.gen(function* () {
          const provider = yield* PrivateKeyProvider
          const fiber = yield* provider
            .getPrivateKey("first")
            .pipe(Effect.forkScoped)
          yield* Deferred.await(waiting)
          yield* Fiber.interrupt(fiber)
        }).pipe(Effect.provide(f.layer))
        assert.equal(f.releases(), 1)
        assert.ok(output.every((byte) => byte === 0))
      }),
    ),
  )
})

test("a missing rage executable produces a sanitized provider error", async () => {
  const spawner = ChildProcessSpawner.make(() =>
    Effect.fail(
      PlatformError.systemError({
        module: "ChildProcessSpawner",
        method: "spawn",
        _tag: "NotFound",
        cause: new Error("sensitive-platform-detail"),
      }),
    ),
  )
  const layer = rageDecryptLayer().pipe(
    Layer.provide(identityMapLayer(entries)),
    Layer.provide(
      Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    ),
  )
  const error = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* (yield* PrivateKeyProvider)
        .getPrivateKey("first")
        .pipe(Effect.flip)
    }).pipe(Effect.provide(layer)),
  )
  assert.equal(error.reason, "Unavailable")
  assert.ok(!JSON.stringify(error).includes("sensitive-platform-detail"))
})
