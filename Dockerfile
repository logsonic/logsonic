# Multi-stage build Dockerfile for LogSonic
#
# Multi-platform note (linux/amd64 + linux/arm64, see .github/workflows/docker.yml):
# the builder stages pin --platform=$BUILDPLATFORM and cross-compile with
# GOARCH=$TARGETARCH (buildx injects TARGETARCH per target platform), so Go and
# npm always run natively on the runner. Without this, the arm64 Go build runs
# under QEMU emulation, an order of magnitude slower.
# Stage 1: Build the frontend (output is JS -- platform independent)
FROM --platform=$BUILDPLATFORM node:22-alpine AS frontend-builder
WORKDIR /app/frontend

# Copy frontend files
COPY frontend/package*.json ./
RUN npm ci

COPY frontend/ ./

# Build the frontend
RUN npm run build

# Stage 2: Build the backend (cross-compiles to the target arch, runs natively)
FROM --platform=$BUILDPLATFORM golang:1.26.12-alpine AS backend-builder
ARG TARGETARCH
WORKDIR /app/backend

# Copy Go module files first for better caching
COPY backend/go.mod backend/go.sum ./
RUN go mod download

# Create the directory structure for static files
RUN mkdir -p ./pkg/static/dist/

# Copy the rest of the backend source code
COPY backend/ ./

# Copy the built frontend into the static directory for embedding
COPY --from=frontend-builder /app/frontend/dist ./pkg/static/dist/

# Build the backend binary with embedded static files
RUN CGO_ENABLED=0 GOOS=linux GOARCH=${TARGETARCH} go build -ldflags="-s -w" -trimpath -o logsonic .

# Stage 3: Final lightweight image
FROM alpine:3.22

# Install necessary runtime dependencies
RUN apk --no-cache add ca-certificates tzdata

# Run as a non-root user; /data is the persistent storage volume
RUN addgroup -S logsonic && adduser -S -G logsonic logsonic \
    && mkdir -p /data && chown -R logsonic:logsonic /data

WORKDIR /app

# Copy only the compiled binary and any required config files
COPY --from=backend-builder /app/backend/logsonic .

# Default configuration through environment variables
ENV HOST=0.0.0.0
ENV PORT=8080
ENV STORAGE_PATH=/data
# Inside a container the listen port must stay deterministic (EXPOSE/port
# publishing relies on it), so disable the CLI-friendly auto-port fallback
ENV LOGSONIC_AUTO_PORT=0

# Create volume for persistent data
VOLUME ["/data"]

# Expose the service port
EXPOSE 8080

# Periodically verify the API answers
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:${PORT}/api/v1/info || exit 1

USER logsonic

# Run the binary
ENTRYPOINT ["/app/logsonic"]
