# Turn on Viora's Linux computer (start here)

Viora's AI can already use a private Linux computer: it runs commands, Python, Node and Git, and keeps its own files for each account. It stays **off** until you give it a server of its own. This page takes you from nothing to working in about 20 minutes. No Linux knowledge needed.

Why a separate server? The AI runs real commands. They must never run on the same machine as your accounts and keys, so the engine lives on its own host and Viora-auth only talks to it over signed HTTPS.

## 1. Get a server

You need an **Ubuntu Server 24.04 LTS** machine with a public IP address and at least **2 GB of memory**.

* **Oracle Cloud "Always Free"** (Arm) can work, but capacity is often unavailable and Oracle can reclaim idle machines. See the notes in [README.md](README.md).
* **Any small VPS** from a provider such as Hetzner, DigitalOcean or Vultr works well. Choose the *Ubuntu 24.04* image.

In the provider's firewall (often called security list, security group or firewall), allow **TCP 80 and 443** from anywhere, and **TCP 22** from your own address. Do not open 8787 or 8788.

## 2. Install (one command)

Easiest: when you create the server, paste [deploy/cloud-init.yaml](deploy/cloud-init.yaml) into the *user data* box. It installs everything on first boot.

Otherwise, log in to the server (`ssh ubuntu@YOUR-SERVER-IP`) and run:

```
curl -fsSL https://raw.githubusercontent.com/Viora-Community/Viora-auth/main/linux-engine/deploy/quick-install.sh | sudo bash
```

It takes a few minutes. It installs the sandbox and firewall, gives the server a free HTTPS address (`<your-ip>.sslip.io`), checks that everything is isolated, and only then says **All checks passed**. If you prefer your own domain, point it at the server first and run it with `ENGINE_DOMAIN=engine.yourdomain.com`.

## 3. Copy two settings into Render

The last lines of the install print two values. They are also saved on the server in `/root/viora-engine-render-settings.txt`.

In Render, open **Viora-auth > Environment**, add them, and let it redeploy:

```
LINUX_ENGINE_URL=https://....sslip.io
LINUX_ENGINE_SECRET=...
```

The secret is like a password. Paste it only into Render.

## 4. Check it works

1. Open **Admin > Linux Engine** in Viora. It should say *online*.
2. In a chat, ask: "Use your Linux computer to run `uname -a` and tell me the result."
3. Viora shows the real command output. Each account gets 1,000 Linux credits per 5 hours (administrators are not limited).

## If something goes wrong

* **A FAIL line in the install output:** do not turn Linux on. The install is safe to run again after you fix it, and the FAIL line says what is missing (usually the wrong Ubuntu version or a provider that blocks the needed sandbox features).
* **"did not answer over HTTPS":** ports 80 and 443 are probably closed in the provider's firewall. Open them, wait a minute and run the install again.
* **Admin says offline:** check both Render values for typos, and on the server run `systemctl status viora-engine caddy`.
* **Install log when you used cloud-init:** `/var/log/viora-engine-install.log`.

## Honest limits

* This has **not been run on a real server by the person who wrote it**. The checks in `deploy/verify-host.sh` exist so that your server proves it is safe before you rely on it.
* One server, no backup: if it is down, Viora simply answers without Linux. Back up `/var/lib/viora-engine` if the files matter.
* Each command is a fresh shell, so servers and long-running jobs are not supported. The full list is in [README.md](README.md).
