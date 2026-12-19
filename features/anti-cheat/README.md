# Anti-Cheat: 현재 구현과 DYOE 개발

이 폴더는 기존 부정행위 관련 도메인 코드를 모은 작업 시작점이다. 이번 리팩터링은 기존 동작을 보존한다. 코드가 존재한다는 사실과 운영 효과/실제 데이터 품질이 검증됐다는 사실은 다르다. 아래는 로컬 코드 조사 결과이며 운영 DB의 데이터 규모·정확도는 조사하지 않았다.

## 구현된 기능

| 영역 | 현재 동작 / 위치 |
|---|---|
| Arena 계정·경기 위험도 | 30일 조회 → 상대별 특징 → 기존 가산 규칙 → 0~100점 / LOW·MEDIUM·HIGH·CRITICAL. 40점부터 검토, 75점부터 CRITICAL. `features/`, `rules/arenaRiskRules.js`, `scoring/`, `application/arenaRiskService.js` |
| 연결 신호 | 기기 토큰·브라우저 환경·IP·네트워크 대역의 HMAC, TTL, heartbeat 쓰기 제한. `signals/arenaLinkSignals.js` |
| 결제수단 신호 | 신뢰 제공자용 기록 함수와 계산 규칙은 있음. 저장소 내 실제 제공자 호출 연결은 확인되지 않음. 결제수단 신호가 운영 수집된다고 가정하면 안 됨 |
| 동일 신원 | 기존 이름·생년월일·학교 해시와 중복 계정 관리자 알림. `signals/identityRiskService.js` |
| 증거 제출 | 원본/추가 풀이 이미지 형식·서명·해시, 소유권·마감·트랜잭션·멱등성·파일 저장. `verification/` |
| 풀이판 | 웹·iPad 저장 풀이판 제출, 증거 열람·정산 연결. 저장은 이해도나 풀이 논리의 자동 검증이 아님 |
| 증거 규칙 | 5분 미만 풀이, 60초 이하 정답 3개 이상, 5KB 미만 파일, focus loss 5회 이상, page exit, 상대와 같은 파일 해시. `rules/arenaEvidenceRules.js` |
| 운영 검토 | 위험 사례 및 held 경기 검토·추가 자료 요청·감사로그·알림·기존 제한 해제. 일반전 기록 풀의 승인/거절도 포함하며 사용자 제재/이메일은 기존처럼 적용하지 않음. `review/` |
| iPad 검토 메타데이터 | 인증된 증거 소유권, review ID 멱등성, 모델명/버전·normal/suspicious/inconclusive 메타데이터 저장. 서버 ML 실행이나 정산 판정으로 쓰지 않음 |
| 보관 | 기존 90일 원본 보관/삭제, 과거 기록이 참조하는 자료 보호. `data/`, 증거 서비스의 기존 스케줄러 |
| Weekly Mock | 텔레메트리 정규화·저장, 기존 규칙, 자료 요청·업로드·관리자 판정·재채점 연결. `weeklyMock.js`, `verification/weeklyMockIntegrityService.js`, `review/weeklyMockReviewService.js` |

Arena 계정 위험 규칙은 반복 상대(3회/5회), 공통 결제수단·기기·브라우저·네트워크·신원, 반복 미응답·무득점 패배·동일 오답·빠른 제출, 하루 경기량(12회/20회)을 기존 점수로 합산한다. IP 하나로 자동 부정 판정하지 않는다. 자동 위험도 평가와 수동 판정은 분리돼 있지만 기존 검토 상태·접근/매칭 제한 효과는 그대로 유지한다.

Weekly Mock 규칙은 창 이탈 3회 이상(2점), 마지막 1분 답안 변경 8회 이상(2점), 10문항 이상 답했으나 변경 이벤트가 답한 수/3의 올림보다 적음(1점), 28·30번 정답과 45분 미만(2점), 85점 이상과 35분 미만(2점), 과거 제출 최대 5회 중 2회 이상이 있을 때 평균 대비 30점 이상 상승(2점)이다. 합계 4점 이상이면서 신호 2개 이상일 때 기존 자동 소명을 요청한다. 테스트/CUSTOM 또는 분석 대상이 아닌 응시는 기존처럼 제외한다.

**모드 차이를 보존한다.** Arena 계정 자동 위험도와 활동 기록은 경쟁전 중심이다. 일반전의 과거 기록 등록에는 기존 증거 이상 검사가 있으며 의심 기록을 풀에서 격리한다. 이를 계정 자동 제재로 바꾸면 안 된다. 친선·게스트 경기에는 기존 자동 탐지/경쟁전 부작용을 추가하지 않는다. 비동기 경기의 과거 기록 소유자를 현재 응시자로 취급하지 않는다.

