# Security policy

## Scope

This extension handles login cookies, so the following are in scope: a web page or another extension being able to
trigger cookie reads/writes, importing a crafted backup that writes cookies to the wrong site or executes code,
weaknesses in the backup encryption, and any network access or data leak.

Known and by design: snapshots in `chrome.storage.local` and unencrypted backups contain live sessions in clear text
(see the README).

## Reporting

Please report vulnerabilities privately instead of opening a public issue:

- by email to **security@gujeff.com**, or
- through GitHub's "Report a vulnerability" (Security tab → Advisories) once this repository is hosted there.

Include the browser version, steps to reproduce and the impact. Do not attach real cookies or backup files.
