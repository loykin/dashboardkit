# LLM Agent Integration

이 문서는 dashboardkit을 LLM 에이전트에서 동적으로 사용하기 위해 필요한 개발 항목을 정리합니다.

## 배경

### 목표 흐름

```
사용자: "유저 지표 대시보드 만들어줘"
  ↓
Agent (DataGridAgentChat)
  → tool_call: generate_dashboard_config
  → tool_result: { panels: [...], variables: [...] }
  → artifact: { kind: 'dashboard', data: <dashboardkit JSON> }
  ↓
renderArtifact → <DashboardBodyTemplate config={event.data} />
```

LLM이 dashboardkit JSON 스키마에 맞는 config를 생성하면, 채팅 화면 안에서 바로 대시보드가 렌더링됩니다. 별도 페이지 이동 없이 agent가 대시보드를 동적으로 생성·수정할 수 있는 구조입니다.

### 현재 상태

- Zod 스키마 (`DashboardConfigSchema`, `PanelConfigSchema` 등) 존재
- `engine.load(DashboardInput)` — 파싱된 객체를 받아 로드
- `engine.updateDashboard(DashboardPatchInput)`, `engine.updatePanel()` 등 — 런타임 업데이트
- `DashboardGrid` — 패널 렌더링
- 패널 플러그인 시스템 존재 (소비자가 직접 등록 필요)

---

## 필요한 개발 항목

### 1. `loadFromJSON(jsonString)` 헬퍼 — 우선순위 높음

**문제**: 현재 `engine.load()`는 이미 파싱된 객체를 받습니다. LLM은 JSON 문자열을 반환하므로 파싱 → 검증 → 로드 → 에러 반환까지 한 번에 처리하는 entry point가 없습니다.

**필요한 인터페이스**:

```ts
type LoadFromJSONResult =
  | { ok: true }
  | { ok: false; errors: LLMFeedbackError[] }

interface LLMFeedbackError {
  path: string      // 예: "panels[0].gridPos.w"
  message: string   // 예: "must be between 1 and 24"
  received?: unknown
}

engine.loadFromJSON(jsonString: string): LoadFromJSONResult
```

**구현 범위**:
- JSON.parse 실패 처리 (SyntaxError → 구조화된 에러)
- Zod 검증 에러를 `LLMFeedbackError[]`로 변환
- 검증 통과 시 `engine.load()` 위임

---

### 2. 기본 패널 플러그인 번들 — 우선순위 높음

**문제**: 현재 패널 플러그인(stat, timeseries, bar chart, table 등)은 소비자가 직접 등록해야 합니다. LLM이 아무리 정확한 JSON을 생성해도 플러그인이 등록되어 있지 않으면 렌더링이 실패합니다.

**필요한 것**:

```ts
// 옵션 A: 기본 플러그인 자동 등록
import '@loykin/dashboardkit/panels/defaults'

// 옵션 B: createDashboardEngine에 포함
const engine = createDashboardEngine({
  plugins: defaultPanelPlugins,  // stat, timeseries, bar, table
  datasources: [...],
})
```

**포함되어야 할 기본 패널 타입**:
- `stat` — 단일 숫자 + 변화율
- `timeseries` — 시계열 라인 차트
- `barchart` — 막대 차트
- `table` — 데이터 테이블
- `text` — 마크다운 텍스트 패널

각 패널은 `@loykin/chartkit`의 컴포넌트를 기반으로 하면 됩니다.

---

### 3. JSON Schema export — 우선순위 중간

**문제**: LLM 프롬프트에 넣을 수 있는 JSON Schema가 없습니다. Zod 스키마는 있지만 LLM이 읽을 수 있는 표준 JSON Schema 형식이 아닙니다.

**필요한 것**:

```ts
import { getDashboardJSONSchema } from '@loykin/dashboardkit'

// LLM system prompt에 삽입
const schema = getDashboardJSONSchema()
// → standard JSON Schema object

// 또는 단순화된 버전 (LLM용)
const schemaForLLM = getDashboardJSONSchema({ simplified: true })
```

`zod-to-json-schema` 같은 변환 라이브러리를 쓰거나, 직접 작성한 문서형 스키마를 노출하면 됩니다.

**LLM 프롬프트 사용 예**:

```ts
const systemPrompt = `
Generate a dashboardkit config JSON that matches this schema:
${JSON.stringify(getDashboardJSONSchema({ simplified: true }), null, 2)}

Rules:
- gridPos: x/y are 0-based, w max is 24
- Panel types: stat, timeseries, barchart, table, text
- ...
`
```

---

### 4. 검증 에러 → LLM 피드백 루프 — 우선순위 중간

**문제**: LLM이 잘못된 JSON을 생성했을 때 에러를 다시 LLM에 전달해서 자동 수정하도록 해야 합니다.

**필요한 것**: 위 `loadFromJSON`의 에러 구조가 LLM이 이해할 수 있는 형태여야 합니다.

**사용 패턴**:

```ts
const result = engine.loadFromJSON(llmOutput)
if (!result.ok) {
  // 에러를 LLM에 피드백
  const feedback = result.errors
    .map(e => `- ${e.path}: ${e.message}`)
    .join('\n')

  // 재시도 프롬프트
  return `The dashboard config had validation errors:\n${feedback}\n\nPlease fix and try again.`
}
```

---

## 연동 시나리오 (designkit playground)

`DataGridAgentChat`의 `renderArtifact`에서 `kind === 'dashboard'`를 처리:

```tsx
<DataGridAgentChat
  events={events}
  renderArtifact={(event) => {
    if (event.kind === 'dashboard') {
      return (
        <DashboardArtifact
          jsonData={event.data}
          engine={engine}
        />
      )
    }
  }}
/>

function DashboardArtifact({ jsonData, engine }) {
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const result = engine.loadFromJSON(JSON.stringify(jsonData))
    if (!result.ok) {
      setError(result.errors.map(e => `${e.path}: ${e.message}`).join('\n'))
    }
  }, [jsonData])

  if (error) return <pre className="text-destructive text-xs">{error}</pre>

  return (
    <div className="h-[400px] rounded border overflow-hidden">
      <DashboardGrid engine={engine}>
        {(props) => <DefaultPanelRenderer {...props} />}
      </DashboardGrid>
    </div>
  )
}
```

---

## 개발 순서 제안

1. **기본 패널 플러그인 번들** — 이게 없으면 나머지가 의미 없음
2. **`loadFromJSON` 헬퍼** — LLM → dashboardkit 진입점
3. **JSON Schema export** — LLM 프롬프트 품질 향상
4. **피드백 루프 정리** — 에러 포맷 문서화

---

## 관련 파일

- `src/core/engine.ts` — `load()`, `updateDashboard()`, `updatePanel()` 구현 위치
- `src/schema/types.ts` — Zod 스키마 정의
- `src/panels/DashboardGrid.tsx` — 렌더링 컴포넌트
- `src/plugins/index.ts` — 플러그인 레지스트리
