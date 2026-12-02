import {
  PrivateKeyProvider,
  withPrivateKey,
} from "@mayflower-sys/private-key-provider"
import {
  createKeyPairFromBytes,
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase64Decoder,
  partiallySignTransaction,
} from "@solana/kit"
import { Context, Effect, Layer, Schema, Semaphore } from "effect"
import {
  BlockhashUnavailable,
  InvalidSignRequest,
  KeyUnavailable,
  SignerNotFound,
  SigningFailed,
  SignRequest,
  type SignResponse,
} from "./api.ts"
import { RecentBlockhashProvider } from "./blockhash-provider.ts"
import { compileSigningTransaction } from "./transaction.ts"

export type SigningError =
  | InvalidSignRequest
  | SignerNotFound
  | KeyUnavailable
  | BlockhashUnavailable
  | SigningFailed

export class TransactionSigner extends Context.Service<
  TransactionSigner,
  {
    readonly sign: (
      request: SignRequest,
    ) => Effect.Effect<SignResponse, SigningError>
  }
>()("@mayflower-sys/airgap-signer/TransactionSigner") {}

export const transactionSignerLayer = Layer.effect(
  TransactionSigner,
  Effect.gen(function* () {
    const provider = yield* PrivateKeyProvider
    const blockhashProvider = yield* RecentBlockhashProvider
    const semaphore = yield* Semaphore.make(1)

    const sign = Effect.fn("TransactionSigner.sign")(function* (
      input: SignRequest,
    ) {
      const request = yield* Schema.decodeUnknownEffect(SignRequest)(input, {
        onExcessProperty: "error",
      }).pipe(
        Effect.mapError(
          () => new InvalidSignRequest({ message: "Invalid signing request" }),
        ),
      )
      const { signerPublicKeyBase58 } = request
      if (!provider.signerPublicKeys.includes(signerPublicKeyBase58)) {
        return yield* new SignerNotFound({
          message: "The requested signer is not configured",
        })
      }

      // Validate size and signer membership before prompting for any key.
      const initial = yield* Effect.try({
        try: () =>
          compileSigningTransaction(
            request,
            request.recentBlockhash ?? "11111111111111111111111111111111",
          ),
        catch: () =>
          new InvalidSignRequest({
            message:
              "Unable to compile a valid transaction within the size limit",
          }),
      })
      if (!Object.hasOwn(initial.signatures, signerPublicKeyBase58)) {
        return yield* new InvalidSignRequest({
          message: "The requested address is not a required transaction signer",
        })
      }

      // Clear the raw key as soon as native import finishes. The returned
      // signing key is non-extractable and remains local to this request.
      const keyPair = yield* withPrivateKey(signerPublicKeyBase58, (key) =>
        Effect.tryPromise({
          try: () =>
            key.length === 32 ?
              createKeyPairFromPrivateKeyBytes(key)
            : createKeyPairFromBytes(key),
          catch: () =>
            new KeyUnavailable({
              message: "The provider returned an invalid signing key",
            }),
        }).pipe(Effect.uninterruptible),
      ).pipe(
        Effect.provideService(PrivateKeyProvider, provider),
        Effect.catchTag("PrivateKeyProviderError", (error) =>
          Effect.fail<SigningError>(
            error.reason === "UnknownSigner" ?
              new SignerNotFound({
                message: "The requested signer is not configured",
              })
            : new KeyUnavailable({ message: "The signing key is unavailable" }),
          ),
        ),
      )
      const actualAddress = yield* Effect.tryPromise({
        try: () => getAddressFromPublicKey(keyPair.publicKey),
        catch: () =>
          new KeyUnavailable({
            message: "Unable to read the signing key's public address",
          }),
      })
      if (actualAddress !== signerPublicKeyBase58) {
        return yield* new KeyUnavailable({
          message: "The signing key does not match the requested address",
        })
      }

      // An interactive unlock can take minutes: fetch a fresh hash afterwards.
      const lifetime =
        request.recentBlockhash === null ?
          yield* blockhashProvider.getLatest()
        : null
      const recentBlockhash = lifetime?.blockhash ?? request.recentBlockhash
      if (recentBlockhash === null) {
        return yield* new BlockhashUnavailable({
          message: "A recent blockhash is required",
        })
      }
      const transaction = yield* Effect.try({
        try: () =>
          compileSigningTransaction(
            request,
            recentBlockhash,
            lifetime?.lastValidBlockHeight,
          ),
        catch: () =>
          new InvalidSignRequest({
            message: "Unable to compile the transaction",
          }),
      })
      const signed = yield* Effect.tryPromise({
        try: () => partiallySignTransaction([keyPair], transaction),
        catch: () =>
          new SigningFailed({ message: "Unable to sign the transaction" }),
      })
      const signature = signed.signatures[actualAddress]
      if (signature == null) {
        return yield* new SigningFailed({
          message: "The transaction signature was not produced",
        })
      }
      return {
        signerPublicKeyBase58,
        signatureBase58: getBase58Decoder().decode(signature),
        recentBlockhash,
        lastValidBlockHeight: lifetime?.lastValidBlockHeight.toString() ?? null,
        transactionMessageBase64: getBase64Decoder().decode(
          signed.messageBytes,
        ),
      }
    }, Semaphore.withPermit(semaphore))

    return TransactionSigner.of({ sign })
  }),
)
