# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for a security problem.

Report it privately through GitHub: on this repository open **Security → Report a vulnerability** (private vulnerability reporting). Include what you found, how to reproduce it and, if you can, the affected version.

We aim to acknowledge a report within 5 business days and will tell you what we decide. This is a small private-beta project: we make no commitment on fix times, and there is no bug-bounty programme.

## Scope

In scope: the code in this repository (the Python and JavaScript SDKs, the conformance kit and the examples), for example credential leakage into logs, errors or reports, sending a credential to a different origin, following a redirect with credentials, unsafe handling of server responses, or a defect that makes an adapter pass the conformance kit when it should not.

Out of scope here: the Agent Crash Lab service itself (report issues with the service to the same private channel, but they are handled separately), denial-of-service by volume, social engineering, and vulnerabilities in your own agent or framework.

## What we promise about credentials

- The SDKs keep the runner key and run token out of `repr`/`str`, errors, logs and reports.
- They send credentials only to the origin you configure, over `https` (plain `http` only to loopback), and never follow redirects.
- Python note: attributes cannot be made truly private; the SDK does not defend against hostile code running in the same process.

## If you leaked a key

Runner keys can be revoked at any time from your workspace. Revoke first, then issue a new one. Never post a key, a run token or a request log containing them in an issue or a report; if one is needed to reproduce a problem, revoke it afterwards.

## Supported versions

Only the latest draft release is supported. The packages are not published to npm or PyPI yet.
