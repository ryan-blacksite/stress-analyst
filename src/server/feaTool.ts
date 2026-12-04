/**
 * Purpose: the run_fea tool (SAF-529). The model's only part in an FEA is to write a job spec and call this tool; the
 *   deterministic pipeline in fea/ (gmsh + CalculiX, running in its own container) does the analysis and writes the report.
 * Owns: RUN_FEA_TOOL_DEFINITION and runFea(args), which posts the job spec to the FEA service and returns its report.
 * Notes: FEA_SERVICE_URL points at the container (a free Hugging Face Space, see fea/README.md); FEA_SERVICE_TOKEN is sent
 *   in X-FEA-Token (the host's proxy may own Authorization) and as a bearer token. Nothing but the job spec is sent, and the
 *   service accepts nothing but a job spec. A free Space sleeps when idle and answers 502/503 while it wakes, so the call
 *   retries those within FEA_TIMEOUT_MS (default 240 s, inside the Vercel function's 300 s limit).
 */
import type { ToolDefinition, ToolExecutionResult } from './types';

type JsonRecord = Record<string, unknown>;

const DEFAULT_FEA_TIMEOUT_MS = 240_000;
const WAKE_RETRY_MS = 10_000;
const WAKING_STATUSES = new Set([502, 503, 504]);

function feaTimeoutMs(): number {
  const configured = Number(process.env.FEA_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_FEA_TIMEOUT_MS;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const FACE = {
  type: 'object',
  description: 'A flat face on one side of the part bounding box, e.g. {"axis":"x","side":"min"}.',
  properties: { axis: { type: 'string', enum: ['x', 'y', 'z'] }, side: { type: 'string', enum: ['min', 'max'] } },
  required: ['axis', 'side'],
};

export const RUN_FEA_TOOL_DEFINITION: ToolDefinition = {
  type: 'function',
  function: {
    name: 'run_fea',
    description:
      'Run a linear-static finite element analysis (CalculiX) of a part and get back a margins-of-safety report. '
      + 'You only build the job spec; the pipeline meshes, solves, checks convergence, cross-checks against a hand calc '
      + 'and computes margins. Units are inches, lbf, psi and degrees F. Geometry is a template from the fixed list '
      + '(cantilever_beam: length_in, width_in, height_in; l_bracket: arm_length_in, leg_height_in, width_in, thickness_in, '
      + 'fillet_radius_in) or a STEP file. Templates run along x with the support on the x min face and the load on the x max '
      + 'face. If the user gave no supports, pass "template_default" and tell the user the supports were assumed. '
      + 'Report the numbers exactly as returned; never change them.',
    parameters: {
      type: 'object',
      properties: {
        spec_version: { type: 'string', enum: ['1'] },
        name: { type: 'string', description: 'Short name for the analysis.' },
        geometry: {
          type: 'object',
          description: 'Either {"source":"template","template":..., "params":{...}} or {"source":"step","step_file":"part.step"}.',
          properties: {
            source: { type: 'string', enum: ['template', 'step'] },
            template: { type: 'string', enum: ['cantilever_beam', 'l_bracket'] },
            params: { type: 'object', additionalProperties: { type: 'number' } },
            step_file: { type: 'string' },
          },
          required: ['source'],
        },
        material: { type: 'string', description: 'Alloy name, e.g. "7075-T6", "2024-T351", "Ti-6Al-4V", "4130".' },
        temperature_f: { type: 'number' },
        supports: {
          description: '"template_default" or a list of {"type":"fixed","face":{...}}.',
          anyOf: [
            { type: 'string', enum: ['template_default'] },
            { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['fixed'] }, face: FACE }, required: ['type', 'face'] } },
          ],
        },
        loads: {
          type: 'array',
          description: 'Forces spread evenly over a face: {"type":"force","face":{...},"total_lbf":[Fx,Fy,Fz]}.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['force'] },
              face: FACE,
              total_lbf: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            },
            required: ['type', 'face', 'total_lbf'],
          },
        },
        load_level: { type: 'string', enum: ['limit', 'ultimate'] },
        factor_of_safety_ultimate: { type: 'number' },
      },
      required: ['spec_version', 'name', 'geometry', 'material', 'temperature_f', 'supports', 'loads'],
    },
  },
};

interface FeaServiceReply {
  results?: {
    verdict?: string;
    valid?: boolean;
    margins?: Array<{ check: string; margin: number; status: 'PASS' | 'MARGINAL' | 'FAIL' }>;
    run_id?: string;
  } & JsonRecord;
  report_markdown?: string;
  error?: string;
}

export async function runFea(
  args: JsonRecord,
  fetchImpl: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<ToolExecutionResult> {
  const baseUrl = process.env.FEA_SERVICE_URL?.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    return {
      toolName: 'run_fea',
      summary: 'The FEA service is not connected to this server yet (FEA_SERVICE_URL is not set), so no analysis ran.',
      status: 'INFO',
      data: { error: 'FEA_SERVICE_URL is not set.' },
    };
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = process.env.FEA_SERVICE_TOKEN?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers['X-FEA-Token'] = token;
  }

  const deadline = Date.now() + feaTimeoutMs();
  let response: Response | undefined;
  let lastError = '';
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      response = await fetchImpl(`${baseUrl}/run_fea`, {
        method: 'POST',
        headers,
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(remaining),
      });
      if (!WAKING_STATUSES.has(response.status)) break;
      lastError = `service answered ${response.status} while starting up`;
    } catch (error) {
      response = undefined;
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (deadline - Date.now() <= WAKE_RETRY_MS) break;
    await sleep(WAKE_RETRY_MS);
  }

  if (!response || WAKING_STATUSES.has(response.status)) {
    return {
      toolName: 'run_fea',
      summary: `The FEA service could not be reached: ${lastError || 'no answer before the time limit'}`,
      status: 'INFO',
      data: { error: 'unreachable' },
    };
  }

  const reply = (await response.json().catch(() => ({}))) as FeaServiceReply;
  if (!response.ok || !reply.results) {
    return {
      toolName: 'run_fea',
      summary: `The FEA run did not complete: ${reply.error ?? `service answered ${response.status}`}`,
      status: 'INFO',
      data: { error: reply.error ?? `HTTP ${response.status}` },
    };
  }

  const margins = reply.results.margins ?? [];
  const governing = margins.length ? margins.reduce((low, m) => (m.margin < low.margin ? m : low)) : undefined;
  return {
    toolName: 'run_fea',
    summary: reply.results.verdict ?? 'FEA run finished.',
    status: reply.results.valid && governing ? governing.status : 'INFO',
    governingMargin: reply.results.valid ? governing?.margin : undefined,
    data: { report_markdown: reply.report_markdown, results: reply.results },
  };
}
