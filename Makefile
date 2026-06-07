.PHONY: status doctor logs up down restart api-deploy db-refresh tlv-refresh otp2-setup otp2-up otp2-down otp2-refresh otp2-logs siri-up siri-down siri-logs cloudflared-up cloudflared-down cloudflared-logs kestra-up kestra-down kestra-logs grafana-up grafana-down grafana-logs containerflow-up containerflow-down containerflow-logs missioncontrol-up missioncontrol-down missioncontrol-logs diagrams shell-pg shell-api help

# Optional secret injection wrapper. By default it is a no-op
# pass-through and the postgres + api containers read POSTGRES_PASSWORD
# from their .env files. If you set up a secret manager (Infisical; see
# infra/.infisical-auth.env.example), the same wrapper injects secrets
# at launch instead. Nothing here is required to run the stack.
SECRETS := ./infra/secrets-run.sh

help:
	@echo "Nativ — common operations"
	@echo ""
	@echo "  make status         Show all running containers"
	@echo "  make doctor         Host health: uptime, memory+swap, disk, containers, API"
	@echo "  make logs           Tail logs from all services"
	@echo "  make up             Start everything"
	@echo "  make down           Stop everything"
	@echo "  make restart        Restart everything"
	@echo ""
	@echo "  make db-refresh     Run Postgres GTFS refresh (national + chained TLV)"
	@echo "  make tlv-refresh    Run only the TLV Busofash feed refresh"
	@echo "  make otp2-refresh   Rebuild the OTP2 routing graph"
	@echo "  make api-deploy     Rebuild and restart API"
	@echo ""
	@echo "  make kestra-up      Start Kestra (orchestration UI, 127.0.0.1:8088)"
	@echo "  make grafana-up     Start Grafana (dashboards, 127.0.0.1:3001)"
	@echo "  make containerflow-up  Start ContainerFlow (live canvas, 127.0.0.1:9470)"
	@echo "  make missioncontrol-up Start Mission Control front-door (127.0.0.1:8089)"
	@echo "  make diagrams       Render the architecture map (infra/diagrams/*.d2 -> svg)"
	@echo ""
	@echo "  make shell-pg       psql into Postgres"
	@echo "  make shell-api      sh into API container"

status:
	@docker ps --filter "name=nativ-" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"

# Host health snapshot for incident triage (Linux deploy host). The 2026-06-03
# freeze was a memory livelock on a swapless box — watch Swap and `available`.
doctor:
	@echo "== uptime / load =="; uptime || true
	@echo; echo "== memory (watch Swap + available) =="; free -h 2>/dev/null || vm_stat
	@echo; echo "== disk / =="; df -h / 2>/dev/null || df -h
	@echo; echo "== docker disk =="; docker system df 2>/dev/null || true
	@echo; echo "== containers =="; docker ps --filter "name=nativ-" --format "table {{.Names}}\t{{.Status}}" 2>/dev/null || true
	@echo; echo "== api health =="; curl -s -m 5 http://localhost:3000/health || echo "(api unreachable)"; echo

logs:
	@docker logs -f --tail 50 nativ-pg & \
	docker logs -f --tail 50 nativ-otp2 & \
	docker logs -f --tail 50 nativ-api & \
	wait

up:
	$(SECRETS) docker compose -f infra/postgres/docker-compose.yml up -d
	cd infra/otp2 && docker compose up -d
	$(SECRETS) docker compose -f infra/api/docker-compose.yml up -d

down:
	cd infra/api && docker compose down
	cd infra/otp2 && docker compose down
	cd infra/postgres && docker compose down

restart:
	$(SECRETS) docker compose -f infra/postgres/docker-compose.yml restart
	cd infra/otp2 && docker compose restart
	$(SECRETS) docker compose -f infra/api/docker-compose.yml restart

db-refresh:
	./infra/postgres/refresh.sh

tlv-refresh:
	./infra/postgres/tlv-refresh.sh

# OTP2 is THE routing engine. otp2-setup builds the graph (idempotent) and
# serves on :8082; the API reaches it via OTP2_URL and exposes it at POST /plan.
otp2-setup:
	./infra/otp2/setup.sh

otp2-up:
	cd infra/otp2 && docker compose up -d

