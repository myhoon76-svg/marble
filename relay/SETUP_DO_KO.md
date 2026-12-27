# 부루마블 온라인 v3.0 — 실시간(Durable Object + WebSocket) 중계 서버 켜기

> **결론부터**: 이 문서의 「방법 A (브라우저만, 약 2분 · 명령어 없음)」를 따라 하면
> 기존 중계 서버 주소 `https://marble-relay.myhoon76.workers.dev` 그대로,
> **Durable Object(무료 SQLite) + WebSocket 실시간(0.1초급)** 으로 업그레이드됩니다.
> 클라이언트(부루마블 온라인 v3.0)는 이미 배포되어 있어서, 서버만 켜지면 자동으로
> `● 실시간` 모드로 바뀌어요. (서버를 아직 안 켰어도 앱은 자동으로 KV 폴링 모드로 동작합니다.)

---

## 먼저 알아 둘 사실 (2026년 Cloudflare 기준 확인 내용)

- Durable Object(SQLite)는 **Workers 무료 플랜에 포함**되어 있어요 (2025-04-07부터 무료).
  무료 한도: DO 요청 100,000회/일 · SQLite 행 읽기 5,000,000회/일 · 행 쓰기 100,000회/일 · 저장 5GB.
- **Cloudflare 대시보드의 「Edit code」에 코드를 붙여넣는 것만으로는 Durable Object 를 새로 만들 수 없어요.**
  (`Settings → Bindings → Add → Durable Object` 는 이미 만들어진 namespace 를 고르는 곳이고,
  새 namespace 생성은 wrangler 기반 배포에서만 가능 — Cloudflare 커뮤니티/문서 2026년 1월 기준)
- 그래서 `wrangler.toml` 설정 파일이 들어 있는 폴더를 **Workers Builds(브라우저에서 Git 저장소 연결)** 로
  배포하거나, PC 터미널에서 `npx wrangler deploy` 로 배포해야 해요.
  → 아래 **방법 A** 는 브라우저 클릭만으로 끝나요(권장). 방법 B 는 PC 터미널이 편할 때 쓰는 대안이에요.
- `worker-do.js` 자체는 두 모드 겸용이에요. `ROOM_DO` 바인딩이 없으면 예전 KV(`ROOMS`) 폴링 모드로
  그대로 동작하니, 대시보드에 붙여넣어도 절대 깨지지 않습니다.

---

## 방법 A (권장 · 브라우저만, 약 2분) — Workers Builds 로 기존 Worker 연결

이 저장소(`myhoon76-svg/marble`)의 **`relay/` 폴더**에 배포용 파일 3개가 들어 있어요:
`worker-do.js`, `wrangler.toml` (`name = "marble-relay"`, `ROOM_DO` 바인딩, `new_sqlite_classes = ["RoomDO"]`), `SETUP_DO_KO.md`.

1. PC 브라우저에서 <https://dash.cloudflare.com> 로그인
   → 왼쪽 메뉴 **Workers & Pages** → **`marble-relay`** 클릭
2. Worker 안에서 **Settings → Builds → Connect** 클릭
3. Git 제공자로 **GitHub** 선택 → 권한 승인(계정 `myhoon76-svg` 가 `marble` 저장소에 접근 허용)
   → 저장소 목록에서 **`marble`** 선택
4. 빌드 설정을 아래처럼 맞추고 **Save and Deploy**:
   - **Git branch**: `main`
   - **Root directory**: `relay`  ← 꼭 입력! (이 폴더 안에 `wrangler.toml` 이 있습니다)
   - **Build command**: 비워 둠
   - **Deploy command**: `npx wrangler deploy` (기본값 그대로)
5. 이제 첫 빌드가 필요해요.
   - 연결 직후 자동으로 빌드가 시작되면 → Builds/Deployments 탭에서 초록색(성공)을 확인하세요.
   - 빌드가 시작되지 않으면 → 이 저장소 `main` 브랜치에 커밋이 하나 새로 생겨야 자동 빌드가 돼요.
     **피클에게 「연결했어」라고 한 마디만 보내면**, 피클이 곧바로 커밋을 하나 올려 빌드를 시작해 드려요.
   - (또는 Deployments 탭에 있는 **Create deployment / Retry build** 버튼을 눌러도 돼요.)
