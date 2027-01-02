---
title: Install Kantel
description: Install Kantel's control plane on your own machine with one command, sign in to the console, find your first API key, add a host to run sandboxes on, and upgrade or remove it later.
---

The control plane is Kantel's console and API. It runs as a Docker Compose stack on one machine, and the installer sets it up for you.

## What you need

- Linux or macOS, with Docker and its Compose v2 plugin, and the Docker daemon running. On a Mac, Docker Desktop or OrbStack.
- `curl` and `tar`.
- A few gigabytes of disk for the images. The first build takes a few minutes.

Sandboxes don't run in the stack: they run on [hosts](/hosts/), Linux machines with `/dev/kvm` that you add once you're signed in. The control plane's own machine can be one.

You don't need Node.js or pnpm: everything builds and runs in containers.

## Install

```sh
curl -fsSL https://kantel.dev/install.sh | sh
```

The command works the same from bash, zsh and fish, because the script always runs under `sh`. It:

1. checks for Docker, Compose, `curl` and `tar`, and tells you how to get anything that's missing;
2. downloads Kantel's source from GitHub into `~/.kantel/src`;
3. builds and starts the stack (the gateway, which serves the console and the API, Postgres, and a mailbox for sign-in codes), and waits until the console answers. With `--database-url`, it uses [your own Postgres](/self-hosting/database/) instead of starting one;
4. prints where everything is, and opens the console in your browser when it can.

Pass options after `sh -s --`:

```sh
curl -fsSL https://kantel.dev/install.sh | sh -s -- --email you@example.com --no-open
```

