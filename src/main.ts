import { Noir } from '@noir-lang/noir_js';
import {
  initProver,
  prove,
  verify,
  destroyProver,
  type ProverInstance,
  type ProofData,
  type VerifierTarget,
} from './prover.js';

// ─── DOM refs ────────────────────────────────────────────────────────────────

const circuitPathInput      = document.getElementById('circuit-path')    as HTMLInputElement;
const witnessSourceSelect   = document.getElementById('witness-source')  as HTMLSelectElement;
const witnessPathInput      = document.getElementById('witness-path')    as HTMLInputElement;
const inputsPathInput       = document.getElementById('inputs-path')     as HTMLInputElement;
const verifierTargetSelect  = document.getElementById('verifier-target') as HTMLSelectElement;
const threadsInput          = document.getElementById('threads')         as HTMLInputElement;

const btnProve = document.getElementById('btn-prove') as HTMLButtonElement;
const btnVerify = document.getElementById('btn-verify') as HTMLButtonElement;
const btnClear = document.getElementById('btn-clear') as HTMLButtonElement;

const statusDot = document.getElementById('status-dot') as HTMLDivElement;
const statusText = document.getElementById('status-text') as HTMLSpanElement;
const logEl = document.getElementById('log') as HTMLDivElement;

// ─── State ───────────────────────────────────────────────────────────────────

let proverInstance: ProverInstance | null = null;
let lastProofData: ProofData | null = null;
let lastTarget: VerifierTarget = 'poseidon';

// ─── Logging helpers ─────────────────────────────────────────────────────────

function log(msg: string, cls: 'info' | 'success' | 'error' | 'dim' = 'info') {
  const span = document.createElement('span');
  span.className = `log-${cls}`;
  const ts = new Date().toLocaleTimeString([], { hour12: false });
  span.textContent = `[${ts}] ${msg}\n`;
  logEl.appendChild(span);
  logEl.scrollTop = logEl.scrollHeight;
}

function setStatus(
  msg: string,
  state: 'idle' | 'working' | 'success' | 'error' = 'idle',
) {
  statusText.textContent = msg;
  statusDot.className = `dot ${state}`;
}

function setWorking(msg: string) { setStatus(msg, 'working'); }
function setSuccess(msg: string) { setStatus(msg, 'success'); }
function setError(msg: string)   { setStatus(msg, 'error'); }

function setBusy(busy: boolean) {
  btnProve.disabled = busy;
  btnVerify.disabled = busy || lastProofData === null;
}

// ─── Memory profiling helpers ────────────────────────────────────────────────
//
// Primary method: performance.measureUserAgentSpecificMemory()
//   - Requires cross-origin isolation (COOP + COEP headers, already needed for
//     SharedArrayBuffer / multi-threaded bb.js).
//   - Captures JS heap + WASM linear memory across main thread AND all workers.
//   - This is the only JS-accessible API that sees worker-side WASM allocations.
//
// Fallback: performance.memory (Chromium-only, main-thread JS heap only)
//   - Used when the page is not cross-origin isolated (single-thread mode).

interface ChromiumPerformance extends Performance {
  memory?: { usedJSHeapSize: number };
}

/** Parsed result from measureUserAgentSpecificMemory */
interface AgentMemory {
  totalBytes: number;      // JS + WASM, main thread + all workers
  jsBytes: number;         // JS heap only (all threads)
  wasmBytes: number;       // WASM linear memory (all workers)
  workerJsBytes: number;   // JS heap in workers specifically
}

interface MemorySnapshot {
  agent: AgentMemory | null;   // null if API unavailable or timed out
  fallbackJs: number | null;   // performance.memory fallback (main-thread JS only)
}

function formatBytes(bytes: number | null): string {
  if (bytes == null) return 'n/a';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) { value /= 1024; idx++; }
  return `${value.toFixed(value >= 100 || idx === 0 ? 0 : 2)} ${units[idx]}`;
}

function formatDelta(cur: number | null, base: number | null): string {
  if (cur == null || base == null) return 'n/a';
  const d = cur - base;
  return `${d >= 0 ? '+' : '-'}${formatBytes(Math.abs(d))}`;
}

