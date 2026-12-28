#!/bin/bash
# 디스크 정리 — 매주 crontab으로 자동 실행 + deploy.sh가 빌드 전에 실행
# (볼륨은 절대 안 건드림 — mysql_data, DB 백업 등 데이터는 안전)
# 최초 1회 등록: sudo crontab -e 에 아래 한 줄 추가
#   0 3 * * 0 /home/ubuntu/autocoin/deploy/docker-cleanup.sh >> /home/ubuntu/autocoin/backend/data/backups/docker-cleanup.log 2>&1
#
# 정리 대상
#   1) Docker 빌드 캐시, 중지된 컨테이너, 안 쓰는 이미지
#   2) 배포가 중간에 실패해 남은 autocoin 이미지 — 컨테이너가 같은 이름(:latest)으로 떠 있으면
#      실제로는 안 쓰는데도 "docker system prune -a"가 지우지 않아 430MB씩 남아 있었음 (2026-12)
#   3) apt 패키지 캐시, 100MB를 넘는 오래된 시스템 로그 (root로 실행할 때만)
# 하나가 실패해도 나머지는 계속 정리하도록 set -e는 쓰지 않음

# 배포 중에는 실행하지 않음 — 방금 빌드했지만 아직 안 띄운 이미지를 지울 수 있음
# (deploy.sh가 직접 부를 때는 이미 잠금을 잡고 있으므로 건너뜀)
if [ -z "$AUTOCOIN_DEPLOYING" ]; then
  exec 9<"$(dirname "${BASH_SOURCE[0]}")"
  if ! flock -n 9; then
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] 배포 중이라 정리 건너뜀"
    exit 0
  fi
fi

avail_mb() { df --output=avail -m / | tail -1 | tr -d ' '; }

before=$(avail_mb)
echo "[$(date '+%Y-%m-%d %H:%M:%S')] 디스크 정리 시작 (여유 ${before}MB)"

docker builder prune -a -f > /dev/null || echo "  경고: 빌드 캐시 정리 실패"
docker system prune -a -f > /dev/null || echo "  경고: Docker 정리 실패"

# 컨테이너(중지된 것 포함)가 쓰는 이미지 ID에 없는 autocoin 이미지만 삭제.
# 목록을 못 읽으면 "아무도 안 씀"으로 오해하지 않도록 이 단계 전체를 건너뜀
if ids=$(docker ps -aq) && [ -n "$ids" ] && used=$(docker inspect --format '{{.Image}}' $ids) && [ -n "$used" ]; then
  for name in autocoin-backend:latest autocoin-frontend:latest; do
    id=$(docker image inspect --format '{{.Id}}' "$name" 2>/dev/null) || continue
    if ! grep -qxF "$id" <<< "$used"; then
      docker rmi "$name" > /dev/null && echo "  실행되지 않는 이미지 삭제: $name"
    fi
  done
fi

if [ "$(id -u)" -eq 0 ]; then
  apt-get clean || echo "  경고: apt 캐시 정리 실패"
  journalctl --vacuum-size=100M > /dev/null 2>&1 || echo "  경고: 시스템 로그 정리 실패"
fi

after=$(avail_mb)
echo "[$(date '+%Y-%m-%d %H:%M:%S')] 디스크 정리 완료 — ${before}MB → ${after}MB (전체 $(df -h --output=size / | tail -1 | tr -d ' '))"
exit 0
