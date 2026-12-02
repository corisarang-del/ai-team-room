#!/bin/sh
# ai-team-room — Cloudflare Pages 배포 (dist 방식)
#
# Cloudflare Pages 는 .assetsignore 를 적용하지 않아, 저장소 전체를 올리면
# README·schema.sql·wrangler.toml·examples 등이 그대로 공개됩니다.
# 그래서 공개해도 되는 3개 파일만 dist/ 로 복사해서 올립니다.
#
# 준비: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID 환경변수
# 사용: ./deploy.sh
set -e
cd "$(dirname "$0")"
rm -rf dist
mkdir -p dist
cp index.html _worker.js _headers dist/
npx wrangler pages deploy dist --project-name ai-team-room --branch main