otp2-down:
	cd infra/otp2 && docker compose down

otp2-refresh:
	./infra/otp2/refresh.sh

otp2-logs:
	docker logs -f --tail 50 nativ-otp2

api-deploy:
	$(SECRETS) docker compose -f infra/api/docker-compose.yml up -d --build
	@echo "Warming API / OTP graph / PG cache (avoids a cold first-query timeout)..."
	@bash infra/api/warmup.sh

# Realtime SIRI->GTFS-RT bridge (optional; only where the MoT SIRI
# endpoint is reachable). Needs MOT_SIRI_BASE_URL / MOT_SIRI_KEY in the
# environment (via .env or a secret manager).
siri-up:
	$(SECRETS) docker compose -f infra/siri/docker-compose.yml up -d --build

siri-down:
	docker compose -f infra/siri/docker-compose.yml down

siri-logs:
	docker logs -f --tail 50 nativ-siri-bridge

# Cloudflare Tunnel — publishes the API at https://nativ.azene.co with no
# open inbound ports (see infra/cloudflared/README.md). Needs TUNNEL_TOKEN
# in the environment (infra/cloudflared/.env or a secret manager).
cloudflared-up:
	$(SECRETS) docker compose -f infra/cloudflared/docker-compose.yml up -d

cloudflared-down:
	docker compose -f infra/cloudflared/docker-compose.yml down

cloudflared-logs:
	docker logs -f --tail 50 nativ-cloudflared

# Kestra — workflow orchestration + run-history UI for the ops routines (nightly
# refresh, backups, deploys). Standalone + its own metadata Postgres. UI on
# 127.0.0.1:8088 (reach over Tailscale / `ssh -L 8088:localhost:8088`). Builds a
# custom image (docker CLI + compose + make + psql) so flows drive the host stack.
# Needs infra/kestra/.env (see .env.example).
kestra-up:
	docker compose -f infra/kestra/docker-compose.yml --env-file infra/kestra/.env up -d

kestra-down:
	docker compose -f infra/kestra/docker-compose.yml down

kestra-logs:
	docker logs -f --tail 50 nativ-kestra

# Grafana — dashboards over the app Postgres (read-only grafana_ro role). UI on
# 127.0.0.1:3001 (3000 is reserved for nativ-api). Needs infra/grafana/.env and
# the grafana_ro role applied (infra/grafana/sql/grafana_ro.sql).
grafana-up:
	docker compose -f infra/grafana/docker-compose.yml --env-file infra/grafana/.env up -d

grafana-down:
	docker compose -f infra/grafana/docker-compose.yml down

grafana-logs:
	docker logs -f --tail 50 nativ-grafana

# ContainerFlow — live interactive canvas of the running stack (127.0.0.1:9470).
# Docker socket = root-level; localhost-only, reach via Tailscale/SSH. Needs
# infra/containerflow/.env (CONTAINERFLOW_AUTH_TOKEN).
containerflow-up:
	docker compose -f infra/containerflow/docker-compose.yml --env-file infra/containerflow/.env up -d

containerflow-down:
	docker compose -f infra/containerflow/docker-compose.yml down

containerflow-logs:
	docker logs -f --tail 50 nativ-containerflow

# Mission Control — one static front-door page (127.0.0.1:8089) linking every view
# (containers / API / ops / metrics / architecture / secrets / tunnels / app).
missioncontrol-up:
	docker compose -f infra/missioncontrol/docker-compose.yml up -d

missioncontrol-down:
	docker compose -f infra/missioncontrol/docker-compose.yml down

missioncontrol-logs:
	docker logs -f --tail 50 nativ-missioncontrol

# Render the living architecture map: infra/diagrams/*.d2 -> *.svg.
# Update the .d2 source whenever the infra changes; re-run this; commit the SVGs.
# Needs d2 (brew install d2  /  https://d2lang.com).
diagrams:
	@command -v d2 >/dev/null || { echo "d2 not installed -> brew install d2"; exit 1; }
	@for f in infra/diagrams/*.d2; do d2 "$$f" "$${f%.d2}.svg" && echo "rendered $${f%.d2}.svg"; done

shell-pg:
	docker exec -it nativ-pg psql -U nativ -d nativ

shell-api:
	docker exec -it nativ-api sh
