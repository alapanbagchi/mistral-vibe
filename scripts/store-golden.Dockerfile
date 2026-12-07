# Linux box for `make store_golden_linux`: the client-e2e harness drives a real PTY,
# which only Unix has, so goldens cannot be regenerated on Windows.
FROM python:3.12-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential cmake pkg-config curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# The toolchain rust-toolchain.toml pins, with the components it lists.
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo
ENV PATH="/usr/local/cargo/bin:${PATH}"
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none \
    && rustup toolchain install 1.97.1 --profile minimal --component rustfmt,clippy

# The pins store_golden.py requires: unpinned pyte and rich render different SVGs.
RUN pip install --no-cache-dir "pyte==0.8.2" "rich==15.0.0"

WORKDIR /repo
