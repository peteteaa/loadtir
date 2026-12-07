# k6 load generator for one shard of a run. Built for linux/arm64 (Fargate Graviton).
# The task role needs no AWS permissions: the script comes from a presigned GET and the
# summary goes to a presigned PUT, both passed in as environment variables.
FROM grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276 AS k6

FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache ca-certificates curl \
 && adduser -D -u 10001 runner
COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6
COPY --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh
USER runner
WORKDIR /home/runner
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
