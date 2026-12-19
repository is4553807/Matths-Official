# 기능 모듈 리팩터링

## 조사 기준과 변경 범위

2026-12-18 로컬 `main` 작업 트리와 기존 구현을 기준으로 조사했다. 상위 폴더와 저장소 내부에 적용할 `AGENTS.md`는 없었다. 시작 시 `.cloudtype/app.yaml`, `.github/runbooks/cloudtype-production-release.md`에 사용자 변경이 있었으며 이 작업은 해당 파일을 수정하지 않는다.

Node 24+ / Express 5 / CommonJS / EJS / Mongoose 단일 앱이다. 시작점은 `server.js`; 기존 코드는 역할별 `routes`, `controllers`, `services`, `models`와 브라우저 `public/js`, `views`에 분산돼 있었다. 테스트는 `scripts/verify*.js`, `audit/verify*.js` 및 격리 MongoDB 실행기로 구성돼 있다. 별도 프런트엔드 배포 앱이나 컴파일 단계는 없다.

15개 기존 서비스의 구현을 기능 폴더로 옮기고 기존 경로에 호환 재수출을 남겼다. `adminArenaV2Service`의 일반전 기록 승인/거절 함수도 Anti-Cheat로 분리하고 기존 함수 export는 유지했다. Anti-Cheat는 순수 계산과 저장소·검토·증거 처리의 경계를 분리했다. Weekly Mock 운영과 인사이트를 같은 기능으로 묶고, Auth 등록 검증과 Exchange 계산도 같은 공개 진입점 규칙으로 이전했다. 전체 플랫폼을 한 번에 재설계하지 않았다.

## 현재 구조

```text
features/
├── anti-cheat/
│   ├── arenaRisk.js, arenaEvidence.js, arenaReview.js  # 공개 진입점
│   ├── clientReview.js, normalRecordReview.js, identity.js, weeklyMock.js
│   ├── solutionBoards.js, webSolutionBoards.js
│   ├── evidenceRead.js, evidenceRetention.js, evidenceSettlement.js
│   ├── application/       # 평가·프로필 갱신·기존 스케줄러
│   ├── features/          # Arena 상대별 통계 / Weekly Mock 이벤트 집계
│   ├── rules/             # 기존 위험 신호·증거 이상 조건
│   ├── scoring/           # 기존 점수와 위험 등급
│   ├── signals/           # HMAC 연결 신호 / 동일 신원 검토
│   ├── verification/      # 원본·추가 증거·풀이판 제출
│   ├── review/            # 계정·경기·Weekly Mock / 클라이언트 검토 메타데이터
│   ├── data/              # 기존 모델 어댑터·조회·보관·열람
│   ├── config/            # 기존 정책 버전·기준값
│   └── tests/             # 원본 결과 고정값 / 의존성 경계 / 호환성
├── weekly-mock/{exams.js,insights.js,application/}
├── auth/{registration.js,domain/}
└── exchange/{fees.js,optimizer.js,domain/}
services/                  # 미이전 서비스·공유 인프라·15개 호환 진입점
models/                    # 기존 스키마와 모델 등록의 유일한 소유자
routes/, controllers/      # 기존 웹·iPad API 전송 계층
public/js/, views/         # 기존 UI와 자산 URL
```

## 의존성 및 인터페이스

```text
기존 URL → 라우터/컨트롤러 → 기능 공개 진입점 → 유스케이스
                                              ├→ 특징 추출 → 규칙 → 점수
                                              ├→ 검토 / 증거 검증
                                              └→ data 어댑터 → 기존 Mongoose 모델
공유 파일 저장소·알림·인증·스케줄러 임대 ← 필요 시 기존 서비스 사용
```

공개 진입점은 좁은 CommonJS 재수출이다. 이름·인자·반환값·에러 코드와 모듈 객체 동일성을 유지한다. 기존 서비스 경로도 같은 객체를 반환하므로 외부 스크립트가 깨지지 않는다. 내부 구현 파일을 직접 가져오는 신규 운영 호출은 경계 테스트가 막는다.

