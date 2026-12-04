/**
 * Purpose: tidy and check a run_fea job spec before it reaches the solver, so a model's small slips (a template called
 *   "cantilever", dimensions written outside params, "length" for length_in) neither cost a solver run nor fail it.
 * Owns: TEMPLATE_PARAMS; prepareFeaJob(args), which returns the cleaned spec or a plain error the model can fix; and
 *   feaRunCompleted(result), which says whether a run_fea tool result holds pipeline results.
 *   Loads are tidied too: "uniform"/"udl"/"line" loads become {"type":"distributed"}, a per-inch load is turned into its
 *   total over the length, and a distributed load is refused on parts it can't describe (only straight beams).
 * Notes: the checks mirror fea/stress_fea/templates.py (check_params) and the template branch of job_spec.schema.json;
 *   the solver still validates everything again. Units are inches throughout, as the tool definition says, so a bare
 *   "length" is taken as length_in and nothing is converted. STEP geometry passes through untouched.
 */
type JsonRecord = Record<string, unknown>;

export const TEMPLATE_PARAMS: Record<string, string[]> = {
  cantilever_beam: ['length_in', 'width_in', 'height_in'],
  round_bar: ['length_in', 'diameter_in'],
  l_bracket: ['arm_length_in', 'leg_height_in', 'width_in', 'thickness_in', 'fillet_radius_in'],
};

const TEMPLATE_ALIASES: Record<string, string> = {
  cantileverbeam: 'cantilever_beam',
  cantilever: 'cantilever_beam',
  cantileverbar: 'cantilever_beam',
  cantileveredbeam: 'cantilever_beam',
  beam: 'cantilever_beam',
  bar: 'cantilever_beam',
  rectangularbeam: 'cantilever_beam',
  rectangularbar: 'cantilever_beam',
  squarebar: 'cantilever_beam',
  roundbar: 'round_bar',
  round: 'round_bar',
  rod: 'round_bar',
  shaft: 'round_bar',
  pin: 'round_bar',
  cylinder: 'round_bar',
  circularbar: 'round_bar',
  solidcircular: 'round_bar',
  solidround: 'round_bar',
  roundcantilever: 'round_bar',
  cantileverroundbar: 'round_bar',
  roundbeam: 'round_bar',
  circularbeam: 'round_bar',
  lbracket: 'l_bracket',
  bracket: 'l_bracket',
  anglebracket: 'l_bracket',
};

const PARAM_ALIASES: Record<string, Record<string, string>> = {
  cantilever_beam: {
    length: 'length_in', l: 'length_in', span: 'length_in',
    width: 'width_in', w: 'width_in', b: 'width_in', breadth: 'width_in',
    height: 'height_in', h: 'height_in', depth: 'height_in', d: 'height_in', thickness: 'height_in', t: 'height_in',
  },
  round_bar: {
    length: 'length_in', l: 'length_in', span: 'length_in',
    diameter: 'diameter_in', dia: 'diameter_in', d: 'diameter_in', od: 'diameter_in', outerdiameter: 'diameter_in',
  },
  l_bracket: {
    armlength: 'arm_length_in', arm: 'arm_length_in', length: 'arm_length_in',
    legheight: 'leg_height_in', leg: 'leg_height_in', height: 'leg_height_in',
    width: 'width_in', w: 'width_in', b: 'width_in',
    thickness: 'thickness_in', t: 'thickness_in',
    filletradius: 'fillet_radius_in', fillet: 'fillet_radius_in', radius: 'fillet_radius_in', r: 'fillet_radius_in',
  },
};

const GEOMETRY_KEYS = new Set(['source', 'template', 'params', 'dimensions', 'step_file', 'step_base64']);

export type PreparedFeaJob = { ok: true; args: JsonRecord } | { ok: false; error: string };

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const squash = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

function canonicalTemplate(name: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  if (name in TEMPLATE_PARAMS) return name;
  return TEMPLATE_ALIASES[squash(name)];
}

