import {
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionWithinSizeLimit,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Instruction,
} from "@solana/kit"
import type { SignRequest, SolanaInstruction } from "./api.ts"

/** Convert Kit instructions to the JSON contract accepted by /sign. */
export const encodeInstructions = (
  instructions: ReadonlyArray<Instruction>,
): ReadonlyArray<SolanaInstruction> =>
  instructions.map((instruction) => ({
    programAddress: instruction.programAddress,
    ...(instruction.accounts === undefined ?
      {}
    : {
        accounts: instruction.accounts.map((account) => ({
          address: account.address,
          role: account.role,
        })),
      }),
    ...(instruction.data === undefined ?
      {}
    : { data: Array.from(instruction.data) }),
  }))

/**
 * Deterministic v0 compilation shared by the server and clients. The block
 * height is confirmation metadata and does not change the signed message.
 * Throws for invalid addresses, instructions or transactions exceeding the
 * network size limit; Effect adapters map these failures at their boundary.
 */
export const compileSigningTransaction = (
  request: SignRequest,
  recentBlockhash: string,
  lastValidBlockHeight = 0n,
) => {
  const instructions: Instruction[] = request.instructions.map(
    (instruction) => ({
      programAddress: address(instruction.programAddress),
      accounts: (instruction.accounts ?? []).map((account) => ({
        address: address(account.address),
        role: account.role,
      })),
      data: new Uint8Array(instruction.data ?? []),
    }),
  )
  const transaction = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (message) =>
        setTransactionMessageFeePayer(
          address(request.payerAddressBase58),
          message,
        ),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: blockhash(recentBlockhash),
            lastValidBlockHeight,
          },
          message,
        ),
      (message) => appendTransactionMessageInstructions(instructions, message),
    ),
  )
  assertIsTransactionWithinSizeLimit(transaction)
  return transaction
}