| Option | What it does |
| --- | --- |
| `--email ADDRESS` | The first admin, who signs in. Without it, `admin@harbour.localhost` |
| `--database-url URL` | A Postgres of your own, such as a managed one, instead of the bundled one. See [Use your own Postgres](/self-hosting/database/) |
| `--database-ca FILE` | The CA certificate that Postgres's TLS certificate is checked with. See [TLS](/self-hosting/database/#tls) |
| `--upgrade` | Download the source again and rebuild the stack with it. See [Upgrade](#upgrade) |
| `--ref REF` | Install a branch, tag or commit instead of `main` |
| `--repo OWNER/NAME` | Install from another repository, such as your fork. A private one downloads through your `gh` login |
| `--tarball PATH\|URL` | Install from a `.tar.gz` of the source instead of GitHub |
| `--home DIR` | Where Kantel lives, instead of `~/.kantel` |
| `--no-open` | Don't open the console in a browser |

Each option also reads an environment variable (`KANTEL_REPO`, `KANTEL_REF`, `KANTEL_TARBALL`, `KANTEL_HOME`, `KANTEL_ADMIN_EMAIL`, `KANTEL_DATABASE_URL`, `KANTEL_DATABASE_CA_FILE`, `KANTEL_NO_OPEN=1`). `sh -s -- --help` lists them.

If the image build fails with `EACCES`, your umask is too tight for Docker to read the source (`077` does this). Run `chmod -R go+rX ~/.kantel/src` and install again.

## Sign in

The console is at <http://127.0.0.1:58090/>. Every port is bound to `127.0.0.1`, so on a remote machine forward the ports over SSH first:

```sh
ssh -L 58090:127.0.0.1:58090 -L 58025:127.0.0.1:58025 your-server
```

Kantel is invite-only, and the installer invites one address as the admin. To sign in with it:

1. Enter the address and select **Email me a code**.
2. Open the mailbox at <http://127.0.0.1:58025/>, where the stack catches its own email, and copy the six-digit code.
3. Enter the code. The console signs you in once all six digits are in.

A code lasts 10 minutes, and a sign-in 12 hours. To send codes to real inboxes, see [Your own settings](#your-own-settings).

### Sign in with GitHub or Google

The sign-in page can also offer **Sign in with GitHub** and **Sign in with Google**. Each needs an OAuth client you make with the provider, and `KANTEL_PUBLIC_URL` set to the HTTPS address people reach the console at, since the provider sends people back there. Kantel stays invite-only: someone signs in when the provider's verified email matches an invite or someone who already signs in. A person who signs in more than one way, with the same email, is one user.

1. Make the clients, with these callback URLs, where `https://kantel.example.com` is your `KANTEL_PUBLIC_URL`:
   - **GitHub**: in **Settings → Developer settings → OAuth Apps → New OAuth App**, set the **Homepage URL** to `https://kantel.example.com` and the **Authorization callback URL** to `https://kantel.example.com/auth/oauth/github/callback`. Kantel asks for the `read:user` and `user:email` scopes, and uses the account's primary email only once GitHub has verified it.
   - **Google**: in the Google Cloud console, under **Google Auth Platform**, set up the consent screen with the `openid`, `.../auth/userinfo.email` and `.../auth/userinfo.profile` scopes. Then make a client of type **Web application**, with the **Authorized redirect URI** `https://kantel.example.com/auth/oauth/google/callback`. Kantel accepts an email only where Google vouches for it: a verified Gmail address, or a Google Workspace account's. Someone whose Google account uses another address signs in with an email code.
2. Add each client's ID and secret to `~/.kantel/src/deploy/compose/.env`, and run the installer with `--upgrade`:

   ```sh
   cat >> ~/.kantel/src/deploy/compose/.env <<'EOF'
   KANTEL_PUBLIC_URL=https://kantel.example.com
   KANTEL_GITHUB_CLIENT_ID=...
   KANTEL_GITHUB_CLIENT_SECRET=...
   KANTEL_GOOGLE_CLIENT_ID=...
   KANTEL_GOOGLE_CLIENT_SECRET=...
   EOF
   curl -fsSL https://kantel.dev/install.sh | sh -s -- --upgrade
   ```

A provider is on only when both its ID and secret are set. Leave a pair out and its button doesn't appear. Without SMTP for codes, the page offers only the providers.

## Your first API key

On its first start the control plane makes an API key and writes it to a file in its container. Read it with:

```sh
docker compose -f ~/.kantel/src/deploy/compose/compose.yaml exec -T gateway cat /var/lib/harbour/bootstrap.json
```

The key starts `ktk_`. Send it as a bearer token, and check the control plane answers:

```sh
export KANTEL_URL=http://127.0.0.1:58090
export KANTEL_API_KEY=ktk_...
curl -s "$KANTEL_URL/healthz"
curl -s "$KANTEL_URL/v1/me" -H "authorization: Bearer $KANTEL_API_KEY"
```

`/healthz` answers `{"ok":true}` without a key. `/v1/me` answers with who the key acts as.

`/healthz` only says the gateway's process is running. `/readyz`, also without a key, says whether the gateway can serve calls: it answers `{"ok":true}` once its database answers, and `503` with `{"ok":false,...}` when the database refuses or takes longer than 2 seconds. The gateway's log has the error. Point a load balancer's health check at `/readyz`, so a gateway that has lost its database stops getting traffic, and keep restarts on `/healthz`.

In fish, set the variables with `set -x KANTEL_URL http://127.0.0.1:58090` instead of `export`.

## The compute API

The console is the compute console, and the control plane always serves the compute API behind it: [sandboxes](/sandboxes/lifecycle/), [snapshots](/snapshots/history/), [organisations](/accounts/organisations/), [scoped keys](/accounts/api-keys/), [webhooks](/monitoring/webhooks/) and [OpenTelemetry](/monitoring/opentelemetry/). There is nothing to turn on. Its shapes may still change.

The compute API has keys of its own, which start `ksk_`. Its first one holds every scope, and the control plane writes it to the same file as `computeKey`:

```sh
docker compose -f ~/.kantel/src/deploy/compose/compose.yaml exec -T gateway cat /var/lib/harbour/bootstrap.json | jq -r .computeKey
```

Use it as `KANTEL_API_KEY`, and check it answers:

```sh
export KANTEL_API_KEY=ksk_...
curl -s "$KANTEL_URL/v1/whoami" -H "authorization: Bearer $KANTEL_API_KEY"
```

[`kantel-admin`](/self-hosting/admin-cli/) reads it for you: `kantel-admin bootstrap-key --save` saves the key for `kantel` too.

That key can manage the deployment's hosts too, so keep it to yourself: give scripts and agents [keys of their own](/accounts/api-keys/#create-a-key) with only the scopes they need.

The compute API keeps its records in Postgres, so sandboxes, snapshots, organisations and the keys you make are still there when the control plane restarts.

### Add a host

Sandboxes run on hosts you add. Until one joins, the console's **Sandboxes** page shows how to add it. While the console is at its local address, which other machines can't reach, the command is for **The machine Kantel runs on**; choose **Another machine** to give the console an address they can reach first.

A host is a Linux machine with `/dev/kvm` that runs `kantel-host`: Firecracker microVMs and V8 isolates. It dials out to the control plane over a WebSocket, so it needs no open port. [Self-host quick start](/self-hosting/quickstart/) joins one on the control plane's own machine, and [Hosts](/hosts/) covers it in full. A host on the control plane's own machine joins at `http://127.0.0.1:58090`, which the stack uses by default. For hosts on other machines, set where they reach the control plane and upgrade:

```sh
echo 'KANTEL_PUBLIC_URL=https://kantel.example.com' >> ~/.kantel/src/deploy/compose/.env
curl -fsSL https://kantel.dev/install.sh | sh -s -- --upgrade
```

Then run the console's command on the host as root: it's on **Sandboxes** until the first host joins, and from **Add host** under **Admin**, **Hosts** after that. Or make a join token with the `computeKey`, and run its `command`:

```sh
curl -s -X POST "$KANTEL_URL/v1/admin/hosts/join-tokens" \
  -H "authorization: Bearer $KANTEL_API_KEY" -H "content-type: application/json" \
  -d '{"name": "box-1"}' | jq -r .command
```

```text
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url https://kantel.example.com --token kth_...
```

That downloads `kantel-host` from Kantel's latest GitHub Release, checks it against the release's `SHA256SUMS` and runs its `install`, as [Hosts](/hosts/#get-kantel-host-and-the-images) explains. The kernel and sandbox images are published, and the installer fetches them on its own.

Or with [`kantel-admin`](/self-hosting/admin-cli/#add-hosts): `kantel-admin host add --name box-1`, which prints that command. `kantel-admin host list`, `drain` and `revoke` look after hosts later.

The host shows up in `GET /v1/admin/hosts` once it connects, and new sandboxes go on it. Its desktop, browser and SSH are reached through short-lived signed URLs on the control plane, which `openDesktop`, `openBrowser` and `openSsh` answer: the desktop link opens it in a browser tab, and `cdpUrl` works with Playwright's `connectOverCDP`. Sandboxes have no address of their own: nothing on the internet, your network or another sandbox can reach one except through these URLs.

To try the API with no host at all, set `KANTEL_COMPUTE_BACKEND=stub`: every sandbox then runs on a built-in stand-in, a shell over files held in memory with no isolation between sandboxes. Commands and files work, but the microVM features (SSH, desktop, browser and pausing) answer with addresses that lead nowhere. Use it to try the API, not to run work.

To let sandboxes [expose ports](/sandboxes/public-ports/), give them a domain of their own and point a wildcard DNS name and TLS certificate for it at the control plane, the same way as `KANTEL_PUBLIC_URL`:

```sh
echo 'KANTEL_COMPUTE_PORTS_DOMAIN=kantel-ports.example' >> ~/.kantel/src/deploy/compose/.env
```

A port is then at `https://3000-<subdomain>.kantel-ports.example`, and the console shows the sandbox's address as `<subdomain>.kantel-ports.example`. Use a domain of your own, not `kantel.run`, which is Kantel's hosted service's. Use a registrable domain that isn't the console's or a parent of it, so a page a sandbox serves can't set cookies the console reads; the control plane refuses the console's own name and its parents. To keep sandboxes' pages apart from each other too, add the domain to the Public Suffix List, as [Security model](/self-hosting/security/#the-ports-domain) explains. Without the setting, sandboxes expose no ports.

Desktop, browser, SSH and port URLs, and who may still use them, are kept in the database, so they keep working when the control plane restarts. With the database, you can run several gateways behind one load balancer: give each the same settings, and `KANTEL_REPLICA_URL`, the address on your private network where the others reach it (by default its first IPv4 address and port). A host connects to whichever gateway the balancer picks, and the others pass its sandboxes' requests on to that one. [Security model](/self-hosting/security/#several-gateways) says what they trust in each other.

An account's [proxy settings](/sandboxes/egress-proxy/) (`PUT /v1/proxy`) reach its sandboxes on hosts, including running ones: allow and deny rules always, and the upstream proxy only on hosts installed with `--proxy-data-path`. The host adds the upstream's headers itself, so they never enter a sandbox. To have the host sign the `Kantel-Sandbox` and `Kantel-Account` headers it sends upstream, set `KANTEL_EGRESS_ATTRIBUTION_KEY` to a shared secret your proxy checks.

[Environments](/sandboxes/environments/) keep protected variables' values and secret files encrypted in the database, with a key you give the control plane, `KANTEL_SECRETS_KEY`: 32 random bytes in base64. Make one and add it to your settings:

```sh
echo "KANTEL_SECRETS_KEY=$(openssl rand -base64 32)" >> ~/.kantel/src/deploy/compose/.env
```

Then run the installer with `--upgrade`, as in [Your own settings](#your-own-settings), to restart with it. Without the key, an install that keeps its data in a database refuses protected values and secret files, and plain variables still work. Keep a copy of the key somewhere safe, apart from the [database's backups](/self-hosting/database/#backups-and-restores): without it, the protected values and secret files can't be read, and you have to set them again. To change it, see [Change the secrets key](#change-the-secrets-key).

The same key can encrypt what the control plane sends on an account's behalf: [webhooks'](/monitoring/webhooks/) signing secrets, and the header values of the [OpenTelemetry export](/monitoring/opentelemetry/) and of an [upstream proxy](/sandboxes/egress-proxy/#send-traffic-through-your-own-proxy). Until you turn that on, they are readable in the database. On a new install, turn it on along with the key:

```sh
echo "KANTEL_SEAL_STORED_SECRETS=on" >> ~/.kantel/src/deploy/compose/.env
```

On one that has run an older version, with `KANTEL_SECRETS_KEY` set:

1. Upgrade every gateway to a version that has `KANTEL_SEAL_STORED_SECRETS`. An older one can't read the encrypted values.
2. Set `KANTEL_SEAL_STORED_SECRETS=on` and restart. New values are encrypted as they're written, and those already stored from the start, 100 records a second; the log says how many. Any that couldn't be encrypted are counted in the log and tried again every hour.

It is off until you do this, even with one gateway, because going back to a version from before the setting would leave it unable to read those values.

That includes the answers kept for calls that made or rotated a webhook's secret with an `Idempotency-Key`. Database backups made before then still hold the readable values: rotate a webhook's secret if that worries you.

To go back to a version without the setting, first set it to `undo` on every gateway and restart them. Then wait for the log of the last one you restarted to say that none of them is sealed: a gateway still set to `on` can encrypt a value after another has looked. Setting it to `off` only stops encrypting new values. If you lose the key, rotate each webhook's secret and set the headers again.

With [sticky disks](/sandboxes/sticky-disks/) on, the control plane also keeps the key it signs hosts' disk fetch grants with sealed with `KANTEL_SECRETS_KEY`. To replace that grant key, if you think it has leaked, run `kantel-admin grant-key rotate` (or `POST /v1/admin/grant-key/rotate`): connected hosts get the new key at once, it signs grants from 3 minutes later, and hosts accept the old one for 16 minutes after that, so fetches under way finish. A gateway that can't open the grant key with any secrets key it has, as it signs a grant, replaces it with a new key that signs at once. Update the control plane before hosts: a host on an older kantel-host holds one key, takes the new one when it begins signing, and asks again for a grant only for a fetch already under way.

### Change the secrets key

Change `KANTEL_SECRETS_KEY` if it may have leaked, or if your policy asks for it. Nothing is lost and nothing stops: the control plane opens values with every key it's given, and encrypts them again with the new one in the background. Keep the old key until the last step.

1. Upgrade every gateway to a version that has `KANTEL_SECRETS_OTHER_KEYS`. An older one reads what this version writes, but takes only one key.
2. Make a new key (`openssl rand -base64 32`). With several gateways, set `KANTEL_SECRETS_OTHER_KEYS` to it on every one and restart them, so each can read what the others are about to write.
3. Set `KANTEL_SECRETS_KEY` to the new key and `KANTEL_SECRETS_OTHER_KEYS` to the old one, together, and restart each gateway. Separate several old keys with commas.
4. Wait for the log of the last gateway you restarted to say `0 stored secrets are left on another key`. It goes through up to 100 records a second (10 for environments), and starts from the beginning if it's restarted. If it says some could not be encrypted again, add the key they need, or set those values again.
5. Remove `KANTEL_SECRETS_OTHER_KEYS` and restart.

Encrypting values again doesn't help if someone has both the old key and a copy of the database: replace the secrets themselves too. Backups made before the change need the old key, so keep it in your secrets manager for as long as you keep them. After restoring one, set the old key in `KANTEL_SECRETS_OTHER_KEYS` and carry on from step 4. A gateway that starts without a key its stored values may need says so in its log.

To go back to a version without the setting, finish the change first, or undo it by swapping the two settings and waiting as in step 4. That version then reads everything with its one key.

## Send webhooks and telemetry to your own network

[Webhooks](/monitoring/webhooks/) and the [OpenTelemetry export](/monitoring/opentelemetry/) go to URLs an account's admins choose, so the control plane sends them only over HTTPS and only to addresses on the public internet. It checks the address it connects to, on every request, and doesn't follow redirects.

To send to a receiver or collector on your own network, name it in `KANTEL_OUTBOUND_ALLOW`. Separate several with commas:

```sh
KANTEL_OUTBOUND_ALLOW=collector.internal:4318,host.docker.internal,10.20.0.0/16
```

| Entry | What it allows |
| --- | --- |
| `collector.internal` | That host, wherever its name resolves |
| `*.svc.internal` | Every name under `svc.internal` |
| `10.0.0.5`, `[fd12::1]` | That address |
| `10.20.0.0/16` | Every address in the range, and every name that resolves into it |

A host or address can end in a port, such as `collector.internal:4318`, and is then allowed on that port alone. What you allow may use `http://`. Everyone who administers an account on the install can send to what you list, so keep it narrow. Cloud metadata addresses, such as `169.254.169.254`, are refused whatever you list. The setting is only for what the control plane sends: hosts have [their own](/hosts/) (`egressAllowCIDRs`), for sandboxes' traffic, an upstream proxy and bucket mounts.

**When you upgrade** from a version without this setting, a webhook or export saved with an `http://` URL or a private address is no longer sent to. As it starts, the control plane logs a line for each, with its ID and host:

```
[compute] webhook whk_3m4n5b of acc_7f3k2m9q is not sent to (host receiver.internal:8080): its URL must be at a public address, unless the deployment allows its host (KANTEL_OUTBOUND_ALLOW)
```

Its deliveries fail with the same reason, and the webhook stays on. Add the host to `KANTEL_OUTBOUND_ALLOW` and restart: deliveries that still have tries left are then sent. The control plane also connects to these URLs directly, not through a proxy set in `HTTPS_PROXY`.

## When the database restarts

The gateway rides out a Postgres restart or failover without being restarted itself. While the database is away, calls fail within a few seconds instead of hanging; once it's back, or once its address points at the new primary, the gateway drops the connections it had (including any to an old primary that's now read-only) and serves again. A batch of changes whose commit may already have reached the database when the connection broke isn't sent again: the call fails and says so. A gateway that starts while the database is down waits for it, retrying with backoff for as long as it takes, rather than exiting.

The [database settings](#your-own-settings) control how long it waits. A `-c` setting in the database URL's `options` wins over them.

## Your own settings

The stack reads its settings from `~/.kantel/src/deploy/compose/.env`, which upgrades keep. The ones you're most likely to want:

| Setting | What it does |
| --- | --- |
| `KANTEL_ADMIN_EMAIL` | The address invited as the first admin |
| `KANTEL_DATABASE_URL`, `KANTEL_DATABASE_CA_FILE` | A Postgres of your own instead of the bundled one, and the CA certificate its TLS is checked with. See [Use your own Postgres](/self-hosting/database/) |
| `KANTEL_SMTP_URL` | Where sign-in codes and invites go: `smtps://user:password@host:port` for TLS from the start, `smtp://user:password@host:port` for STARTTLS. Without it they go to the built-in mailbox |
| `KANTEL_MAIL_FROM` | The sender of sign-in codes, such as `Kantel <kantel@example.com>` |
| `KANTEL_PUBLIC_URL` | The console's address when people reach it through a TLS proxy, such as `https://kantel.example.com` |
| `KANTEL_TRUSTED_PROXIES` | Comma-separated IP addresses or CIDR ranges (such as `127.0.0.1,10.0.0.0/8`) of reverse proxies in front of the gateway, so sign-in rate limiting reads the client's address from `X-Forwarded-For` instead of grouping everyone under the proxy's address. Off by default; `X-Forwarded-For` from any address not listed is ignored |
| `KANTEL_GITHUB_CLIENT_ID`, `KANTEL_GITHUB_CLIENT_SECRET` | A GitHub OAuth app's client, for **Sign in with GitHub**. See [Sign in with GitHub or Google](#sign-in-with-github-or-google) |
| `KANTEL_GOOGLE_CLIENT_ID`, `KANTEL_GOOGLE_CLIENT_SECRET` | A Google OAuth client, for **Sign in with Google**. See [Sign in with GitHub or Google](#sign-in-with-github-or-google) |
| `KANTEL_GATEWAY_PORT` | The console's port on `127.0.0.1`, instead of `58090` |
| `KANTEL_ACCOUNT_HOSTS` | `experimental` lets people add machines of their own to their account or organisation. See [Your own hosts](/own-hosts/) |
| `KANTEL_MOUNTS` | `experimental` turns on read-only [mounts](/api/reference/mounts/) (bundles and bucket prefixes) and archive extraction. Bundles are kept in the gateway's volume, or in `KANTEL_BUNDLES_DIR` when it's set. That's a path inside the gateway's container, so a directory elsewhere also needs a volume mounted there (a Compose override). Gateway replicas sharing one database must share one bundle directory; a gateway with a directory of its own refuses to upload, serve or delete bundles (503) |
| `KANTEL_TEMPLATES` | `experimental` turns templates on: microVM profiles (image, size, variables, setup, egress) Kantel builds once and restores from a snapshot |
| `KANTEL_STICKY_DISKS` | `experimental` turns on [sticky disks](/sandboxes/sticky-disks/): named disks that keep caches warm between sandboxes |
| `KANTEL_GITHUB_RUNNERS` | `experimental` turns on [GitHub Actions runners](/sandboxes/github-runners/). They need `KANTEL_TEMPLATES=experimental` and `KANTEL_SECRETS_KEY` too |
| `KANTEL_SNAPSHOT_EXPIRY` | `on` deletes automatic snapshots past their `expiresAt` (7 days), on hosts that keep a saved snapshot's own copy. Off by default. A gateway with it on waits 15 minutes after it starts before its first pass. With several gateways on one database, turn it on only once every gateway runs this version: an older one doesn't coordinate its creates and forks with expiry |
| `KANTEL_REQUIRE_CONFINED_VMS` | `on` puts new microVMs only on shared hosts that say they [confine each VM's process](/hosts/#what-each-vms-process-can-reach). Off by default. MicroVMs already on other hosts carry on there. Update your hosts first: one from before it could say is left out |
| `KANTEL_HOST_LOST_AFTER_MINUTES` | How long a host may stay disconnected before it counts as lost, in minutes: `5` by default, at least `1`. Its sandboxes then move to `lost` with a `sandbox.lost` event each, and the host deletes them when it connects again, before it's used. The time never counts from before the gateway started, so a restart alone loses nothing. See [When its host is lost](/sandboxes/lifecycle/#when-its-host-is-lost) |
| `KANTEL_COMPUTE_BACKEND` | `stub` runs sandboxes on a built-in stand-in instead of your hosts. See [Add a host](#add-a-host) |
| `KANTEL_COMPUTE_PUBLIC_URL` | The address hosts and relay links use, when it isn't `KANTEL_PUBLIC_URL`. See [Hosts](/hosts/) |
| `KANTEL_COMPUTE_IMAGES` | An http(s) URL with the kernel and images hosts install from, instead of Kantel's published ones, or `off`. See [Hosts](/hosts/#get-kantel-host-and-the-images) |
| `KANTEL_COMPUTE_PORTS_DOMAIN` | The domain sandboxes' [public ports](/sandboxes/public-ports/) are served under. The console shows sandboxes' addresses under it too (`<subdomain>.<domain>`); without it, under the console's own host |
| `KANTEL_EGRESS_ATTRIBUTION_KEY` | The secret hosts sign the [`Kantel-Sandbox` and `Kantel-Account` headers](/sandboxes/egress-proxy/#send-traffic-through-your-own-proxy) with |
| `KANTEL_SECRETS_KEY` | 32 random bytes in base64 (`openssl rand -base64 32`) that environments' [protected values and secret files](/sandboxes/environments/) are encrypted with, and, with sticky disks on, the key the control plane signs hosts' disk fetch grants with. Without it, an install with a database refuses protected values and signs no grants. Losing it loses them. See [Change the secrets key](#change-the-secrets-key) |
| `KANTEL_SECRETS_OTHER_KEYS` | While you change `KANTEL_SECRETS_KEY`: other keys that stored values may be encrypted with, separated by commas. They only decrypt, and what they encrypted is encrypted again with `KANTEL_SECRETS_KEY`. See [Change the secrets key](#change-the-secrets-key) |
| `KANTEL_OUTBOUND_ALLOW` | Hosts, addresses and ranges on your own network that webhooks and OpenTelemetry exports may go to, besides public HTTPS endpoints. Default none. See [Send webhooks and telemetry to your own network](#send-webhooks-and-telemetry-to-your-own-network) |
| `KANTEL_SEAL_STORED_SECRETS` | `on` also encrypts webhooks' signing secrets, and the header values of OpenTelemetry exports and upstream proxies, with `KANTEL_SECRETS_KEY`. `off` by default. `undo` decrypts them before a downgrade. Turn it on only once every gateway runs a version that has it: see [above](#your-own-settings) |
| `KANTEL_REPLICA_URL` | With several gateways, where the others reach this one on your private network, such as `http://10.0.3.7:8080` |
| `KANTEL_DATABASE_CONNECT_TIMEOUT_MS`, `KANTEL_DATABASE_STATEMENT_TIMEOUT_MS`, `KANTEL_DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS`, `KANTEL_DATABASE_KEEPALIVE_MS` | How long the gateway waits on Postgres, in milliseconds, `0` for no limit: to connect or get a free connection (default `5000`), for a statement (default `30000`; the gateway gives up on an unanswered one 5 seconds later), in an idle transaction (default `30000`), and the idle time before TCP keepalive starts (default `10000`). See [When the database restarts](#when-the-database-restarts) |
| `KANTEL_DATABASE_MAX_CONNECTIONS` | The most Postgres connections one gateway's calls share, from 2 to 500 (default `10`). Each gateway also keeps one for live changes, so stay under your database's own limit across all of them. Raise it if the gateway logs that calls waited for a connection |
| `KANTEL_HOST_VERSION`, `KANTEL_HOST_UPDATE_URL` | The `kantel-host` version hosts should run, and where they get it. See [Update a host](/hosts/#update-a-host) |
| `KANTEL_HOST_RELEASES` | Where the latest `kantel-host` release is read, to mark out-of-date hosts in the console. Default Kantel's latest GitHub Release; `off` reads none. See [Update a host](/hosts/#update-a-host) |
| `KANTEL_RELEASE_CHECK_TOKEN` | A secret of 32 characters or more (`openssl rand -hex 32`) that `POST /v1/hosts/releases/check` takes as its bearer, to read the latest release now rather than within the hour. Unset, those calls are refused. See [Check for updates now](/hosts/#check-for-updates-now) |

For example:

```sh
cat >> ~/.kantel/src/deploy/compose/.env <<'EOF'
KANTEL_ADMIN_EMAIL=you@example.com
KANTEL_PUBLIC_URL=https://kantel.example.com
EOF
curl -fsSL https://kantel.dev/install.sh | sh -s -- --upgrade
```

## Upgrade

Run the installer again with `--upgrade`:

```sh
curl -fsSL https://kantel.dev/install.sh | sh -s -- --upgrade
```

It downloads the latest source, keeps `deploy/compose/.env`, and rebuilds and restarts the stack. Your data stays in its Docker volumes, and your organisation, projects, keys and sign-ins carry over. Without `--upgrade`, running the installer again keeps the copy you have and starts it.

An install from before the compute console opens on it at `/` after the upgrade. A `KANTEL_COMPUTE=experimental` line left in `.env` does nothing now and can go (`kantel-admin config unset KANTEL_COMPUTE`), and old `/compute/...` links still work.

### With several gateways

You can upgrade gateways one at a time. While old and new ones run together, a host works with whichever holds its connection.

One thing can fail for a while: traffic to an account's [upstream proxy](/sandboxes/egress-proxy/#send-traffic-through-your-own-proxy). A newer gateway lets hosts fetch the upstream's headers from it when they need them, and a gateway from before that can't answer. So if a host restarts while it is connected to an older gateway, sandboxes that a newer one started or updated get `503` for traffic bound for the upstream. The host never sends that traffic without its headers. It works again once the host is connected to a newer gateway. If you go back to the older version for good, save the account's proxy settings again, which sends its running sandboxes the headers. A sandbox that is stopped and started gets them too.

### From a version with sessions

Versions before November 2026 also ran Kantel's agent plane: sessions, agent profiles, models, connections, the vault, Kantel's own browsers, skills and memory. They were removed, and the upgrade stops and removes their services (session hosts, the isolate and browser hosts, MinIO and the vault proxy) with `docker compose up --remove-orphans`. It deletes no data:

- their tables stay in Postgres, unread, and their volumes (`miniodata`, `vaultca`, `browserdata`) stay until you remove them with `docker volume rm`;
- sandbox and browser containers the old gateway started aren't Compose's, so they stay too: list them with `docker ps -a --filter label=harbour.stack` and `docker ps -a --filter label=harbour.browser-host`;
- settings only the agent plane read, such as `KANTEL_CPA_URL`, `KANTEL_DEFAULT_MODEL`, `KANTEL_SUBAGENTS` and `KANTEL_BROWSER_PROVIDER`, are ignored.

The session API (`/v1/sessions` and the rest) now answers 404. If you still need it, stay on, or go back to, the last version that has it, the `agent-plane-archive-2026-11-03` tag:

```sh
curl -fsSL https://kantel.dev/install.sh | sh -s -- --upgrade --ref agent-plane-archive-2026-11-03
```

## Stop or remove it

```sh
docker compose -f ~/.kantel/src/deploy/compose/compose.yaml down      # stop it and keep the data
docker compose -f ~/.kantel/src/deploy/compose/compose.yaml down -v   # stop it and delete all its data
```

`down -v` deletes the volumes this version's stack declares. An upgraded install's older volumes (`miniodata`, `vaultca`, `browserdata`) go with `docker volume rm`. With [your own Postgres](/self-hosting/database/), add `-f ~/.kantel/src/deploy/compose/external-postgres.yaml` after `compose.yaml`; `down -v` doesn't touch that database.

<!-- Compute only (TASK-4705): deploy/compose/compose.yaml, deploy/compose/README.md (Upgrading from the agent plane), apps/site/public/install.sh (run_compose) -->

<!-- Compute API (675e554a): apps/selfhosted/src/gateway/compute.ts:1-74, apps/selfhosted/src/gateway/main.ts:360-382, deploy/compose/compose.yaml:325-328 -->

<!-- Sources (e496aeb): apps/site/public/install.sh:1-25,40-95,196-290,300-370, deploy/compose/compose.yaml:250-330,415-430, apps/selfhosted/src/gateway/gateway.ts:1-30,390-400, apps/selfhosted/src/gateway/main.ts:1-40,130-160, deploy/compose/README.md:1-60. Sandbox containers, browsers and subagents (7492f92): deploy/compose/compose.yaml:22-45,296-328, apps/site/public/install.sh:10-25,255-285 -->
