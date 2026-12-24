# Test report — 2026-09-05 첫 릴리즈

## Automatically verified

- `npm test` — 46/46 passing. 다루는 내용:
  - `normalizeTask`가 `type`을 `"task"`로 기본값 처리하고, `source`에
    `"clip"`/`"tide"` 등 값을 정확히 구분.
  - 자연어 날짜/시간 파싱: 한국어(오늘/내일/모레, 요일, 다음주 X요일,
    N월 N일, 오전/오후 H시)와 영어(today/tomorrow/next X, am/pm) 모두 인식,
    반복 표현은 그대로 남겨둠, 알 수 없는 입력은 원문 그대로 유지.
  - Today 3-tier 정렬(Event → Task → Note), Someday order-sort/filter,
    `switchTaskKind`를 통한 종류 바꾸기, `splitNoteLines`/
    `tasksFromNoteLines`로 Note를 여러 Task로 분리할 때 순서 연속성.
  - Journal 연동: `taskToJournalRecord`가 카운트/부제목 텍스트를 설정에 맞게
    포함하고, 행의 type(task/note/event)을 함께 전달하는지.
  - Sync: 기본 비활성 상태(다른 앱들과 동일), `isReady`가 enabled+token+
    context를 모두 요구, tombstone 병합 규칙(로컬 삭제가 오래된 원격본을
    이기지만 더 최신 수정이 tombstone을 무효화, 여러 기기의 tombstone은
    가장 최근 `deletedAt`만 유지, 삭제 후 재생성 시 tombstone 해제), 모든
    에러 타입에 대해 `describeError`가 사람이 읽을 수 있는 문장을 만드는지.
- `npm run test:syntax` — `src/*.js`, `sw.js` 전부 `node --check` 통과.
- `sw.js`의 `VERSION`과 `src/version.js`의 `APP_BUILD`를
  `2026.09.05-firstrelease`로 함께 맞춤.
- 콘솔 오류: 이번 세션도 헤드리스 환경이라 실제 브라우저에서 직접 확인하지
  못했다. 대신 (a) 전체 파일 `node --check` 문법 검사, (b) 테스트가 검증한
  `state.tasks` 모양을 기준으로 주요 코드 경로를 손으로 추적, (c) 배포 후
  GitHub Actions `Test`/`Test and deploy GitHub Pages` 성공 확인으로 대체.

## 첫 릴리즈 초기화(fresh-start) 동작

- 이번 릴리즈부터 이 앱은 "첫 릴리즈"로 취급되어, 이전 개발 단계에서 쌓인
  로컬 데이터(과거 테스트용 Task/Note/Event 등)를 초기화하는 fresh-start
  리셋이 포함되어 있다.
- 리셋은 앱의 IndexedDB 저장소만 대상으로 하며, 다른 앱(shared/v1 등)이나
  기기의 다른 데이터에는 영향을 주지 않는다.
- 리셋 이후에는 정상적인 첫 사용 상태로 시작하며, Today/Someday/Done이 모두
  빈 상태에서 사용자가 새로 입력을 시작한다.

## Pending — 사용자 확인 필요

다음은 자동화로 확인할 수 없어 실제 기기에서 직접 확인이 필요합니다.

- **fresh-start 리셋 확인**: 실제로 앱을 열었을 때 이전 데이터가 전부
  사라지고 빈 상태로 시작하는지, 리셋이 반복 실행(재방문마다 또 초기화)되지
  않는지 확인.
- **동기화(Sync) 다중 기기 왕복**: 실제 Sync 토큰을 발급해 두 대 이상의
  기기에서 켠 뒤, 한 기기에서 추가/수정/삭제/이동한 내용이 다른 기기에도
  정확히 반영되는지, 오프라인 후 재연결 시 tombstone 병합이 실제로도
  예상대로 동작하는지 확인.
- **iPhone/iPad 실기기 확인**: 세로/가로 모드에서 Today/Someday/Done 레이아웃이
  깨지지 않는지, 글꼴 크기 6단계 전부에서 정상 표시되는지, 한글 IME로 조합
  중 Enter를 눌러도 Add bar/Edit 시트에서 문장이 잘리지 않는지, ⋯ 메뉴 등
  터치 영역이 44×44pt 이상으로 누르기 편한지 확인.


## 2026-09-08 안정성 개선 검증

