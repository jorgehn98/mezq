# Security policy

Mezq is a pre-release prototype. There is no deployment and no released version: fixes go to `main`.

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report privately through GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability) on this repository ("Security" tab, "Report a vulnerability"). Include the commit, the steps to reproduce and the impact you observed. Use synthetic data only.

This is a one-person project, so there is no guaranteed response time.

## Scope

In scope: the code in this repository, its database migrations and its two Docker images. Of most interest: reading or changing another organization's data, signing as someone else or signing something other than what is shown, altering the audit chain unnoticed, and files that escape the upload inspection.

Out of scope: third-party services (Supabase, OpenRouter, hosting providers) and the fixed credentials of the local development stack in `.env.example` and the tests. Those are the public defaults of the Supabase CLI or passwords that only the local database uses.
