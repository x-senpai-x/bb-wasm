import { UltraHonkBackend, type BackendOptions } from '@aztec/bb.js';
import type { ProofData } from '@aztec/bb.js';

export type { ProofData };

/**
 * In @aztec/bb.js@0.87.x the verifier target is controlled by boolean flags, not a string enum.
 * Maps to the options accepted by generateProof / verifyProof / getVerificationKey.
 */
export type VerifierTarget =
  | 'poseidon'          // default — recursive Noir proofs
  | 'keccak'            // keccak, no ZK — EVM on-chain verification
  | 'keccakZK'          // keccak + ZK — EVM + zero-knowledge
  | 'starknet';         // Starknet / Garaga

export interface ProverInstance {
  backend: UltraHonkBackend;
}

function targetToOptions(target: VerifierTarget): { keccak?: boolean; keccakZK?: boolean; starknet?: boolean } {
  switch (target) {
    case 'keccak':    return { keccak: true };
    case 'keccakZK':  return { keccakZK: true };
    case 'starknet':  return { starknet: true };
    default:          return {};
  }
}

/**
 * Initialise an UltraHonkBackend for the given circuit.
 *
 * @param bytecode - Base64-encoded ACIR bytecode from Noir compiler output (circuitJson.bytecode)
 * @param threads  - Number of worker threads; defaults to all available cores
 */
export async function initProver(
  bytecode: string,
  threads: number = navigator.hardwareConcurrency || 1,
): Promise<ProverInstance> {
  const opts: BackendOptions = { threads };
  const backend = new UltraHonkBackend(bytecode, opts);
  return { backend };
}

/**
 * Generate an UltraHonk proof for the given witness.
 *
 * @param backend        - UltraHonkBackend from initProver()
 * @param witnessBuffer  - Gzip-compressed witness produced by `nargo execute`
 * @param target         - Target verification environment (default: 'poseidon')
 */
export async function prove(
  backend: UltraHonkBackend,
  witnessBuffer: Uint8Array,
  target: VerifierTarget = 'poseidon',
): Promise<ProofData> {
  return backend.generateProof(witnessBuffer, targetToOptions(target));
}

/**
 * Verify an UltraHonk proof.
 *
 * @param backend   - UltraHonkBackend from initProver()
 * @param proofData - ProofData returned by prove()
 * @param target    - Must match the target used when generating the proof
 */
export async function verify(
  backend: UltraHonkBackend,
  proofData: ProofData,
  target: VerifierTarget = 'poseidon',
): Promise<boolean> {
  return backend.verifyProof(proofData, targetToOptions(target));
}

/**
 * Retrieve the verification key for the circuit.
 *
 * @param backend - UltraHonkBackend from initProver()
 * @param target  - Must match the target used when generating proofs
 */
export async function getVerificationKey(
  backend: UltraHonkBackend,
  target: VerifierTarget = 'poseidon',
): Promise<Uint8Array> {
  return backend.getVerificationKey(targetToOptions(target));
}

/**
 * Generate a Solidity verifier contract for the circuit.
 * Uses the keccak VK variant for EVM compatibility.
 *
 * @param backend - UltraHonkBackend from initProver()
 */
export async function getSolidityVerifier(backend: UltraHonkBackend): Promise<string> {
  const vk = await backend.getVerificationKey({ keccak: true });
  return backend.getSolidityVerifier(vk);
}

/** Tear down the UltraHonkBackend and free WASM resources. */
export async function destroyProver(instance: ProverInstance): Promise<void> {
  await instance.backend.destroy();
}