- 수정: 한글 조합 Enter·중복 제출 방지, 다음 입력 보존, 지난 완료 기록 보존, 검증 후 원자적 백업 복원.
- 로컬 회귀 검사 및 JavaScript 문법 검사: 통과.
- Chromium 1280×900 / 390×844: 주요 조작, 재시작 후 기존 데이터 보존, 화면·페이지 오류 검사 통과.
- Service Worker를 통한 오프라인 앱 재실행: 통과.
- 실제 iPhone/iPad Safari, iCloud 공유, 실제 비공개 GitHub 데이터 동기화: 실기기 확인 필요.


## 2026-09-08 추가 안정성 검토 (review2)

- 변경: 쓰기 요청 성공이 아닌 트랜잭션 커밋 완료 후에만 저장 성공과 Journal/Sync hook 전달. 중단 시 실패 처리. DB 열기 실패 및 연결 종료 후 재연결.
- 검증: 전체 기존 테스트 및 추가 회귀 테스트, JavaScript 구문 검사. 격리된 Chromium에서 데스크톱 1280×900/모바일 390×844 저장·새로고침·실패 복구 검증. Browser plugin not available; bundled Playwright 사용.
- 주입 검증: 실제 IndexedDB 요청 성공 직후 abort 시 데이터/알림 미반영.
- 한계: 실제 iPhone Safari/Home Screen 및 개인 계정의 실서버 동기화는 직접 시험하지 않음.


## Timeline 출시 검증 — 2026-09-08

빌드: `2026.09.08-timeline1`. Browser plugin not available; bundled Playwright Chromium, macOS, 별도 브라우저 프로필과 로컬 HTTP 서버. 기존 사용자 데이터·비공개 저장소를 테스트에 사용하지 않았습니다.

- Node 자동 테스트 63개 통과, 전체 JS 문법 검사 통과.
- 실제 IndexedDB: 시작만 저장→종료 추가/제거, 동일 ID, 오래된 탭 수정 거부, 요청 성공 이후 transaction abort까지 실패로 처리, v1→v2 DB 이전과 기존 할 일 보존.
- 백업: v1 Replace에서 Timeline 유지, v2 복원 및 삭제 복구, 이력 저장 실패를 주입한 뒤 Retry 복구.
- 두 격리 기기와 가상 GitHub API: 종료 수정 수렴·동시 변경 보존·충돌 해결 유지·SHA 충돌 재시도·업로드 중 편집 보존·깨진 원격 파일 덮어쓰기 방지.
- UI: `8:10am`, `8:10 pm`, 빈 제목, 종료 편집, Markdown 미리보기 요청 형식 확인.
- 390×844 / 844×390 / 820×1180 / 1180×820 및 글자 크기 6·8·10·12·14·17 조합에서 페이지 가로 넘침 없음. 모바일 시간축·내보내기와 태블릿/가로 목록 스크린샷 확인.
- Service Worker 활성화 후 오프라인 재실행·저장·재실행 통과. 검사 흐름의 페이지 오류 없음.

재현: `npm test`, `npm run test:syntax`. 브라우저 회귀는 Published를 포트 8837로 정적 제공하고 `PLAYWRIGHT_PATH`에 Playwright 패키지 경로를 지정한 뒤 `node tests/timeline-browser.cjs`, `node tests/timeline-offline.cjs`를 실행합니다. `TODAY_TEST_URL`로 테스트 서버 주소를 지정할 수 있습니다. 브라우저 스크립트는 테스트 데이터만 사용하는 환경에서 실행합니다.

미검증: 실제 iPhone/iPad Safari·홈 화면 설치 업데이트·사용자 비공개 GitHub 토큰으로의 실계정 동기화. WebKit 바이너리는 이 환경에 설치되어 있지 않습니다. 실제 공개 배포 결과는 작업 공간의 Plan/today_timeline-plan/Release_Report.md에 기록합니다.

## 2026-09-08 일관성·사용성 재검토

빌드 `2026.09.08-consistency1`.

