"""
SAF-529 Stress Analyst FEA pipeline, phase 1: linear static, STEP in, gmsh, CalculiX.

The analysis path is deterministic Python with no LLM inside it. The LLM only writes a job spec (job_spec.schema.json)
and calls run_fea; everything from the spec to the margins-of-safety report happens here.
"""

PIPELINE_VERSION = "0.1.0"
LOCAL_SERVICE_NAME = "stress-analyst-solver"
