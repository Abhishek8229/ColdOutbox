# Security policy

The hosted service at <https://coldoutbox.abhishekt.dev> is in public production. There are no versioned releases or published images; fixes land on `main`. Security reports about the code in this repository and about the hosted service are welcome.

## Reporting a vulnerability

Please do not report vulnerabilities in public issues, pull requests or discussions.

1. If the repository's **Security** tab offers **Report a vulnerability**, use it. This keeps the report private between you and the maintainer.
2. If that option is not available, open a short issue asking the maintainer, [@Abhishek8229](https://github.com/Abhishek8229), for a private contact. Do not include technical details in that issue.

Include the affected file or component, steps to reproduce, the impact you expect and any suggested fix. Use synthetic data only. Never include real email addresses, mailbox tokens, API keys, customer files or other personal data in a report.

## What to expect

The maintainer will acknowledge a report as soon as practical, confirm whether it is a vulnerability and agree a disclosure timeline with you. Please allow time for a fix before public disclosure.

## Scope and boundaries

- Test only against your own local installation with synthetic data.
- Do not send email to people who have not agreed to receive it, attempt to access other people's mailboxes or accounts, or test against any deployment you do not own.
- Do not run denial-of-service, spam or social-engineering tests.

## Handling secrets in this repository

- Real credentials never belong in the repository. `.env` files are ignored. Only `.env.example` with placeholder values is committed.
- Automated tests use generated passwords, synthetic records and local provider doubles. They never need real email, AI or payment credentials.
- If you find a committed secret, report it privately as described above so it can be revoked and rotated.

## Running your own installation

Self-hosting operators are responsible for their installation. The [self-hosting guide](docs/self-hosting.md) and [operations guide](docs/operations.md) cover the protections ColdOutbox expects: production refuses developer test doubles, test sign-in and placeholder passwords; the API and worker use a database role bound by forced row security; backups are encrypted to an age public key whose identity stays off the host; secrets are rotated as described in [docs/operations.md](docs/operations.md#secrets-and-rotation); and abuse reports are handled with `ops quarantine`. Report a weakness in these protections privately as above.
