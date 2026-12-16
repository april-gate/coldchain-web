// Single browser bundle for the April Gate site.
// Verify is public/read-only; register is operator/wallet-signed.
export { verifyShipment, verifyByNonce, classifyProof } from "./verifier";
export type { Verdict, VerdictStatus, VerifyOptions, ProofRecord, ProofVerdict, ShipmentDevice } from "./verifier";
export { registerDevice } from "./register/register";
export type { RegisterResult } from "./register/register";
