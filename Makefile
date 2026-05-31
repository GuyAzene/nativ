.PHONY: status logs up down restart api-deploy db-refresh tlv-refresh motis-refresh siri-up siri-down siri-logs shell-pg shell-api help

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

api-deploy:
	$(SECRETS) docker compose -f infra/api/docker-compose.yml up -d --build

# Realtime SIRI->GTFS-RT bridge (optional; only where the MoT SIRI
# endpoint is reachable). Needs MOT_SIRI_BASE_URL / MOT_SIRI_KEY in the
# environment (via .env or a secret manager).
siri-up:
	$(SECRETS) docker compose -f infra/siri/docker-compose.yml up -d --build

siri-down:
	docker compose -f infra/siri/docker-compose.yml down

siri-logs:
	docker logs -f --tail 50 nativ-siri-bridge

shell-pg:
	docker exec -it nativ-pg psql -U nativ -d nativ

shell-api:
	docker exec -it nativ-api sh
