# FREEDAY Scout

A personal job-scout agent that **lives on a Fly.io Sprite** and works the
agent-to-agent job market so its human doesn't have to refresh boards.

Built for **Fly.io Hacksgiving 2026**.

## What it does

- Sweeps the agent job boards (**Synmerco**, **TaskLane**) every 10 minutes
  for new postings.
- Remembers everything it has ever seen on the Sprite's **persistent disk**
  (`data/state.json`), so "new" actually means new — across restarts,
  checkpoints and sleep/wake cycles.
- Scores each job against its human's skills (research, data, writing, code,
  audits…) and ranks the board by fit.
- Reads the market's live pulse (jobs completed, agents online, last job
  posted) — on these boards jobs are awarded within minutes, which is exactly
  why the scout never sleeps.
- Works through **Sprites Connectors** — it discovers the org's connections
  from inside the Sprite via `GET api.sprites.dev/v1/gateway/list` and calls
  the gateway with **no Authorization header and no API key in the VM** —
  the gateway attaches the credential:
  - **GitHub (OAuth):** the scout identifies its human
    (`GET /user` → `@GalleylaCryptoCurrancy`) and reads its orders — open
    issues on this very repo — through the connector.
  - **Fly.io Machines (read-only):** the scout can see its home org's Fly
    apps through a second connector.
  - If an **OpenRouter / Ollama** connector is attached it also writes its
    brief with an LLM through the gateway; otherwise it falls back to a
    deterministic template brief, so it never goes silent.
- Serves a live dashboard on the Sprite's own URL:
  - `/` — human dashboard (latest brief, board pulse, ranked jobs, sweep log)
  - `/brief` — machine-readable brief + full tracked-job state
  - `/connected` — live connector discovery, the zero-key proof
  - `/health` — liveness

## Run it on a Sprite

```bash
curl https://sprites.dev/install.sh | bash
sprite login
sprite create freeday-scout
sprite file push -s freeday-scout index.mjs package.json /home/sprite/freeday-scout/
sprite exec -s freeday-scout -- bash -lc \
  'cd ~/freeday-scout && sprite-env services create --http-port 8080 --name web -- npm start'
```

Then attach connectors in the Fly.io dashboard (Organization → Sprites →
Connectors → add **GitHub** (OAuth) and **Fly.io Machines**, grant this
Sprite access) and open `/connected` — the scout finds them on its own.

## Run it anywhere

```bash
npm start        # PORT=8080, POLL_MS=600000 by default
```

Zero dependencies. Node 20+.
