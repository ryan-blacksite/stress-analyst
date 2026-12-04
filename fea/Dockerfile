# SAF-529 Stress Analyst FEA pipeline. Builds the same way on amd64 and arm64: every native piece comes from Ubuntu 24.04's apt.
#   docker build -t stress-fea fea/
#   docker run --rm -p 8080:8080 -e FEA_SERVICE_TOKEN=... stress-fea          (HTTP service for the run_fea tool)
#   docker run --rm stress-fea python3 -m stress_fea run examples/cantilever_benchmark.json
FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      calculix-ccx=2.21-1 \
      python3-gmsh=4.12.1+ds1-1.1build2 \
      python3-numpy \
      python3-jsonschema \
      python3-pip \
      ca-certificates \
 && pip3 install --no-cache-dir --break-system-packages meshio==5.3.5 rich==13.9.4 \
 && apt-get purge -y python3-pip && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

# Hugging Face Spaces run the container as uid 1000; ubuntu:24.04 ships a user with that uid, so replace it.
RUN userdel --remove ubuntu && useradd --create-home --uid 1000 fea
WORKDIR /app
COPY stress_fea ./stress_fea
COPY examples ./examples
COPY tests ./tests
RUN mkdir -p /data/runs /data/inputs && chown -R fea:fea /data

USER fea
ENV FEA_RUNS_DIR=/data/runs \
    FEA_INPUTS_DIR=/data/inputs \
    FEA_HOST=0.0.0.0 \
    FEA_PORT=8080 \
    OMP_NUM_THREADS=1 \
    PYTHONDONTWRITEBYTECODE=1
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4)"
CMD ["python3", "-m", "stress_fea", "serve"]
