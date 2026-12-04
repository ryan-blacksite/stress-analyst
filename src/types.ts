export interface CalculationStep {
  step?: string;
  stepName?: string;
  formula: string;
  values?: string;
  substitutedValues?: string;
  result: number | string;
  unit?: string;
}

export interface StressCheck {
  mode: string;
  allowable?: number;
  applied?: number;
  margin?: number;
  unit?: string;
  criticalStressPsi?: number;
  allowableLoadLbf?: number;
  marginOfSafety?: number;
  status: string;
}

export interface MessageAttachment {
  filename: string;
  mimeType: string;
  data: string;
}

export interface ReportStepStatus {
  current: string;
  completed: number;
  total: number;
}

export interface StressToolExecution {
  toolCallId?: string;
  toolName: string;
  displayName?: string;
  arguments?: Record<string, unknown>;
  resultRaw?: string;
  resultParsed?: {
    toolName?: string;
    status?: 'PASS' | 'MARGINAL' | 'FAIL' | 'INFO';
    summary?: string;
    component?: string;
    governingMode?: string;
    governingMargin?: number;
    inputs?: Record<string, unknown>;
    checks?: StressCheck[];
    calculationSteps?: CalculationStep[];
    missingInputs?: string[];
    notes?: string | string[];
    references?: Array<{
      source: string;
      section: string;
      title: string;
      url: string;
    }>;
    data?: Record<string, unknown>;
  } | null;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: string;
  toolExecutions?: StressToolExecution[];
}

export interface AnalysisSnapshot {
  version: 1;
  savedAt: string;
  summary?: string;
  analysisType?: string;
  narrativeSummary?: string;
  toolExecutions: StressToolExecution[];
}

/** One point of interest on an FEA field: the node, where it is (inches) and its von Mises stress (psi). */
export interface FeaFieldPoint {
  /** Absent on `governing`, which may sit between nodes. */
  node?: number;
  xyz: [number, number, number];
  von_mises_psi: number;
  label?: string;
}

/**
 * Surface mesh and nodal results the local solver returns with a run_fea reply (field version 1).
 * Lengths and displacements are inches, stresses psi. It stays on the page and never goes to the server.
 */
export interface FeaField {
  version: 1;
  units: { length: string; stress: string; displacement: string };
  nodes: Array<[number, number, number]>;
  triangles: Array<[number, number, number]>;
  von_mises_psi: number[];
  displacement_in: Array<[number, number, number]>;
  /** The stress the margins use (e.g. nominal root bending), which can differ from any nodal value. */
  governing?: FeaFieldPoint;
  /** Highest nodal von Mises outside the support zone. */
  peak?: FeaFieldPoint;
  /** Highest nodal von Mises anywhere, usually the singular corner at a fixed support. */
  peak_overall?: FeaFieldPoint;
  supports?: Array<{ axis: 'x' | 'y' | 'z'; side?: 'min' | 'max'; position: number }>;
  max_displacement_in?: number;
}
