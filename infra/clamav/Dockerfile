# ClamAV for upload scanning (decision 0005). Official image pinned by digest: the versioned tags
# are rebuilt only on release, and older digests stay published. To upgrade, pick the new tag on
# Docker Hub, pin its digest here and check memory as docs/guides/deploy.md describes.
FROM clamav/clamav:1.5.5@sha256:46eb6eaa5c37f92e472b9347090a5bb09f6d2ed57a0fce36af0843ddea98eddd

# Railway builds with the repository root as context.
COPY infra/clamav/clamd.conf /etc/clamav/clamd.conf

# The image's /init leaves clamd in the background and waits for ever on `tail`: a clamd killed by the
# kernel or by a hostile file left the container running, so the platform never restarted it and every
# scan failed until someone noticed. With this the container ends (exit 143) when clamd does, also
# while it starts; the rest of /init (first signatures, freshclam, stale sockets) stays as it is. The
# build fails if an upgrade changes the line.
RUN sed -i 's/^\([[:space:]]*\)clamd --foreground &$/\1(clamd --foreground || true; echo "clamd ended: stopping the container" >\&2; kill -TERM $$) \&/' /init \
    && grep -q 'clamd ended: stopping the container' /init
