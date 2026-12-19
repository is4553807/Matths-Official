# 리팩터링 검증 기록

검증일: 2026-12-18. Node v24.13.0 / 격리 MongoDB 8.2.6 replica set. 기준 원본 커밋: `7e57750e9f407467359095353a92f332fd0c3b6a`. 사용자 작업 중이던 배포 파일 두 개는 시작 시 diff와 마지막 diff를 바이트 단위로 비교해 동일함을 확인했다.

## Lint / 코드 경계

일반 `lint` 스크립트나 ESLint 설정은 없다. `git diff --check` 통과. 변경/추가 JavaScript 153개 파일의 `node --check` 통과. 새 `npm run architecture:verify` 3개 테스트 통과: 순수 계산의 DB/앱 서비스 독립, 기존 15개 서비스의 동일 객체와 공개 export 목록, 런타임 호출자의 공개 기능 경계.

## Typecheck

TypeScript 프로젝트/설정과 `typecheck` 스크립트가 없어 실행 대상이 없다. 런타임/HTTP 계약 및 JavaScript 구문 검사로 검증했다. 정적 타입 검사를 통과한 것으로 해석하지 않는다.

## Tests

- 최종 `node scripts/verifyLaunchReadiness.js`(즉 `npm run launch:verify`의 실행 파일): **81개 체크 전부 통과**. 새 구조/정책 검사 2개 명령이 출시 검증 목록에 포함돼 있다.
- `npm run refactor:verify`: 통과. 구조 3개 + 정책 3개 Node 테스트, 기존 Arena 위험도/모드 정책 검증 포함.
- 정책 고정값: 원본 코드에서 산출한 **Arena 145개 + Weekly Mock 193개** 사례의 전체 결과와 일치. 증거의 시간·파일 크기·창 이탈·중복 해시 기준은 별도 경계 검사.
- 기존 단독 검증: Private Mock crash recovery / submission contract, iPad Weekly Mock evidence / Arena action / admin Arena / admin Weekly Mock HTTP, Exchange optimizer, scheduler coverage, storage policy, Arena rulebook / stored-board UI / audit fixes 통과. 경로 검사와 mock 대상, 재시작 시 모듈 캐시 초기화를 새 구조에 맞게 갱신했다.

격리 DB 감사는 아래 **14개 고유 대상**이 통과했다. 증거 입력 분리 후 비동기 경쟁전/증거 전달 대상도 재실행해 통과했다. 마지막 일반전 기록 검토 함수 이동 후 전용 admin policy HTTP, 운영 DB 감사, rulebook/product/view 검사와 구조/규칙 회귀 검사를 추가 실행해 통과했다.

```text
audit/verifyArenaAdminCurrentOperationsDb.js
audit/verifyArenaAsyncCompetitiveDb.js
audit/verifyArenaAsyncEvidenceDeliveryDb.js
audit/verifyArenaAsyncHistoricalSemanticsDb.js
audit/verifyIpadArenaClientReviewDb.js
audit/verifyArenaIntegrityClearWithoutLearningDaysDb.js
audit/verifyArenaAuditCommandsDb.js
audit/verifyArenaAuditReferenceDb.js
audit/verifyArenaGuestChallengeDb.js
audit/verifyWeeklyMockWindowDb.js
audit/verifyWeeklyMockMmrOptInDb.js
audit/verifyWeeklyMockInsightsNativeDb.js
audit/verifyNativeSocialRegistrationDb.js
audit/verifyExchangeWeightedSettlementDb.js
```

### 원본에서도 재현된 실패 2건

| 테스트 | 관측 결과 | 비교 |
|---|---|---|
| `audit/verifyArenaAuditStorageFailuresDb.js:63` | 이메일 재시도 횟수 기대 2, 실제 1 | 현재 코드와 별도 임시 디렉터리에 추출한 변경 전 HEAD 모두 동일 실패. 파일 삭제/보관 단계는 통과 후 이메일 부분에서 실패 |
| `audit/verifyArenaGuestSolutionBoardCas.js:206` | 경합 fixture의 `board`가 null인 상태에서 `revision`을 읽어 TypeError | 현재 코드와 변경 전 HEAD 모두 동일 실패 |

두 실패는 일반 출시 검증 81개 목록 밖의 추가 감사에서 발견됐다. 리팩터링에 섞어 관련 없는 기능/테스트 판정을 바꾸지 않았다. 별도 원인 조사와 수정이 남아 있다. 중간에 발견된 이전 소스 위치를 읽는 검사 실패는 새 위치로 갱신했고 최종 통과했다. 초기 격리 실행기의 APP_BASE_URL 설정 때문에 난 로그인 상대 URL 기대값 실패도 최종 일반 실행에서는 통과했다.

## Build

이 앱에는 앱 번들/컴파일용 `build` 스크립트가 없다. EJS와 CommonJS를 Node에서 직접 실행한다. `npm run ai-concept-catalog:build -- --check`는 기존 220개 개념 산출물과 원본 일치를 확인해 통과했다. 기존 Arena 공식 모의고사 카탈로그 검증도 출시 검사에서 통과했다.

`arena-official-mock-research:build`는 외부 사이트에서 자료를 수집하고 날짜가 포함된 카탈로그를 재생성하는 데이터 작업이다. 이번 변경과 무관한 데이터 갱신을 피하기 위해 실행하지 않았다. 이를 앱 빌드 통과로 대체 표기하지 않는다. 의존성/lockfile/배포 설정은 변경하지 않았다.

## 검증 한계와 후속 작업

운영 DB·운영 이메일·클라우드 자료의 변경이나 배포는 수행하지 않았다. 운영 데이터의 수집 규모·누락률·라벨 정확도·실제 탐지 성능은 검증하지 않았다. UI 자산/뷰/DB 스키마/환경변수 변경은 없으며 기존 렌더링·HTTP 검증을 사용했다. 실제 기기/브라우저 수동 E2E 전체를 새로 수행한 것은 아니다.

미이전 기능의 점진적 모듈화, 큰 Weekly Mock 운영 서비스와 기존 제출/검토 트랜잭션의 추가 분해, 기존 실패 2건의 수정이 남아 있다. 이벤트/라벨 검증과 Logistic Regression shadow mode는 [DYOE README](../../features/anti-cheat/README.md)의 향후 개발 계획이다.