6. 성공 확인 — 브라우저 주소창에 아래를 열어 보세요:
   <https://marble-relay.myhoon76.workers.dev/health>
   ```json
   {"ok":true,"service":"marble-relay","hasKv":false,"hasDo":true,"ws":true,"version":"3.0"}
   ```
   - `hasDo: true`, `ws: true`, `version: "3.0"` 이 나오면 끝! 🎉
   - 참고: wrangler 배포로 바뀌면 예전 KV 바인딩(`ROOMS`)은 Worker 설정에서 빠질 수 있어요
     (`hasKv: false`). 정상이고, 이제는 KV 를 전혀 쓰지 않습니다.
7. 부루마블 온라인 화면에서 확인:
   - 두 폰 모두 `https://myhoon76-svg.github.io/marble/` **새로고침**(또는 탭 닫고 다시 열기)
   - 온라인 대전 → 「중계 서버 URL 설정」 → **연결 확인** → “중계 서버 정상 — 실시간(Durable Object·WebSocket) 연결됨”
   - 방을 만들면 상단 배지가 **`● 실시간`**(초록 점) 으로 표시됩니다.

### 빌드가 실패하면
- 빌드 로그에서 `Could not find a wrangler.toml` 같은 문구 → **Root directory** 가 `relay` 인지 다시 확인.
- `Worker name mismatch` → Worker 이름이 `marble-relay` 인지, `wrangler.toml` 의 `name = "marble-relay"` 와 같은지 확인.
- `not authorized` / 권한 오류 → GitHub 권한 승인에서 `marble` 저장소 접근을 허용했는지 확인.
- `migrations` 관련 경고만 있고 성공하면 그대로 두면 됩니다. (최신 wrangler 에서는 `[[migrations]]`
  대신 `[exports.RoomDO]` 선언을 권장하지만, 기존 `migrations` 방식도 계속 지원됩니다.)

---

## 방법 B (대안 · PC 터미널) — `npx wrangler deploy`

PC 에 Node.js(18 이상)가 있다면:

1. 이 저장소를 한 폴더에 내려받고 `relay/` 폴더로 이동합니다. (또는 `worker-do.js`, `wrangler.toml` 두 파일을 한 폴더에 복사)
2. 터미널에서:
   ```bash
   npx wrangler@latest deploy
   ```
3. 처음 한 번은 브라우저 창이 열리며 Cloudflare 로그인(허용)을 묻습니다 → 로그인하면 자동으로
   `marble-relay` Worker 에 `RoomDO`(SQLite Durable Object)가 생성·배포됩니다.
4. <https://marble-relay.myhoon76.workers.dev/health> 에서 `"hasDo":true,"ws":true,"version":"3.0"` 확인.

---

## 대시보드 「Edit code」에 붙여넣기만 했을 때 (참고)

- `worker-do.js` 를 대시보드 편집기에 붙여넣고 Deploy 해도 **오류 없이** 동작은 합니다.
- 다만 `ROOM_DO` 바인딩이 없으므로 `/health` 가 `hasDo:false` → 앱은 **KV 폴링 폴백(● 연결됨)** 으로만 돌아요.
- 즉 “붙여넣기 = 최소한 예전 수준 유지”, “방법 A/B 배포 = 실시간 업그레이드” 라고 보시면 됩니다.

---

## 동작 요약 (v3.0 서버)

| 경로 | 설명 |
|---|---|
| `GET /health` | `{ok, service, hasKv, hasDo, ws, version:"3.0"}` |
| `POST /rooms` | 방 생성 (방 코드마다 DO 1개) |
| `GET /rooms/:code?token=…` | 방 스냅샷 조회 (REST 폴백/복구용) |
| `GET /rooms/:code/ws?token=…` | **WebSocket 실시간 채널** (연결 즉시 스냅샷 push, 이후 모든 변경 push) |
| `POST /rooms/:code/join·lobby·start·state·action·rematch·leave` | 기존과 동일 (변경 직후 방 안 전체에 즉시 broadcast) |

- 방장 소켓에만 `actions`(게스트 동작 큐)가 담기고, 게스트/방장 어느 소켓에도 토큰은 담기지 않습니다.
- `{type:"ping"}` → `{type:"pong"}`, `{type:"sync"}` → 즉시 최신 스냅샷 재전송(앱 전환에서 돌아올 때 사용).
- 방은 마지막 쓰기로부터 **4시간** 뒤 알람(alarm)으로 자동 정리, 닫힌 방은 15분 보관.
- 무료 한도 예: DO 요청 100,000회/일 — 실시간 WebSocket 은 연결 당 요청 1~2회 + ping(15초)이라 폴링보다 훨씬 적게 씁니다.

<!-- 배포 트리거 메모: Cloudflare Workers Builds v3.0 첫 배포 (2026-12-27 18:55 KST) -->
