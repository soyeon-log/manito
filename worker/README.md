# manito-api (Cloudflare Worker)

v2 페이지(`/v2/`)가 쓰는 서버 코드입니다.

- 배포 위치: Cloudflare Workers `manito-api` → https://manito-api.lsy2x39va.workers.dev
- 저장 공간: Workers KV `manito`, 바인딩 이름 `MANITO`
- 서버에는 잠긴 참가 코드와 잠긴 추첨 결과만 저장됩니다. 배정 내용은 서버도 알 수 없습니다.
- 데이터는 120일 뒤 자동 삭제됩니다.

코드를 바꾸면 Cloudflare 대시보드 → Workers & Pages → manito-api → Edit code 에 붙여넣고 Deploy 하세요.