- 시작 시각의 실제 instant 순서로 Timeline과 Markdown을 정렬해 DST 반복 시각이 시계 표시 순서 때문에 뒤바뀌지 않는다. 해당 날짜 Markdown에는 양쪽 UTC 오프셋을 표시한다.
- 상세 편집의 AM/PM 선택이 입력 문자열의 기존 접미사를 명시적으로 바꾸며, 빈 제목·종료 추가/삭제·삭제 중 중복 제출 방지 흐름을 다시 확인했다.
- Node 테스트 65개와 JavaScript 문법 검사 통과. 격리 Chromium에서 동기화·백업·복원·충돌·반응형 회귀, AM/PM 변경, 6단계 글자 크기와 가로 넘침, Service Worker 오프라인 재실행을 확인했다. 페이지 오류는 없었다.
- Browser plugin not available; bundled Playwright Chromium을 사용했다. 실제 iPhone/iPad Safari 및 실계정 동기화는 미검증이다.

## 2026-09-08 검토 반영 (reviewfix)

빌드 `2026.09.08-reviewfix1`. 다중 에이전트 코드 검토에서 확인된 항목을 수정했다.

- **정렬**: `2026.09.08-consistency1`에서 절대 instant 우선으로 바꿨던 Timeline·Markdown 정렬을 계획 §8 순서(표시 시계 시각 → 절대 instant → createdAt → id)로 되돌렸다. 일반적인 하루는 결과가 같고, DST 반복 시각·이동 중 시간대 혼재 날짜에서만 표시 순서가 바뀐다(양쪽 UTC 오프셋은 계속 표시).
- **AM/PM**: 입력 문자열의 접미사와 AM/PM 선택창이 서로 다르면 조용히 한쪽을 고르지 않고 오류를 표시한다. 선택창은 접미사가 없을 때만 채운다.
- **빠른 입력**: 미래 날짜에는 과거 문구 대신 "미래" 문구를 표시하고 Start를 숨긴다. 날짜 입력에 `max`(오늘)를 둔다. DST 반복 시각은 막다른 오류 대신 상세 입력의 오프셋 선택으로 안내한다.
- **포커스**: 편집·삭제·삭제 취소 후 조작한 행(또는 입력창)으로 키보드/VoiceOver 포커스를 되돌린다(§U03).
- **스크롤**: Tasks↔Timeline 탭 왕복과 Timetable/List 전환에서 스크롤 위치를 유지하고, 최초 진입·명시적 날짜 이동에서만 현재 시각으로 스크롤한다.
- **내보내기 미리보기**: 진행 중 항목 수와 종료 미포함 설명을 §9대로 표시하고, 배경 변경 시 재계산한다. 복사·새로고침 오류는 별도 줄에 표시한다.
- **복원 회복**: localStorage 쓰기 실패가 Export/Import를 영구히 막지 않도록 tombstone·ledger 갱신을 감싸고 pending 표식은 항상 정리한다. "Retry restore" 버튼은 실제 pending 상태에서만 노출한다. Reset이 pending으로 끝나도 시트를 닫고 화면을 갱신한다. DB 업그레이드 차단 시에는 잘못된 "task-history recovery" 토스트를 띄우지 않는다.
- **Journal**: 백업 복원으로 할 일이 어떤 날짜에도 투영되지 않게 바뀌면 예전 날짜의 Journal 기록에 삭제 표식을 남긴다(일반 편집 경로와 동일).
- Node 테스트 65개와 JavaScript 문법 검사 통과. 격리 Chromium(America/Chicago)에서 위 흐름과 2026-11-01 DST 반복 시각, Asia/Seoul·Asia/Kolkata 시간대 변환을 확인했다. 페이지 오류 없음. 실제 iPhone/iPad Safari와 실계정 비공개 Sync는 미검증.

## 2026-09-08 컨트롤 크기 정리 (reviewfix2)

빌드 `2026.09.08-reviewfix2`. "글씨에 비해 버튼이 크고 자리 낭비가 많다"는 피드백에 따라, `consistency1`에서 대부분의 작은 컨트롤을 실제 44px 상자로 키웠던 것을 되돌렸다. 기본 앱의 방식(작은 시각 상자 + 투명 `::after` 44px 탭 영역)으로 통일했다.

- Tasks/Timeline 탭 34px, Timetable/List 칩 34px, 툴바 화살표 40px, 날짜 입력 36px.
- 액션·다이얼로그·현재활동·충돌 버튼은 44px 강제 제거 → `.btn`(시각 32px + `::after` 44px 탭).
- "Add end time"는 전폭 막대 대신 자동 폭 소형 pill.
- 기록 카드 패딩·목록 간격 축소, 다이얼로그 입력 40px. 입력·선택창은 16px 유지.
- `elementFromPoint`로 탭·칩·Save/Start·행 편집의 44px 탭 영역 확인. 6단계 글자 크기(6·8·17px)×List/Timetable/다이얼로그에서 가로 넘침 없음. 자동 테스트 65개 통과. 공개 배포본 CSS 해시 로컬 일치, Timeline 생성/편집/내보내기/삭제 콘솔 오류 0.

