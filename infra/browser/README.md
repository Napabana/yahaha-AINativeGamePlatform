# Chromium QA seccomp profile

`playwright-1.55.0-seccomp.json` is the host-verified Playwright v1.55.0 Docker profile from [`utils/docker/seccomp_profile.json`](https://github.com/microsoft/playwright/blob/v1.55.0/utils/docker/seccomp_profile.json). Its SHA-256 is `cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`. Preserve the file bytes and include `infra/` in each candidate copy. Compose reads the profile from the host checkout.

The previously selected `src/browser-qa-seccomp.json` has a smaller bespoke allowlist, permits only `AF_UNIX` socket creation and narrowly filters `clone` and `unshare` flags. The upstream profile uses a broader Docker-style syscall allowlist with rules for Chromium's user-namespace setup. QA needs loopback HTTP for the parent and runtime origins. `network_mode: none` leaves only container-local loopback and provides no external network.

The worker runs as UID 1000 on a read-only root filesystem with no-new-privileges. Compose drops all capabilities and adds only `SYS_CHROOT` to the bounding set. The host observed zero effective capabilities and Chromium reported the Namespace sandbox, PID and network namespaces, Seccomp-BPF and TSYNC. Yama ptrace protection was unavailable on that host. These observations describe the host-verified configuration and should be recorded again on the reviewed candidate.

A missing or unreadable Compose profile prevents container startup. The worker checks Chromium sandbox status before opening its Unix socket and exits if required checks fail. The app waits for the QA service to become healthy. See the [first-gate runbook](../../docs/requirements/v2-first-gate.md).
