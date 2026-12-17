# Voice assistant service: build with
#   docker build -t voice-assistant-service:<short-commit-sha> backend/
# (from the repo root; the build context is backend/). TLS is rustls, so the runtime image needs
# only CA certificates, no OpenSSL.

FROM rust:1.100-slim-bookworm AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends cmake make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
# Dependencies first, so a code-only change doesn't rebuild them.
COPY Cargo.toml Cargo.lock ./
COPY crates/voice_assistant_service/Cargo.toml crates/voice_assistant_service/Cargo.toml
RUN mkdir -p crates/voice_assistant_service/src \
    && echo 'fn main() {}' > crates/voice_assistant_service/src/main.rs \
    && cargo build --release --locked \
    && rm -rf crates/voice_assistant_service/src
COPY crates crates
RUN touch crates/voice_assistant_service/src/main.rs && cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --no-create-home app
COPY --from=build /src/target/release/voice-assistant-service /usr/local/bin/voice-assistant-service
USER 10001
ENV PORT=8790
EXPOSE 8790
ENTRYPOINT ["/usr/local/bin/voice-assistant-service"]
