# Dependency licences and notices

**Status (S09, December 2026).** ColdOutbox itself has **no licence yet**. Apache-2.0 is proposed and waits for the owner's decision ([ARCHITECTURE.md](../ARCHITECTURE.md#reproducible-performance-and-recovery-rehearsal)). Until a licence is published, normal copyright applies and nobody may reuse the code. This page records what the third-party software in a ColdOutbox installation is licensed under, so the owner can make that decision and an operator knows what they ship. It is an inventory, not legal advice.

## How the inventory was made

From the locked dependencies (`pnpm-lock.yaml`), production dependencies only:

```powershell
pnpm --filter "@coldoutbox/api..." --filter "@coldoutbox/worker..." licenses list --prod --json
pnpm --filter "@coldoutbox/web" licenses list --prod --json
```

Run both again after every dependency change and before a release.

## API, worker and operator tools (Node.js packages in the image)

| Licence           | Packages | Examples                                                                                                  |
| ----------------- | -------- | --------------------------------------------------------------------------------------------------------- |
| MIT               | 129      | fastify and its plugins, pg, pg-boss, pino, zod, csv-parse, fflate, tldts, @azure/msal-node, jsonwebtoken |
| Apache-2.0        | 10       | drizzle-orm, google-auth-library, @googleapis/gmail, gaxios, @opentelemetry/api                           |
| ISC               | 6        | semver, fastq, split2                                                                                     |
| BSD-3-Clause      | 5        | fast-uri, qs, secure-json-parse                                                                           |
| BlueOak-1.0.0     | 6        | glob, minimatch, lru-cache, minipass                                                                      |
| BSD (unspecified) | 1        | url-template                                                                                              |
| MIT or CC0-1.0    | 1        | type-fest                                                                                                 |

## Web app (bundled into the static files)

| Licence | Packages                                                                               |
| ------- | -------------------------------------------------------------------------------------- |
| MIT     | react, react-dom, react-router, @tanstack/react-query and their helpers                |
| ISC     | lucide-react (icons)                                                                   |
| OFL-1.1 | Familjen Grotesk, IBM Plex Sans, JetBrains Mono (self-hosted fonts through Fontsource) |

## Software in the container image

| Component                                                    | Licence                                | Where it comes from                                                                                   |
| ------------------------------------------------------------ | -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Node.js 24                                                   | MIT (with bundled third-party notices) | `node:24-alpine`, pinned by digest in the [Dockerfile](../Dockerfile)                                 |
| Alpine Linux base, musl, BusyBox                             | Various (MIT, GPL-2.0 for BusyBox)     | the same base image                                                                                   |
| PostgreSQL 18 client tools (`pg_dump`, `pg_restore`, `psql`) | PostgreSQL Licence                     | Alpine package `postgresql18-client`                                                                  |
| age                                                          | BSD-3-Clause                           | Alpine package `age`                                                                                  |
| PostgreSQL 18 server                                         | PostgreSQL Licence                     | `postgres:18.7-alpine`, pinned by digest in [ops/selfhost/compose.yaml](../ops/selfhost/compose.yaml) |

## What this means for a release

- No copyleft licence applies to code that is linked into ColdOutbox. BusyBox (GPL-2.0) is a separate program in the base image; its source is available from Alpine Linux.
- MIT, ISC, BSD and BlueOak require keeping their copyright and licence notices. Apache-2.0 also requires keeping any `NOTICE` file the package ships. OFL-1.1 fonts may be bundled but not sold on their own.
- Before publishing images or a public release, the owner decides the ColdOutbox licence and publishes a notices file generated from the commands above (`pnpm licenses list` prints each package's licence text location). That remains an open release task (see [PROGRESS.md](../PROGRESS.md)).