## 2026-09-10 미래 시각 허용 · Today 구분선 제거 (freeform-time)

빌드 `2026.09.10-freeform-time`. 사용 중 확인된 두 가지를 수정했다.

- **Timeline 미래 시각**: `reviseEntry`의 "That time is in the future. Check the date and AM/PM." 검증을 제거했다. 이제 활동의 시작·종료 시각을 현재 시각보다 앞이든 뒤든 자유롭게 입력하고 나중에 수정할 수 있다. 빠른 입력의 미래 날짜 안내 문구도 "다른 날짜에는 시각을 함께 적어주세요"로 통일하고 `future` 특수 처리를 없앴다. Timeline 날짜 선택 입력의 `max`(오늘) 제한도 없애 미래 날짜를 직접 고를 수 있게 했다(이전 날짜/다음 날짜 화살표는 원래 제한이 없었다). `allowFuture` 인자는 호환을 위해 시그니처에만 남겨두었다(동작에는 영향 없음).
- **Today 3구간 구분선**: Today 목록은 Event → Task → Note 순서를 그대로 유지하되, 구간 사이의 `.tier-divider` 선(페이지 브레이크)을 그리지 않는다. CSS 규칙도 삭제했다.
- Node 테스트 65개와 문법 검사 통과(미래 시각 테스트는 "허용"으로 갱신). 브라우저에서 (1) Timeline 오늘 날짜에 23:59 미래 활동 저장, (2) 날짜 선택으로 미래 날짜(2026-12-25)로 이동해 09:30 활동 저장, (3) 그 활동을 상세 편집으로 23:45로 수정 저장이 모두 "in the future" 오류 없이 되는 것과, Today 목록에서 Event 다음에 Note가 구분선 없이 이어지는 것을 확인했다. 콘솔 오류 0. 실제 iPhone/iPad Safari는 미검증.

## 2026-09-12 Mark as Cancel · 자정 처리 재정의 · Soon 배지 위치 (markcancel1)

빌드 `2026.09.12-markcancel1`. Today/Daybook의 자정 처리와 완료/취소 표시 방식을 사용자가 정리한 표(task/event/note × done/undone/canceled × 다음 날 노출 여부 × Daybook 기록 여부)에 맞춰 다시 정의했다.

