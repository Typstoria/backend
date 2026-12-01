FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
    && apt-get install -y --no-install-recommends poppler-utils \
    && apt-get clean \
    && find /var/lib/apt/lists -type f -delete
USER 1000:1000
ENTRYPOINT ["/usr/bin/timeout", "-k", "1s", "12s", "/usr/bin/pdftotext", "-f", "1", "-l", "101", "-layout", "-", "-"]