Weekly Mock는 `anti-cheat/weeklyMock.js`의 `createWeeklyMockIntegrityService`에 기존 텍스트/에러 헬퍼와 `regradePrivateMockExam` 명령을 전달한다. Anti-Cheat가 Weekly Mock 내부를 다시 import하는 순환 의존성을 만들지 않는다. 재채점 및 기존 집계 호출 순서도 유지한다.

`data/arenaModels.js`, `data/platformModels.js`는 기존 모델 객체를 그대로 연결한다. 스키마·컬렉션·인덱스·DB 필드를 새로 만들지 않았다. Arena 위험 입력 조회와 증거 신호 조회는 전용 저장소 어댑터에 분리했다. 큰 기존 제출/검토 트랜잭션은 유스케이스 안에 남아 있다. 이번 작업을 완전한 저장소 추상화로 해석하면 안 된다.

## 호환 범위와 그대로 남긴 경계

- 웹과 `/api/v1`의 URL, 라우트 순서, 인증/업로드 미들웨어, 응답 형식은 유지한다. `server.js`의 스케줄러 import만 공개 진입점으로 바꿨다.
- 모델 스키마, EJS, 브라우저 코드, CSS, 자산 URL, 환경변수, 의존성 버전, 배포 설정을 변경하지 않았다.
- `arenaMatchAttemptService`, `arenaQuestionCompletionService`는 응시 상태·시간·멱등성의 소유자다. `arenaAsyncNormalService`, `arenaAsyncCompetitiveService`, 정산·매칭은 Arena 경계에 남아 Anti-Cheat를 호출한다.
- `fileStorageService`, 업로드 보안, 알림·이메일, 스케줄러 임대, 계정 삭제·보관 해제는 공유 인프라/다른 유스케이스로 유지했다. 학원 PDF 포렌식·워터마크는 문서 유출 추적 기능이며 시험 부정행위 판정과 합치지 않았다.
- Admin/학생 웹·iPad 컨트롤러는 기능 모듈을 사용한다. 브라우저 활동 수집·풀이판과 화면은 원래 위치에 남겨 UI 계약을 보존했다.

## 검증 방법

```sh
npm run refactor:verify
npm run launch:verify
npm run scheduler-coverage:verify
npm run storage-policy:verify
node audit/runMemoryMongoSuite.js <audit/검증파일.js ...>
```

실제 스크립트 이름은 `package.json`을 기준으로 확인한다. 저장소에 일반 `lint`, `typecheck`, `build`, `test` 스크립트는 없다. JavaScript 구문 검사와 기존 기능/HTTP/DB 검증, 새 `architecture:verify`, `anti-cheat:test`를 사용한다. DB 검증은 격리 메모리 replica set을 사용하고 운영 DB·이메일·클라우드 파일을 건드리지 않는다.

338개 정책 사례(Arena 145, Weekly Mock 193)는 리팩터링 전 Git 원본에서 만든 전체 출력 해시와 비교한다. 사유 순서·기준값·점수·날짜까지 고정한다. 증거 시간·크기·활동·중복 기준도 별도 확인한다. 호환 진입점의 동일 객체 반환, 순수 계산의 저장소 독립성, 기능 간 공개 경계도 검사한다. 테스트 fixture의 `baseline`은 기준 커밋이다. 정책을 의도적으로 바꿀 때만 결과와 설명을 함께 갱신한다.

실행 결과와 기존 실패의 재현 여부는 [검증 기록](refactor-validation.md)에 남긴다.

## 남은 구조 작업

미이전 기능은 기존 구조에서 계속 작동한다. 차기 변경 시 기능별로 테스트를 확보한 뒤 공개 진입점과 실제 구현을 함께 옮긴다. 호환 파일은 외부 사용 여부를 확인한 후 별도 변경에서 제거한다. 큰 Weekly Mock 운영 서비스의 추가 분해, 검토/제출 트랜잭션 저장소 어댑터 정교화는 별도 작업이다. 새 탐지 규칙·스키마·ML 추론은 이 리팩터링 범위에 없다.
