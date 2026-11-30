# Security Policy

RemoteAssist handles remote screen content and input. Report security issues carefully and do not include credentials, access or refresh tokens, TURN secrets, screen captures, typed content, or private device identifiers.

## Supported versions

The project is in alpha and does not yet publish a formal support window or security-update SLA. The current development version is `0.15.1-alpha`. Users deploying the signaling service should keep the server and both clients on compatible versions.

## Reporting a vulnerability

GitHub private vulnerability reporting is enabled for this repository. Use [Report a vulnerability](https://github.com/hajimi1214/RemoteAssist/security/advisories/new) to send details privately to the maintainers. Do not disclose vulnerability details in a public Issue, Discussion or Pull Request.

Include the affected commit or version, impact, and concise reproduction steps. Do not attach real user screen captures, typed content, credentials, access or refresh tokens, or TURN secrets. Use synthetic accounts and redact identifiers.

## Scope and response

Security reports may include issues affecting authentication, device ownership, session capabilities, WebSocket handling, ICE/TURN credentials, native capture/input authorization, token storage, or deployment secrets. Do not test against infrastructure or devices you do not own or have explicit authorization to assess.

No response-time commitment or formal coordinated-disclosure timeline has been established. Maintainers should acknowledge reports, assess impact, coordinate a fix, and publish an advisory after users have a reasonable opportunity to update.
