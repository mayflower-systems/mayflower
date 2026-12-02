import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { IdentityMap } from "@mayflower-sys/private-key-provider"
import { Effect } from "effect"
import { identityMapLayerFromFile } from "../src/configuration.ts"

const address = "11111111111111111111111111111111"
const cli = new URL("../src/cli.ts", import.meta.url)

test("identity map files validate signer configuration and resolve paths beside the map", async () => {
  const directory = await mkdtemp(join(tmpdir(), "airgap-config-"))
  const file = join(directory, "identities.json")
  try {
    await writeFile(
      file,
      JSON.stringify({
        [address]: {
          identityFile: "./identities/yubikey.txt",
          encryptedKeyFile: "./keys/solana.json.age",
        },
      }),
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const identities = yield* IdentityMap
        const entry = yield* identities.getIdentity(address)
        assert.equal(
          entry.identityFile,
          join(directory, "identities/yubikey.txt"),
        )
        assert.equal(
          entry.encryptedKeyFile,
          join(directory, "keys/solana.json.age"),
        )
      }).pipe(
        Effect.provide(identityMapLayerFromFile(file)),
        Effect.provide(NodeServices.layer),
      ),
    )

    for (const invalid of [
      {},
      { invalidAddress: { identityFile: "identity", encryptedKeyFile: "key" } },
      { [address]: { identityFile: "identity" } },
      { [address]: { identityFile: "-", encryptedKeyFile: "key" } },
      {
        [address]: {
          identityFile: "identity",
          encryptedKeyFile: "key",
          keyFormat: "base58",
        },
      },
      {
        [address]: {
          identityFile: "identity",
          encryptedKeyFile: "key",
          unknown: true,
        },
      },
    ]) {
      await writeFile(file, JSON.stringify(invalid))
      const error = await Effect.runPromise(
        IdentityMap.pipe(
          Effect.provide(identityMapLayerFromFile(file)),
          Effect.flip,
          Effect.provide(NodeServices.layer),
        ),
      )
      assert.equal(error._tag, "SignerConfigurationError")
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("CLI help is available without a map and invalid flags fail before starting a server", async () => {
  const help = spawnSync(process.execPath, [cli.pathname, "--help"], {
    encoding: "utf8",
  })
  assert.equal(help.status, 0, help.stderr)
  const helpText = help.stdout + help.stderr
  assert.match(helpText, /--identity-map/)
  assert.match(helpText, /--rage-binary/)
  assert.match(helpText, /--rpc-url/)

  const directory = await mkdtemp(join(tmpdir(), "airgap-cli-"))
  const file = join(directory, "identities.json")
  try {
    await writeFile(file, "{}")
    for (const args of [
      [],
      ["--identity-map", file, "--port", "65536"],
      ["--identity-map", file, "--rpc-url", "ftp://example.test"],
      ["--identity-map", file, "--unrecognized"],
      ["--identity-map", file],
    ]) {
      const result = spawnSync(process.execPath, [cli.pathname, ...args], {
        encoding: "utf8",
        timeout: 10000,
      })
      assert.ok(
        result.status !== null && result.status !== 0,
        JSON.stringify({
          args,
          stdout: result.stdout,
          stderr: result.stderr,
          error: result.error,
        }),
      )
      assert.ok(!result.stdout.includes("Listening on"))
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
