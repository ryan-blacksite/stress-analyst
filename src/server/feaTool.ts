/**
 * Purpose: the run_fea tool (SAF-529). The model's only part in an FEA is to write a job spec and call this tool; the
 *   deterministic pipeline in fea/ (gmsh + CalculiX) does the analysis and writes the report.
 * Owns: RUN_FEA_TOOL_DEFINITION; runFea(args), which posts the job spec to a server-side FEA service when FEA_SERVICE_URL
 *   is set; and feaResultFromReply(), which turns the pipeline's reply into the tool result, whoever ran it.
 * Notes: The normal setup is the local solver: the user runs StressAnalystSolver.exe on their own PC, the page sends the job
 *   spec to it on 127.0.0.1 and hands the reply back (see stressAnalystBrain.ts and fea/README.md). FEA_SERVICE_URL is
 *   only for a self-hosted solver; FEA_SERVICE_TOKEN is sent in X-FEA-Token and as a bearer token. A service that is still
 *   starting answers 502/503, so the call retries those within FEA_TIMEOUT_MS (default 240 s).
 */
import type { ToolDefinition, ToolExecutionResult } from './types';

type JsonRecord = Record<string, unknown>;

export const LOCAL_SOLVER_DOWNLOAD_URL =
  'https://github.com/ryan-blacksite/stress-analyst/releases/download/local-solver/StressAnalystSolver.exe';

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
      + '(cantilever_beam: rectangular section, length_in, width_in, height_in; round_bar: solid circular section, length_in, '
      + 'diameter_in; l_bracket: arm_length_in, leg_height_in, width_in, thickness_in, fillet_radius_in) or a STEP file. '
      + 'Model the part the user described: a round bar or rod is round_bar, never a square cantilever_beam. Templates run '
      + 'along x with the support on the x min face. A tip load is a force on the x max face; a load per inch along the '
      + 'beam (e.g. 100 lb/in) is ONE distributed load whose total_lbf is the whole load (100 lb/in x 12 in = 1200 lbf), '
      + 'never a tip force. If the user gave no supports, pass "template_default" and tell the user the supports were assumed. '
      + 'Report the numbers exactly as returned; never change them.',
    parameters: {
      type: 'object',
      properties: {
        spec_version: { type: 'string', enum: ['1'] },
        name: { type: 'string', description: 'Short name for the analysis.' },
        geometry: {
          type: 'object',
          description: 'Either {"source":"template","template":"cantilever_beam","params":{"length_in":10,"width_in":1,"height_in":1}}, '
            + '{"source":"template","template":"round_bar","params":{"length_in":12,"diameter_in":1}} '
            + 'or {"source":"step","step_file":"part.step"}. A template always needs params with every dimension in inches.',
          properties: {
            source: { type: 'string', enum: ['template', 'step'] },
            template: { type: 'string', enum: ['cantilever_beam', 'round_bar', 'l_bracket'] },
            params: {
              type: 'object',
              description: 'Required with a template. cantilever_beam: length_in, width_in, height_in (length at least 4x the '
                + 'larger section side). round_bar: length_in, diameter_in (length at least 4x diameter). '
                + 'l_bracket: arm_length_in, leg_height_in, width_in, thickness_in, fillet_radius_in.',
              additionalProperties: { type: 'number' },
            },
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
          description: 'A force spread evenly over a face (a tip load): {"type":"force","face":{"axis":"x","side":"max"},"total_lbf":[Fx,Fy,Fz]}; '
            + 'or a load spread evenly along the whole length of a cantilever_beam or round_bar: '
            + '{"type":"distributed","total_lbf":[0,0,-1200]} for 100 lb/in down over 12 in (total_lbf is the whole load). '
            + 'Down is -z.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['force', 'distributed'] },
              face: { ...FACE, description: 'Only for type "force".' },
              total_lbf: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            },
            required: ['type', 'total_lbf'],
          },
        },
        load_level: { type: 'string', enum: ['limit', 'ultimate'] },
        factor_of_safety_ultimate: { type: 'number' },
      },
      required: ['spec_version', 'name', 'geometry', 'material', 'temperature_f', 'supports', 'loads'],
    },
  },
};

export interface FeaServiceReply {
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
      summary: 'No analysis ran: the Stress Analyst local solver is not running on this computer. Tell the user to download '
        + 'and open StressAnalystSolver.exe (the "Install local solver" link on the page), leave its window open, and ask again.',
      status: 'INFO',
      data: { error: 'local solver not running', download: LOCAL_SOLVER_DOWNLOAD_URL },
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
  return feaResultFromReply(reply, response.ok, response.status);
}

/** The tool result for a pipeline reply, from the server-side service or from the user's local solver. */
export function feaResultFromReply(reply: FeaServiceReply, ok = true, httpStatus = 200): ToolExecutionResult {
  if (!ok || !reply || typeof reply !== 'object' || !reply.results) {
    const error = typeof reply?.error === 'string' ? reply.error : `service answered ${httpStatus}`;
    return {
      toolName: 'run_fea',
      summary: `The FEA run did not complete: ${error}`,
      status: 'INFO',
      data: { error },
    };
  }

  const margins = Array.isArray(reply.results.margins) ? reply.results.margins : [];
  const governing = margins.length ? margins.reduce((low, m) => (m.margin < low.margin ? m : low)) : undefined;
  return {
    toolName: 'run_fea',
    summary: reply.results.verdict ?? 'FEA run finished.',
    status: reply.results.valid && governing ? governing.status : 'INFO',
    governingMargin: reply.results.valid ? governing?.margin : undefined,
    data: { report_markdown: reply.report_markdown, results: reply.results },
  };
}
