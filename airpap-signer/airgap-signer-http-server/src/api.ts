import { isAddress, isBlockhash } from "@solana/kit"
import { Schema } from "effect"
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
} from "effect/http-api"

export const AddressBase58 = Schema.String.check(
  Schema.makeFilter(isAddress, {
    expected: "a base58 Solana address (32 bytes)",
  }),
)

export const BlockhashBase58 = Schema.String.check(
  Schema.makeFilter(isBlockhash, {
    expected: "a base58 Solana blockhash (32 bytes)",
  }),
)

const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))

/** AccountRole values match @solana/kit: readonly, writable, readonly signer, writable signer. */
export const InstructionAccount = Schema.Struct({
  address: AddressBase58,
  role: Schema.Literals([0, 1, 2, 3]),
})
export interface InstructionAccount extends Schema.Schema.Type<
  typeof InstructionAccount
> {}

/** JSON form of a Kit Instruction; data is an array of bytes, never an opaque transaction. */
export const SolanaInstruction = Schema.Struct({
  programAddress: AddressBase58,
  accounts: Schema.optionalKey(
    Schema.Array(InstructionAccount).check(Schema.isMaxLength(256)),
  ),
  data: Schema.optionalKey(Schema.Array(Byte).check(Schema.isMaxLength(1232))),
})
export interface SolanaInstruction extends Schema.Schema.Type<
  typeof SolanaInstruction
> {}

export const SignRequest = Schema.Struct({
  signerPublicKeyBase58: AddressBase58,
  instructions: Schema.Array(SolanaInstruction).check(Schema.isMaxLength(1232)),
  payerAddressBase58: AddressBase58,
  recentBlockhash: Schema.NullOr(BlockhashBase58),
})
export interface SignRequest extends Schema.Schema.Type<typeof SignRequest> {}

/**
 * The signature covers transactionMessageBase64 exactly (a v0 message without
 * address lookup tables). lastValidBlockHeight is a decimal string when the
 * server fetched the blockhash, or null when the client supplied it.
 */
export const SignResponse = Schema.Struct({
  signerPublicKeyBase58: AddressBase58,
  signatureBase58: Schema.String,
  recentBlockhash: BlockhashBase58,
  lastValidBlockHeight: Schema.NullOr(Schema.String),
  transactionMessageBase64: Schema.String,
})
export interface SignResponse extends Schema.Schema.Type<typeof SignResponse> {}

export class InvalidSignRequest extends Schema.TaggedError<InvalidSignRequest>()(
  "InvalidSignRequest",
  { message: Schema.String },
) {}

export class SignerNotFound extends Schema.TaggedError<SignerNotFound>()(
  "SignerNotFound",
  { message: Schema.String },
) {}

export class KeyUnavailable extends Schema.TaggedError<KeyUnavailable>()(
  "KeyUnavailable",
  { message: Schema.String },
) {}

export class BlockhashUnavailable extends Schema.TaggedError<BlockhashUnavailable>()(
  "BlockhashUnavailable",
  { message: Schema.String },
) {}

export class SigningFailed extends Schema.TaggedError<SigningFailed>()(
  "SigningFailed",
  { message: Schema.String },
) {}

export class AirgapSignerApi extends HttpApi.make("airgap-signer").add(
  HttpApiGroup.make("signer").add(
    HttpApiEndpoint.post("sign", "/sign", {
      payload: SignRequest,
      success: SignResponse,
      error: [
        InvalidSignRequest.pipe(HttpApiSchema.status(400)),
        SignerNotFound.pipe(HttpApiSchema.status(404)),
        KeyUnavailable.pipe(HttpApiSchema.status(503)),
        BlockhashUnavailable.pipe(HttpApiSchema.status(503)),
        SigningFailed.pipe(HttpApiSchema.status(500)),
      ],
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
  ),
) {}