## 진입점과 작업 방법

```js
const { calculateArenaIntegrityRisk } = require("../features/anti-cheat/arenaRisk");
const { submitArenaMatchEvidence } = require("../features/anti-cheat/arenaEvidence");
const { reviewHeldArenaV2Match } = require("../features/anti-cheat/arenaReview");
```

실제 호출 파일에서의 상대 위치에 맞춘다. 다른 진입점은 `clientReview`, `normalRecordReview`, `identity`, `solutionBoards`, `webSolutionBoards`, `evidenceRead`, `evidenceRetention`, `evidenceSettlement`, `weeklyMock`이다. `weeklyMock`은 기존 모의고사 운영 모듈이 주입하는 재채점 명령·헬퍼를 받는 factory다. 이전 `services/*` 경로도 같은 객체로 재수출한다.

1. 관측값 변경은 `features/`, 판단 조건은 `rules/`, 점수 조합은 `scoring/`에서 시작한다. 저장소·이메일·HTTP를 순수 규칙에 import하지 않는다.
2. 입력 조회는 `data/`, 제출은 `verification/`, 수동 판정은 `review/`에서 확인한다. 기존 큰 트랜잭션 일부는 이 유스케이스에 남아 있다.
3. `npm run refactor:verify`를 실행하고 관련 HTTP/메모리 DB 감사를 실행한다. 회귀 fixture를 새 구현 결과로 자동 덮어써서 통과시키지 않는다.
4. API·DB·탐지 정책을 바꾸는 후속 작업은 이 구조 변경과 별도 설계·검증한다.

기존 통합 검증은 공용 `scripts/`, `audit/` 실행기를 유지하며 해당 테스트의 import·소스 검사 경로를 새 모듈로 갱신했다.

### 이 폴더 밖의 어댑터

- `services/arenaMatchAttemptService.js`, `arenaQuestionCompletionService.js`: 응시·문항 시간·활동 기록·답안/풀이 잠금.
- `services/arenaAsyncNormalService.js`, `arenaAsyncCompetitiveService.js`: 과거 기록 선택·격리/검토·경기 정산 연결.
- `controllers/goatArenaController.js`, `matthsController.js`, `ipadGoatArena*`, `ipadAdminArena*`, `ipadWeeklyMockController.js`, `ipadAdminWeeklyMockController.js`: 웹·네이티브 요청과 권한.
- `routes/goat-arena-routes.js`, `matths-routes.js`, `api-routes.js`: 기존 웹 및 `/api/v1` URL·등록 순서.
- `public/js/goat-arena-match.js`, `private-mock-exam.js`: 활동 수집. `goat-arena-web-board.js`, `arena-solution-evidence.js`: 풀이판/증거 UI. 관련 `views/*integrity*`, `*supplemental*`, `admin-arena-matches.ejs`, 모의고사 화면은 그대로 유지.
- `middleware/arenaEvidenceUpload.js`, `archiveUpload.js`, `uploadContentValidation.js`, `services/fileStorageService.js`: 공용 업로드·파일 보안. 일반/게스트 증거 제출에도 쓰이므로 통째로 이동하지 않음.
- `models/goatArenaModel.js`: Arena 접근 상태·응시·이벤트·증거·위험 프로필/사례·연결 신호·풀이판. `models/matthsModel.js`: Weekly Mock 응시/이벤트/사례 및 사용자/알림/로그. 계정 삭제 시 신호/증거 정리는 기존 `accountDeletionService.js` 유지.
- `.env.example`의 `ARENA_INTEGRITY_SECRET`, 기존 `SECRET`, `IDENTITY_MATCH_SECRET`과 스케줄러 임대는 그대로 사용. 별도 ML 설정은 아직 없음.

대표 계약은 `/goat-arena/matches/:matchId/evidence`, `/goat-arena/matches/:matchId/supplemental-evidence`, `/integrity/cases/:caseId/evidence` 및 `/api/v1/weekly-mock-exams/integrity-cases/:caseId/evidence`, `/api/v1/goat-arena/matches/:matchId/evidence/client-review`, 기존 웹/iPad 관리자 검토 URL이다. 인증·업로드 필드·에러 코드·응답·정산 순서를 유지한다.

## 아직 없는 것

학습된 Logistic Regression, 버전이 있는 학습/추론 파이프라인, 검증된 부정행위 라벨 데이터셋, 확률 보정된 Integrity Score, IRT/개인별 행동 모델, 풀이 이해도 AI, 적응형 검증, 외부 기관용 Integrity API/SDK는 이 변경에서 구현하지 않았다. 기존 가산 점수는 부정행위 확률이 아니다. 클라이언트의 `modelVersion` 문자열 저장도 서버 ML 모델 구현을 뜻하지 않는다.

