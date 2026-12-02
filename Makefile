# Day-to-day operations. `make` alone lists the targets.
# Secrets: commands that need one go through infra/secrets-run.sh, which reads
# them from Infisical when it is set up and is a plain pass-through otherwise
# (then each service's .env is used). See docs/OPERATIONS.md.
SECRETS := ./infra/secrets-run.sh
.PHONY: help up down status logs refresh load-feed build-graph api-deploy psql tunnel-up tunnel-down

help:
	@echo "make up            start Postgres, OTP and the API"
	@echo "make down          stop them"
	@echo "make status        what is running"
	@echo "make logs          follow all logs"
	@echo "make refresh       load the latest feed, then rebuild the routing graph"
	@echo "make load-feed     only load the feed into Postgres"
	@echo "make build-graph   only rebuild the routing graph"
	@echo "make api-deploy    rebuild and restart the API"
	@echo "make psql          SQL shell"
	@echo "make tunnel-up     start the Cloudflare tunnel (public API)"
	@echo "make tunnel-down   stop it"

up:
	$(SECRETS) docker compose up -d

down:
	docker compose down

status:
	@docker ps --filter "name=nativ-" --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"

logs:
	docker compose logs -f --tail 50

refresh: load-feed build-graph

load-feed:
	./infra/postgres/load-feed.sh

build-graph:
	./infra/otp2/build-graph.sh

api-deploy:
	$(SECRETS) docker compose up -d --build api
	bash infra/api/warmup.sh

psql:
	docker exec -it nativ-pg psql -U nativ -d nativ

tunnel-up:
	$(SECRETS) docker compose -f infra/cloudflared/compose.yml up -d

tunnel-down:
	docker compose -f infra/cloudflared/compose.yml down