async function measureAgentMemory(timeoutMs = 3000): Promise<AgentMemory | null> {
  if (!('measureUserAgentSpecificMemory' in performance)) return null;
  try {
    const result = await Promise.race([
      (performance as any).measureUserAgentSpecificMemory() as Promise<{
        bytes: number;
        breakdown: Array<{ bytes: number; types: string[]; attribution?: Array<{ scope?: string }> }>;
      }>,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
    ]);

    let jsBytes = 0;
    let wasmBytes = 0;
    let workerJsBytes = 0;
    for (const entry of result.breakdown ?? []) {
      const isWorker = entry.attribution?.some(a => /worker/i.test(a.scope ?? '')) ?? false;
      if (entry.types.includes('WASM')) {
        wasmBytes += entry.bytes;
      } else {
        jsBytes += entry.bytes;
        if (isWorker) workerJsBytes += entry.bytes;
      }
    }
    return { totalBytes: result.bytes, jsBytes, wasmBytes, workerJsBytes };
  } catch {
    return null;
  }
}

async function takeMemorySnapshot(): Promise<MemorySnapshot> {
  const agent = await measureAgentMemory();
  return {
    agent,
    fallbackJs: agent ? null : ((performance as ChromiumPerformance).memory?.usedJSHeapSize ?? null),
  };
}

function logMemory(label: string, snap: MemorySnapshot, baseline?: MemorySnapshot) {
  if (snap.agent) {
    const a = snap.agent;
    const b = baseline?.agent ?? null;
    const parts = [
      `total: ${formatBytes(a.totalBytes)}`,
      `JS: ${formatBytes(a.jsBytes)} (workers: ${formatBytes(a.workerJsBytes)})`,
      `WASM linear: ${formatBytes(a.wasmBytes)}`,
    ];
    if (b) parts.push(
      `Δtotal: ${formatDelta(a.totalBytes, b.totalBytes)}`,
      `ΔJS: ${formatDelta(a.jsBytes, b.jsBytes)}`,
      `ΔWASM: ${formatDelta(a.wasmBytes, b.wasmBytes)}`,
    );
    log(`[MEM] ${label} | ${parts.join(' | ')}`, 'dim');
  } else {
    const delta = baseline ? ` (Δ ${formatDelta(snap.fallbackJs, baseline.fallbackJs ?? null)})` : '';
    log(`[MEM] ${label} | JS heap (main-thread only, not cross-origin isolated): ${formatBytes(snap.fallbackJs)}${delta}`, 'dim');
  }
}

// ─── Asset fetching ──────────────────────────────────────────────────────────

async function fetchWitness(path: string): Promise<Uint8Array> {
  log(`Fetching witness from ${path}…`, 'dim');
  const res = await fetch(path);
  if (!res.ok) throw new Error(`Failed to fetch witness: ${res.status} ${res.statusText}`);
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    const first2 = Array.from(bytes.slice(0, 2)).map(b => b.toString(16).padStart(2, '0')).join(' ');
    throw new Error(`Witness file is not a valid gzip (got ${first2}, expected 1f 8b). Re-run "nargo execute" and copy the .gz file as binary — do not open it in a text editor.`);
  }
  return bytes;
}

// ─── Witness generation (noir_js) ─────────────────────────────────────────────

async function generateWitness(
  circuitJson: Record<string, unknown>,
  inputsPath: string,
): Promise<{ witness: Uint8Array; witgenMs: number }> {
  log(`Fetching inputs from ${inputsPath}…`, 'dim');
  const inputsRes = await fetch(inputsPath);
  if (!inputsRes.ok) throw new Error(`Failed to fetch inputs: ${inputsRes.status} ${inputsRes.statusText}`);
  const inputs = await inputsRes.json() as Record<string, string | string[]>;

  const t0 = performance.now();
  const noir = new Noir(circuitJson as ConstructorParameters<typeof Noir>[0]);
  const { witness } = await noir.execute(inputs);
  return { witness, witgenMs: performance.now() - t0 };
}

// ─── Proving flow ─────────────────────────────────────────────────────────────

