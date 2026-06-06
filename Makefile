.PHONY: status doctor logs up down restart api-deploy db-refresh tlv-refresh motis-refresh otp2-setup otp2-up otp2-down otp2-refresh otp2-logs siri-up siri-down siri-logs cloudflared-up cloudflared-down cloudflared-logs shell-pg shell-api help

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
	@echo "  make motis-refresh  Run MOTIS index refresh"
	@echo "  make api-deploy     Rebuild and restart API"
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
	docker logs -f --tail 50 nativ-motis & \
	docker logs -f --tail 50 nativ-api & \
	wait

up:
	$(SECRETS) docker compose -f infra/postgres/docker-compose.yml up -d
	cd infra/motis && docker compose up -d
	$(SECRETS) docker compose -f infra/api/docker-compose.yml up -d

down:
	cd infra/api && docker compose down
	cd infra/motis && docker compose down
	cd infra/postgres && docker compose down

restart:
	$(SECRETS) docker compose -f infra/postgres/docker-compose.yml restart
	cd infra/motis && docker compose restart
	$(SECRETS) docker compose -f infra/api/docker-compose.yml restart

db-refresh:
	./infra/postgres/refresh.sh

tlv-refresh:
	./infra/postgres/tlv-refresh.sh

motis-refresh:
	./infra/motis/refresh.sh

# OTP2 alternative routing engine (evaluated next to MOTIS). otp2-setup builds
# the graph (briefly stops MOTIS to free RAM) and serves on :8082; the API
# reaches it at http://otp2:8080 via /plan/otp2.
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
	@for i in $$(seq 1 40); do curl -fsS -m 3 http://127.0.0.1:3000/health >/dev/null 2>&1 && break; sleep 1; done
	@curl -fsS -m 60 -X POST http://127.0.0.1:3000/plan -H 'Content-Type: application/json' \
		-d '{"from":{"lat":32.088813,"lon":34.779313},"to":{"lat":32.819187,"lon":35.000312}}' >/dev/null 2>&1 || true
	@curl -fsS -m 60 -X POST http://127.0.0.1:3000/plan -H 'Content-Type: application/json' \
		-d '{"from":{"lat":32.0853,"lon":34.7818},"to":{"lat":32.1133,"lon":34.8044}}' >/dev/null 2>&1 || true
	@echo "API warm."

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

shell-pg:
	docker exec -it nativ-pg psql -U nativ -d nativ

shell-api:
	docker exec -it nativ-api sh