- **새 상태 `canceled`**: Task/Event에 "Mark as Cancel" 메뉴가 생겼다(Today 컨텍스트에서만, Someday에는 없음). 취소하면 그날 Today에서 즉시 빠지고(다음 날로 이어지지 않음), Daybook에는 취소됨으로 남는다(Task는 `[-] ~~제목~~`, Event는 `~~제목~~`로 취소가 아닌 열린 이벤트와 구분). 앱 안에는 별도 "Canceled" 보관함이 없다 — 취소한 항목은 Daybook 기록에서만 다시 볼 수 있다(Delete와 차이점: Delete는 그날 기록 자체가 사라지고, Cancel은 "취소됨"으로 남는다).
- **Event/Note는 더 이상 자정에 다음 날로 넘어가지 않는다**: 지금까지는 Task처럼 미완료 상태로 매일 굴러갔지만(daybook에 매일 "취소" 기록이 중복으로 쌓이는 부작용도 있었다), 이제는 그날 하루로 끝난다 — 완료·취소·미표시 여부와 관계없이 자정이 지나면 Today에서 조용히 빠지고, 그 항목이 열려 있던 마지막 날의 Daybook 기록에 마지막 상태 그대로 한 번만 남는다. Event에는 체크박스가 없으므로 `⋯` → **Mark as Done**을 새로 추가했다(Note의 기존 "Archive to Done"도 같은 이름으로 통일).
- **일반 Task**(soon 아님)의 자정 처리는 기존 그대로다: 미완료면 다음 날로 이어지고, Daybook에는 그날 취소된 것으로 기록된다.
- **Soon Task**는 다음 날로 이어지는 것은 그대로지만, 아직 처리되지 않은 채로 굴러가는 하루하루에 대해서는 Daybook에 기록을 남기지 않도록 바꿨다(완료되거나 취소된 날에만 기록). 예전에는 매일 "열린 상태"로 기록이 남았다.
- **Soon 배지 위치**: 지금까지 항목 상자 아래, 제목 다음 줄에 표시되던 "Soon" 배지를 제목 앞으로 옮겨 같은 줄에 표시한다(제목이 길어 줄바꿈될 때만 배지 다음 줄로 넘어간다). `float`를 이용해 배지 주위로 제목이 자연스럽게 흐르도록 했다.
- Delete는 기존과 동일하게 Today/Someday/Done, Task/Event/Note 모든 조합에서 이미 항상 노출되어 있었다(이번에 새로 추가한 것은 없음).
- Today 자동 테스트 65→68개, Daybook 자동 테스트 65→66개 모두 통과. 브라우저(Chromium)로 (1) 긴 제목의 Task를 Today로 옮기고 Mark as Soon을 눌러 배지가 제목과 한 줄에 붙어 나오는 것, (2) Event를 추가한 뒤 `⋯` 메뉴에 Mark as Done/Mark as Cancel이 모두 보이는 것, (3) Mark as Cancel을 누르면 토스트와 함께 즉시 Today에서 빠지는 것을 확인했다. 콘솔 오류 0(페이지 자체 오류는 없음 — 로컬 정적 서버 환경에서 나타나는 무관한 스크립트 fetch 경고 1건은 기존에도 있던 것으로 이번 변경과 무관). 실제 iPhone/iPad Safari와 daybook 쪽 실기기 다중 기기 동기화(자정 경계에서 Event/Note가 실제로 소멸하고 Daybook에 정확히 한 번만 기록되는지)는 Pending — 직접 확인 필요.

### 재검토(markcancel2) — Someday에 "Mark as Done"이 새어 나오던 것 수정

사용자 재요청으로 표를 다시 대조하는 과정에서, `openRowMenu`의 "Mark as Done"(옛 "Archive to Done") 조건이 `context !== "done" && kind === "note"`로, `context === "today"` 분기 밖에 독립적으로 있던 기존 코드를 그대로 두고 있었던 것을 발견했다 — 즉 Someday의 Note에도 "Mark as Done"이 노출되고 있었다("someday 항목엔 mark as cancel/done-archive/soon이 불필요하다"는 이번 요청과 정면으로 어긋남). Event의 새 "Mark as Done"은 애초에 `context === "today"` 분기 안에 올바르게 넣었으므로 문제 없었다.

- `today/src/app.js` — Note/Event의 "Mark as Done"을 하나의 조건(`kind === "event" || kind === "note"`)으로 합쳐 `context === "today"` 분기 안으로 옮기고, 분기 밖의 독립 조건은 제거했다.
- `today/src/journal-record.js`, `today/src/journal.js` — `finalStatus` 화이트리스트에 `"canceled"`를 추가했다(사소한 메타데이터 정확성 문제 — 취소된 Task/Event의 활동 기록에서 `finalStatus`가 "today"로 잘못 표시되던 것을 고침. 렌더링에는 영향 없었다 — `todayDone()`이 `finalStatus`보다 먼저 boolean `done` 필드를 확인하기 때문).
- Node 테스트 68개 그대로 통과. 브라우저로 Someday에 Note를 만들어 `⋯` 메뉴를 열어 Mark as Done이 더 이상 없고 Edit/Send to Focus/Move up/Move down/Move to Today/Change type/Turn into tasks/Delete만 있는 것을 확인했다. 빌드 스탬프를 `2026.09.12-markcancel2`로 올렸다.


## 2026-11-12 폴더블(iPhone Duo)·Mac 최적화 검증

- 변경: 760px 이상에서 시트를 가운데 대화상자로, 900px 이상(펼침)에서 Today와 Someday/Done을 2열로 배치, 마우스 hover 표시(Mac, hover 전용 기능 없음), 더블탭 지연 제거, 당겨서 출렁임 제거. 폰 폭(<760px) 레이아웃은 그대로입니다. 빌드 `2026.11.12-foldable1`(sw.js·src/version.js 일치, 테스트로 고정).
- 자동 테스트 70건(layout 테스트 2건 추가)·문법 검사: 통과.
- Chromium 360×780(접힘) / 840×760 / 1000×700(펼침) / 1440×900(Mac): 가로 넘침 없음, 콘솔·페이지 오류 없음, 메인 화면·Settings 배치 확인.
- 실제 iPhone Duo 접기·펼치기 전환 실기기 테스트는 사용자가 quill에서만 했고, 이 앱은 **아직 실기기 확인 필요**입니다.