/** The template's own parameter name for a key the model wrote, or undefined if it isn't one. */
function canonicalParam(template: string, key: string): string | undefined {
  if (TEMPLATE_PARAMS[template].includes(key)) return key;
  const bare = squash(key.replace(/_?(in|inch|inches)$/i, ''));
  const exact = TEMPLATE_PARAMS[template].find((name) => squash(name.replace(/_in$/, '')) === bare);
  return exact ?? PARAM_ALIASES[template][bare];
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function checkTemplateParams(template: string, p: Record<string, number>): string | undefined {
  if (template === 'cantilever_beam' && p.length_in < 4 * Math.max(p.width_in, p.height_in)) {
    return 'cantilever_beam needs length_in at least 4x the larger of width_in and height_in for beam theory to apply.';
  }
  if (template === 'round_bar' && p.length_in < 4 * p.diameter_in) {
    return 'round_bar needs length_in at least 4x diameter_in for beam theory to apply.';
  }
  if (template === 'l_bracket') {
    const t = p.thickness_in;
    const r = p.fillet_radius_in;
    if (p.leg_height_in <= 2 * t || p.arm_length_in <= 3 * t) return 'l_bracket needs leg_height_in > 2x and arm_length_in > 3x thickness_in.';
    if (r >= p.arm_length_in - t || r >= p.leg_height_in - t) return 'l_bracket fillet_radius_in must fit inside both legs.';
    if (p.arm_length_in - t - r < 4 * t) return 'l_bracket needs at least 4x thickness_in of straight arm past the fillet for the hand check.';
  }
  return undefined;
}

export function prepareFeaJob(raw: JsonRecord): PreparedFeaJob {
  const args: JsonRecord = { ...raw };
  const geometry = isRecord(args.geometry) ? { ...args.geometry } : undefined;
  if (!geometry) return { ok: false, error: 'geometry is missing. Use {"source":"template","template":"cantilever_beam","params":{"length_in":..,"width_in":..,"height_in":..}}.' };
  if (geometry.source === 'step' || geometry.step_file || geometry.step_base64) return { ok: true, args };

  const template = canonicalTemplate(geometry.template);
  if (!template) {
    return { ok: false, error: `geometry.template must be one of ${Object.keys(TEMPLATE_PARAMS).join(', ')} (got ${JSON.stringify(geometry.template ?? null)}).` };
  }
  const expected = TEMPLATE_PARAMS[template];

  // Dimensions may sit in params, in a "dimensions" object, loose in geometry, or loose at the top level; the first wins.
  const sources: JsonRecord[] = [
    isRecord(geometry.params) ? geometry.params : {},
    isRecord(geometry.dimensions) ? geometry.dimensions : {},
    Object.fromEntries(Object.entries(geometry).filter(([key]) => !GEOMETRY_KEYS.has(key))),
    isRecord(args.params) ? args.params : {},
    isRecord(args.dimensions) ? args.dimensions : {},
  ];
  const params: Record<string, number> = {};
  const unknown: string[] = [];
  const bad: string[] = [];
  sources.forEach((source, index) => {
    for (const [key, value] of Object.entries(source)) {
      const name = canonicalParam(template, key);
      if (!name) {
        if (index < 2) unknown.push(key);
        continue;
      }
      if (name in params) continue;
      const number = asNumber(value);
      if (number === undefined || number <= 0) bad.push(`${name} must be a positive number of inches (got ${JSON.stringify(value)})`);
      else params[name] = number;
    }
  });
  // Top-level loose keys (length_in next to material) are only taken when they're the template's own names.
  for (const name of expected) {
    if (!(name in params) && name in args) {
      const number = asNumber(args[name]);
      if (number !== undefined && number > 0) params[name] = number;
    }
  }

  if (template === 'round_bar' && !('diameter_in' in params)) {
    const radius = sources.map((source) => Object.entries(source).find(([key]) => ['radius', 'radiusin', 'r'].includes(squash(key))))
      .find(Boolean);
    const value = radius ? asNumber(radius[1]) : undefined;
    if (radius && value !== undefined && value > 0) {
      params.diameter_in = 2 * value;
      const index = unknown.indexOf(radius[0]);
      if (index >= 0) unknown.splice(index, 1);
    }
  }

  const missing = expected.filter((name) => !(name in params));
  const problems = [
    ...(missing.length ? [`missing ${missing.join(', ')}`] : []),
    ...(unknown.length ? [`unknown ${unknown.join(', ')}`] : []),
    ...bad,
  ];
  if (problems.length) {
    return {
      ok: false,
      error: `geometry.params for ${template} needs exactly ${expected.join(', ')} in inches: ${problems.join('; ')}.`,
    };
  }
  const shapeError = checkTemplateParams(template, params);
  if (shapeError) return { ok: false, error: shapeError };

  const loads = prepareLoads(args.loads, template, params);
  if (!loads.ok) return loads;

  for (const name of expected) delete args[name];
  delete args.params;
  delete args.dimensions;
  args.geometry = { source: 'template', template, params };
  args.loads = loads.loads;
  return { ok: true, args };
}

const DISTRIBUTED_TYPES = new Set(['distributed', 'distributedload', 'uniform', 'uniformload', 'udl', 'line', 'lineload', 'perlength', 'pressureline']);
const FORCE_TYPES = new Set(['force', 'point', 'pointload', 'tip', 'tipload', 'concentrated', 'endload']);

function asVector(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length !== 3) return undefined;
  const numbers = value.map(asNumber);
  return numbers.every((n) => n !== undefined) ? numbers as number[] : undefined;
}

/** Tidies the loads of a template job; anything it can't read is passed on for the solver's own checks. */
function prepareLoads(raw: unknown, template: string, params: Record<string, number>): { ok: true; loads: unknown } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: true, loads: raw };
  const loads: unknown[] = [];
  for (const [number, entry] of raw.entries()) {
    if (!isRecord(entry)) { loads.push(entry); continue; }
    const load: JsonRecord = { ...entry };
    const kind = typeof load.type === 'string' ? squash(load.type) : '';
    const perInch = asVector(load.lbf_per_in ?? load.per_length_lbf_per_in ?? load.per_inch_lbf ?? load.w_lbf_per_in);
    const distributed = DISTRIBUTED_TYPES.has(kind) || (perInch !== undefined && !FORCE_TYPES.has(kind));
    if (!distributed) {
      if (FORCE_TYPES.has(kind)) load.type = 'force';
      loads.push(load);
      continue;
    }
    if (template === 'l_bracket') {
      return { ok: false, error: `Load ${number + 1} is distributed, but a distributed load only fits cantilever_beam or round_bar; use a force on a face for l_bracket.` };
    }
    const total = asVector(load.total_lbf) ?? (perInch ? perInch.map((w) => w * params.length_in) : undefined);
    if (!total) {
      return { ok: false, error: `Load ${number + 1} is distributed but has no total_lbf [Fx, Fy, Fz] (the whole load over the length, e.g. 100 lb/in x 12 in = 1200 lbf).` };
    }
    loads.push({ type: 'distributed', total_lbf: total });
  }
  return { ok: true, loads };
}

/** True when a run_fea tool result carries pipeline results (valid or not), i.e. the solver actually ran the job. */
export function feaRunCompleted(result: { toolName?: unknown; data?: unknown } | undefined): boolean {
  return Boolean(result && result.toolName === 'run_fea' && isRecord(result.data) && isRecord(result.data.results));
}
