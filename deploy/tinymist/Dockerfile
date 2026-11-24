# syntax=docker/dockerfile:1
ARG TARGETARCH
FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b AS base

FROM base AS release-arm64
ADD --checksum=sha256:12002ea648b8480eae11554d857d7a3cfc1bc26f061e31cb0ac20d260e1d2a73 https://github.com/Myriad-Dreamin/tinymist/releases/download/v0.14.6/tinymist-aarch64-unknown-linux-gnu.tar.gz /tmp/tinymist.tar.gz

FROM base AS release-amd64
ADD --checksum=sha256:ede07825b3877603bc70a39365aeeba005b5a4e5a466a3683ab4496ff6665ced https://github.com/Myriad-Dreamin/tinymist/releases/download/v0.14.6/tinymist-x86_64-unknown-linux-gnu.tar.gz /tmp/tinymist.tar.gz

FROM release-${TARGETARCH} AS release
RUN mkdir /tmp/release && tar -xzf /tmp/tinymist.tar.gz -C /tmp/release \
    && find /tmp/release -type f -name tinymist -exec install -m 0555 '{}' /tmp/tinymist ';' \
    && test -x /tmp/tinymist

FROM base
COPY --from=release /tmp/tinymist /usr/local/bin/tinymist
USER 1000:1000
ENTRYPOINT ["/usr/bin/timeout", "--kill-after=2s", "3600s", "/usr/local/bin/tinymist"]