## 2026-11-12 폴더블 2차 조정 (실측 크기 반영)
- 실측: 접힘 세로 466x678, 펼침 세로 669x951(주 사용 상태), 펼침 가로 951x669. 1차의 760/900px 기준으로는 669px 폭이 어디에도 걸리지 않았습니다.
- 변경: 두 단계로 정리. 단계 A(태블릿 세로) `(min-width: 640px) and (min-height: 560px)` = 가운데 정렬 760px 폭, 시트를 가운데 대화상자로, Today+후보 | Someday+Done 2열(각 열 약 310px). 단계 B(넓은 화면) `min-width: 900px` = 앱 폭 1040px(기존 유지). 높이 조건 덕분에 접힘 가로 678x466은 폰 레이아웃 유지.
- 빌드 `2026.11.12-foldable2`(sw.js·src/version.js 일치, 테스트로 고정). 고정 바(헤더, 추가 바, 토스트, 타임라인 입력)는 모두 env(safe-area-inset-*)를 이미 반영.
- 확인: Playwright로 466x678, 678x466, 669x951, 951x669, 1440x900에서 메인/설정/타임라인/오늘 후보 화면 캡처, 가로 넘침 없음, 콘솔 오류 없음. `npm test`, `npm run test:syntax` 통과.
- 실기기 확인 필요: 실제 iPhone Duo Safari에서 펼침 세로 2열 모양, 큰 safe-area(상단 약 82px)에서의 헤더/입력 바 위치, 접기/펼치기 중 재배치.

## 2026-11-13 폴더블 3차 점검 (독립 리뷰)
- 수정: 단계 A(640x560 이상)에서 가운데 정렬된 시트/타임라인 대화상자가 큰 safe-area(상단 약 82px)에서 상단 가장자리가 상태 표시줄 영역(669x951에서 y=67, 951x669에서 y=47)에 걸리던 문제. 대화상자 최대 높이를 상·하 inset 중 큰 값의 2배를 뺀 값으로 제한(대칭)하고, 가운데 시트의 하단 safe-area 패딩을 제거. 수정 후 상단 y=94 이상, 하단은 inset 안쪽. 폰 폭(<640px 또는 높이 <560px) 레이아웃은 변경 없음(BASE와 기하값 동일 확인).
- 빌드 `2026.11.12-foldable3`. layout 테스트 1건 추가. 실기기(iPhone Duo Safari) 확인은 여전히 필요.

## 2026-11-17 Duo 전체 점검 (`2026.11.17-duocheck2`)

- 문제 1: Settings·메뉴 등 시트(`.overlay`)가 가로 안전영역을 반영하지 않아, 접힌 가로(678×466)에서 시트 안쪽 글자와 버튼이 좌우 안전영역 안으로 들어왔습니다.
- 문제 2: Settings의 스위치 4개(Sync this device 등)는 트랙을 버튼 자체에 그려 실제 터치 영역이 44×26px였습니다(House Style 5-1이 고치라고 한 패턴).
- 문제 3: manifest의 이름·설명("Today — 3 tasks", "Nothing carries over automatically")이 현재 동작(개수 제한 없음, 미완료 Today 항목은 다음 날로 이어짐)과 달랐습니다.
- 수정: `.overlay`에 좌우 안전영역 패딩을 추가했고(세로 화면은 0이라 변화 없음), 스위치는 버튼 박스를 44×44로 두고 보이는 트랙(44×26)은 `::before`, 손잡이는 `::after`로 그렸으며(모양은 그대로), manifest의 `name`/`description`을 현재 동작에 맞췄습니다. 빌드/캐시 이름 `2026.11.17-duocheck2`.
- 검증: `npm test` 73/73(회귀 테스트 2개 추가), `npm run test:syntax` 통과. 스위치 실제 터치 영역을 `elementFromPoint` 격자 탐색으로 재서 44×44임을 확인했습니다. Playwright(Chromium)로 접힘 세로 466×678·접힘 가로 678×466·펼침 세로 669×951·펼침 가로 951×669·Mac 1440×900에 안전영역(세로 위 82/아래 34px, 가로 좌우 59~82px 가정)을 넣고 각 화면의 주요 버튼(삭제·파일 선택 제외, 앱당 최대 14개)을 하나씩 눌러 가로 넘침·겹침·안전영역 침범·콘솔 오류를 측정했고, 글자 크기 6px·17px에서도 확인했습니다.
- 한계: 이 환경에는 iPhone Duo(WebKit) 실기기가 없어 Chromium으로만 확인했습니다. 가로 안전영역 값은 실측하지 않은 가정값입니다. 실기기에서 접기/펼치기와 가로 화면을 한 번씩 확인해 주세요.

