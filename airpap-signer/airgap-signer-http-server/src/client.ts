import { HttpApiClient } from "effect/http-api"
import { AirgapSignerApi } from "./api.ts"

/** Provide an Effect HttpClient (e.g. FetchHttpClient.layer) to generate a typed client. */
export const makeSignerClient = (baseUrl: string | URL) =>
  HttpApiClient.make(AirgapSignerApi, { baseUrl })

export { encodeInstructions, compileSigningTransaction } from "./transaction.ts"
export { AirgapSignerApi, SignRequest, SignResponse } from "./api.ts"
