#!/bin/bash
# 배포 스크립트 — EC2에서 실행
# 사용: cd /home/ubuntu/autocoin && ./deploy/deploy.sh
set -e

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

echo "=== AutoCoin 배포 시작 ==="

# 동시에 두 번 배포하거나, 배포 중에 주간 정리(docker-cleanup.sh)가 도는 것을 막음
exec 9<"$REPO_DIR/deploy"
if ! flock -n 9; then
  echo "오류: 다른 배포 또는 디스크 정리가 실행 중입니다. 끝난 뒤 다시 실행하세요."
  exit 1
fi
export AUTOCOIN_DEPLOYING=1

# 루트 볼륨이 작아(6.7GB) 이미지 저장 도중 디스크가 꽉 차서 실패하는 경우가 잦았음 —
# 빌드 전에 정리하고, 그래도 모자라면 빌드를 시작하지 않는다 (꽉 차면 DB도 기록을 못 함).
# 근본 해결책은 EBS 볼륨 자체를 늘리는 것.
MIN_FREE_MB=1100   # 2026-12-28 실측: 백엔드 이미지를 만들 때 최대 약 1GB 사용 (1.3GB → 339MB)
avail_mb() { df --output=avail -m / | tail -1 | tr -d ' '; }

# 어느 단계에서 실패하든 빌드 찌꺼기를 치우고 지금 상태를 알려줌
RESTARTING=0
on_exit() {
  local code=$?
  [ "$code" -eq 0 ] && return
  echo ""
  echo "❌ 배포 실패 (코드 $code) — 빌드 찌꺼기 정리 중..."
  docker builder prune -a -f > /dev/null 2>&1 || true
  docker image prune -f > /dev/null 2>&1 || true
  echo "   디스크 여유: $(avail_mb)MB"
  if [ "$RESTARTING" -eq 0 ]; then
    echo "   새 버전은 반영되지 않았고, 기존 서버는 그대로 실행 중입니다."
  else
    echo "   재시작 단계에서 실패했습니다. 서버 상태를 꼭 확인하세요: docker compose -f docker-compose.prod.yml ps"
  fi
}
trap on_exit EXIT

# 0. 빌드 전 정리 — 이전 배포에서 남은 이미지·캐시를 치우고 여유 공간 확인
echo "[0/4] 빌드 전 디스크 정리..."
./deploy/docker-cleanup.sh
FREE=$(avail_mb)
if [ "$FREE" -lt "$MIN_FREE_MB" ]; then
  echo "오류: 디스크 여유가 ${FREE}MB뿐입니다 (필요: ${MIN_FREE_MB}MB). 빌드를 시작하지 않습니다."
  echo "  큰 폴더 확인: sudo du -xh --max-depth=2 / | sort -rh | head -20"
  echo "  근본 해결: AWS 콘솔에서 EBS 볼륨 늘리기 (deploy/OPERATIONS.md 8번)"
  exit 1
fi

# 1. 최신 코드 pull
echo "[1/4] 코드 업데이트..."
git pull origin main

# 2. Docker 이미지 빌드 (백엔드 빌드가 만든 dangling 이미지를 프론트엔드 빌드 전에 한 번 더 정리 —
# ENOSPC로 실패하던 지점이 정확히 여기였음)
echo "[2/4] Docker 이미지 빌드..."
docker build -t autocoin-backend:latest ./backend
# 빌드 캐시만 정리 — 방금 만든 이미지는 아직 안 띄워서, 안 쓰는 이미지까지 정리하면 지워질 수 있음
echo "   백엔드 빌드 후 중간 정리..."
docker builder prune -a -f > /dev/null
echo "   디스크 여유: $(avail_mb)MB"
docker build -t autocoin-frontend:latest ./frontend

# 3. .env 파일 존재 확인
if [ ! -f "./backend/.env" ]; then
  echo "오류: backend/.env 파일이 없습니다."
  echo "  cp backend/.env.example backend/.env 후 값을 채워주세요."
  exit 1
fi

# 4. 컨테이너 재시작
echo "[3/4] 컨테이너 재시작..."
RESTARTING=1
docker compose -f docker-compose.prod.yml down
docker compose -f docker-compose.prod.yml up -d

# 5. 헬스 체크
echo "[4/4] 헬스 체크 (10초 대기)..."
sleep 10
if curl -sf http://localhost:3001/api/health > /dev/null; then
  echo "✅ 배포 완료 — 백엔드 정상 응답"
else
  echo "⚠️  백엔드 응답 없음 — 로그 확인: docker compose -f docker-compose.prod.yml logs backend"
  exit 1
fi

# 6. 배포 후 정리 — 새 컨테이너가 이미 새 이미지로 떠있으니 방금 밀려난 옛 이미지는 안전하게 정리
echo "[+] 배포 후 디스크 정리..."
./deploy/docker-cleanup.sh

echo ""
echo "=== 배포 완료 ==="
echo "접속 주소: http://$(curl -sf http://169.254.169.254/latest/meta-data/public-ipv4 2>/dev/null || echo 'EC2-PUBLIC-IP')"
