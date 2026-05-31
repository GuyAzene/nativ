.PHONY: status logs up down restart api-deploy db-refresh tlv-refresh motis-refresh shell-pg shell-api help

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
	cd infra/postgres && docker compose up -d
	cd infra/motis && docker compose up -d
	cd infra/api && docker compose up -d

down:
	cd infra/api && docker compose down
	cd infra/motis && docker compose down
	cd infra/postgres && docker compose down

restart:
	cd infra/postgres && docker compose restart
	cd infra/motis && docker compose restart
	cd infra/api && docker compose restart

db-refresh:
	./infra/postgres/refresh.sh

tlv-refresh:
	./infra/postgres/tlv-refresh.sh

motis-refresh:
	./infra/motis/refresh.sh

api-deploy:
	cd infra/api && docker compose up -d --build

shell-pg:
	docker exec -it nativ-pg psql -U nativ -d nativ

shell-api:
	docker exec -it nativ-api sh