## 2026-12-23 감사 결과 수정 (`2026.12.23-audit1`)

- 데이터 유실: Today의 Event를 내일로 고치면 자정에 지워지던 문제, Journal이 꺼져 있을 때 자정 뒤 Event/Note가 사라지던 문제(이제 Someday로 이동), 백업 Merge로 되살린 항목이 삭제 기록 때문에 다시 지워지던 문제, 동기화 중 삭제가 기록되지 않던 문제를 고쳤습니다.
- 중복: Focus 세션이 Timeline에 두 번 들어가던 문제(링크+자동 가져오기, 두 기기 동시 가져오기, 1,000건 초과)를 고쳤습니다. **이미 만들어진 중복은 자동으로 지우지 않습니다.**
- 날짜·입력: 자연어 날짜(한글 단어 경계, 지난 날짜의 다음 해 처리), 예정일이 있는 항목의 시각 수정, `?add=`의 `&`·`#`·`+`·긴 글 처리, 저장 실패 시 주소 유지를 고쳤습니다.
- 화면: Move up/down이 같은 순서값에서 멈추던 문제, 취소 Undo, 시트의 초점 이동과 Escape, 펼친 화면에서 Done이 긴 Today 아래로 밀리던 배치를 고쳤습니다.
- Service Worker: 앱 파일이 빠지면 설치를 실패시키고, 오류 응답·다른 페이지·`?add=` 주소를 저장하지 않으며, 긴 주소와 오프라인 `?add=`도 설치된 화면으로 엽니다. 동기화 모듈은 `shared/v2`를 씁니다.
- 검증: `npm test` 90/90, `npm run test:syntax` 통과. Chromium(Playwright)으로 감사 재현 스크립트를 다시 돌려 각 항목이 고쳐진 것을 확인했고, 466×678·678×466·669×951·951×669·1440×900에서 가로 넘침과 콘솔 오류가 없었습니다. 이전 빌드에서 만든 할 일·Timeline 기록이 같은 주소에서 새 빌드로 바뀐 뒤 그대로 남는 것도 확인했습니다. 동기화는 GitHub API를 흉내 낸 로컬 대역으로만 시험했습니다.
- `tests/timeline-offline.cjs`는 통과했습니다. `tests/timeline-browser.cjs`는 `restore did not flag pending legacy history`에서 멈추는데, 수정 전 빌드에서도 똑같이 멈추므로 이번 변경과 무관합니다(`npm test`에는 들어 있지 않음, 고치지 않음).
- **Pending(실제 iPhone 확인 필요)**: 홈 화면 앱의 새 버전 반영, 단축어에서 `?add=`로 한글·`&`·`+`가 든 글 보내기, 자정을 넘긴 뒤 Event/Note 이동, 실제 저장소와의 두 기기 동기화.

## 2026-12-23 재검증 수정 (`2026.12.23-audit2`)

- 문제: 저장 공간(localStorage)이 가득 차면 삭제 기록을 남기지 못한 채 항목만 지워져, 다음 동기화에서 되살아났습니다.
- 수정: 삭제 기록을 먼저 저장하고, 저장하지 못하면 항목을 지우지 않고 `Couldn't delete this item. Free some storage and try again.` 안내를 띄웁니다.
- 검증: `npm test` 91/91(회귀 테스트 1개 추가), `npm run test:syntax` 통과. Chromium에서 저장 공간을 실제로 채워 수정 전 재현과 수정 후 동작을 확인했습니다. 동기화는 GitHub API를 흉내 낸 로컬 대역으로만 시험했습니다.