## DYOE: 이벤트·데이터 검증부터

### 1. 재현 가능한 입력 계약

기존 Arena `ArenaMatchAttemptEvent`의 `ACTIVITY_RECORDED`와 `signals.type`, 답안/문항 완료 이벤트, 서버 시간, 풀이 시간, 증거 해시·revision을 조사한다. Weekly Mock `PrivateMockExamEvent`의 `VISIBILITY_HIDDEN`, `WINDOW_BLUR`, `ANSWER_CHANGED`, `serverAt/clientAt`와 제출 request ID/index를 조사한다. 이벤트 수집 여부·누락률·중복률은 운영 데이터에서 따로 측정해야 한다.

제안할 차기 데이터 계약에는 event ID, schema version, source(web/iPad), subject/session/attempt/question ID, client/server timestamp, sequence, submission request ID, policy version, provenance가 필요하다. 필드나 테이블을 이번에 추가한 것은 아니다. 다음을 우선 검증한다.

- 식별자 조인·소유권·문항 매핑, 서버/클라이언트 시계 차이·순서·오프라인/백그라운드 누락.
- 재시도 중복·멱등성, 원본과 정규화 이벤트 수 차이, 세션 중단·미응답·부분 제출, 결측값과 실제 0의 구분.
- 경쟁/일반/친선·게스트·과거 기록 소유자·CUSTOM·분석 제외 응시의 구분, 정산/재채점 이후 수정 이력.
- 특정 시점까지 관측된 정보만 쓰는 특징 스냅샷, 문항/문제팩·특징 버전·원본 hash·집계 기준시점.
- 동의·목적·최소 수집·접근권한·보관/삭제와 학습용 반출 범위. 기존 연결 해시는 비식별이 완전히 보장된 데이터로 간주하지 않는다.

### 2. 라벨 검증

기존 규칙 검토 상태나 `CONFIRMED_CHEATING`을 자동으로 정답 라벨로 복사하지 않는다. 운영자 판정은 후보 근거이며 데이터 출처·판정 정책·증거·검토자·판정 시각·이의제기/뒤집힘 이력을 함께 확인한다. `normal/suspicious/inconclusive` 클라이언트 메타데이터는 정답 라벨이 아니다.

동의 기반 통제 실험으로 정상 풀이, AI/타인 도움 등 실험 조건을 기록한다. 고숙련 정상 응시자·학습으로 급성장한 응시자·공용 기기/네트워크 이용자도 포함한다. 독립 검토 및 불일치 조정, unknown/inconclusive 분리, 라벨 품질 표본 재검수와 데이터 버전이 필요하다. 학생·시간 단위 학습/검증 분리, 동일 문항·재응시·같은 가구의 누출도 확인한다.

### 3. Logistic Regression baseline: 향후 shadow mode

1. 검증된 입력 스냅샷으로 오프라인 특징 추출기를 만들고 결측 처리·스케일링·특징 순서를 학습 데이터에서 고정한다.
2. 기존 규칙 점수를 비교 기준으로 삼고 학습/평가 분리 후 logistic baseline을 학습한다. Precision/Recall, FPR과 신뢰구간, PR-AUC, 확률 보정(Brier/calibration), 소그룹·문항 난이도별 오탐을 검증한다. 정확도만으로 배포하지 않는다.
3. 제안할 향후 모델 어댑터는 `{featureVersion, modelVersion, trainedThrough, features}`를 받아 `{probability, featureVersion, modelVersion, reasons, missingFeatures}`를 반환한다. 실제 `models/` 코드·모델 파일·엔드포인트는 아직 없다.
4. 별도 명시적 설정으로 켜는 shadow 실행을 나중에 구현한다. 비동기로 예측을 기록하고 모델/특징 버전, 입력 시점, 비교 규칙 결과, 지연·오류를 함께 남긴다. 실패/타임아웃 시 기존 흐름을 계속한다.
5. Shadow 예측은 기존 점수·검토 상태·MMR·접근 제한·사용자 UI에 쓰지 않는다. 일정 표본과 기간의 품질·드리프트·데이터 누락·검토 업무량을 확인한 뒤 별도 결정으로 운영 사용 여부를 검토한다. 비활성화/롤백과 기록 삭제 절차를 먼저 마련한다.

진행 순서는 **이벤트 신뢰성 → 라벨 품질 → 오프라인 baseline → shadow 평가 → 별도 운영 통합**이다. 이 문서의 향후 항목은 연구·개발 계획이며 구현 완료 기능이 아니다.