async function runProve() {
  const circuitPath  = circuitPathInput.value.trim();
  const witnessPath  = witnessPathInput.value.trim();
  const inputsPath   = inputsPathInput.value.trim();
  const target       = verifierTargetSelect.value as VerifierTarget;
  const threads = Math.max(1, parseInt(threadsInput.value.trim(), 10) || navigator.hardwareConcurrency || 1);

  setBusy(true);
  lastProofData = null;
  lastTarget = target;

  const runStartMem = await takeMemorySnapshot();
  logMemory('runProve start', runStartMem);

  try {
    // 1. Fetch circuit JSON (always needed)
    log(`Fetching circuit from ${circuitPath}…`, 'dim');
    const circuitRes = await fetch(circuitPath);
    if (!circuitRes.ok) throw new Error(`Failed to fetch circuit: ${circuitRes.status} ${circuitRes.statusText}`);
    const circuitJson = await circuitRes.json() as { bytecode: string } & Record<string, unknown>;
    if (!circuitJson.bytecode) throw new Error('Circuit JSON has no "bytecode" field');
    const bytecode = circuitJson.bytecode;
    log(`Circuit bytecode loaded (${bytecode.length} chars base64).`, 'info');
    logMemory('after circuit load', await takeMemorySnapshot(), runStartMem);

    // 2. Fetch or generate witness
    let witnessBuffer: Uint8Array;
    let witgenMs = 0;

    if (witnessSourceSelect.value === 'generate') {
      setWorking('Generating witness via noir_js…');
      log('Generating witness via noir_js…', 'info');
      ({ witness: witnessBuffer, witgenMs } = await generateWitness(circuitJson, inputsPath));
      log(`Witness generated in ${witgenMs.toFixed(0)}ms.`, 'success');
    } else {
      witnessBuffer = await fetchWitness(witnessPath);
    }

    log(`Witness ready (${witnessBuffer.byteLength} bytes).`, 'info');
    logMemory('after witness ready', await takeMemorySnapshot(), runStartMem);

    // 3. Initialise (or re-use) the prover
    if (proverInstance) {
      log('Destroying previous prover instance…', 'dim');
      await destroyProver(proverInstance);
      proverInstance = null;
    }

    setWorking(`Initialising WASM backend with ${threads} thread(s)…`);
    log(`Starting Barretenberg WASM (${threads} thread${threads > 1 ? 's' : ''})…`, 'info');
    proverInstance = await initProver(bytecode, threads);
    log('Backend initialised.', 'success');
    logMemory('after backend init', await takeMemorySnapshot(), runStartMem);

    // 4. Generate proof
    setWorking('Generating proof… (this may take a moment)');
    log(`Generating UltraHonk proof with verifierTarget="${target}"…`, 'info');
    const proofStartMem = await takeMemorySnapshot();
    logMemory('proof start', proofStartMem, runStartMem);

    const t0 = performance.now();
    const proofData = await prove(proverInstance.backend, witnessBuffer, target);
    const elapsed = ((performance.now() - t0) / 1000).toFixed(2);

    const proofEndMem = await takeMemorySnapshot();
    lastProofData = proofData;

    log(`Proof generated in ${elapsed}s.`, 'success');
    logMemory('proof end (Δ vs start)', proofEndMem, proofStartMem);
    logMemory('runProve total (Δ vs baseline)', proofEndMem, runStartMem);
    if (witgenMs > 0) log(`  Witgen time : ${witgenMs.toFixed(0)}ms`, 'info');
    log(`  Proof size : ${proofData.proof.length} bytes`, 'info');
    log(`  Public inputs (${proofData.publicInputs.length}): ${proofData.publicInputs.join(', ') || '—'}`, 'info');

    setSuccess(`Proof generated in ${elapsed}s — ${proofData.proof.length} bytes`);
    btnVerify.disabled = false;

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Error: ${msg}`, 'error');
    setError(`Failed: ${msg}`);
  } finally {
    btnProve.disabled = false;
  }
}

// ─── Verification flow ────────────────────────────────────────────────────────

async function runVerify() {
  if (!proverInstance || !lastProofData) {
    log('No proof available — generate a proof first.', 'error');
    return;
  }

  setBusy(true);

  try {
    setWorking('Verifying proof…');
    log(`Verifying proof with verifierTarget="${lastTarget}"…`, 'info');
    const t0 = performance.now();
    const valid = await verify(proverInstance.backend, lastProofData, lastTarget);
    const elapsed = ((performance.now() - t0) / 1000).toFixed(2);

    if (valid) {
      log(`Proof verification PASSED in ${elapsed}s.`, 'success');
      setSuccess(`Verification passed in ${elapsed}s`);
    } else {
      log(`Proof verification FAILED in ${elapsed}s.`, 'error');
      setError('Verification failed');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Error during verification: ${msg}`, 'error');
    setError(`Verification error: ${msg}`);
  } finally {
    setBusy(false);
  }
}

// ─── Event listeners ──────────────────────────────────────────────────────────

btnProve.addEventListener('click', runProve);
btnVerify.addEventListener('click', runVerify);
btnClear.addEventListener('click', () => { logEl.textContent = ''; });

// ─── Init ─────────────────────────────────────────────────────────────────────

log('Barretenberg WASM Prover ready.', 'dim');
log('Place your circuit at /circuits/program.json and witness at /circuits/program.gz,', 'dim');
log('or update the paths above, then click Generate Proof.', 'dim');
