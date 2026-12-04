# NoctHost ephemeral server action

Start a cloud server for the length of a GitHub Actions job and destroy it when the job ends, even if the job fails. Useful for integration tests against a real VM, load tests from a chosen city, testing an install script on a clean Ubuntu box, or a build that needs more CPU or RAM than a hosted runner.

Servers come from [NoctHost](https://nocthost.com), which deploys on Vultr, Hetzner, DigitalOcean and Linode from one prepaid balance and bills by the hour. A typical server is running within a minute ([measured deploy times by cloud and city](https://nocthost.com/deploy-time)).

## Usage

```yaml
jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - id: vm
        uses: DanielChernov7/nocthost-action@v1
        with:
          api-key: ${{ secrets.NOCTHOST_API_KEY }}
          plan: vc2-1c-1gb
          region: fra
          ssh-key: ${{ secrets.CI_SSH_PUBLIC_KEY }}

      - name: Run tests against the server
        run: |
          echo "${{ secrets.CI_SSH_PRIVATE_KEY }}" > key && chmod 600 key
          ssh -i key -o StrictHostKeyChecking=accept-new -p ${{ steps.vm.outputs.ssh-port }} root@${{ steps.vm.outputs.ssh-host }} 'uname -a'
```

`ssh-host` and `ssh-port` work for every server, including NoctHost Cloud servers without their own public IPv4, where SSH goes through a port on a shared address.

The server is destroyed in the action's post step. Billing stops the same hour.

## Inputs

| Input | Default | Description |
|---|---|---|
| `api-key` | required | API key (`nh_...`) with the read, deploy and destroy scopes. Create it under Profile in the dashboard and store it as a secret. |
| `plan` | `vc2-1c-1gb` | Plan id. The catalog is in the [API docs](https://nocthost.com/docs/api). |
| `region` | `ams` | Region id, for example `ams`, `fra`, `nyc`, `sgp`. |
| `provider` | API default | `vultr`, `hetzner`, `digitalocean`, `linode` or `nocthost` (NoctHost Cloud). |
| `os-id` | Ubuntu 22.04 | OS id from the catalog. |
| `ssh-key` | none | Public key installed for root at first boot. |
| `label` | `gha-<run id>-<attempt>` | Server label. |
| `wait-for-ssh` | `true` | Wait until the SSH port accepts connections. |
| `ssh-port` | `22` | SSH port on a server with a public IPv4, checked by `wait-for-ssh`. Without a public IPv4 the NAT port from the API is used. |
| `public-ipv4` | API default | NoctHost Cloud only: `true` for a dedicated IPv4, `false` for SSH through a shared address and port. |
| `ssh-password-login` | API default | `false` turns off root password login over SSH (needs `ssh-key`). |
| `tags` | none | Server tags, comma or newline separated. |
| `idempotency-key` | random per run | Key for the create call. The same key is sent on every retry, so a dropped connection never creates a second server. |
| `timeout` | `600` | Seconds to wait for the server (and SSH). |
| `destroy` | `true` | Destroy the server in the post step. Set `false` to keep it. |
| `api-url` | `https://api.nocthost.com/v1` | API base URL. |

## Outputs

| Output | Description |
|---|---|
| `server-id` | Id of the created server. |
| `ip` | Public IPv4 address (same as `ipv4`, kept for older workflows). |
| `ipv4` | Public IPv4 address, empty if the server has none. |
| `ipv6` | IPv6 address, empty if none. |
| `ssh-host` | Host to SSH to: public IPv4, else the shared NAT address, else IPv6. |
| `ssh-port` | SSH port (22, or the NAT port). |
| `ssh-command` | Ready command, for example `ssh -p 20022 root@198.51.100.7`. |
| `password` | Generated root password, masked in logs. Prefer `ssh-key`. |

## Notes

- The server id is saved before the action waits for it, so a timeout or a cancelled job still destroys the server.
- The create call is retried on network errors, 5xx, 429 and "in progress" answers with the same Idempotency-Key, so it never buys two servers. `Retry-After` is honoured.
- Waiting fails at once if the server ends up `ERROR`, `SUSPENDED` (balance ran out) or `STOPPED`, and survives up to five failed status checks in a row.
- An IPv6-only server skips `wait-for-ssh` with a warning: GitHub-hosted runners usually have no IPv6 route.
- If the destroy call fails five times, the step fails with an error so the leftover server is visible. Delete it in the dashboard.
- The action has no dependencies and runs on Node 24.

Other ways to automate the same API: [Terraform provider](https://registry.terraform.io/providers/DanielChernov7/nocthost/latest), [npm](https://www.npmjs.com/package/nocthost) and [PyPI](https://pypi.org/project/nocthost/) SDKs, and an [MCP server](https://nocthost.com/docs/mcp).

## License

MIT

## Changelog

- 1.1.0 (2026-12-04, not released yet): Idempotency-Key and safe retries for the create call; servers without a public IPv4 (NoctHost Cloud) with new `ipv4`, `ipv6`, `ssh-host`, `ssh-port`, `ssh-command` outputs; inputs `public-ipv4`, `ssh-password-login`, `tags`, `idempotency-key`; waiting fails fast on `SUSPENDED` and `STOPPED` and tolerates short API hiccups; default API URL `https://api.nocthost.com/v1`; destroy treats "Already being destroyed" as done.
- 1.0.0: first release.
