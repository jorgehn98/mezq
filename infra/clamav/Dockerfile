# ClamAV for upload scanning (decision 0005). Official image pinned by digest: the versioned tags
# are rebuilt only on release, and older digests stay published. To upgrade, pick the new tag on
# Docker Hub, pin its digest here and check memory as docs/guides/deploy.md describes.
FROM clamav/clamav:1.5.5@sha256:46eb6eaa5c37f92e472b9347090a5bb09f6d2ed57a0fce36af0843ddea98eddd

# Railway builds with the repository root as context.
COPY infra/clamav/clamd.conf /etc/clamav/clamd.conf
