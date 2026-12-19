# Feature modules

이 저장소는 Node 24+, CommonJS, Express 5, EJS, Mongoose를 사용하는 단일 배포 앱이다. 기능별 모듈 이전은 점진적으로 진행한다. 현재 모든 서비스를 이전한 상태는 아니다.

| 모듈 | 현재 소유 범위 | 공개 진입점 |
|---|---|---|
| `anti-cheat` | Arena 위험도·증거·검토, 동일 신원 신호, Weekly Mock 검증 | 모듈 루트의 `arenaRisk.js`, `arenaEvidence.js` 등 |
| `weekly-mock` | 기존 모의고사 운영·응시·집계·인사이트 | `exams.js`, `insights.js` |
| `auth` | 기존 포털 등록 입력 검증 | `registration.js` |
| `exchange` | 기존 수수료 상수와 마켓메이커 최적화 계산 | `fees.js`, `optimizer.js` |

## 공통 규칙

- 폴더는 제품 기능을 나타내는 kebab-case, JavaScript 파일과 함수는 기존 camelCase를 따른다.
- 외부 호출자는 `require("../features/<feature>/<entry>")`처럼 루트의 명시적 공개 진입점만 사용한다. 전체 기능을 한꺼번에 로드하는 거대한 barrel은 만들지 않는다.
- 내부는 필요한 책임만 만든다: `domain/` 순수 값·도메인 계산, `features/` 관측값 추출, `rules/` 조건 판단, `scoring/` 점수 조합, `application/` 유스케이스·스케줄러, `verification/` 제출 처리, `review/` 검토, `data/` 저장소 어댑터, `config/` 정책 상수, `tests/` 회귀 검사. 작은 기능에는 `domain/`만 있어도 된다.
- 순수 도메인·특징 추출·규칙·점수 코드는 DB, HTTP, 파일 저장소, 이메일을 직접 참조하지 않는다. 계산에는 데이터 스냅샷을 전달한다.
- 다른 기능의 내부 경로를 참조하지 않는다. 역방향 호출이 필요한 경우 기존 함수를 주입한다. Weekly Mock의 재채점 명령이 그 예다.
- `models/`, `middleware/`, 공용 인프라 서비스, `routes/`, `controllers/`, `views/`, `public/`는 기존 소유권과 URL을 유지한다. 라우터·컨트롤러는 기능 모듈을 호출하는 전송 어댑터다.
- 이전한 `services/*.js`는 같은 객체를 반환하는 호환 재수출이다. 신규 호출자는 이 경로를 사용하지 않는다. 기능과 무관한 파일 이동이나 파일명 일괄 변경을 섞지 않는다.
- 예외적인 테스트의 구현 소스 검사·프로세스 재로드는 내부 경로를 사용할 수 있다. 운영 호출자는 공개 진입점을 사용한다.

다음 이전 대상은 기존 서비스의 응집도와 검증 범위로 결정한다. Auth의 인증 전체, Exchange의 거래/운영 전체, Arena의 문제은행·매칭·정산, 학원·결제·학습·커뮤니티는 여전히 기존 폴더에서 운영되며, 기능별로 하나씩 옮긴다. 세부 기록은 [아키텍처 문서](../docs/logic/architecture-refactor.md), DYOE 작업은 [Anti-Cheat README](anti-cheat/README.md)를 참고한다.
