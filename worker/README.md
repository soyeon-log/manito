# manito-api (Cloudflare Worker)

- 주소: https://manito-api.lsy2x39va.workers.dev
- KV namespace `manito`, 바인딩 이름 `MANITO`
- 버전 2: 친구별 개인 초대 토큰, 주최자에게는 공개 열쇠만, 결과 확인은 비밀번호 확인값 + 5회 제한
- 배포: Cloudflare 대시보드 → Workers → manito-api → Edit code 에 worker.js 내용을 넣고 Deploy
